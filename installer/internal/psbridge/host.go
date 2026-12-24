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
	"strings"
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
type Host struct{ *Client }

// NewHost loads the script library into Photoshop's script engine.
func NewHost(ctx context.Context, c *Client) (*Host, error) {
	if _, err := c.Eval(ctx, hostScript); err != nil {
		return nil, fmt.Errorf("加载脚本失败：%w", err)
	}
	return &Host{c}, nil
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
		OK    json.RawMessage `json:"ok"`
		Error string          `json:"error"`
	}
	if err := json.Unmarshal([]byte(reply.payload), &r); err != nil {
		return nil, fmt.Errorf("Photoshop 返回了无法解析的内容：%w", err)
	}
	if r.Error != "" {
		return nil, &ScriptError{Message: r.Error}
	}
	return reply.pixels, json.Unmarshal(r.OK, out)
}
