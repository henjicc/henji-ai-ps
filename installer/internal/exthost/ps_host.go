package exthost

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"math"
	"strings"

	_ "golang.org/x/image/webp"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/extruntime"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

const maxExtPlaceImageBytes = 50 << 20 // 50 MiB decoded data URL cap

// CompanionPsBridge is the subset of companion.HostService used by ctx.ps methods.
type CompanionPsBridge interface {
	PsFullState(ctx context.Context) (any, error)
	PsGetLayers(ctx context.Context) (any, error)
	PsBatchPlay(ctx context.Context, descriptors []any, withState bool) (any, error)
	PsBatchPlayWithOptions(ctx context.Context, descriptors []any, withState bool, historyName string) (any, error)
	PsExportLayerDataUrl(ctx context.Context, req psbridge.ExportLayerDataURLRequest) (*psbridge.ExportDataURLResult, error)
	PsPlaceCompoundRaw(ctx context.Context, req companion.PlaceCompoundRequest, rawImg, rawMask []byte) (any, error)
}

// CompanionPhotoshopHost implements extruntime.PhotoshopHost by routing ctx.ps calls
// through companion.HostService's existing Photoshop bridge methods.
type CompanionPhotoshopHost struct {
	bridge CompanionPsBridge
}

var _ extruntime.PhotoshopHost = (*CompanionPhotoshopHost)(nil)

// NewCompanionPhotoshopHost creates an extruntime.PhotoshopHost backed by HostService.
func NewCompanionPhotoshopHost(bridge CompanionPsBridge) *CompanionPhotoshopHost {
	return &CompanionPhotoshopHost{bridge: bridge}
}

