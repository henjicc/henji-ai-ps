package psbridge

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
)

//go:embed host.jsx
var hostScript string

// Rect is left, top, right, bottom in document pixels.
type Rect [4]float64

type Document struct {
	ID        int     `json:"id"`
	Name      string  `json:"name"`
	Width     float64 `json:"width"`
	Height    float64 `json:"height"`
	Depth     int     `json:"depth"`
	Mode      string  `json:"mode"`
	Selection *Rect   `json:"selection"`
}

type State struct {
	Version  string    `json:"version"`
	Document *Document `json:"document"`
}

// Capture is a captured area together with what Place needs to put a result back.
type Capture struct {
	DocumentID   int  `json:"documentId"`
	Bounds       Rect `json:"bounds"`
	Depth        int  `json:"depth"`
	HasSelection bool `json:"hasSelection"`

	Image   image.Image `json:"-"`
	Mask    *image.Gray `json:"-"` // the selection, nil without one
	history int
	icc     []byte // the document's profile
}

type Placement struct {
	Layer string `json:"layer"`
	Rect  Rect   `json:"rect"`
}

// Host exposes Photoshop operations on top of a bridge connection.
type Host struct {
	*Client
	verMu     sync.RWMutex
	psVersion string
}

func (h *Host) setPSVersion(v string) {
	v = strings.TrimSpace(v)
	if v == "" {
		return
	}
	h.verMu.Lock()
	h.psVersion = v
	h.verMu.Unlock()
}

func (h *Host) getPSVersion() string {
	h.verMu.RLock()
	v := h.psVersion
	h.verMu.RUnlock()
	return v
}

// NewHost loads the script library into Photoshop's script engine.
func NewHost(ctx context.Context, c *Client) (*Host, error) {
	if _, err := c.Eval(ctx, hostScript); err != nil {
		return nil, fmt.Errorf("加载脚本失败：%w", err)
	}
	return &Host{Client: c}, nil
}

func (h *Host) State(ctx context.Context) (s State, err error) {
	return s, h.call(ctx, "state", nil, &s)
}

// Capture reads the selected area, or the whole canvas, in sRGB. 16-bit documents give a 16-bit image.
func (h *Host) Capture(ctx context.Context) (*Capture, error) {
	var info struct{ DocumentID, Depth, History int }
	pixels, err := h.request(ctx, "capturePixels", nil, &info)
	if err != nil {
		return nil, err
	}
	c := &Capture{DocumentID: info.DocumentID, Depth: info.Depth, history: info.History}
	if c.Bounds, c.Image, c.Mask, c.icc, err = decodePixels(pixels); err != nil {
		return nil, err
	}
	c.HasSelection = c.Mask != nil
	if c.Image != nil {
		profile, err := parseProfile(c.icc)
		if err == nil {
			c.Image = profile.toSRGB(c.Image, c.Depth > 8)
			return c, nil
		}
		if len(c.icc) == 0 {
			return c, nil
		}
	}
	// Other color modes and table-based profiles: let Photoshop convert and export a file.
	dir, err := os.MkdirTemp("", "henji-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "capture.png")
	if err := h.call(ctx, "capture", map[string]any{"path": filepath.ToSlash(path)}, new(bool)); err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	c.Image, err = png.Decode(f)
	return c, err
}

// Place puts img over the area c was captured from as a new smart object that keeps img's
// resolution, with the captured selection as its layer mask.
func (h *Host) Place(ctx context.Context, c *Capture, img image.Image, name string) (p Placement, err error) {
	dir, err := os.MkdirTemp("", "henji-")
	if err != nil {
		return p, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, fileName(name)+".png") // Photoshop names the layer after the file
	// Photoshop may ignore embedded profiles, depending on the user's color settings, so give it the
	// document's own values; the matching profile keeps it from converting them again.
	chunk := srgbChunk
	if profile, err := parseProfile(c.icc); err == nil {
		img = profile.fromSRGB(img, c.Depth > 8)
		chunk = iccChunk(c.icc)
	}
	if err := writePNG(path, img, chunk); err != nil {
		return p, err
	}
	args := map[string]any{
		"documentId": c.DocumentID, "history": c.history, "name": name, "bounds": c.Bounds,
		"path": filepath.ToSlash(path), "size": [2]int{img.Bounds().Dx(), img.Bounds().Dy()},
	}
	if c.Mask != nil {
		maskPath := filepath.Join(dir, "mask.png")
		if err := writePNG(maskPath, alphaImage(c.Mask), nil); err != nil {
			return p, err
		}
		args["maskPath"] = filepath.ToSlash(maskPath)
	}
	return p, h.call(ctx, "place", args, &p)
}

func fileName(name string) string {
	name = strings.TrimRight(strings.Map(func(r rune) rune {
		if r < ' ' || strings.ContainsRune(`<>:"/\|?*`, r) {
			return ' '
		}
		return r
	}, name), " .")
	if name == "" {
		return "Henji AI"
	}
	return name
}

func (h *Host) call(ctx context.Context, name string, args, out any) error {
	_, err := h.request(ctx, name, args, out)
	return err
}

func (h *Host) request(ctx context.Context, name string, args, out any) ([]byte, error) {
	return h.requestWithLog(ctx, name, args, out, true)
}

func (h *Host) requestQuiet(ctx context.Context, name string, args, out any) ([]byte, error) {
	return h.requestWithLog(ctx, name, args, out, false)
}

type flexInt int

func (fi *flexInt) UnmarshalJSON(data []byte) error {
	s := strings.TrimSpace(string(data))
	if s == "" || s == "null" {
		*fi = 0
		return nil
	}
	if n, err := strconv.Atoi(s); err == nil {
		*fi = flexInt(n)
		return nil
	}
	var f float64
	if err := json.Unmarshal(data, &f); err == nil {
		*fi = flexInt(int(f))
		return nil
	}
	var str string
	if err := json.Unmarshal(data, &str); err == nil {
		if n, err := strconv.Atoi(strings.TrimSpace(str)); err == nil {
			*fi = flexInt(n)
			return nil
		}
	}
	*fi = 0
	return nil
}

type scriptCallMeta struct {
	op          string
	documentID  int
	layerID     int
	commandName string
	sensitive   []string
}

func extractScriptCallMeta(name string, args any) scriptCallMeta {
	m, ok := args.(map[string]any)
	if !ok || m == nil {
		return scriptCallMeta{}
	}
	var meta scriptCallMeta
	if name == "domOp" {
		if op, ok := m["op"].(string); ok {
			meta.op = strings.TrimSpace(op)
		}
	}
	meta.documentID = anyToInt(m["documentId"])
	meta.layerID = anyToInt(m["layerId"])
	if cn, ok := m["commandName"].(string); ok {
		meta.commandName = sanitizeShortLabel(cn)
	}
	// Collect sensitive argument literals (paths, layer/group names) solely to scrub them
	// if Photoshop echoes them inside an error string; they are never logged themselves.
	for _, key := range []string{"path", "maskPath", "layerName", "name", "groupName"} {
		if s, ok := m[key].(string); ok {
			s = strings.TrimSpace(s)
			if len([]rune(s)) >= 4 {
				meta.sensitive = append(meta.sensitive, s)
			}
		}
	}
	return meta
}

func anyToInt(v any) int {
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case int32:
		return int(n)
	case float64:
		return int(n)
	case float32:
		return int(n)
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return int(i)
		}
	}
	return 0
}

