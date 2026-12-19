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
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
)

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
		applySlotBindingsToUIWorkflow(uiWorkflow, wf.ID, slotMatches, origBySlot)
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
	slotMatches []matcher.SlotMatchResult,
	origBySlot map[string]string,
) {
	if uiWorkflow == nil {
		return
	}
	// Tag extra.henjicc_ps.workflowId so editing & re-syncing from ComfyUI updates the same workflow ID.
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

	rawNodes, ok := uiWorkflow["nodes"].([]any)
	if !ok || len(rawNodes) == 0 {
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
		widgets, ok := nm["widgets_values"].([]any)
		if !ok || len(widgets) == 0 {
			continue
		}
		origVal := origBySlot[matcher.SlotKey(sm.Slot)]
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
	body, err := marshalNoEscape(pkg)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep+"/henjicc/ps/workflows", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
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
	if err := os.MkdirAll(storeDir, 0o755); err != nil {
		return fmt.Errorf("创建工作流桥接目录失败：%w", err)
	}
	id, _ := pkg["id"].(string)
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
	var textNodes []string
	var directPromptNode map[string]any
	var widthTarget, heightTarget map[string]any
	multipleOf := 16

	for _, id := range ids {
		node := prompt[id]
		ct, _ := node["class_type"].(string)
		inMap, _ := node["inputs"].(map[string]any)

		switch ct {
		case "HenjiccSuperLoader":
			bindingSource = "contract_nodes"
			superLoaderID = id
			inputs["prompt"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			inputs["sourceImage"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			inputs["mask"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			maxCount := 10
			if strings.Contains(wf.ID, "ideogram") || strings.Contains(wf.ID, "minimax") {
				maxCount = 16
			}
			inputs["referenceImages"] = []map[string]any{
				{"nodeId": id, "field": "media", "kind": "super_loader", "maxCount": maxCount},
			}
			multipleOf = 32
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

	if superLoaderID != "" || (widthTarget != nil && heightTarget != nil) {
		sizeBinding := map[string]any{"multipleOf": multipleOf}
		if superLoaderID != "" {
			sizeBinding["superLoaderNodeId"] = superLoaderID
		}
		if widthTarget != nil && heightTarget != nil {
			sizeBinding["widthTarget"] = widthTarget
			sizeBinding["heightTarget"] = heightTarget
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

	return map[string]any{
		"inputs":  inputs,
		"params":  params,
		"outputs": outputs,
	}, bindingSource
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
