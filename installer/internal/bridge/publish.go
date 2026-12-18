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
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
)

// BuildWorkflowPackage converts a curated template + resolved model bindings into
// a Henji Bridge v1 `HenjiWorkflowPackage` validated by ComfyUI-Henjicc `protocol.py`.
func BuildWorkflowPackage(
	wf manifest.WorkflowSpec,
	templateJSON []byte,
	slotMatches []matcher.SlotMatchResult,
) (map[string]any, error) {
	var prompt map[string]map[string]any
	if err := json.Unmarshal(templateJSON, &prompt); err != nil {
		return nil, fmt.Errorf("解析工作流模板 JSON 失败：%w", err)
	}

	// Apply user/auto-resolved local model paths directly onto the prompt copy.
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
		inputs[sm.Slot.Field] = sm.BoundPath
	}

	binding, bindingSource := deriveBinding(prompt, wf)
	requirements := deriveRequirements(prompt, wf, slotMatches)

	contentHash, err := CanonicalContentHash(prompt, binding)
	if err != nil {
		return nil, err
	}

	pkg := map[string]any{
		"schemaVersion": 1,
		"id":            wf.ID,
		"name":          wf.Name,
		"category":      wf.Category,
		"bindingSource": bindingSource,
		"prompt":        prompt,
		"uiWorkflow":    nil,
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
	sort.Strings(ids)

	var textNodes []string
	for _, id := range ids {
		node := prompt[id]
		ct, _ := node["class_type"].(string)
		inMap, _ := node["inputs"].(map[string]any)

		switch ct {
		case "HenjiccSuperLoader":
			bindingSource = "contract_nodes"
			inputs["prompt"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			inputs["sourceImage"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			inputs["mask"] = map[string]any{"nodeId": id, "field": "media", "kind": "super_loader"}
			maxCount := 10
			if strings.Contains(wf.ID, "ideogram") {
				maxCount = 16
			}
			inputs["referenceImages"] = []map[string]any{
				{"nodeId": id, "field": "media", "kind": "super_loader", "maxCount": maxCount},
			}
			inputs["size"] = map[string]any{"superLoaderNodeId": id, "multipleOf": 32}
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
		case "EmptyLatentImage", "EmptySD3LatentImage", "EmptyFlux2LatentImage":
			if _, exists := inputs["size"]; !exists {
				inputs["size"] = map[string]any{
					"widthTarget":  map[string]any{"nodeId": id, "field": "width"},
					"heightTarget": map[string]any{"nodeId": id, "field": "height"},
					"multipleOf":   16,
				}
			}
		case "KSampler":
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

	if _, exists := inputs["prompt"]; !exists && len(textNodes) > 0 {
		inputs["prompt"] = map[string]any{"nodeId": textNodes[0], "field": "text", "kind": "text"}
		if len(textNodes) > 1 {
			inputs["negativePrompt"] = map[string]any{"nodeId": textNodes[1], "field": "text"}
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
