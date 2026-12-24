package bridge

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
)

var validWorkflowIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$`)

func validateWorkflowID(id string) error {
	if !validWorkflowIDRe.MatchString(id) {
		return fmt.Errorf("非法的工作流 ID：%q", id)
	}
	return nil
}

// BuildWorkflowPackage converts a curated API template (+ optional visual LiteGraph UI workflow)
// and resolved local model bindings into a Henji Bridge v1 `HenjiWorkflowPackage`.
func BuildWorkflowPackage(
	wf manifest.WorkflowSpec,
	templateJSON []byte,
	uiWorkflowJSON []byte,
	slotMatches []matcher.SlotMatchResult,
) (map[string]any, error) {
	var prompt map[string]map[string]any
	if err := json.Unmarshal(templateJSON, &prompt); err != nil {
		return nil, fmt.Errorf("解析工作流模板 JSON 失败：%w", err)
	}

	// Track original prompt values per nodeId before applying local model overrides so
	// we can mirror the exact same substitution onto `uiWorkflow.nodes[*].widgets_values`.
	origBySlot := make(map[string]string, len(slotMatches))
	for _, sm := range slotMatches {
		if sm.BoundPath == "" {
			continue
		}
		node, ok := prompt[sm.Slot.NodeID]
		if !ok {
			continue
		}
		inputs, ok := node["inputs"].(map[string]any)
		if !ok {
			continue
		}
		if prev, ok := inputs[sm.Slot.Field].(string); ok {
			origBySlot[matcher.SlotKey(sm.Slot)] = prev
		}
		inputs[sm.Slot.Field] = sm.BoundPath
	}

	var uiWorkflow map[string]any
	if len(bytes.TrimSpace(uiWorkflowJSON)) > 0 {
		if err := json.Unmarshal(uiWorkflowJSON, &uiWorkflow); err != nil {
			return nil, fmt.Errorf("解析可视化工作流 JSON 失败：%w", err)
		}
		applySlotBindingsToUIWorkflow(uiWorkflow, wf.ID, wf.EffectiveTemplateVersion(), slotMatches, origBySlot)
	}

	binding, bindingSource := deriveBinding(prompt, wf)
	requirements := deriveRequirements(prompt, wf, slotMatches)

	contentHash, err := CanonicalContentHash(prompt, binding)
	if err != nil {
		return nil, err
	}

	var uiField any
	if uiWorkflow != nil {
		uiField = uiWorkflow
	}

	pkg := map[string]any{
		"schemaVersion": 1,
		"id":            wf.ID,
		"name":          wf.Name,
		"category":      wf.Category,
		"bindingSource": bindingSource,
		"prompt":        prompt,
		"uiWorkflow":    uiField,
		"binding":       binding,
		"requirements":  requirements,
		"revision":      1,
		"updatedAt":     time.Now().UTC().Format(time.RFC3339),
		"contentHash":   contentHash,
	}
	if len(wf.SupportedModes) > 0 {
		pkg["supportedModes"] = wf.SupportedModes
	}
	return pkg, nil
}

func applySlotBindingsToUIWorkflow(
	uiWorkflow map[string]any,
	workflowID string,
	templateVersion int,
	slotMatches []matcher.SlotMatchResult,
	origBySlot map[string]string,
) {
	if uiWorkflow == nil {
		return
	}
	// Tag extra.henjicc_ps so editing & saving (Ctrl+S) in ComfyUI auto-syncs the same workflow ID
	// and tracks which official template version was installed.
	extra, ok := uiWorkflow["extra"].(map[string]any)
	if !ok || extra == nil {
		extra = map[string]any{}
		uiWorkflow["extra"] = extra
	}
	henjiExtra, ok := extra["henjicc_ps"].(map[string]any)
	if !ok || henjiExtra == nil {
		henjiExtra = map[string]any{}
		extra["henjicc_ps"] = henjiExtra
	}
	if workflowID != "" {
		henjiExtra["workflowId"] = workflowID
	}
	if templateVersion > 0 {
		henjiExtra["templateVersion"] = templateVersion
	}

	patchNodes := func(rawNodes []any) {
		if len(rawNodes) == 0 {
			return
		}
		nodeByID := make(map[string]map[string]any, len(rawNodes))
		for _, entry := range rawNodes {
			nm, ok := entry.(map[string]any)
			if !ok {
				continue
			}
			switch v := nm["id"].(type) {
			case float64:
				nodeByID[strconv.Itoa(int(v))] = nm
			case int:
				nodeByID[strconv.Itoa(v)] = nm
			case string:
				nodeByID[v] = nm
			}
		}

		for _, sm := range slotMatches {
			if sm.BoundPath == "" {
				continue
			}
			nm, ok := nodeByID[sm.Slot.NodeID]
			if !ok {
				continue
			}
			// Enforce class_type match so patching never overwrites a user-replaced node
			// or an unrelated subgraph node that happens to share the same numeric ID.
			if sm.Slot.ClassType != "" {
				if nodeType, _ := nm["type"].(string); nodeType != sm.Slot.ClassType {
					continue
				}
			}
			origVal := origBySlot[matcher.SlotKey(sm.Slot)]
			if widgets, ok := nm["widgets_values"].([]any); ok && len(widgets) > 0 {
				replaced := false
				for i, w := range widgets {
					s, ok := w.(string)
					if !ok {
						continue
					}
					if (origVal != "" && s == origVal) || (sm.Model.Filename != "" && s == sm.Model.Filename) {
						widgets[i] = sm.BoundPath
						replaced = true
						break
					}
				}
				// Fallback for standard single-file loader nodes whose model path is always widget index 0.
				if !replaced {
					if _, ok := widgets[0].(string); ok {
						widgets[0] = sm.BoundPath
					}
				}
			}
			// Also mirror into widgets_values_named (ComfyUI 0.49+ serialization) when present.
			if named, ok := nm["widgets_values_named"].(map[string]any); ok && named != nil {
				if _, exists := named[sm.Slot.Field]; exists {
					named[sm.Slot.Field] = sm.BoundPath
				}
			}
		}
	}

	if rawNodes, ok := uiWorkflow["nodes"].([]any); ok {
		patchNodes(rawNodes)
	}
	if defs, ok := uiWorkflow["definitions"].(map[string]any); ok {
		if subs, ok := defs["subgraphs"].([]any); ok {
			for _, entry := range subs {
				if sub, ok := entry.(map[string]any); ok {
					if subNodes, ok := sub["nodes"].([]any); ok {
						patchNodes(subNodes)
					}
				}
			}
		}
	}
}

// UserWorkflowsDir derives ComfyUI's native sidebar workflows subfolder
// `<user/default>/workflows/痕迹AI` from `workflowStoreDir` (`<user/default>/henjicc/ps_workflows`).
func UserWorkflowsDir(workflowStoreDir string) string {
	clean := filepath.Clean(strings.TrimSpace(workflowStoreDir))
	if clean == "" || clean == "." {
		return ""
	}
	userDefaultDir := filepath.Dir(filepath.Dir(clean))
	return filepath.Join(userDefaultDir, "workflows", "痕迹AI")
}

// ExportUIWorkflowFile atomically saves a LiteGraph visual UI workflow under ComfyUI's
// native `<user/default>/workflows/痕迹AI/<workflowName>.json` directory so it also appears
// directly in ComfyUI's built-in Workflows sidebar.
func ExportUIWorkflowFile(workflowStoreDir, workflowName string, uiWorkflow map[string]any) (string, error) {
	if uiWorkflow == nil {
		return "", fmt.Errorf("当前工作流缺少可视化画布模板")
	}
	dir := UserWorkflowsDir(workflowStoreDir)
	if dir == "" {
		return "", fmt.Errorf("未配置 ComfyUI 用户目录")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("创建 ComfyUI 工作流目录失败：%w", err)
	}
	safeName := sanitizeFilename(workflowName)
	target := filepath.Join(dir, safeName+".json")
	raw, err := marshalIndentNoEscape(uiWorkflow)
	if err != nil {
		return "", err
	}
	tmp := filepath.Join(dir, fmt.Sprintf(".%s.%d.tmp", safeName, time.Now().UnixNano()))
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return target, nil
}

// LocalWorkflowStatus describes the local user copy of a curated workflow in ComfyUI.
type LocalWorkflowStatus struct {
	Exists           bool
	Path             string
	InstalledVersion int
	LatestVersion    int
	UserModified     bool
	UpdateAvailable  bool
}

type templateStateEntry struct {
	Version    int    `json:"version"`
	Hash       string `json:"hash"`
	LegacyHash string `json:"legacyHash,omitempty"`
}

func templateStateFile(workflowStoreDir string) string {
	clean := filepath.Clean(strings.TrimSpace(workflowStoreDir))
	if clean == "" || clean == "." {
		return ""
	}
	return filepath.Join(clean, ".henji-template-state.json")
}

func loadTemplateStateMap(workflowStoreDir string) map[string]templateStateEntry {
	out := make(map[string]templateStateEntry)
	p := templateStateFile(workflowStoreDir)
	if p == "" {
		return out
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	return out
}

func saveTemplateStateMap(workflowStoreDir string, state map[string]templateStateEntry) {
	p := templateStateFile(workflowStoreDir)
	if p == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	raw, err := marshalIndentNoEscape(state)
	if err != nil {
		return
	}
	tmp := fmt.Sprintf("%s.%d.tmp", p, time.Now().UnixNano())
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = os.Remove(tmp)
	}
}

// normalizeUIWorkflowNodes strips ephemeral frontend metadata (camera, localized_name,
// order, pos, size, properties, widgets_values_named) so opening/saving or nudging a
// workflow in ComfyUI does not falsely mark an unmodified official template as user-edited.
func normalizeUIWorkflowNodes(raw any) []map[string]any {
	arr, ok := raw.([]any)
	if !ok || len(arr) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(arr))
	for _, entry := range arr {
		nm, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		item := map[string]any{
			"id":   nm["id"],
			"type": nm["type"],
		}
		if mode, exists := nm["mode"]; exists && mode != nil {
			if f, ok := mode.(float64); !ok || f != 0 {
				item["mode"] = mode
			}
		}
		if wv, exists := nm["widgets_values"]; exists && wv != nil {
			if arr, ok := wv.([]any); ok {
				if len(arr) > 0 {
					norm := make([]any, len(arr))
					copy(norm, arr)
					// ComfyUI frontend serializes ComfySwitchNode switch=0/1 as bool false/true on save.
					if nodeType, _ := nm["type"].(string); nodeType == "ComfySwitchNode" {
						if f, ok := norm[0].(float64); ok {
							norm[0] = f != 0
						}
					}
					item["widgets_values"] = norm
				}
			} else {
				item["widgets_values"] = wv
			}
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool {
		return fmt.Sprint(out[i]["id"]) < fmt.Sprint(out[j]["id"])
	})
	return out
}

func normalizeUIWorkflowLinks(raw any) []any {
	arr, ok := raw.([]any)
	if !ok || len(arr) == 0 {
		return nil
	}
	out := make([]any, 0, len(arr))
	for _, entry := range arr {
		switch lk := entry.(type) {
		case []any:
			// [linkId, originId, originSlot, targetId, targetSlot, type] -> compare topology only
			if len(lk) >= 5 {
				out = append(out, []any{lk[1], lk[2], lk[3], lk[4]})
			}
		case map[string]any:
			out = append(out, []any{lk["origin_id"], lk["origin_slot"], lk["target_id"], lk["target_slot"]})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return fmt.Sprint(out[i]) < fmt.Sprint(out[j])
	})
	return out
}

func normalizeUIWorkflowSubgraphs(raw any) []map[string]any {
	defs, ok := raw.(map[string]any)
	if !ok || defs == nil {
		return nil
	}
	subs, ok := defs["subgraphs"].([]any)
	if !ok || len(subs) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(subs))
	for _, entry := range subs {
		sub, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		out = append(out, map[string]any{
			"id":    sub["id"],
			"nodes": normalizeUIWorkflowNodes(sub["nodes"]),
			"links": normalizeUIWorkflowLinks(sub["links"]),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return fmt.Sprint(out[i]["id"]) < fmt.Sprint(out[j]["id"])
	})
	return out
}

// legacyUIWorkflowHash preserves compatibility with older `.henji-template-state.json` hashes.
func legacyUIWorkflowHash(uiWorkflow map[string]any) string {
	if uiWorkflow == nil {
		return ""
	}
	structural := map[string]any{
		"nodes":       uiWorkflow["nodes"],
		"links":       uiWorkflow["links"],
		"groups":      uiWorkflow["groups"],
		"definitions": uiWorkflow["definitions"],
	}
	raw, err := marshalNoEscape(structural)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// CanonicalUIWorkflowHash hashes only semantic graph structure (node id/type/mode/widgets,
// link topology, and subgraph structure), ignoring ComfyUI frontend serialization noise
// (`localized_name`, `widgets_values_named`, `order`, `pos`, `size`, `properties`, `extra.ds`).
func CanonicalUIWorkflowHash(uiWorkflow map[string]any) string {
	if uiWorkflow == nil {
		return ""
	}
	structural := map[string]any{
		"nodes":     normalizeUIWorkflowNodes(uiWorkflow["nodes"]),
		"links":     normalizeUIWorkflowLinks(uiWorkflow["links"]),
		"subgraphs": normalizeUIWorkflowSubgraphs(uiWorkflow["definitions"]),
	}
	raw, err := marshalNoEscape(structural)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

var templateStateMu sync.Mutex

// RecordExportedTemplateState remembers the structural hash & version of the last
// official template exported by the manager so future opens/updates never overwrite user edits.
func RecordExportedTemplateState(workflowStoreDir string, wf manifest.WorkflowSpec, uiWorkflow map[string]any) {
	if workflowStoreDir == "" || wf.ID == "" || uiWorkflow == nil {
		return
	}
	templateStateMu.Lock()
	defer templateStateMu.Unlock()
	state := loadTemplateStateMap(workflowStoreDir)
	state[wf.ID] = templateStateEntry{
		Version:    wf.EffectiveTemplateVersion(),
		Hash:       CanonicalUIWorkflowHash(uiWorkflow),
		LegacyHash: legacyUIWorkflowHash(uiWorkflow),
	}
	saveTemplateStateMap(workflowStoreDir, state)
}

// InspectLocalWorkflow checks whether `<user/default>/workflows/痕迹AI/<Name>.json` exists,
// whether the user modified it in ComfyUI, and whether a newer official template version exists.
func InspectLocalWorkflow(workflowStoreDir string, wf manifest.WorkflowSpec) LocalWorkflowStatus {
	latest := wf.EffectiveTemplateVersion()
	status := LocalWorkflowStatus{LatestVersion: latest}
	dir := UserWorkflowsDir(workflowStoreDir)
	if dir == "" {
		return status
	}
	target := filepath.Join(dir, sanitizeFilename(wf.Name)+".json")
	status.Path = target
	raw, err := os.ReadFile(target)
	if err != nil {
		return status
	}
	status.Exists = true

	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		status.UserModified = true
		status.UpdateAvailable = latest > 0
		return status
	}

	if extra, ok := doc["extra"].(map[string]any); ok {
		if hp, ok := extra["henjicc_ps"].(map[string]any); ok {
			if tv, ok := hp["templateVersion"].(float64); ok && tv >= 1 {
				status.InstalledVersion = int(tv)
			}
		}
	}

	templateStateMu.Lock()
	state := loadTemplateStateMap(workflowStoreDir)
	templateStateMu.Unlock()
	rec, hasRec := state[wf.ID]
	if status.InstalledVersion == 0 && hasRec && rec.Version > 0 {
		status.InstalledVersion = rec.Version
	}
	if hasRec && rec.Hash != "" {
		curSemantic := CanonicalUIWorkflowHash(doc)
		curLegacy := legacyUIWorkflowHash(doc)
		matches := curSemantic == rec.Hash ||
			curLegacy == rec.Hash ||
			(rec.LegacyHash != "" && curLegacy == rec.LegacyHash)
		status.UserModified = !matches
	} else {
		// Pre-existing file with no recorded baseline: conservatively treat as user-owned
		// so opening or syncing never silently overwrites earlier edits.
		status.UserModified = true
	}
	status.UpdateAvailable = latest > status.InstalledVersion
	return status
}

// PatchLocalWorkflowModels updates ONLY model loader fields in an existing user-customized
// local UI workflow file and (if present) its published bridge package, preserving all
// user-edited nodes, layout, and custom wiring.
func PatchLocalWorkflowModels(
	ctx context.Context,
	storeDir string,
	endpoint string,
	running bool,
	bridgeReady bool,
	wf manifest.WorkflowSpec,
	slotMatches []matcher.SlotMatchResult,
) (patchedUI bool, patchedBridge bool, err error) {
	if len(slotMatches) == 0 {
		return false, false, nil
	}

	// 1. Patch local `<user/default>/workflows/痕迹AI/<Name>.json` if present.
	if dir := UserWorkflowsDir(storeDir); dir != "" {
		uiPath := filepath.Join(dir, sanitizeFilename(wf.Name)+".json")
		raw, rerr := os.ReadFile(uiPath)
		if rerr == nil {
			var doc map[string]any
			if uerr := json.Unmarshal(raw, &doc); uerr != nil || doc == nil {
				return false, false, fmt.Errorf("解析本地工作流文件失败：%w", uerr)
			}
			applySlotBindingsToUIWorkflow(doc, wf.ID, 0, slotMatches, map[string]string{})
			if _, expErr := ExportUIWorkflowFile(storeDir, wf.Name, doc); expErr != nil {
				return false, false, expErr
			}
			patchedUI = true
		} else if !os.IsNotExist(rerr) {
			return false, false, rerr
		}
	}

	// 2. Patch existing published bridge package `<storeDir>/<id>.json` if present and republish.
	if err := validateWorkflowID(wf.ID); err != nil {
		return patchedUI, false, err
	}
	pkgPath := filepath.Join(storeDir, wf.ID+".json")
	rawPkg, rerr := os.ReadFile(pkgPath)
	if rerr != nil {
		if os.IsNotExist(rerr) {
			return patchedUI, false, nil
		}
		return patchedUI, false, rerr
	}
	var pkg map[string]any
	if uerr := json.Unmarshal(rawPkg, &pkg); uerr != nil || pkg == nil {
		return patchedUI, false, uerr
	}
	promptRaw, ok := pkg["prompt"].(map[string]any)
	if !ok || promptRaw == nil {
		return patchedUI, false, nil
	}
	typedPrompt := make(map[string]map[string]any, len(promptRaw))
	origBySlot := make(map[string]string, len(slotMatches))
	for id, val := range promptRaw {
		if nm, ok := val.(map[string]any); ok {
			typedPrompt[id] = nm
		}
	}
	for _, sm := range slotMatches {
		if sm.BoundPath == "" {
			continue
		}
		node := typedPrompt[sm.Slot.NodeID]
		if node == nil {
			continue
		}
		if ct, _ := node["class_type"].(string); sm.Slot.ClassType != "" && ct != "" && ct != sm.Slot.ClassType {
			continue
		}
		inputs, ok := node["inputs"].(map[string]any)
		if !ok {
			continue
		}
		if prev, ok := inputs[sm.Slot.Field].(string); ok {
			origBySlot[matcher.SlotKey(sm.Slot)] = prev
		}
		inputs[sm.Slot.Field] = sm.BoundPath
	}
	pkg["prompt"] = typedPrompt
	if uiWf, ok := pkg["uiWorkflow"].(map[string]any); ok && uiWf != nil {
		applySlotBindingsToUIWorkflow(uiWf, wf.ID, 0, slotMatches, origBySlot)
	}
	pkg["requirements"] = deriveRequirements(typedPrompt, wf, slotMatches)
	if binding, ok := pkg["binding"]; ok {
		if hash, herr := CanonicalContentHash(typedPrompt, binding); herr == nil {
			pkg["contentHash"] = hash
		}
	}
	pkg["updatedAt"] = time.Now().UTC().Format(time.RFC3339)

	if running && bridgeReady && strings.TrimSpace(endpoint) != "" {
		if perr := PublishOnline(ctx, endpoint, pkg); perr != nil {
			return patchedUI, false, perr
		}
	} else {
		if perr := PublishOffline(storeDir, pkg); perr != nil {
			return patchedUI, false, perr
		}
	}
	return patchedUI, true, nil
}

// ExportPreviewUIWorkflowFile saves an official updated template as a standalone side-by-side
// copy (`<Name> (官方新版 vN).json`) with `workflowId` stripped so previewing it in ComfyUI
// never collides with or auto-overwrites the user's real PS workflow.
func ExportPreviewUIWorkflowFile(workflowStoreDir, workflowName string, version int, uiWorkflow map[string]any) (string, error) {
	if uiWorkflow == nil {
		return "", fmt.Errorf("当前工作流缺少可视化画布模板")
	}
	dir := UserWorkflowsDir(workflowStoreDir)
	if dir == "" {
		return "", fmt.Errorf("未配置 ComfyUI 用户目录")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("创建 ComfyUI 工作流目录失败：%w", err)
	}
	// Deep copy and strip workflowId so saving the preview tab never hijacks the user's PS workflow.
	clonedRaw, err := marshalNoEscape(uiWorkflow)
	if err != nil {
		return "", err
	}
	var cloned map[string]any
	if err := json.Unmarshal(clonedRaw, &cloned); err != nil {
		return "", err
	}
	if extra, ok := cloned["extra"].(map[string]any); ok {
		if hp, ok := extra["henjicc_ps"].(map[string]any); ok {
			delete(hp, "workflowId")
		}
	}

	previewBase := fmt.Sprintf("%s (官方新版 v%d)", sanitizeFilename(workflowName), version)
	filename := previewBase + ".json"
	target := filepath.Join(dir, filename)
	outRaw, err := marshalIndentNoEscape(cloned)
	if err != nil {
		return "", err
	}
	tmp := filepath.Join(dir, fmt.Sprintf(".%s.%d.tmp", previewBase, time.Now().UnixNano()))
	if err := os.WriteFile(tmp, outRaw, 0o644); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return "workflows/痕迹AI/" + filename, nil
}

// BackupLocalWorkflowFile copies an existing local workflow into `workflows/痕迹AI/备份/`
// before an explicit user-confirmed reset to the latest official template.
func BackupLocalWorkflowFile(workflowStoreDir, workflowName string) (string, error) {
	dir := UserWorkflowsDir(workflowStoreDir)
	if dir == "" {
		return "", nil
	}
	src := filepath.Join(dir, sanitizeFilename(workflowName)+".json")
	raw, err := os.ReadFile(src)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	backupDir := filepath.Join(dir, "备份")
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		return "", err
	}
	backupName := fmt.Sprintf("%s-%s.json", sanitizeFilename(workflowName), time.Now().Format("20060102-150405"))
	dst := filepath.Join(backupDir, backupName)
	if err := os.WriteFile(dst, raw, 0o644); err != nil {
		return "", err
	}
	return dst, nil
}

func sanitizeFilename(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "workflow"
	}
	repl := strings.NewReplacer(
		"\\", "_", "/", "_", ":", "_", "*", "_",
		"?", "_", "\"", "_", "<", "_", ">", "_", "|", "_",
	)
	out := strings.Trim(repl.Replace(trimmed), ". ")
	if out == "" {
		return "workflow"
	}
	return out
}

// CanonicalContentHash matches ComfyUI-Henjicc `ps_bridge.protocol.canonical_content_hash`:
// SHA-256 of compact, key-sorted UTF-8 JSON `{"binding":...,"prompt":...}` without HTML escaping.
func CanonicalContentHash(prompt any, binding any) (string, error) {
	payload := map[string]any{
		"binding": binding,
		"prompt":  prompt,
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(payload); err != nil {
		return "", err
	}
	trimmed := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	sum := sha256.Sum256(trimmed)
	return hex.EncodeToString(sum[:]), nil
}

// PublishOnline sends the workflow package to running ComfyUI via `POST /henjicc/ps/workflows`.
func PublishOnline(ctx context.Context, endpoint string, pkg map[string]any) error {
	ep := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	parsedEp, err := url.Parse(ep)
	if err != nil || (parsedEp.Scheme != "http" && parsedEp.Scheme != "https") || parsedEp.Host == "" {
		return fmt.Errorf("无效的 ComfyUI 服务地址：%q", endpoint)
	}
	body, err := marshalNoEscape(pkg)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep+"/henjicc/ps/workflows", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return fmt.Errorf("重定向次数过多")
			}
			if !strings.EqualFold(r.URL.Host, parsedEp.Host) {
				return fmt.Errorf("拒绝跨主机重定向至 %s", r.URL.Host)
			}
			return nil
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("连接 ComfyUI 发布接口失败：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("ComfyUI 拒绝工作流包（HTTP %d）：%s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}

// PublishOffline atomically persists `<storeDir>/<id>.json`, bumping revision if already present.
func PublishOffline(storeDir string, pkg map[string]any) error {
	id, _ := pkg["id"].(string)
	if err := validateWorkflowID(id); err != nil {
		return err
	}
	if err := os.MkdirAll(storeDir, 0o755); err != nil {
		return fmt.Errorf("创建工作流桥接目录失败：%w", err)
	}
	target := filepath.Join(storeDir, id+".json")

	// Bump revision monotonically so PS plugin auto-sync immediately detects the update.
	if existingRaw, err := os.ReadFile(target); err == nil {
		var existing struct {
			Revision int `json:"revision"`
		}
		if json.Unmarshal(existingRaw, &existing) == nil && existing.Revision >= 1 {
			pkg["revision"] = existing.Revision + 1
		}
	}

	raw, err := marshalIndentNoEscape(pkg)
	if err != nil {
		return err
	}
	tmp := filepath.Join(storeDir, fmt.Sprintf(".%s.%d.tmp", id, time.Now().UnixNano()))
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// ListPublishedIDs inspects the offline store directory to show which workflows are already published.
func ListPublishedIDs(storeDir string) map[string]bool {
	out := make(map[string]bool)
	entries, err := os.ReadDir(storeDir)
	if err != nil {
		return out
	}
	for _, ent := range entries {
		if ent.IsDir() || strings.HasPrefix(ent.Name(), ".") || !strings.HasSuffix(ent.Name(), ".json") {
			continue
		}
		out[strings.TrimSuffix(ent.Name(), ".json")] = true
	}
	return out
}

func resolvePrimitiveIntTarget(prompt map[string]map[string]any, nodeID, field string) map[string]any {
	node := prompt[nodeID]
	if node == nil {
		return nil
	}
	inMap, _ := node["inputs"].(map[string]any)
	val, exists := inMap[field]
	if !exists {
		return nil
	}
	if _, isNum := val.(float64); isNum {
		return map[string]any{"nodeId": nodeID, "field": field}
	}
	if _, isInt := val.(int); isInt {
		return map[string]any{"nodeId": nodeID, "field": field}
	}
	// Follow single-hop PrimitiveInt or ComfySwitchNode.on_false -> PrimitiveInt (T2I canvas size).
	if link, ok := val.([]any); ok && len(link) == 2 {
		if srcID, ok := link[0].(string); ok {
			src := prompt[srcID]
			if src == nil {
				return nil
			}
			srcCT, _ := src["class_type"].(string)
			if srcCT == "PrimitiveInt" {
				return map[string]any{"nodeId": srcID, "field": "value"}
			}
			if srcCT == "ComfySwitchNode" {
				return resolvePrimitiveIntTarget(prompt, srcID, "on_false")
			}
		}
	}
	return nil
}

func deriveBinding(prompt map[string]map[string]any, wf manifest.WorkflowSpec) (map[string]any, string) {
	inputs := map[string]any{}
	var outputs []map[string]any
	var layers []map[string]any
	var seeds []map[string]any
	var params []map[string]any
	bindingSource := "auto"

	ids := make([]string, 0, len(prompt))
	for id := range prompt {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		ni, ei := strconv.Atoi(ids[i])
		nj, ej := strconv.Atoi(ids[j])
		if ei == nil && ej == nil {
			return ni < nj
		}
		return ids[i] < ids[j]
	})

	var superLoaderID string
	var resolutionBoardID string
	var boardMegapixels float64
	var boardMinMegapixels float64
	var referenceSizeTarget map[string]any
	var hasLayered bool
	var textNodes []string
	var directPromptNode map[string]any
	var widthTarget, heightTarget map[string]any
	multipleOf := 16

	for _, id := range ids {
		if ct, _ := prompt[id]["class_type"].(string); ct == "EmptyQwenImageLayeredLatentImage" {
			hasLayered = true
			break
		}
	}

	for _, id := range ids {
		node := prompt[id]
		ct, _ := node["class_type"].(string)
		inMap, _ := node["inputs"].(map[string]any)

		switch ct {
		case "HenjiccSuperLoader":
			bindingSource = "contract_nodes"
			superLoaderID = id
			// Inspect which output slots of HenjiccSuperLoader are actually wired in the graph
			// (matches ComfyUI-Henjicc graph-analyzer.js: 0=media, 1=prompt, 5=primary_image, 6=primary_mask, 7=has_mask)
			// so pure-T2I and single-image workflows using Super Input get exact PS bindings.
			connectedSlots := map[int]bool{}
			for _, otherNode := range prompt {
				otherIn, _ := otherNode["inputs"].(map[string]any)
				for _, val := range otherIn {
					link, ok := val.([]any)
					if !ok || len(link) != 2 {
						continue
					}
					srcStr, ok := link[0].(string)
					if !ok || srcStr != id {
						continue
					}
					switch slotVal := link[1].(type) {
					case float64:
						connectedSlots[int(slotVal)] = true
					case int:
						connectedSlots[slotVal] = true
					}
				}
			}
			hasConnections := len(connectedSlots) > 0
			usesMedia := !hasConnections || connectedSlots[0]
			usesPrompt := !hasConnections || connectedSlots[1] || usesMedia
			usesPrimaryImage := !hasConnections || connectedSlots[5] || usesMedia
			usesPrimaryMask := !hasConnections || connectedSlots[6] || connectedSlots[7]

			if usesPrompt {
				inputs["prompt"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			}
			if usesPrimaryImage {
				inputs["sourceImage"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			}
			if usesPrimaryMask {
				inputs["mask"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			}
			if usesMedia {
				maxCount := 10
				if strings.Contains(wf.ID, "ideogram") || strings.Contains(wf.ID, "minimax") {
					maxCount = 16
				}
				inputs["referenceImages"] = []map[string]any{
					{"nodeId": id, "field": "media", "kind": "super_loader", "maxCount": maxCount},
				}
				multipleOf = 32
			}
		case "HenjiccResolutionBoard":
			bindingSource = "contract_nodes"
			if resolutionBoardID == "" {
				resolutionBoardID = id
				widthTarget = map[string]any{"nodeId": id, "field": "width"}
				heightTarget = map[string]any{"nodeId": id, "field": "height"}
				if prof, _ := inMap["profile"].(string); prof == "qwen21" {
					multipleOf = 32
				}
				if alignStr, _ := inMap["alignment"].(string); alignStr != "" && alignStr != "auto" {
					if parsed, err := strconv.Atoi(alignStr); err == nil && parsed > 0 {
						if parsed > multipleOf || inMap["profile"] != "qwen21" {
							multipleOf = parsed
						}
					}
				}
				if mp, ok := inMap["megapixels"].(float64); ok && mp > 0 {
					boardMegapixels = mp
				}
				if minMp, ok := inMap["min_megapixels"].(float64); ok && minMp > 0 {
					boardMinMegapixels = minMp
				}
			}
		case "HenjiccQwenReferenceList":
			if referenceSizeTarget == nil {
				if refMp, ok := inMap["reference_megapixels"].(float64); ok && refMp > 0 {
					referenceSizeTarget = map[string]any{
						"nodeId": id,
						"field":  "reference_megapixels",
						"kind":   "megapixels",
					}
				}
			}
		case "ImageScaleToMaxDimension":
			if referenceSizeTarget == nil && hasLayered {
				if _, ok := inMap["largest_size"]; ok {
					referenceSizeTarget = map[string]any{
						"nodeId": id,
						"field":  "largest_size",
						"kind":   "largest_size",
					}
				}
			}
		case "HenjiccLayerInput":
			bindingSource = "contract_nodes"
			role, _ := inMap["role_name"].(string)
			if role == "" {
				role = "Layer " + id
			}
			req, _ := inMap["required"].(bool)
			layers = append(layers, map[string]any{
				"id":       "layer_" + id,
				"nodeId":   id,
				"field":    "image",
				"label":    role,
				"required": req,
			})
		case "LoadImage":
			if _, exists := inputs["sourceImage"]; !exists {
				inputs["sourceImage"] = map[string]any{"nodeId": id, "field": "image", "kind": "load_image"}
			}
		case "CLIPTextEncode":
			if _, ok := inMap["text"].(string); ok {
				textNodes = append(textNodes, id)
			}
		case "TextEncodeQwenImage21", "TextEncodeMingImageEdit", "MiniMaxH3ImageConditioning":
			multipleOf = 32
			if _, ok := inMap["prompt"].(string); ok && directPromptNode == nil {
				directPromptNode = map[string]any{"nodeId": id, "field": "prompt", "kind": "text"}
			}
			if ct == "TextEncodeQwenImage21" && referenceSizeTarget == nil {
				if resVal, ok := inMap["resolution"].(float64); ok && resVal > 0 {
					referenceSizeTarget = map[string]any{
						"nodeId": id,
						"field":  "resolution",
						"kind":   "resolution_edge",
					}
				}
			}
			if ct == "MiniMaxH3ImageConditioning" && widthTarget == nil {
				wT := resolvePrimitiveIntTarget(prompt, id, "width")
				hT := resolvePrimitiveIntTarget(prompt, id, "height")
				if wT != nil && hT != nil {
					widthTarget = wT
					heightTarget = hT
				}
			}
		case "EmptyLatentImage", "EmptySD3LatentImage", "EmptyFlux2LatentImage":
			if widthTarget == nil {
				wT := resolvePrimitiveIntTarget(prompt, id, "width")
				hT := resolvePrimitiveIntTarget(prompt, id, "height")
				if wT != nil && hT != nil {
					widthTarget = wT
					heightTarget = hT
				}
			}
		case "KSampler":
			if _, ok := inMap["seed"]; ok {
				seeds = append(seeds, map[string]any{"nodeId": id, "field": "seed", "mode": "randomize"})
			}
		case "RandomNoise":
			if _, ok := inMap["noise_seed"]; ok {
				seeds = append(seeds, map[string]any{"nodeId": id, "field": "noise_seed", "mode": "randomize"})
			}
		case "Ideogram46MagicPrompt":
			multipleOf = 32
			if _, ok := inMap["seed"]; ok {
				seeds = append(seeds, map[string]any{"nodeId": id, "field": "seed", "mode": "randomize"})
			}
		case "HenjiccOutput":
			bindingSource = "contract_nodes"
			role, _ := inMap["output_mode"].(string)
			if role == "" {
				role = "generated_layer"
			}
			outEntry := map[string]any{
				"nodeId": id,
				"role":   role,
			}
			if ln, _ := inMap["layer_name"].(string); ln != "" {
				outEntry["layerName"] = ln
			}
			if bm, _ := inMap["output_mode.blend_mode"].(string); bm != "" {
				outEntry["blendMode"] = bm
			}
			if op, ok := inMap["output_mode.opacity"]; ok {
				outEntry["opacity"] = op
			}
			if pp, _ := inMap["output_mode.post_process"].(string); pp != "" {
				outEntry["postProcess"] = pp
			}
			outputs = append(outputs, outEntry)
		}
	}

	if superLoaderID != "" || resolutionBoardID != "" || referenceSizeTarget != nil || wf.Resolution != nil || (widthTarget != nil && heightTarget != nil) {
		sizeBinding := map[string]any{"multipleOf": multipleOf}
		if superLoaderID != "" {
			sizeBinding["superLoaderNodeId"] = superLoaderID
		}
		if resolutionBoardID != "" {
			sizeBinding["resolutionBoardNodeId"] = resolutionBoardID
		}
		if referenceSizeTarget != nil {
			sizeBinding["referenceSizeTarget"] = referenceSizeTarget
		}
		if widthTarget != nil && heightTarget != nil {
			sizeBinding["widthTarget"] = widthTarget
			sizeBinding["heightTarget"] = heightTarget
		}
		if boardMegapixels > 0 {
			sizeBinding["megapixels"] = boardMegapixels
		}
		if boardMinMegapixels > 0 {
			sizeBinding["minMegapixels"] = boardMinMegapixels
		}
		if wf.Resolution != nil {
			if wf.Resolution.MaxMegapixels > 0 {
				sizeBinding["megapixels"] = wf.Resolution.MaxMegapixels
			}
			if wf.Resolution.MinMegapixels > 0 {
				sizeBinding["minMegapixels"] = wf.Resolution.MinMegapixels
			}
			if wf.Resolution.MaxSide > 0 {
				sizeBinding["maxSide"] = wf.Resolution.MaxSide
			}
			if len(wf.Resolution.Tiers) > 0 {
				sizeBinding["resolutionTiers"] = wf.Resolution.Tiers
			}
			if wf.Resolution.DefaultTier != "" {
				sizeBinding["defaultResolutionTier"] = wf.Resolution.DefaultTier
			}
		}
		inputs["size"] = sizeBinding
	}

	if _, exists := inputs["prompt"]; !exists {
		if directPromptNode != nil {
			inputs["prompt"] = directPromptNode
		} else if len(textNodes) > 0 {
			inputs["prompt"] = map[string]any{"nodeId": textNodes[0], "field": "text", "kind": "text"}
			if len(textNodes) > 1 {
				inputs["negativePrompt"] = map[string]any{"nodeId": textNodes[1], "field": "text"}
			}
		}
	}
	if len(layers) > 0 {
		inputs["layers"] = layers
	}
	if len(seeds) > 0 {
		inputs["seeds"] = seeds
	}
	if params == nil {
		params = []map[string]any{}
	}
	if outputs == nil {
		outputs = []map[string]any{}
	}

	binding := map[string]any{
		"inputs":  inputs,
		"params":  params,
		"outputs": outputs,
	}
	if wf.CropStitch != nil {
		binding["cropStitch"] = map[string]any{
			"enabled":             wf.CropStitch.Enabled,
			"contextPaddingRatio": wf.CropStitch.ContextPaddingRatio,
			"minPaddingPx":        wf.CropStitch.MinPaddingPx,
		}
	}
	return binding, bindingSource
}

func deriveRequirements(
	prompt map[string]map[string]any,
	wf manifest.WorkflowSpec,
	slotMatches []matcher.SlotMatchResult,
) map[string]any {
	seenClass := make(map[string]bool)
	var nodeClasses []string
	for _, node := range prompt {
		ct, _ := node["class_type"].(string)
		if ct != "" && !seenClass[ct] {
			seenClass[ct] = true
			nodeClasses = append(nodeClasses, ct)
		}
	}
	sort.Strings(nodeClasses)

	boundByKey := make(map[string]string)
	for _, sm := range slotMatches {
		if sm.BoundPath != "" {
			boundByKey[matcher.SlotKey(sm.Slot)] = sm.BoundPath
		}
	}

	modelRefs := make([]map[string]any, 0, len(wf.Slots))
	for _, slot := range wf.Slots {
		val := boundByKey[matcher.SlotKey(slot)]
		if val == "" {
			if node, ok := prompt[slot.NodeID]; ok {
				if inMap, ok := node["inputs"].(map[string]any); ok {
					val, _ = inMap[slot.Field].(string)
				}
			}
		}
		if val == "" {
			continue
		}
		modelRefs = append(modelRefs, map[string]any{
			"classType": slot.ClassType,
			"field":     slot.Field,
			"value":     val,
		})
	}

	return map[string]any{
		"nodeClasses": nodeClasses,
		"modelRefs":   modelRefs,
	}
}

func marshalNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

func marshalIndentNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