func sanitizeShortLabel(raw string) string {
	s := strings.TrimSpace(strings.NewReplacer("\r", " ", "\n", " ", "\t", " ").Replace(raw))
	if runes := []rune(s); len(runes) > 120 {
		s = string(runes[:120])
	}
	return s
}

func scrubErrorText(msg string, sensitive []string) string {
	s := strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(msg))
	for _, lit := range sensitive {
		if lit != "" {
			s = strings.ReplaceAll(s, lit, "<redacted>")
		}
	}
	return s
}

func logScriptFailure(se *ScriptError, meta scriptCallMeta, psVersion string) {
	if se == nil {
		return
	}
	var parts []string
	if se.Call != "" {
		parts = append(parts, "call="+se.Call)
	}
	if se.Op != "" {
		parts = append(parts, "op="+se.Op)
	}
	if se.Step != "" {
		parts = append(parts, "step="+se.Step)
	}
	if se.Line > 0 {
		parts = append(parts, fmt.Sprintf("line=%d", se.Line))
	}
	if meta.documentID > 0 {
		parts = append(parts, fmt.Sprintf("documentId=%d", meta.documentID))
	}
	if meta.layerID > 0 {
		parts = append(parts, fmt.Sprintf("layerId=%d", meta.layerID))
	}
	if meta.commandName != "" {
		parts = append(parts, fmt.Sprintf("commandName=%q", meta.commandName))
	}
	if psVersion != "" {
		parts = append(parts, "psVersion="+psVersion)
	}
	if errMsg := scrubErrorText(se.Message, meta.sensitive); errMsg != "" {
		parts = append(parts, "err="+errMsg)
	}
	applog.Warn("psbridge", "%s", strings.Join(parts, " "))
}

type batchPlayFailedStep struct {
	Index   int     `json:"index"`
	Total   int     `json:"total"`
	Obj     string  `json:"obj"`
	Step    string  `json:"step"`
	Line    flexInt `json:"line"`
	Message string  `json:"message"`
}

func isBestEffortBatchPlayStep(obj string, desc map[string]any) bool {
	switch obj {
	case "get", "exportSelectionAsFileTypePressed", "fitOnScreen":
		return true
	case "set":
		// Best-effort deselect (channel.selection -> ordinal.none).
		if desc == nil {
			return false
		}
		if toMap, ok := desc["to"].(map[string]any); ok {
			if val, _ := toMap["_value"].(string); val == "none" {
				if targetHasProperty(desc["_target"], "selection") {
					return true
				}
			}
		}
	}
	return false
}

func targetHasProperty(rawTarget any, prop string) bool {
	switch t := rawTarget.(type) {
	case []any:
		for _, item := range t {
			if m, ok := item.(map[string]any); ok {
				if p, _ := m["_property"].(string); p == prop {
					return true
				}
			}
		}
	case map[string]any:
		if p, _ := t["_property"].(string); p == prop {
			return true
		}
	}
	return false
}