type psLayerBounds struct {
	Left   float64 `json:"left"`
	Top    float64 `json:"top"`
	Right  float64 `json:"right"`
	Bottom float64 `json:"bottom"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type psActiveDocSummary struct {
	ID               int                 `json:"id"`
	Title            string              `json:"title"`
	Width            int                 `json:"width"`
	Height           int                 `json:"height"`
	SelectedLayerIDs []int               `json:"selectedLayerIds"`
	Layers           []psTopLayerSummary `json:"layers"`
}

type psTopLayerSummary struct {
	ID      int    `json:"id"`
	Name    string `json:"name"`
	Visible bool   `json:"visible"`
}

type psFlatLayerItem struct {
	ID           int           `json:"id"`
	Name         string        `json:"name"`
	Kind         string        `json:"kind"`
	Visible      bool          `json:"visible"`
	Locked       bool          `json:"locked"`
	Clipped      bool          `json:"clipped"`
	HasMask      bool          `json:"hasMask"`
	HasEffects   bool          `json:"hasEffects"`
	IsEmpty      bool          `json:"isEmpty"`
	Selected     bool          `json:"selected"`
	ParentID     *int          `json:"parentId"`
	Depth        int           `json:"depth"`
	IsBackground bool          `json:"isBackground"`
	Bounds       psLayerBounds `json:"bounds"`
}

func (p *CompanionPhotoshopHost) Call(ctx context.Context, method string, argsJSON json.RawMessage) (json.RawMessage, error) {
	if p == nil || p.bridge == nil {
		return nil, errors.New("Photoshop 桥接不可用")
	}
	switch method {
	case "getActiveDocument":
		return p.getActiveDocument(ctx)
	case "getLayers":
		return p.getLayers(ctx)
	case "batchPlay":
		return p.batchPlay(ctx, argsJSON)
	case "exportLayer":
		return p.exportLayer(ctx, argsJSON)
	case "placeImage":
		return p.placeImage(ctx, argsJSON)
	default:
		return nil, fmt.Errorf("不支持的 Photoshop 方法：%s", method)
	}
}

func (p *CompanionPhotoshopHost) fetchActiveDoc(ctx context.Context) (map[string]any, error) {
	raw, err := p.bridge.PsFullState(ctx)
	if err != nil {
		return nil, err
	}
	stateMap, ok := raw.(map[string]any)
	if !ok || stateMap == nil {
		return nil, nil
	}
	activeID := psIntFromAny(stateMap["activeDocumentId"])
	if activeID <= 0 {
		return nil, nil
	}
	docs, _ := stateMap["documents"].([]any)
	for _, item := range docs {
		dm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if psIntFromAny(dm["id"]) == activeID {
			return dm, nil
		}
	}
	return nil, nil
}

func (p *CompanionPhotoshopHost) getActiveDocument(ctx context.Context) (json.RawMessage, error) {
	doc, err := p.fetchActiveDoc(ctx)
	if err != nil {
		return nil, err
	}
	if doc == nil {
		return json.RawMessage("null"), nil
	}
	title := psStringFromAny(doc["title"])
	if title == "" {
		title = psStringFromAny(doc["name"])
	}
	selectedIDs := psIntSliceFromAny(doc["activeLayerIds"])
	if selectedIDs == nil {
		selectedIDs = []int{}
	}
	rawLayers, _ := doc["layers"].([]any)
	topLayers := make([]psTopLayerSummary, 0, len(rawLayers))
	for _, item := range rawLayers {
		lm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		topLayers = append(topLayers, psTopLayerSummary{
			ID:      psIntFromAny(lm["id"]),
			Name:    psStringFromAny(lm["name"]),
			Visible: psBoolOrDefault(lm["visible"], true),
		})
	}
	return json.Marshal(psActiveDocSummary{
		ID:               psIntFromAny(doc["id"]),
		Title:            title,
		Width:            psIntFromAny(doc["width"]),
		Height:           psIntFromAny(doc["height"]),
		SelectedLayerIDs: selectedIDs,
		Layers:           topLayers,
	})
}

func (p *CompanionPhotoshopHost) getLayers(ctx context.Context) (json.RawMessage, error) {
	raw, err := p.bridge.PsGetLayers(ctx)
	if err != nil {
		return nil, err
	}
	payload, ok := raw.(map[string]any)
	if !ok || payload == nil {
		return json.RawMessage("[]"), nil
	}
	selectedSet := map[int]bool{}
	for _, id := range psIntSliceFromAny(payload["activeLayerIds"]) {
		selectedSet[id] = true
	}

	rawLayers, _ := payload["layers"].([]any)
	out := make([]psFlatLayerItem, 0, len(rawLayers))

	var walk func(list []any, parentID *int, depth int)
	walk = func(list []any, parentID *int, depth int) {
		for _, item := range list {
			lm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			id := psIntFromAny(lm["id"])
			isBg := psBoolOrDefault(lm["isBackgroundLayer"], false) || psBoolOrDefault(lm["isBackground"], false)
			locked := psBoolOrDefault(lm["locked"], isBg)
			hasMask := psBoolOrDefault(lm["hasUserMask"], false) || psBoolOrDefault(lm["hasVectorMask"], false)
			if _, explicit := lm["hasMask"]; explicit {
				hasMask = psBoolOrDefault(lm["hasMask"], hasMask)
			}
			var pID *int
			if parentID != nil {
				v := *parentID
				pID = &v
			}
			out = append(out, psFlatLayerItem{
				ID:           id,
				Name:         psStringFromAny(lm["name"]),
				Kind:         psStringFromAny(lm["kind"]),
				Visible:      psBoolOrDefault(lm["visible"], true),
				Locked:       locked,
				Clipped:      psBoolOrDefault(lm["clipped"], false),
				HasMask:      hasMask,
				HasEffects:   psBoolOrDefault(lm["hasEffects"], false),
				IsEmpty:      psBoolOrDefault(lm["isEmpty"], false),
				Selected:     selectedSet[id],
				ParentID:     pID,
				Depth:        depth,
				IsBackground: isBg,
				Bounds:       psBoundsFromAny(lm["bounds"]),
			})
			if children, ok := lm["layers"].([]any); ok && len(children) > 0 {
				curID := id
				walk(children, &curID, depth+1)
			}
		}
	}
	walk(rawLayers, nil, 0)
	return json.Marshal(out)
}

func (p *CompanionPhotoshopHost) batchPlay(ctx context.Context, argsJSON json.RawMessage) (json.RawMessage, error) {
	var rawArgs []json.RawMessage
	if err := json.Unmarshal(argsJSON, &rawArgs); err != nil {
		return nil, fmt.Errorf("解析 batchPlay 参数失败：%w", err)
	}
	var descriptors []any
	if len(rawArgs) >= 1 && len(rawArgs[0]) > 0 && string(rawArgs[0]) != "null" {
		if err := json.Unmarshal(rawArgs[0], &descriptors); err != nil {
			return nil, fmt.Errorf("解析 batchPlay 描述符失败：%w", err)
		}
	}
	if descriptors == nil {
		descriptors = []any{}
	}
	var opts struct {
		HistoryName string `json:"historyName"`
	}
	if len(rawArgs) >= 2 && len(rawArgs[1]) > 0 && string(rawArgs[1]) != "null" {
		if err := json.Unmarshal(rawArgs[1], &opts); err != nil {
			return nil, fmt.Errorf("解析 batchPlay options 失败：%w", err)
		}
	}
	historyName := strings.TrimSpace(opts.HistoryName)
	var (
		res any
		err error
	)
	if historyName != "" {
		res, err = p.bridge.PsBatchPlayWithOptions(ctx, descriptors, false, historyName)
	} else {
		res, err = p.bridge.PsBatchPlay(ctx, descriptors, false)
	}
	if err != nil {
		return nil, err
	}
	if m, ok := res.(map[string]any); ok {
		if results, hasResults := m["results"]; hasResults {
			return json.Marshal(results)
		}
	}
	return json.Marshal(res)
}

func (p *CompanionPhotoshopHost) exportLayer(ctx context.Context, argsJSON json.RawMessage) (json.RawMessage, error) {
	var rawArgs []json.RawMessage
	if err := json.Unmarshal(argsJSON, &rawArgs); err != nil || len(rawArgs) < 1 {
		return nil, errors.New("缺少 layerId 参数")
	}
	var layerIDFloat float64
	if err := json.Unmarshal(rawArgs[0], &layerIDFloat); err != nil || layerIDFloat <= 0 || math.Trunc(layerIDFloat) != layerIDFloat {
		return nil, errors.New("图层 ID 无效")
	}
	layerID := int(layerIDFloat)

	doc, err := p.fetchActiveDoc(ctx)
	if err != nil {
		return nil, err
	}
	if doc == nil {
		return nil, errors.New("没有打开的 Photoshop 文档")
	}
	docID := psIntFromAny(doc["id"])
	exported, err := p.bridge.PsExportLayerDataUrl(ctx, psbridge.ExportLayerDataURLRequest{
		DocumentID: docID,
		LayerID:    layerID,
	})
	if err != nil {
		return nil, err
	}
	if exported == nil || strings.TrimSpace(exported.DataURL) == "" {
		return nil, errors.New("导出图层失败：结果为空")
	}
	pngDataURL, err := ensurePNGDataURL(exported.DataURL)
	if err != nil {
		return nil, err
	}
	return json.Marshal(pngDataURL)
}

func (p *CompanionPhotoshopHost) placeImage(ctx context.Context, argsJSON json.RawMessage) (json.RawMessage, error) {
	var rawArgs []json.RawMessage
	if err := json.Unmarshal(argsJSON, &rawArgs); err != nil || len(rawArgs) < 1 {
		return nil, errors.New("缺少 dataUrl 参数")
	}
	var dataURL string
	if err := json.Unmarshal(rawArgs[0], &dataURL); err != nil || strings.TrimSpace(dataURL) == "" {
		return nil, errors.New("dataUrl 参数无效")
	}
	var opts struct {
		Name string `json:"name"`
	}
	if len(rawArgs) >= 2 && len(rawArgs[1]) > 0 && string(rawArgs[1]) != "null" {
		_ = json.Unmarshal(rawArgs[1], &opts)
	}

	rawImg, ext, err := decodeImageDataURL(dataURL)
	if err != nil {
		return nil, err
	}
	doc, err := p.fetchActiveDoc(ctx)
	if err != nil {
		return nil, err
	}
	if doc == nil {
		return nil, errors.New("没有打开的 Photoshop 文档")
	}
	docID := psIntFromAny(doc["id"])
	docW := psIntFromAny(doc["width"])
	docH := psIntFromAny(doc["height"])
	if docW <= 0 {
		docW = 1024
	}
	if docH <= 0 {
		docH = 1024
	}

	layerName := strings.TrimSpace(opts.Name)
	historyName := layerName
	if historyName == "" {
		historyName = "痕迹 AI 置入图像"
	}
	clearSel := false
	res, err := p.bridge.PsPlaceCompoundRaw(ctx, companion.PlaceCompoundRequest{
		DocumentID:     docID,
		Extension:      ext,
		Bounds:         [4]float64{0, 0, float64(docW), float64(docH)},
		FitMode:        "contain",
		LayerName:      layerName,
		HistoryName:    historyName,
		MaskMode:       "none",
		ClearSelection: &clearSel,
	}, rawImg, nil)
	if err != nil {
		return nil, err
	}

	// Strip heavy fullState snapshot before returning to extension sandbox.
	if m, ok := res.(map[string]any); ok {
		clean := map[string]any{}
		for _, k := range []string{"layerId", "layerName", "nativeWidth", "nativeHeight", "rect"} {
			if v, exists := m[k]; exists {
				clean[k] = v
			}
		}
		return json.Marshal(clean)
	}
	return json.Marshal(res)
}

func decodeImageDataURL(raw string) ([]byte, string, error) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(strings.ToLower(trimmed), "data:") {
		return nil, "", errors.New("placeImage 仅支持 data:image/...;base64,... 格式")
	}
	comma := strings.IndexByte(trimmed, ',')
	if comma < 0 {
		return nil, "", errors.New("dataUrl 格式无效")
	}
	meta := strings.ToLower(strings.TrimSpace(trimmed[5:comma]))
	if !strings.HasPrefix(meta, "image/") || !strings.Contains(meta, ";base64") {
		return nil, "", errors.New("placeImage 仅支持 base64 编码的图像 dataUrl")
	}
	mime := strings.SplitN(meta, ";", 2)[0]
	var ext string
	switch mime {
	case "image/png":
		ext = "png"
	case "image/jpeg", "image/jpg":
		ext = "jpg"
	case "image/webp":
		ext = "webp"
	case "image/gif":
		ext = "gif"
	case "image/svg+xml":
		ext = "svg"
	default:
		return nil, "", fmt.Errorf("不支持的图像格式：%s", mime)
	}
	b64Part := strings.TrimSpace(trimmed[comma+1:])
	if len(b64Part) == 0 {
		return nil, "", errors.New("dataUrl 图像内容为空")
	}
	if base64.StdEncoding.DecodedLen(len(b64Part)) > maxExtPlaceImageBytes {
		return nil, "", errors.New("置入图像体积超过 50 MB 上限")
	}
	decoded, err := base64.StdEncoding.DecodeString(b64Part)
	if err != nil {
		return nil, "", fmt.Errorf("解码 dataUrl 失败：%w", err)
	}
	if len(decoded) == 0 {
		return nil, "", errors.New("dataUrl 图像内容为空")
	}
	return decoded, ext, nil
}

func ensurePNGDataURL(dataURL string) (string, error) {
	trimmed := strings.TrimSpace(dataURL)
	if strings.HasPrefix(strings.ToLower(trimmed), "data:image/png;base64,") {
		return trimmed, nil
	}
	raw, _, err := decodeImageDataURL(trimmed)
	if err != nil {
		return "", fmt.Errorf("解析导出图层图像失败：%w", err)
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return "", fmt.Errorf("解码导出图层图像失败：%w", err)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return "", fmt.Errorf("编码 PNG 失败：%w", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), nil
}

func psIntFromAny(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	default:
		return 0
	}
}

func psFloatFromAny(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case json.Number:
		f, _ := n.Float64()
		return f
	default:
		return 0
	}
}

func psStringFromAny(v any) string {
	s, _ := v.(string)
	return s
}

func psBoolOrDefault(v any, def bool) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	return def
}

func psIntSliceFromAny(v any) []int {
	arr, ok := v.([]any)
	if !ok {
		if ints, ok2 := v.([]int); ok2 {
			return append([]int(nil), ints...)
		}
		return nil
	}
	out := make([]int, 0, len(arr))
	for _, item := range arr {
		if id := psIntFromAny(item); id != 0 {
			out = append(out, id)
		}
	}
	return out
}

func psBoundsFromAny(v any) psLayerBounds {
	m, ok := v.(map[string]any)
	if !ok || m == nil {
		return psLayerBounds{}
	}
	l := psFloatFromAny(m["left"])
	t := psFloatFromAny(m["top"])
	r := psFloatFromAny(m["right"])
	b := psFloatFromAny(m["bottom"])
	w := psFloatFromAny(m["width"])
	h := psFloatFromAny(m["height"])
	if w == 0 && r > l {
		w = r - l
	}
	if h == 0 && b > t {
		h = b - t
	}
	return psLayerBounds{
		Left:   l,
		Top:    t,
		Right:  r,
		Bottom: b,
		Width:  w,
		Height: h,
	}
}