func extractBatchPlayDescriptorIDs(desc map[string]any) (docID, layerID int) {
	if desc == nil {
		return 0, 0
	}
	visit := func(m map[string]any) {
		ref, _ := m["_ref"].(string)
		id := anyToInt(m["_id"])
		if id <= 0 {
			return
		}
		switch ref {
		case "document":
			if docID == 0 {
				docID = id
			}
		case "layer":
			if layerID == 0 {
				layerID = id
			}
		}
	}
	for _, key := range []string{"_target", "null"} {
		switch t := desc[key].(type) {
		case []any:
			for _, item := range t {
				if m, ok := item.(map[string]any); ok {
					visit(m)
				}
			}
		case map[string]any:
			visit(t)
		}
	}
	return docID, layerID
}

func batchPlayDescriptorAt(args any, idx int) map[string]any {
	if idx < 0 {
		return nil
	}
	am, ok := args.(map[string]any)
	if !ok {
		return nil
	}
	raw, ok := am["descriptors"]
	if !ok || raw == nil {
		return nil
	}
	switch list := raw.(type) {
	case []any:
		if idx < len(list) {
			if m, ok := list[idx].(map[string]any); ok {
				return m
			}
		}
	case []map[string]any:
		if idx < len(list) {
			return list[idx]
		}
	}
	return nil
}

func (h *Host) logBatchPlayResultFailures(args any, rawOK json.RawMessage) {
	var bp struct {
		FailedSteps []batchPlayFailedStep `json:"failedSteps"`
		PSVersion   string                `json:"psVersion"`
	}
	if err := json.Unmarshal(rawOK, &bp); err != nil || len(bp.FailedSteps) == 0 {
		return
	}
	psVer := strings.TrimSpace(bp.PSVersion)
	if psVer != "" {
		h.setPSVersion(psVer)
	} else {
		psVer = h.getPSVersion()
	}
	baseMeta := extractScriptCallMeta("batchPlay", args)
	for _, fs := range bp.FailedSteps {
		desc := batchPlayDescriptorAt(args, fs.Index-1)
		if isBestEffortBatchPlayStep(fs.Obj, desc) {
			continue
		}
		meta := baseMeta
		docID, layerID := extractBatchPlayDescriptorIDs(desc)
		if docID > 0 {
			meta.documentID = docID
		}
		if layerID > 0 {
			meta.layerID = layerID
		}
		step := strings.TrimSpace(fs.Step)
		if step == "" && fs.Index > 0 {
			obj := fs.Obj
			if obj == "" {
				obj = "unknown"
			}
			if fs.Total > 0 {
				step = fmt.Sprintf("step_%d/%d:%s", fs.Index, fs.Total, obj)
			} else {
				step = fmt.Sprintf("step_%d:%s", fs.Index, obj)
			}
		}
		logScriptFailure(&ScriptError{
			Message: fs.Message,
			Call:    "batchPlay",
			Step:    step,
			Line:    int(fs.Line),
		}, meta, psVer)
	}
}

func (h *Host) cachePSVersionFromOK(name string, rawOK json.RawMessage) {
	if name != "state" && name != "fullState" {
		return
	}
	var sv struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(rawOK, &sv); err == nil && sv.Version != "" {
		h.setPSVersion(sv.Version)
	}
}

func (h *Host) requestWithLog(ctx context.Context, name string, args, out any, logFailures bool) ([]byte, error) {
	// JSON is valid ExtendScript once U+2028/2029 are escaped, which json.Marshal does.
	encoded, err := json.Marshal(args)
	if err != nil {
		return nil, err
	}
	reply, err := h.eval(ctx, fmt.Sprintf("henji.call(%q,%s)", name, encoded))
	if err != nil {
		return nil, err
	}
	var r struct {
		OK        json.RawMessage `json:"ok"`
		Error     string          `json:"error"`
		Line      flexInt         `json:"line"`
		Step      string          `json:"step"`
		PSVersion string          `json:"psVersion"`
	}
	if err := json.Unmarshal([]byte(reply.payload), &r); err != nil {
		return nil, fmt.Errorf("Photoshop 返回了无法解析的内容：%w", err)
	}
	if r.Error != "" {
		meta := extractScriptCallMeta(name, args)
		psVer := strings.TrimSpace(r.PSVersion)
		if psVer != "" {
			h.setPSVersion(psVer)
		} else {
			psVer = h.getPSVersion()
		}
		se := &ScriptError{
			Message: r.Error,
			Call:    name,
			Op:      meta.op,
			Step:    strings.TrimSpace(r.Step),
			Line:    int(r.Line),
		}
		if logFailures {
			logScriptFailure(se, meta, psVer)
		}
		return nil, se
	}
	h.cachePSVersionFromOK(name, r.OK)
	if logFailures && name == "batchPlay" {
		h.logBatchPlayResultFailures(args, r.OK)
	}
	return reply.pixels, json.Unmarshal(r.OK, out)
}
