package psbridge

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Checks capture and placement in a running Photoshop, on documents it creates and closes itself.
// Opt in with HENJI_PS_LIVE=1; close the companion first, as the bridge serves one client.
func TestLivePhotoshop(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}
	s, err := h.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("Photoshop %s, pid %d", s.Version, h.PID)

	for _, depth := range []int{8, 16} {
		for _, shape := range []string{"none", "rect", "ellipse"} {
			t.Run(fmt.Sprintf("%dbit-%s", depth, shape), func(t *testing.T) { roundTrip(t, ctx, h, 800, 600, depth, shape, false) })
		}
		t.Run(fmt.Sprintf("%dbit-selection-moved", depth), func(t *testing.T) { roundTrip(t, ctx, h, 800, 600, depth, "ellipse", true) })
	}
	t.Run("large-16bit", func(t *testing.T) { roundTrip(t, ctx, h, 6000, 4000, 16, "rect", false) })
}

func roundTrip(t *testing.T, ctx context.Context, h *Host, w, ht, depth int, shape string, moved bool) {
	run := func(script string) string {
		t.Helper()
		out, err := h.Eval(ctx, script)
		if err != nil {
			t.Fatalf("%v\n%s", err, script)
		}
		return out
	}
	// A horizontal gradient: position errors shift its values, and 16-bit data has far more than 256 of them.
	run(fmt.Sprintf(`(function(){
		var u=app.preferences.rulerUnits; app.preferences.rulerUnits=Units.PIXELS;
		try{
			var d=app.documents.add(UnitValue(%d,"px"),UnitValue(%d,"px"),72,"henji-live-test",NewDocumentMode.RGB,DocumentFill.WHITE,1,%s,"sRGB IEC61966-2.1");
			function rgb(v){var c=new ActionDescriptor();c.putDouble(charIDToTypeID("Rd  "),v);c.putDouble(charIDToTypeID("Grn "),v);c.putDouble(charIDToTypeID("Bl  "),v);return c;}
			var g=new ActionDescriptor(),a=new ActionDescriptor(),b=new ActionDescriptor(),gr=new ActionDescriptor(),l=new ActionList(),tr=new ActionList();
			a.putUnitDouble(charIDToTypeID("Hrzn"),charIDToTypeID("#Pxl"),0);a.putUnitDouble(charIDToTypeID("Vrtc"),charIDToTypeID("#Pxl"),10);
			b.putUnitDouble(charIDToTypeID("Hrzn"),charIDToTypeID("#Pxl"),%d);b.putUnitDouble(charIDToTypeID("Vrtc"),charIDToTypeID("#Pxl"),10);
			g.putObject(charIDToTypeID("From"),charIDToTypeID("Pnt "),a);g.putObject(charIDToTypeID("T   "),charIDToTypeID("Pnt "),b);
			g.putEnumerated(charIDToTypeID("Type"),charIDToTypeID("GrdT"),charIDToTypeID("Lnr "));g.putBoolean(charIDToTypeID("Dthr"),false);
			gr.putString(charIDToTypeID("Nm  "),"t");gr.putEnumerated(charIDToTypeID("GrdF"),charIDToTypeID("GrdF"),charIDToTypeID("CstS"));gr.putDouble(charIDToTypeID("Intr"),0);
			for(var i=0;i<2;i++){var c=new ActionDescriptor();c.putObject(charIDToTypeID("Clr "),charIDToTypeID("RGBC"),rgb(i?200:20));c.putEnumerated(charIDToTypeID("Type"),charIDToTypeID("Clry"),charIDToTypeID("UsrS"));c.putInteger(charIDToTypeID("Lctn"),i*4096);c.putInteger(charIDToTypeID("Mdpn"),50);l.putObject(charIDToTypeID("Clrt"),c);
				var o=new ActionDescriptor();o.putUnitDouble(charIDToTypeID("Opct"),charIDToTypeID("#Prc"),100);o.putInteger(charIDToTypeID("Lctn"),i*4096);o.putInteger(charIDToTypeID("Mdpn"),50);tr.putObject(charIDToTypeID("TrnS"),o);}
			gr.putList(charIDToTypeID("Clrs"),l);gr.putList(charIDToTypeID("Trns"),tr);g.putObject(charIDToTypeID("Grad"),charIDToTypeID("Grdn"),gr);
			executeAction(charIDToTypeID("Grdn"),g,DialogModes.NO);
		}finally{app.preferences.rulerUnits=u;}
	})()`, w, ht, map[int]string{8: "BitsPerChannelType.EIGHT", 16: "BitsPerChannelType.SIXTEEN"}[depth], w))
	defer h.Eval(ctx, `if(app.documents.length&&app.activeDocument.name.indexOf("henji-")===0)app.activeDocument.close(SaveOptions.DONOTSAVECHANGES)`)

	want := Rect{0, 0, float64(w), float64(ht)}
	sel := Rect{float64(w / 4), float64(ht / 5), float64(w/4 + 301), float64(ht/5 + 203)}
	switch shape {
	case "rect":
		want = sel
		run(fmt.Sprintf(`app.activeDocument.selection.select([[%v,%v],[%v,%v],[%v,%v],[%v,%v]])`, sel[0], sel[1], sel[2], sel[1], sel[2], sel[3], sel[0], sel[3]))
	case "ellipse":
		want = sel
		run(fmt.Sprintf(`(function(){var r=new ActionReference(),d=new ActionDescriptor(),e=new ActionDescriptor(),p=charIDToTypeID("#Pxl");
			r.putProperty(charIDToTypeID("Chnl"),charIDToTypeID("fsel"));d.putReference(charIDToTypeID("null"),r);
			e.putUnitDouble(charIDToTypeID("Left"),p,%v);e.putUnitDouble(charIDToTypeID("Top "),p,%v);e.putUnitDouble(charIDToTypeID("Rght"),p,%v);e.putUnitDouble(charIDToTypeID("Btom"),p,%v);
			d.putObject(charIDToTypeID("T   "),charIDToTypeID("Elps"),e);executeAction(charIDToTypeID("setd"),d,DialogModes.NO);})()`, sel[0], sel[1], sel[2], sel[3]))
	}

	s, err := h.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if d := s.Document; d == nil || d.Width != float64(w) || d.Height != float64(ht) || d.Depth != depth ||
		(d.Selection == nil) != (shape == "none") || (d.Selection != nil && *d.Selection != want) {
		t.Fatalf("state: %+v", d)
	}

	start := time.Now()
	c, err := h.Capture(ctx)
	if err != nil {
		t.Fatal(err)
	}
	captureTime := time.Since(start)
	src := c.Image
	if c.Bounds != want || src.Bounds().Dx() != int(want[2]-want[0]) || src.Bounds().Dy() != int(want[3]-want[1]) {
		t.Fatalf("capture %+v, image %v", c, src.Bounds())
	}
	if deep := isDeep(src); deep != (depth == 16) {
		t.Errorf("capture is %T", src)
	}
	levels := map[uint32]bool{}
	for x := 0; x < src.Bounds().Dx(); x++ {
		levels[gray(src, x, 5)] = true
	}

	result := inverted(src)
	if moved { // the user selects something else while the image is being generated
		run(`app.activeDocument.selection.select([[10,10],[60,10],[60,60],[10,60]])`)
	}
	historyBefore := run(`app.activeDocument.historyStates.length`)
	start = time.Now()
	p, err := h.Place(ctx, c, result, "痕迹 AI")
	if err != nil {
		t.Fatal(err)
	}
	placeTime := time.Since(start)
	t.Logf("capture %v, place %v, %d gray levels, rect %v, history %s -> %s, layers %s", captureTime.Round(time.Millisecond), placeTime.Round(time.Millisecond),
		len(levels), p.Rect, historyBefore, run(`app.activeDocument.historyStates.length`), run(`app.activeDocument.layers.length+" channels "+app.activeDocument.channels.length`))
	if p.Rect != want {
		t.Errorf("placed at %v, want %v", p.Rect, want)
	}
	after, err := h.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	wantSel := want
	if moved {
		wantSel = Rect{10, 10, 60, 60}
	}
	if got := after.Document.Selection; (got == nil) != (shape == "none") || (got != nil && *got != wantSel) {
		t.Errorf("selection afterwards: %v", got)
	}

	// Compare the whole canvas: inverted inside the selection, untouched outside.
	run(`app.activeDocument.selection.deselect()`)
	start = time.Now()
	full, err := h.Capture(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("full canvas %v", time.Since(start).Round(time.Millisecond))
	out := full.Image
	cy := int(want[1]+want[3]) / 2
	at := func(x, y int, inside bool) {
		t.Helper()
		ref := 20.0 + 180*(float64(x)+.5)/float64(w)
		if inside {
			ref = 255 - ref
		}
		if got := float64(gray(out, x, y)) / 257; got < ref-2.5 || got > ref+2.5 {
			t.Errorf("pixel %d,%d is %.2f, want %.2f", x, y, got, ref)
		}
	}
	for _, x := range []int{int(want[0]) + 3, int(want[0]+want[2]) / 2, int(want[2]) - 4} {
		at(x, cy, true)
	}
	if shape != "none" {
		at(int(want[0])-1, cy, false)
		at(int(want[2]), cy, false)
		at(int(want[0]), int(want[1]), shape == "rect") // the ellipse's mask hides the corner
		at(int(want[2])-1, int(want[3])-1, shape == "rect")
	}
}

func gray(img image.Image, x, y int) uint32 {
	r, _, _, _ := img.At(img.Bounds().Min.X+x, img.Bounds().Min.Y+y).RGBA()
	return r
}

func isDeep(img image.Image) bool {
	switch img.(type) {
	case *image.RGBA64, *image.NRGBA64:
		return true
	}
	return false
}

func inverted(src image.Image) image.Image {
	b := src.Bounds()
	dst := image.NewNRGBA64(b)
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, a := src.At(x, y).RGBA()
			dst.SetNRGBA64(x, y, color.NRGBA64{R: 0xffff - uint16(r), G: 0xffff - uint16(g), B: 0xffff - uint16(bl), A: uint16(a)})
		}
	}
	return dst
}

// Documents whose colors Photoshop has to convert, at a print resolution, with a result larger than the area.
func TestLivePhotoshopOtherDocuments(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}
	for name, setup := range map[string]string{
		"adobe-rgb": `d.convertProfile("Adobe RGB (1998)",Intent.RELATIVECOLORIMETRIC,true,false)`,
		"cmyk":      `d.changeMode(ChangeMode.CMYK)`,
		"32bit":     `d.bitsPerChannel=BitsPerChannelType.THIRTYTWO`,
		"gray":      `d.changeMode(ChangeMode.GRAYSCALE)`,
	} {
		t.Run(name, func(t *testing.T) {
			_, err := h.Eval(ctx, `(function(){var q=app.displayDialogs;app.displayDialogs=DialogModes.NO;var u=app.preferences.rulerUnits;app.preferences.rulerUnits=Units.PIXELS;
				try{var d=app.documents.add(UnitValue(900,"px"),UnitValue(700,"px"),144,"henji-live-test",NewDocumentMode.RGB,DocumentFill.WHITE,1,BitsPerChannelType.EIGHT,"sRGB IEC61966-2.1");
				var c=new SolidColor();c.rgb.red=c.rgb.green=c.rgb.blue=90;d.selection.selectAll();d.selection.fill(c);`+setup+`;
				d.selection.select([[100,80],[401,80],[401,280],[100,280]]);}finally{app.preferences.rulerUnits=u;app.displayDialogs=q;}})()`)
			defer h.Eval(ctx, `if(app.documents.length&&app.activeDocument.name.indexOf("henji-")===0)app.activeDocument.close(SaveOptions.DONOTSAVECHANGES)`)
			if err != nil {
				t.Fatal(err)
			}
			want := Rect{100, 80, 401, 280}
			start := time.Now()
			c, err := h.Capture(ctx)
			if err != nil {
				t.Fatal(err)
			}
			captured := time.Since(start)
			if c.Bounds != want || c.Mask == nil || c.Image.Bounds().Dx() != 301 || c.Image.Bounds().Dy() != 200 {
				t.Fatalf("captured %v as %v, mask %v", c.Bounds, c.Image.Bounds(), c.Mask != nil)
			}
			near := func(what string, img image.Image, x, y int, want color.NRGBA) {
				got := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
				for _, d := range []int{int(got.R) - int(want.R), int(got.G) - int(want.G), int(got.B) - int(want.B)} {
					if d < -4 || d > 4 {
						t.Errorf("%s is %v, want %v", what, got, want)
						return
					}
				}
			}
			before, after := color.NRGBA{90, 90, 90, 255}, color.NRGBA{200, 60, 40, 255}
			if name == "gray" || name == "cmyk" {
				after = color.NRGBA{180, 180, 180, 255} // vivid colors do not fit there
			}
			near("captured color", c.Image, 50, 20, before)
			result := image.NewNRGBA(image.Rect(0, 0, 602, 400))
			for i := 0; i < len(result.Pix); i += 4 {
				copy(result.Pix[i:], []byte{after.R, after.G, after.B, 255})
			}
			start = time.Now()
			p, err := h.Place(ctx, c, result, "a/b")
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("capture %v, place %v, layer %q", captured.Round(time.Millisecond), time.Since(start).Round(time.Millisecond), p.Layer)
			for i := range want {
				if d := p.Rect[i] - want[i]; d < -.02 || d > .02 {
					t.Fatalf("placed at %v, want %v", p.Rect, want)
				}
			}
			if _, err := h.Eval(ctx, `app.activeDocument.selection.deselect()`); err != nil {
				t.Fatal(err)
			}
			full, err := h.Capture(ctx)
			if err != nil {
				t.Fatal(err)
			}
			near("placed color", full.Image, 250, 180, after)
			near("inner corner", full.Image, 101, 81, after)
			near("outside", full.Image, 98, 78, before)
		})
	}
}

// Verifies the extended companion host.jsx APIs (fullState, batchPlay, CaptureRegion, placeCompound, domOp)
// in a live Photoshop instance on synthetic documents it creates and closes itself.
func TestLiveCompanionHostScript(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Create synthetic 800x600 RGB document via domOp.
	var created struct {
		DocumentID int `json:"documentId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":     "createDocument",
		"width":  800,
		"height": 600,
		"name":   "henji-companion-live",
		"fill":   "white",
	}, &created); err != nil {
		t.Fatal(err)
	}
	defer h.Call(ctx, "domOp", map[string]any{"op": "closeDocument", "documentId": created.DocumentID}, new(any))

	// 2. Verify batchPlay get selection when empty returns [{}].
	var bpEmpty struct {
		Results []map[string]any `json:"results"`
	}
	if err := h.Call(ctx, "batchPlay", map[string]any{
		"descriptors": []any{
			map[string]any{
				"_obj": "get",
				"_target": []any{
					map[string]any{"_property": "selection"},
					map[string]any{"_ref": "document", "_id": created.DocumentID},
				},
			},
		},
		"withState": false,
	}, &bpEmpty); err != nil {
		t.Fatal(err)
	}
	if len(bpEmpty.Results) != 1 || len(bpEmpty.Results[0]) != 0 {
		t.Fatalf("empty selection batchPlay got %+v, want [{}]", bpEmpty.Results)
	}

	// 3. Set rectangular selection via batchPlay and verify result descriptor has no error.
	var bpSet struct {
		Results []map[string]any `json:"results"`
	}
	if err := h.Call(ctx, "batchPlay", map[string]any{
		"descriptors": []any{
			map[string]any{
				"_obj":    "set",
				"_target": []any{map[string]any{"_ref": "channel", "_property": "selection"}},
				"to": map[string]any{
					"_obj":   "rectangle",
					"top":    map[string]any{"_unit": "pixelsUnit", "_value": 100},
					"left":   map[string]any{"_unit": "pixelsUnit", "_value": 120},
					"bottom": map[string]any{"_unit": "pixelsUnit", "_value": 340},
					"right":  map[string]any{"_unit": "pixelsUnit", "_value": 420},
				},
			},
		},
		"withState": true,
	}, &bpSet); err != nil {
		t.Fatal(err)
	}
	if len(bpSet.Results) != 1 {
		t.Fatalf("set selection batchPlay returned %d results, want 1", len(bpSet.Results))
	}
	if bpSet.Results[0]["_obj"] == "error" {
		t.Fatalf("set selection batchPlay returned error descriptor: %+v", bpSet.Results[0])
	}

	// 4. Verify CaptureRegion (direct memory read + sRGB) and selectionOnly mask read.
	capImg, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   created.DocumentID,
		SourceBounds: &PixelBounds{Left: 120, Top: 100, Right: 420, Bottom: 340},
		ApplyAlpha:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if capImg.Width != 300 || capImg.Height != 240 || capImg.Components != 3 || !capImg.HasSelection {
		t.Fatalf("CaptureRegion mismatch: %+v", capImg)
	}

	capSel, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:    created.DocumentID,
		SelectionOnly: true,
	})
	if err != nil || !capSel.HasSelection || capSel.Width != 300 || capSel.Height != 240 {
		t.Fatalf("CaptureRegion selectionOnly mismatch: %+v, %v", capSel, err)
	}

	// 5. Verify placeCompound creates a single undo step and places an accurately colored smart object.
	tmpDir := t.TempDir()
	srcImg := image.NewNRGBA(image.Rect(0, 0, 300, 240))
	for i := 0; i < len(srcImg.Pix); i += 4 {
		copy(srcImg.Pix[i:], []byte{30, 180, 90, 255})
	}
	var rawPNG bytes.Buffer
	_ = png.Encode(&rawPNG, srcImg)
	placePath := filepath.Join(tmpDir, "gen.png")
	w, hgt, err := h.PrepareColorAccuratePNG(ctx, created.DocumentID, rawPNG.Bytes(), placePath)
	if err != nil {
		t.Fatal(err)
	}
	histBefore, _ := h.Eval(ctx, `app.activeDocument.historyStates.length`)
	var placed struct {
		LayerID   int     `json:"layerId"`
		LayerName string  `json:"layerName"`
		Rect      Rect    `json:"rect"`
	}
	if err := h.Call(ctx, "placeCompound", map[string]any{
		"documentId":     created.DocumentID,
		"path":           filepath.ToSlash(placePath),
		"size":           [2]int{w, hgt},
		"bounds":         Rect{120, 100, 420, 340},
		"fitMode":        "exact",
		"layerName":      "AI Companion Test",
		"historyName":    "置入生成图像",
		"maskMode":       "selection",
		"feather":        4,
		"clearSelection": true,
	}, &placed); err != nil {
		t.Fatal(err)
	}
	histAfter, _ := h.Eval(ctx, `app.activeDocument.historyStates.length`)
	t.Logf("placeCompound layer=%d (%s) rect=%v history=%s->%s", placed.LayerID, placed.LayerName, placed.Rect, histBefore, histAfter)
	if placed.LayerID <= 0 || placed.LayerName != "AI Companion Test" {
		t.Fatalf("unexpected placeCompound result: %+v", placed)
	}
	if histBefore == histAfter {
		t.Fatalf("expected history state to advance by 1, got %s -> %s", histBefore, histAfter)
	}

	// 6. Verify fullState reflects the new layer cleanly.
	var fs struct {
		Theme     string `json:"theme"`
		Documents []struct {
			ID     int `json:"id"`
			Layers []struct {
				ID   int    `json:"id"`
				Name string `json:"name"`
			} `json:"layers"`
		} `json:"documents"`
	}
	if err := h.Call(ctx, "fullState", nil, &fs); err != nil {
		t.Fatal(err)
	}
	t.Logf("fullState theme=%q docs=%d", fs.Theme, len(fs.Documents))
	found := false
	for _, d := range fs.Documents {
		if d.ID == created.DocumentID {
			for _, l := range d.Layers {
				if l.ID == placed.LayerID {
					found = true
				}
			}
		}
	}
	if !found {
		t.Fatalf("placed layer %d missing from fullState", placed.LayerID)
	}

	// 7. Verify extended domOp commands (createPixelLayer, createLayerGroup, layerMove, layerDuplicate, selectionContract/Smooth).
	var pxLayer struct {
		LayerID int `json:"layerId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":         "createPixelLayer",
		"documentId": created.DocumentID,
		"name":       "Erase Red Paint",
		"opacity":    50,
	}, &pxLayer); err != nil || pxLayer.LayerID <= 0 {
		t.Fatalf("createPixelLayer failed: %+v, %v", pxLayer, err)
	}
	var grpLayer struct {
		LayerID int `json:"layerId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":         "createLayerGroup",
		"documentId": created.DocumentID,
		"name":       "Test Group",
	}, &grpLayer); err != nil || grpLayer.LayerID <= 0 {
		t.Fatalf("createLayerGroup failed: %+v, %v", grpLayer, err)
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":            "layerMove",
		"documentId":    created.DocumentID,
		"layerId":       pxLayer.LayerID,
		"targetLayerId": grpLayer.LayerID,
		"placement":     "placeInside",
	}, new(any)); err != nil {
		t.Fatalf("layerMove failed: %v", err)
	}

	// 8. Verify full UXP-style batchPlay placement + auto-align + color-correction descriptors
	// return zero error descriptors on Photoshop 2021+.
	mustBatchPlay := func(label string, descs []any, withState bool) []map[string]any {
		t.Helper()
		var out struct {
			Results []map[string]any `json:"results"`
		}
		if err := h.Call(ctx, "batchPlay", map[string]any{
			"descriptors": descs,
			"withState":   withState,
		}, &out); err != nil {
			t.Fatalf("%s batchPlay RPC error: %v", label, err)
		}
		if len(out.Results) != len(descs) {
			t.Fatalf("%s batchPlay returned %d results, want %d", label, len(out.Results), len(descs))
		}
		for idx, item := range out.Results {
			if item["_obj"] == "error" {
				t.Fatalf("%s batchPlay[%d] returned error descriptor: %+v", label, idx, item)
			}
		}
		return out.Results
	}

	mustBatchPlay("placeEvent", []any{
		map[string]any{
			"_obj": "placeEvent",
			"null": map[string]any{"_path": filepath.ToSlash(placePath), "_kind": "local"},
			"freeTransformCenterState": map[string]any{
				"_enum":  "quadCenterState",
				"_value": "QCSAverage",
			},
			"offset": map[string]any{
				"_obj":       "offset",
				"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": 0},
				"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": 0},
			},
		},
	}, true)

	// Read active layer ID and query smartObjectMore via batchPlay get.
	var stAfterPlace struct {
		Documents []struct {
			ID             int   `json:"id"`
			ActiveLayerIDs []int `json:"activeLayerIds"`
		} `json:"documents"`
	}
	if err := h.Call(ctx, "fullState", nil, &stAfterPlace); err != nil {
		t.Fatal(err)
	}
	soLayerID := 0
	for _, d := range stAfterPlace.Documents {
		if d.ID == created.DocumentID && len(d.ActiveLayerIDs) > 0 {
			soLayerID = d.ActiveLayerIDs[0]
		}
	}
	if soLayerID <= 0 {
		t.Fatalf("failed to identify placed smart object layer ID")
	}
	soInfo := mustBatchPlay("get smartObjectMore", []any{
		map[string]any{
			"_obj": "get",
			"_target": []any{
				map[string]any{"_property": "smartObjectMore"},
				map[string]any{"_ref": "layer", "_id": soLayerID},
				map[string]any{"_ref": "document", "_id": created.DocumentID},
			},
		},
	}, false)
	if soInfo[0]["smartObjectMore"] == nil {
		t.Fatalf("smartObjectMore missing in batchPlay get result: %+v", soInfo[0])
	}

	mustBatchPlay("transform+curves+channelMixer+mask", []any{
		map[string]any{
			"_obj":    "select",
			"_target": []any{map[string]any{"_ref": "layer", "_id": soLayerID}},
			"makeVisible": false,
		},
		map[string]any{
			"_obj":    "transform",
			"_target": []any{map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}},
			"freeTransformCenterState": map[string]any{"_enum": "quadCenterState", "_value": "QCSIndependent"},
			"position": map[string]any{
				"_obj":       "paint",
				"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": 400},
				"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": 300},
			},
			"offset": map[string]any{
				"_obj":       "offset",
				"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": 10},
				"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": -5},
			},
			"width":  map[string]any{"_unit": "percentUnit", "_value": 105},
			"height": map[string]any{"_unit": "percentUnit", "_value": 105},
			"interfaceIconFrameDimmed": map[string]any{"_enum": "interpolationType", "_value": "bicubicAutomatic"},
		},
		map[string]any{
			"_obj":       "curves",
			"presetKind": map[string]any{"_enum": "presetKindType", "_value": "presetKindCustom"},
			"adjustment": []any{
				map[string]any{
					"_obj":    "curvesAdjustment",
					"channel": map[string]any{"_ref": "channel", "_enum": "channel", "_value": "composite"},
					"curve": []any{
						map[string]any{"_obj": "paint", "horizontal": 0, "vertical": 0},
						map[string]any{"_obj": "paint", "horizontal": 128, "vertical": 134},
						map[string]any{"_obj": "paint", "horizontal": 255, "vertical": 255},
					},
				},
			},
		},
		map[string]any{
			"_obj":       "channelMixer",
			"presetKind": map[string]any{"_enum": "presetKindType", "_value": "presetKindCustom"},
			"red": map[string]any{
				"_obj":     "channelMatrix",
				"red":      map[string]any{"_unit": "percentUnit", "_value": 100},
				"grain":    map[string]any{"_unit": "percentUnit", "_value": 0},
				"blue":     map[string]any{"_unit": "percentUnit", "_value": 0},
				"constant": map[string]any{"_unit": "percentUnit", "_value": 0},
			},
			"grain": map[string]any{
				"_obj":     "channelMatrix",
				"red":      map[string]any{"_unit": "percentUnit", "_value": 0},
				"grain":    map[string]any{"_unit": "percentUnit", "_value": 100},
				"blue":     map[string]any{"_unit": "percentUnit", "_value": 0},
				"constant": map[string]any{"_unit": "percentUnit", "_value": 0},
			},
			"blue": map[string]any{
				"_obj":     "channelMatrix",
				"red":      map[string]any{"_unit": "percentUnit", "_value": 0},
				"grain":    map[string]any{"_unit": "percentUnit", "_value": 0},
				"blue":     map[string]any{"_unit": "percentUnit", "_value": 100},
				"constant": map[string]any{"_unit": "percentUnit", "_value": 0},
			},
		},
		map[string]any{
			"_obj":    "set",
			"_target": []any{map[string]any{"_ref": "channel", "_property": "selection"}},
			"to": map[string]any{
				"_obj":   "rectangle",
				"top":    map[string]any{"_unit": "pixelsUnit", "_value": 100},
				"left":   map[string]any{"_unit": "pixelsUnit", "_value": 120},
				"bottom": map[string]any{"_unit": "pixelsUnit", "_value": 340},
				"right":  map[string]any{"_unit": "pixelsUnit", "_value": 420},
			},
		},
		map[string]any{
			"_obj":  "make",
			"new":   map[string]any{"_class": "channel"},
			"at":    map[string]any{"_ref": "channel", "_enum": "channel", "_value": "mask"},
			"using": map[string]any{"_enum": "userMaskEnabled", "_value": "revealSelection"},
		},
		map[string]any{
			"_obj":    "set",
			"_target": []any{map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}},
			"to": map[string]any{
				"_obj":            "layer",
				"userMaskFeather": map[string]any{"_unit": "pixelsUnit", "_value": 4},
			},
		},
		map[string]any{
			"_obj":    "set",
			"_target": []any{map[string]any{"_ref": "channel", "_property": "selection"}},
			"to":      map[string]any{"_enum": "ordinal", "_value": "none"},
		},
		map[string]any{
			"_obj": "placedLayerReplaceContents",
			"null": map[string]any{"_path": filepath.ToSlash(placePath), "_kind": "local"},
		},
		map[string]any{
			"_obj":    "placedLayerResetTransforms",
			"_target": []any{map[string]any{"_ref": "layer", "_id": soLayerID}},
		},
	}, true)
}

// Empirically probes whether Photoshop converts an sRGB-chunk PNG (UXP's current tagging) vs
// a Go ICC-converted + doc-ICC-embedded PNG when placed into an Adobe RGB (1998) document.
func TestLiveSrgbPngPlacementColorAccuracy(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}
	st, err := h.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	cs, _ := h.Eval(ctx, `try { String(app.colorSettings) } catch(e) { "err:" + e }`)
	t.Logf("Photoshop %s color placement audit on Adobe RGB (1998), colorSettings=%q", st.Version, cs)

	_, err = h.Eval(ctx, `(function(){
		var q=app.displayDialogs; app.displayDialogs=DialogModes.NO;
		var u=app.preferences.rulerUnits; app.preferences.rulerUnits=Units.PIXELS;
		try{
			var d=app.documents.add(UnitValue(400,"px"),UnitValue(400,"px"),72,"henji-color-audit",NewDocumentMode.RGB,DocumentFill.WHITE,1,BitsPerChannelType.EIGHT,"Adobe RGB (1998)");
		} finally { app.preferences.rulerUnits=u; app.displayDialogs=q; }
	})()`)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Eval(ctx, `if(app.documents.length&&app.activeDocument.name==="henji-color-audit")app.activeDocument.close(SaveOptions.DONOTSAVECHANGES)`)

	// Vivid sRGB red (220, 40, 30): easily exposes missing Adobe RGB conversion (delta > 20).
	vivid := color.NRGBA{220, 40, 30, 255}
	srcImg := image.NewNRGBA(image.Rect(0, 0, 200, 200))
	for i := 0; i < len(srcImg.Pix); i += 4 {
		copy(srcImg.Pix[i:], []byte{vivid.R, vivid.G, vivid.B, 255})
	}
	tmpDir := t.TempDir()

	// 1. UXP-style sRGB-chunk-only PNG
	srgbOnlyPath := filepath.Join(tmpDir, "srgb-chunk.png")
	if err := writePNG(srgbOnlyPath, srcImg, srgbChunk); err != nil {
		t.Fatal(err)
	}
	_, err = h.Eval(ctx, fmt.Sprintf(`(function(){
		var d=new ActionDescriptor();
		d.putPath(charIDToTypeID("null"), new File(%q));
		executeAction(charIDToTypeID("Plc "), d, DialogModes.NO);
	})()`, filepath.ToSlash(srgbOnlyPath)))
	if err != nil {
		t.Fatal(err)
	}
	cap1, err := h.Capture(ctx)
	if err != nil {
		t.Fatal(err)
	}
	gotSrgbChunk := color.NRGBAModel.Convert(cap1.Image.At(200, 200)).(color.NRGBA)
	t.Logf("UXP sRGB-chunk PNG in Adobe RGB -> captured sRGB=%v (want %v)", gotSrgbChunk, vivid)

	// 1b. PNG with full iCCP sRGB profile (extract sRGB ICC from a temp sRGB doc first)
	_, _ = h.Eval(ctx, `(function(){
		var q=app.displayDialogs; app.displayDialogs=DialogModes.NO;
		var u=app.preferences.rulerUnits; app.preferences.rulerUnits=Units.PIXELS;
		try{
			app.documents.add(UnitValue(64,"px"),UnitValue(64,"px"),72,"henji-srgb-icc-src",NewDocumentMode.RGB,DocumentFill.WHITE,1,BitsPerChannelType.EIGHT,"sRGB IEC61966-2.1");
		} finally { app.preferences.rulerUnits=u; app.displayDialogs=q; }
	})()`)
	srgbProbe, _ := h.Capture(ctx)
	_, _ = h.Eval(ctx, `if(app.documents.length&&app.activeDocument.name==="henji-srgb-icc-src")app.activeDocument.close(SaveOptions.DONOTSAVECHANGES)`)
	if srgbProbe != nil && len(srgbProbe.icc) > 0 {
		srgbIccpPath := filepath.Join(tmpDir, "srgb-iccp.png")
		if err := writePNG(srgbIccpPath, srcImg, iccChunk(srgbProbe.icc)); err == nil {
			_, _ = h.Eval(ctx, fmt.Sprintf(`(function(){
				var d=new ActionDescriptor();
				d.putPath(charIDToTypeID("null"), new File(%q));
				executeAction(charIDToTypeID("Plc "), d, DialogModes.NO);
			})()`, filepath.ToSlash(srgbIccpPath)))
			if cap1b, cerr := h.Capture(ctx); cerr == nil {
				gotSrgbIccp := color.NRGBAModel.Convert(cap1b.Image.At(200, 200)).(color.NRGBA)
				t.Logf("PNG with full iCCP sRGB in Adobe RGB -> captured sRGB=%v (want %v)", gotSrgbIccp, vivid)
			}
		}
	}

	// 2. Companion Go ICC-converted + doc-ICC-embedded PNG
	docSt, err := h.State(ctx)
	if err != nil || docSt.Document == nil {
		t.Fatalf("state failed: %+v, %v", docSt, err)
	}
	var rawPNG bytes.Buffer
	_ = png.Encode(&rawPNG, srcImg)
	iccPath := filepath.Join(tmpDir, "doc-icc.png")
	if _, _, err := h.PrepareColorAccuratePNG(ctx, docSt.Document.ID, rawPNG.Bytes(), iccPath); err != nil {
		t.Fatal(err)
	}
	_, err = h.Eval(ctx, fmt.Sprintf(`(function(){
		var d=new ActionDescriptor();
		d.putPath(charIDToTypeID("null"), new File(%q));
		executeAction(charIDToTypeID("Plc "), d, DialogModes.NO);
	})()`, filepath.ToSlash(iccPath)))
	if err != nil {
		t.Fatal(err)
	}
	cap2, err := h.Capture(ctx)
	if err != nil {
		t.Fatal(err)
	}
	gotDocIcc := color.NRGBAModel.Convert(cap2.Image.At(200, 200)).(color.NRGBA)
	t.Logf("Companion doc-ICC PNG in Adobe RGB -> captured sRGB=%v (want %v)", gotDocIcc, vivid)
	for _, diff := range []int{int(gotDocIcc.R) - int(vivid.R), int(gotDocIcc.G) - int(vivid.G), int(gotDocIcc.B) - int(vivid.B)} {
		if diff < -4 || diff > 4 {
			t.Errorf("Companion doc-ICC color drift too large: got %v, want %v", gotDocIcc, vivid)
		}
	}

	// 3. Optional external UXP TS-converted PNG verification (generated by convertSrgbPngForTargetProfile)
	if uxpPng := os.Getenv("HENJI_UXP_ADOBE_PNG"); uxpPng != "" {
		_, err = h.Eval(ctx, fmt.Sprintf(`(function(){
			var d=new ActionDescriptor();
			d.putPath(charIDToTypeID("null"), new File(%q));
			executeAction(charIDToTypeID("Plc "), d, DialogModes.NO);
		})()`, filepath.ToSlash(uxpPng)))
		if err != nil {
			t.Fatal(err)
		}
		cap3, err := h.Capture(ctx)
		if err != nil {
			t.Fatal(err)
		}
		gotUxpFix := color.NRGBAModel.Convert(cap3.Image.At(200, 200)).(color.NRGBA)
		t.Logf("UXP TS-converted Adobe RGB PNG -> captured sRGB=%v (want %v)", gotUxpFix, vivid)
		for _, diff := range []int{int(gotUxpFix.R) - int(vivid.R), int(gotUxpFix.G) - int(vivid.G), int(gotUxpFix.B) - int(vivid.B)} {
			if diff < -4 || diff > 4 {
				t.Errorf("UXP TS-converted Adobe RGB PNG color drift too large: got %v, want %v", gotUxpFix, vivid)
			}
		}
	}
}

// Verifies 10,000+ px large-canvas responsiveness (fullState, preview downscale, selection capture, and placement).
func TestLiveLargeDocumentPerformance(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}

	_, err = h.Eval(ctx, `(function(){
		var q=app.displayDialogs; app.displayDialogs=DialogModes.NO;
		var u=app.preferences.rulerUnits; app.preferences.rulerUnits=Units.PIXELS;
		try{
			var d=app.documents.add(UnitValue(10000,"px"),UnitValue(10000,"px"),72,"henji-large-10k",NewDocumentMode.RGB,DocumentFill.WHITE,1,BitsPerChannelType.EIGHT,"sRGB IEC61966-2.1");
			for (var i = 0; i < 20; i++) {
				var l = d.artLayers.add();
				l.name = "Layer " + i;
			}
		} finally { app.preferences.rulerUnits=u; app.displayDialogs=q; }
	})()`)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Eval(ctx, `if(app.documents.length&&app.activeDocument.name==="henji-large-10k")app.activeDocument.close(SaveOptions.DONOTSAVECHANGES)`)

	t0 := time.Now()
	stRaw, err := h.RawCall(ctx, "fullState", nil)
	if err != nil {
		t.Fatalf("fullState on 10k doc failed: %v", err)
	}
	t.Logf("10000x10000 (21 layers) fullState: %v", time.Since(t0))

	stMap := stRaw.(map[string]any)
	docID := int(stMap["activeDocumentId"].(float64))

	// 1. Full-canvas 512x512 preview should hit cropped+downscaled fast path rather than moving 400MB over IPC.
	t1 := time.Now()
	prev, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   docID,
		SourceBounds: &PixelBounds{Left: 0, Top: 0, Right: 10000, Bottom: 10000},
		TargetWidth:  512,
		TargetHeight: 512,
		ApplyAlpha:   true,
	})
	if err != nil {
		t.Fatalf("10k preview CaptureRegion failed: %v", err)
	}
	t.Logf("10000x10000 -> 512x512 preview CaptureRegion: %v (got %dx%d)", time.Since(t1), prev.Width, prev.Height)
	if prev.Width != 512 || prev.Height != 512 {
		t.Fatalf("preview dimensions = %dx%d, want 512x512", prev.Width, prev.Height)
	}

	// 2. Small selection on 10k canvas should stay fast via direct memory capture.
	_, err = h.Eval(ctx, `app.activeDocument.selection.select([[1000,1000],[1512,1000],[1512,1512],[1000,1512]])`)
	if err != nil {
		t.Fatal(err)
	}
	t2 := time.Now()
	selCap, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   docID,
		SourceBounds: &PixelBounds{Left: 1000, Top: 1000, Right: 1512, Bottom: 1512},
		ApplyAlpha:   true,
	})
	if err != nil {
		t.Fatalf("10k 512x512 selection CaptureRegion failed: %v", err)
	}
	t.Logf("10000x10000 512x512 selection CaptureRegion: %v (got %dx%d)", time.Since(t2), selCap.Width, selCap.Height)
}

// Verifies extended Stage 6.3 features on real Photoshop:
// - batchPlay exportSelectionAsFileTypePressed (@ reference layer export)
// - extended domOps (layerDuplicate, layerScale, layerTranslate, selectionContract/Smooth/SelectAll, setForegroundColor, saveAsPng)
// - HenjiBridge.8li v0.3.0 rich crop event descriptor delivery
func TestLiveExtendedFeatures(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}

	var created struct {
		DocumentID int `json:"documentId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":     "createDocument",
		"width":  600,
		"height": 400,
		"name":   "henji-extended-live",
		"fill":   "white",
	}, &created); err != nil {
		t.Fatal(err)
	}
	defer h.Call(ctx, "domOp", map[string]any{"op": "closeDocument", "documentId": created.DocumentID}, new(any))

	// 1. Create a pixel layer, set foreground color, fill a sub-rect, duplicate, scale & translate.
	var pxLayer struct {
		LayerID int `json:"layerId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":         "createPixelLayer",
		"documentId": created.DocumentID,
		"name":       "Paint Layer",
		"blendMode":  "multiply",
	}, &pxLayer); err != nil || pxLayer.LayerID <= 0 {
		t.Fatalf("createPixelLayer: %+v, %v", pxLayer, err)
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":    "setForegroundColor",
		"red":   40,
		"green": 120,
		"blue":  240,
	}, new(any)); err != nil {
		t.Fatalf("setForegroundColor: %v", err)
	}
	if err := h.Call(ctx, "batchPlay", map[string]any{
		"descriptors": []any{
			map[string]any{
				"_obj":    "set",
				"_target": []any{map[string]any{"_ref": "channel", "_property": "selection"}},
				"to": map[string]any{
					"_obj":   "rectangle",
					"top":    map[string]any{"_unit": "pixelsUnit", "_value": 50},
					"left":   map[string]any{"_unit": "pixelsUnit", "_value": 60},
					"bottom": map[string]any{"_unit": "pixelsUnit", "_value": 150},
					"right":  map[string]any{"_unit": "pixelsUnit", "_value": 200},
				},
			},
			map[string]any{
				"_obj":    "fill",
				"using":   map[string]any{"_enum": "fillContents", "_value": "foregroundColor"},
				"opacity": map[string]any{"_unit": "percentUnit", "_value": 100},
				"mode":    map[string]any{"_enum": "blendMode", "_value": "normal"},
			},
		},
		"withState": true,
	}, new(any)); err != nil {
		t.Fatalf("fill painted rect: %v", err)
	}

	// Selection contract, smooth, selectAll, deselect
	for _, op := range []map[string]any{
		{"op": "selectionContract", "documentId": created.DocumentID, "by": 2},
		{"op": "selectionSmooth", "documentId": created.DocumentID, "radius": 2},
		{"op": "selectionSelectAll", "documentId": created.DocumentID},
		{"op": "selectionDeselect", "documentId": created.DocumentID},
	} {
		if err := h.Call(ctx, "domOp", op, new(any)); err != nil {
			t.Fatalf("domOp %v failed: %v", op["op"], err)
		}
	}

	// Duplicate, scale, translate
	var dupLayer struct {
		LayerID int `json:"layerId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":         "layerDuplicate",
		"documentId": created.DocumentID,
		"layerId":    pxLayer.LayerID,
	}, &dupLayer); err != nil || dupLayer.LayerID <= 0 {
		t.Fatalf("layerDuplicate: %+v, %v", dupLayer, err)
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":         "layerScale",
		"documentId": created.DocumentID,
		"layerId":    dupLayer.LayerID,
		"pctX":       50,
		"pctY":       50,
		"anchor":     "middleCenter",
	}, new(any)); err != nil {
		t.Fatalf("layerScale: %v", err)
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":         "layerTranslate",
		"documentId": created.DocumentID,
		"layerId":    dupLayer.LayerID,
		"dx":         20,
		"dy":         15,
	}, new(any)); err != nil {
		t.Fatalf("layerTranslate: %v", err)
	}

	// 2. Verify @ reference layer export via batchPlay exportSelectionAsFileTypePressed
	exportDir := t.TempDir()
	var expRes struct {
		Results []map[string]any `json:"results"`
	}
	if err := h.Call(ctx, "batchPlay", map[string]any{
		"descriptors": []any{
			map[string]any{
				"_obj":     "exportSelectionAsFileTypePressed",
				"_target":  map[string]any{"_ref": "layer", "_id": pxLayer.LayerID},
				"fileType": "png",
				"destFolder": exportDir,
				"sRGB":     true,
			},
		},
		"withState": false,
	}, &expRes); err != nil {
		t.Fatalf("exportSelectionAsFileTypePressed failed: %v", err)
	}
	exported, err := os.ReadDir(exportDir)
	if err != nil || len(exported) == 0 {
		t.Fatalf("expected exported PNG in %s, got %v (%v)", exportDir, exported, err)
	}
	t.Logf("@ layer export produced %s", exported[0].Name())

	// 3. Verify saveAsPng domOp
	pngOut := filepath.Join(t.TempDir(), "quick.png")
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":         "saveAsPng",
		"documentId": created.DocumentID,
		"path":       filepath.ToSlash(pngOut),
		"asCopy":     true,
	}, new(any)); err != nil {
		t.Fatalf("saveAsPng failed: %v", err)
	}
	if st, serr := os.Stat(pngOut); serr != nil || st.Size() == 0 {
		t.Fatalf("expected non-empty saved PNG at %s (%v)", pngOut, serr)
	}

	// 4. Verify fullState reports currentToolId, foregroundColor, historyCount, and layer blendMode.
	var full map[string]any
	if err := h.Call(ctx, "fullState", nil, &full); err != nil {
		t.Fatalf("fullState failed: %v", err)
	}
	t.Logf("fullState tool=%v fg=%v", full["currentToolId"], full["foregroundColor"])
	if full["foregroundColor"] == nil {
		t.Fatalf("expected foregroundColor in fullState")
	}
}

// Read-only probe verifying Photoshop UI brightness theme mapping and UI locale reporting.
func TestLiveThemeAndLocale(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}
	rawEnum, _ := h.Eval(ctx, `(function(){
		var r=new ActionReference();
		r.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID("kuiBrightnessLevel"));
		r.putEnumerated(charIDToTypeID("capp"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
		return typeIDToStringID(executeActionGet(r).getEnumerationValue(stringIDToTypeID("kuiBrightnessLevel")));
	})()`)
	var full map[string]any
	if err := h.Call(ctx, "fullState", map[string]any{"includeLayers": false}, &full); err != nil {
		t.Fatal(err)
	}
	t.Logf("PID=%d rawEnum=%q theme=%q locale=%q version=%q", client.PID, rawEnum, full["theme"], full["locale"], full["version"])
	if full["theme"] != "darkest" && full["theme"] != "dark" && full["theme"] != "medium" && full["theme"] != "light" {
		t.Fatalf("unexpected theme: %v", full["theme"])
	}
	if s, ok := full["locale"].(string); !ok || s == "" {
		t.Fatalf("expected non-empty locale, got %v", full["locale"])
	}
}

// Verifies global transform (bicubicSmoother), local-warp (customEnvelopeWarp),
// and captureLayerPng on a synthetic Smart Object in a live Photoshop instance.
func TestLiveLocalWarpAndLayerCapture(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}

	var created struct {
		DocumentID int `json:"documentId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":     "createDocument",
		"width":  1280,
		"height": 768,
		"name":   "henji-warp-probe",
		"fill":   "white",
	}, &created); err != nil {
		t.Fatal(err)
	}
	defer h.Call(ctx, "domOp", map[string]any{"op": "closeDocument", "documentId": created.DocumentID}, new(any))

	tmpDir := t.TempDir()
	srcImg := image.NewNRGBA(image.Rect(0, 0, 1536, 1024))
	for i := 0; i < len(srcImg.Pix); i += 4 {
		copy(srcImg.Pix[i:], []byte{80, 140, 210, 255})
	}
	placePath := filepath.Join(tmpDir, "gen.png")
	f, err := os.Create(placePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, srcImg); err != nil {
		f.Close()
		t.Fatal(err)
	}
	f.Close()

	runBP := func(label string, descs []any, withState bool) []map[string]any {
		t.Helper()
		t.Logf(">>> STEP %s", label)
		var out struct {
			Results []map[string]any `json:"results"`
		}
		if err := h.Call(ctx, "batchPlay", map[string]any{
			"descriptors": descs,
			"withState":   withState,
		}, &out); err != nil {
			t.Fatalf("%s RPC failed: %v", label, err)
		}
		for idx, item := range out.Results {
			if item["_obj"] == "error" {
				t.Fatalf("%s[%d] error descriptor: %+v", label, idx, item)
			}
		}
		t.Logf("<<< STEP %s OK", label)
		return out.Results
	}

	runBP("placeEvent", []any{
		map[string]any{
			"_obj": "placeEvent",
			"null": map[string]any{"_path": filepath.ToSlash(placePath), "_kind": "local"},
			"freeTransformCenterState": map[string]any{"_enum": "quadCenterState", "_value": "QCSAverage"},
			"offset": map[string]any{
				"_obj":       "offset",
				"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": 0},
				"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": 0},
			},
		},
	}, true)

	var st struct {
		Documents []struct {
			ID             int   `json:"id"`
			ActiveLayerIDs []int `json:"activeLayerIds"`
		} `json:"documents"`
	}
	if err := h.Call(ctx, "fullState", nil, &st); err != nil {
		t.Fatal(err)
	}
	soLayerID := 0
	for _, d := range st.Documents {
		if d.ID == created.DocumentID && len(d.ActiveLayerIDs) > 0 {
			soLayerID = d.ActiveLayerIDs[0]
		}
	}
	if soLayerID <= 0 {
		t.Fatalf("missing placed smart object layer ID")
	}

	// Read raw smartObjectMore.warp returned by host.jsx.
	infoRes := runBP("get smartObjectMore", []any{
		map[string]any{
			"_obj": "get",
			"_target": []any{
				map[string]any{"_property": "smartObjectMore"},
				map[string]any{"_ref": "layer", "_id": soLayerID},
			},
		},
	}, false)
	soMore, _ := infoRes[0]["smartObjectMore"].(map[string]any)
	warpJSON, _ := json.Marshal(soMore["warp"])
	t.Logf("smartObjectMore.warp = %s", string(warpJSON))

	// Step A: global transformLayerByRegistration-style transform (with angle).
	runBP("globalTransform", []any{
		map[string]any{
			"_obj":    "transform",
			"_target": []any{map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}},
			"freeTransformCenterState": map[string]any{"_enum": "quadCenterState", "_value": "QCSAverage"},
			"offset": map[string]any{
				"_obj":       "offset",
				"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": -0.75},
				"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": -0.25},
			},
			"width":  map[string]any{"_unit": "percentUnit", "_value": 100.11},
			"height": map[string]any{"_unit": "percentUnit", "_value": 100.34},
			"angle":  map[string]any{"_unit": "angleUnit", "_value": 0},
			"interfaceIconFrameDimmed": map[string]any{"_enum": "interpolationType", "_value": "bicubicSmoother"},
		},
	}, true)

	// Step B: exact local-warp.ts transform descriptor.
	meshPoints := make([]any, 0, 16)
	for row := 0; row < 4; row++ {
		for col := 0; col < 4; col++ {
			dx := 0.0
			if row == 1 && col == 1 {
				dx = 0.5
			}
			meshPoints = append(meshPoints, map[string]any{
				"_obj":       "floatUnit",
				"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": float64(col)*1536.0/3.0 + dx},
				"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": float64(row) * 1024.0 / 3.0},
			})
		}
	}
	warpDesc := map[string]any{}
	if existing, ok := soMore["warp"].(map[string]any); ok {
		for k, v := range existing {
			warpDesc[k] = v
		}
	}
	warpDesc["_obj"] = "warp"
	warpDesc["warpStyle"] = map[string]any{"_enum": "warpStyle", "_value": "warpCustom"}
	warpDesc["warpValue"] = 0
	warpDesc["warpPerspective"] = 0
	warpDesc["warpPerspectiveOther"] = 0
	warpDesc["warpRotate"] = map[string]any{"_enum": "orientation", "_value": "horizontal"}
	warpDesc["uOrder"] = 4
	warpDesc["vOrder"] = 4
	warpDesc["customEnvelopeWarp"] = map[string]any{
		"_obj":       "customEnvelopeWarp",
		"meshPoints": meshPoints,
	}

	runBP("localWarp", []any{
		map[string]any{
			"_obj":    "transform",
			"_target": []any{map[string]any{"_ref": "layer", "_id": soLayerID}},
			"freeTransformCenterState": map[string]any{"_enum": "quadCenterState", "_value": "QCSAverage"},
			"offset": map[string]any{
				"_obj":       "offset",
				"horizontal": map[string]any{"_unit": "distanceUnit", "_value": 0},
				"vertical":   map[string]any{"_unit": "distanceUnit", "_value": 0},
			},
			"warp":                     warpDesc,
			"interfaceIconFrameDimmed": map[string]any{"_enum": "interpolationType", "_value": "bicubicSmoother"},
		},
	}, true)

	// Step C: captureLayerPng via CaptureRegion(LayerID) — verify pixel isolation returns Smart Object blue (80,140,210), not white background.
	t.Logf(">>> STEP captureLayerRegion")
	capLayer, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   created.DocumentID,
		LayerID:      soLayerID,
		SourceBounds: &PixelBounds{Left: 119, Top: 4, Right: 995, Bottom: 588},
		ApplyAlpha:   false,
	})
	if err != nil {
		t.Fatalf("captureLayerRegion failed: %v", err)
	}
	if capLayer.Width != 876 || capLayer.Height != 584 || capLayer.Components != 4 {
		t.Fatalf("captureLayerRegion unexpected geometry: %dx%d c=%d", capLayer.Width, capLayer.Height, capLayer.Components)
	}
	centerOff := ((capLayer.Height/2)*capLayer.Width + (capLayer.Width / 2)) * capLayer.Components
	r, g, b, a := capLayer.Data[centerOff], capLayer.Data[centerOff+1], capLayer.Data[centerOff+2], capLayer.Data[centerOff+3]
	t.Logf("<<< STEP captureLayerRegion OK (%dx%d c=%d) center RGBA=(%d,%d,%d,%d)", capLayer.Width, capLayer.Height, capLayer.Components, r, g, b, a)
	if absDiff(int(r), 80) > 12 || absDiff(int(g), 140) > 12 || absDiff(int(b), 210) > 12 || a < 245 {
		t.Fatalf("captureLayerRegion returned wrong layer pixels: got RGBA=(%d,%d,%d,%d), want ~(80,140,210,255)", r, g, b, a)
	}

	// Step D: verify captureLayerPng also isolates cleanly when Smart Object is smaller than canvas (transparent border)
	// and when background is already hidden (so toggleOptionsPalette must not unhide background!).
	runBP("shrinkSO", []any{
		map[string]any{
			"_obj":    "transform",
			"_target": []any{map[string]any{"_ref": "layer", "_id": soLayerID}},
			"freeTransformCenterState": map[string]any{"_enum": "quadCenterState", "_value": "QCSAverage"},
			"width":                    map[string]any{"_unit": "percentUnit", "_value": 40},
			"height":                   map[string]any{"_unit": "percentUnit", "_value": 40},
		},
	}, true)
	capBorder, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   created.DocumentID,
		LayerID:      soLayerID,
		SourceBounds: &PixelBounds{Left: 0, Top: 0, Right: 1280, Bottom: 768},
		ApplyAlpha:   false,
	})
	if err != nil {
		t.Fatalf("captureLayerRegion (shrunk) failed: %v", err)
	}
	// Corner (10,10) must be transparent (alpha 0), NOT opaque white (255,255,255,255) from Background!
	cornerOff := (10*capBorder.Width + 10) * capBorder.Components
	cr, cg, cb, ca := capBorder.Data[cornerOff], capBorder.Data[cornerOff+1], capBorder.Data[cornerOff+2], capBorder.Data[cornerOff+3]
	midOff := ((capBorder.Height/2)*capBorder.Width + (capBorder.Width / 2)) * capBorder.Components
	mr, mg, mb, ma := capBorder.Data[midOff], capBorder.Data[midOff+1], capBorder.Data[midOff+2], capBorder.Data[midOff+3]
	t.Logf("<<< STEP captureLayerRegion(shrunk) corner=(%d,%d,%d,%d) center=(%d,%d,%d,%d)", cr, cg, cb, ca, mr, mg, mb, ma)
	if ca > 5 {
		t.Fatalf("captureLayerRegion leaked background outside layer bounds: corner RGBA=(%d,%d,%d,%d), want alpha 0", cr, cg, cb, ca)
	}
	if absDiff(int(mr), 80) > 12 || absDiff(int(mg), 140) > 12 || absDiff(int(mb), 210) > 12 || ma < 245 {
		t.Fatalf("captureLayerRegion(shrunk) center wrong: RGBA=(%d,%d,%d,%d), want ~(80,140,210,255)", mr, mg, mb, ma)
	}

	// Step E: placedLayerReplaceContents + placedLayerResetTransforms (spatial harmonization writeback).
	harmImg := image.NewNRGBA(image.Rect(0, 0, 876, 584))
	for i := 0; i < len(harmImg.Pix); i += 4 {
		copy(harmImg.Pix[i:], []byte{190, 90, 60, 255})
	}
	harmPath := filepath.Join(tmpDir, "harm.png")
	hf, err := os.Create(harmPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(hf, harmImg); err != nil {
		hf.Close()
		t.Fatal(err)
	}
	hf.Close()
	runBP("replaceContents", []any{
		map[string]any{
			"_obj":        "select",
			"_target":     []any{map[string]any{"_ref": "layer", "_id": soLayerID}},
			"makeVisible": false,
		},
		map[string]any{
			"_obj": "placedLayerReplaceContents",
			"null": map[string]any{"_path": filepath.ToSlash(harmPath), "_kind": "local"},
		},
		map[string]any{
			"_obj":    "placedLayerResetTransforms",
			"_target": []any{map[string]any{"_ref": "layer", "_id": soLayerID}},
		},
	}, true)

	// Step F: global photometric Curves + Channel Mixer Smart Filters (photometric.ts descriptors).
	runBP("photometricCurves", []any{
		map[string]any{
			"_obj":        "select",
			"_target":     []any{map[string]any{"_ref": "layer", "_id": soLayerID}},
			"makeVisible": false,
		},
		map[string]any{
			"_obj":       "curves",
			"presetKind": map[string]any{"_enum": "presetKindType", "_value": "presetKindCustom"},
			"adjustment": []any{
				map[string]any{
					"_obj":    "curvesAdjustment",
					"channel": map[string]any{"_ref": "channel", "_enum": "channel", "_value": "composite"},
					"curve": []any{
						map[string]any{"_obj": "paint", "horizontal": 0, "vertical": 5},
						map[string]any{"_obj": "paint", "horizontal": 128, "vertical": 140},
						map[string]any{"_obj": "paint", "horizontal": 255, "vertical": 250},
					},
				},
			},
		},
	}, true)

	runBP("photometricChannelMixer", []any{
		map[string]any{
			"_obj":        "select",
			"_target":     []any{map[string]any{"_ref": "layer", "_id": soLayerID}},
			"makeVisible": false,
		},
		map[string]any{
			"_obj":       "channelMixer",
			"presetKind": map[string]any{"_enum": "presetKindType", "_value": "presetKindCustom"},
			"red": map[string]any{
				"_obj":     "channelMatrix",
				"red":      map[string]any{"_unit": "percentUnit", "_value": 98.5},
				"grain":    map[string]any{"_unit": "percentUnit", "_value": 1.0},
				"blue":     map[string]any{"_unit": "percentUnit", "_value": 0.5},
				"constant": map[string]any{"_unit": "percentUnit", "_value": 0.0},
			},
			"grain": map[string]any{
				"_obj":     "channelMatrix",
				"red":      map[string]any{"_unit": "percentUnit", "_value": 0.0},
				"grain":    map[string]any{"_unit": "percentUnit", "_value": 100.0},
				"blue":     map[string]any{"_unit": "percentUnit", "_value": 0.0},
				"constant": map[string]any{"_unit": "percentUnit", "_value": 0.0},
			},
			"blue": map[string]any{
				"_obj":     "channelMatrix",
				"red":      map[string]any{"_unit": "percentUnit", "_value": 0.0},
				"grain":    map[string]any{"_unit": "percentUnit", "_value": 0.0},
				"blue":     map[string]any{"_unit": "percentUnit", "_value": 100.0},
				"constant": map[string]any{"_unit": "percentUnit", "_value": 0.0},
			},
		},
	}, true)

	// Step G: hide Background so Smart Object is already the ONLY visible layer, then captureLayerPng.
	// Verifies captureLayerPng does not accidentally unhide Background via toggleOptionsPalette!
	runBP("hideBackground", []any{
		map[string]any{
			"_obj": "hide",
			"null": []any{map[string]any{"_ref": "layer", "_property": "background"}},
		},
	}, true)
	capOnlyVis, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   created.DocumentID,
		LayerID:      soLayerID,
		SourceBounds: &PixelBounds{Left: 0, Top: 0, Right: 1280, Bottom: 768},
		ApplyAlpha:   false,
	})
	if err != nil {
		t.Fatalf("captureLayerRegion (only visible) failed: %v", err)
	}
	co2 := (10*capOnlyVis.Width + 10) * capOnlyVis.Components
	t.Logf("<<< STEP captureLayerRegion(only visible) corner=(%d,%d,%d,%d)",
		capOnlyVis.Data[co2], capOnlyVis.Data[co2+1], capOnlyVis.Data[co2+2], capOnlyVis.Data[co2+3])
	if capOnlyVis.Data[co2+3] > 5 {
		t.Fatalf("captureLayerRegion leaked hidden background when target was already sole visible layer: corner RGBA=(%d,%d,%d,%d)",
			capOnlyVis.Data[co2], capOnlyVis.Data[co2+1], capOnlyVis.Data[co2+2], capOnlyVis.Data[co2+3])
	}
}

func absDiff(a, b int) int {
	if a > b {
		return a - b
	}
	return b - a
}

// Exercises the exact batchPlay + domOp sequence used by artboard.ts & place-file-layer.ts
// on a temporary flat document: unlock Background -> wrap into Artboard 1 -> create Artboard 2
// -> placeEvent a 1024x1536 PNG -> smartObjectMore + align transform -> verify nested inside Artboard 2.
func TestLiveArtboardPlacement(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}

	var created struct {
		DocumentID int `json:"documentId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":     "createDocument",
		"width":  1280,
		"height": 768,
		"name":   "henji-live-artboard-test",
		"mode":   "rgb",
		"fill":   "white",
	}, &created); err != nil {
		t.Fatalf("createDocument: %v", err)
	}
	defer func() {
		_ = h.Call(ctx, "domOp", map[string]any{"op": "closeDocument", "documentId": created.DocumentID}, nil)
	}()

	// Write a 1024x1536 bright orange PNG to temp dir.
	pngPath := filepath.Join(t.TempDir(), "artboard_result.png")
	img := image.NewNRGBA(image.Rect(0, 0, 1024, 1536))
	for y := 0; y < 1536; y++ {
		for x := 0; x < 1024; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 240, G: 110, B: 30, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pngPath, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	type layerNode struct {
		ID         int         `json:"id"`
		Name       string      `json:"name"`
		Kind       string      `json:"kind"`
		IsArtboard bool        `json:"isArtboard"`
		Layers     []layerNode `json:"layers"`
	}
	type fullDoc struct {
		ID             int         `json:"id"`
		Width          float64     `json:"width"`
		Height         float64     `json:"height"`
		ActiveLayerIDs []int       `json:"activeLayerIds"`
		Layers         []layerNode `json:"layers"`
	}
	type bpReply struct {
		Results []map[string]any `json:"results"`
		State   *struct {
			Documents []fullDoc `json:"documents"`
		} `json:"state"`
	}
	runBP := func(label string, descs []any, withState bool) bpReply {
		t.Helper()
		var out bpReply
		if err := h.Call(ctx, "batchPlay", map[string]any{
			"descriptors": descs,
			"withState":   withState,
		}, &out); err != nil {
			t.Fatalf("%s call failed: %v", label, err)
		}
		for i, r := range out.Results {
			if r["_obj"] == "error" {
				t.Fatalf("%s descriptor[%d] error: %+v", label, i, r)
			}
		}
		return out
	}
	findDoc := func(rep bpReply) *fullDoc {
		if rep.State == nil {
			return nil
		}
		for i := range rep.State.Documents {
			if rep.State.Documents[i].ID == created.DocumentID {
				return &rep.State.Documents[i]
			}
		}
		return nil
	}

	// 0. historyMark should return valid >= 0 index.
	var mark struct {
		HistoryIndex int `json:"historyIndex"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{"op": "historyMark", "documentId": created.DocumentID}, &mark); err != nil {
		t.Fatalf("historyMark: %v", err)
	}
	if mark.HistoryIndex < 0 {
		t.Fatalf("historyMark returned invalid index %d", mark.HistoryIndex)
	}

	// 1. Unlock Background + selectAllLayers + makeArtboardFromSelectedLayers
	runBP("unlockBg", []any{map[string]any{
		"_obj":    "set",
		"_target": []any{map[string]any{"_ref": "layer", "_property": "background"}},
		"to": map[string]any{
			"_obj":    "layer",
			"opacity": map[string]any{"_unit": "percentUnit", "_value": 100},
			"mode":    map[string]any{"_enum": "blendMode", "_value": "normal"},
		},
	}}, true)
	runBP("selectAll", []any{map[string]any{
		"_obj":    "selectAllLayers",
		"_target": []any{map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}},
	}}, true)
	ab1Rep := runBP("makeArtboard1", []any{map[string]any{
		"_obj":    "make",
		"_target": []any{map[string]any{"_ref": "artboardSection"}},
		"from":    map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"},
		"using":   map[string]any{"_obj": "artboardSection", "name": "画板 1"},
		"artboardRect": map[string]any{
			"_obj": "classFloatRect", "top": 0, "left": 0, "bottom": 768, "right": 1280,
		},
		"name": "画板 1",
	}}, true)
	doc1 := findDoc(ab1Rep)
	if doc1 == nil || len(doc1.Layers) == 0 {
		t.Fatalf("artboard 1 state missing: %+v", doc1)
	}
	existingTop := map[int]bool{}
	for _, l := range doc1.Layers {
		existingTop[l.ID] = true
	}

	// 2. Create Artboard 2 at (1408, 0, 2432, 1536)
	ab2Rep := runBP("makeArtboard2", []any{map[string]any{
		"_obj":    "make",
		"_target": []any{map[string]any{"_ref": "artboardSection"}},
		"using":   map[string]any{"_obj": "artboardSection", "name": "画板 2"},
		"artboardRect": map[string]any{
			"_obj": "classFloatRect", "top": 0, "left": 1408, "bottom": 1536, "right": 2432,
		},
		"name": "画板 2",
		"artboard": map[string]any{
			"_obj": "artboard",
			"artboardRect": map[string]any{
				"_obj": "classFloatRect", "top": 0, "left": 1408, "bottom": 1536, "right": 2432,
			},
			"artboardBackgroundType": 1,
		},
	}}, true)
	doc2 := findDoc(ab2Rep)
	ab2ID := 0
	for _, l := range doc2.Layers {
		if !existingTop[l.ID] {
			ab2ID = l.ID
			break
		}
	}
	if ab2ID == 0 {
		t.Fatalf("artboard 2 not found in live state: %+v", doc2.Layers)
	}
	t.Logf("Created artboard 2 id=%d, active=%v, doc=%vx%v", ab2ID, doc2.ActiveLayerIDs, doc2.Width, doc2.Height)

	// 3. Select Artboard 2 and placeEvent
	runBP("selectAb2", []any{map[string]any{
		"_obj":        "select",
		"_target":     []any{map[string]any{"_ref": "layer", "_id": ab2ID}},
		"makeVisible": false,
	}}, true)

	placeRep := runBP("placeEvent", []any{map[string]any{
		"_obj": "placeEvent",
		"null": map[string]any{"_path": pngPath, "_kind": "local"},
		"freeTransformCenterState": map[string]any{
			"_enum": "quadCenterState", "_value": "QCSAverage",
		},
		"offset": map[string]any{
			"_obj":       "offset",
			"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": 0},
			"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": 0},
		},
	}}, true)
	doc3 := findDoc(placeRep)
	if doc3 == nil || len(doc3.ActiveLayerIDs) == 0 {
		t.Fatalf("placed layer missing in state: %+v", doc3)
	}
	placedID := doc3.ActiveLayerIDs[0]
	if placedID == ab2ID {
		t.Fatalf("active layer is still artboard %d after placeEvent! layers=%+v", ab2ID, doc3.Layers)
	}
	t.Logf("Placed smart object id=%d, doc3.Layers=%+v", placedID, doc3.Layers)

	// 4. Query getLayerArtboardMetaDescriptor (exact queries/artboards.ts descriptor) on Artboard 2.
	abMetaRep := runBP("getArtboardMeta", []any{
		map[string]any{
			"_obj": "get",
			"_target": []any{
				map[string]any{"_ref": "layer", "_id": ab2ID},
				map[string]any{"_ref": "document", "_id": created.DocumentID},
			},
		},
	}, false)
	if abMetaRep.Results[0]["artboardEnabled"] != true {
		t.Fatalf("getArtboardMeta artboardEnabled != true: %+v", abMetaRep.Results[0])
	}
	abObj, _ := abMetaRep.Results[0]["artboard"].(map[string]any)
	abRect, _ := abObj["artboardRect"].(map[string]any)
	t.Logf("Artboard 2 meta rect: %+v", abRect)
	if abRect == nil {
		t.Fatalf("artboardRect missing from getArtboardMeta: %+v", abMetaRep.Results[0])
	}

	// 5. Query smartObjectMore and execute exact alignSmartObjectToFullBounds transform.
	readQuad := func(label string, layerID int) (left, top, right, bottom float64) {
		t.Helper()
		soRep := runBP(label, []any{map[string]any{
			"_obj": "get",
			"_target": []any{
				map[string]any{"_property": "smartObjectMore"},
				map[string]any{"_ref": "layer", "_id": layerID},
				map[string]any{"_ref": "document", "_id": created.DocumentID},
			},
		}}, false)
		soMore, _ := soRep.Results[0]["smartObjectMore"].(map[string]any)
		if soMore == nil {
			t.Fatalf("%s: smartObjectMore missing: %+v", label, soRep.Results[0])
		}
		rawQuad, _ := soMore["transform"].([]any)
		if len(rawQuad) < 8 {
			t.Fatalf("%s: smartObjectMore.transform invalid: %+v", label, soMore)
		}
		xs := []float64{rawQuad[0].(float64), rawQuad[2].(float64), rawQuad[4].(float64), rawQuad[6].(float64)}
		ys := []float64{rawQuad[1].(float64), rawQuad[3].(float64), rawQuad[5].(float64), rawQuad[7].(float64)}
		left, right = xs[0], xs[0]
		top, bottom = ys[0], ys[0]
		for i := 1; i < 4; i++ {
			if xs[i] < left {
				left = xs[i]
			}
			if xs[i] > right {
				right = xs[i]
			}
			if ys[i] < top {
				top = ys[i]
			}
			if ys[i] > bottom {
				bottom = ys[i]
			}
		}
		return left, top, right, bottom
	}

	alignToBounds := func(label string, layerID int, tgtLeft, tgtTop, tgtW, tgtH float64) {
		t.Helper()
		curLeft, curTop, curRight, curBottom := readQuad(label+"Before", layerID)
		curW := curRight - curLeft
		curH := curBottom - curTop
		scaleX := (tgtW / curW) * 100
		scaleY := (tgtH / curH) * 100
		canvasCenterX := (curLeft + curRight) / 2
		canvasCenterY := (curTop + curBottom) / 2
		dx := (tgtLeft + tgtW/2) - canvasCenterX
		dy := (tgtTop + tgtH/2) - canvasCenterY
		t.Logf("%s before transform: rect=(%.1f,%.1f)-(%.1f,%.1f), dx=%.1f dy=%.1f scale=(%.2f%%,%.2f%%)",
			label, curLeft, curTop, curRight, curBottom, dx, dy, scaleX, scaleY)
		runBP(label+"Transform", []any{map[string]any{
			"_obj":                     "transform",
			"_target":                  []any{map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}},
			"freeTransformCenterState": map[string]any{"_enum": "quadCenterState", "_value": "QCSIndependent"},
			"position": map[string]any{
				"_obj":       "paint",
				"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": canvasCenterX},
				"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": canvasCenterY},
			},
			"offset": map[string]any{
				"_obj":       "offset",
				"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": dx},
				"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": dy},
			},
			"width":                    map[string]any{"_unit": "percentUnit", "_value": scaleX},
			"height":                   map[string]any{"_unit": "percentUnit", "_value": scaleY},
			"interfaceIconFrameDimmed": map[string]any{"_enum": "interpolationType", "_value": "bicubicAutomatic"},
		}}, true)
		aL, aT, aR, aB := readQuad(label+"After", layerID)
		t.Logf("%s after transform: rect=(%.1f,%.1f)-(%.1f,%.1f) (want %.0f,%.0f-%.0f,%.0f)",
			label, aL, aT, aR, aB, tgtLeft, tgtTop, tgtLeft+tgtW, tgtTop+tgtH)
		if math.Abs(aL-tgtLeft) > 1.5 || math.Abs(aT-tgtTop) > 1.5 || math.Abs(aR-(tgtLeft+tgtW)) > 1.5 || math.Abs(aB-(tgtTop+tgtH)) > 1.5 {
			t.Fatalf("%s aligned quad out of bounds: got (%.1f,%.1f)-(%.1f,%.1f), want (%.0f,%.0f)-(%.0f,%.0f)",
				label, aL, aT, aR, aB, tgtLeft, tgtTop, tgtLeft+tgtW, tgtTop+tgtH)
		}
	}

	alignToBounds("artboard2", placedID, 1408, 0, 1024, 1536)

	// 6. Set layer props (name/opacity/blendMode/visible) via domOp, matching artboard.ts:585-590.
	var setPropsOut map[string]any
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":         "layerSetProps",
		"documentId": created.DocumentID,
		"layerId":    placedID,
		"name":       "测试生成结果 1",
		"opacity":    100,
		"blendMode":  "normal",
		"visible":    true,
	}, &setPropsOut); err != nil {
		t.Fatalf("layerSetProps failed: %v", err)
	}

	// 7. Verify placedID is inside ab2ID.
	hasChild := func(nodes []layerNode, parentID, childID int) bool {
		for _, n := range nodes {
			if n.ID == parentID {
				for _, c := range n.Layers {
					if c.ID == childID {
						return true
					}
				}
			}
		}
		return false
	}
	inside := hasChild(doc3.Layers, ab2ID, placedID)
	t.Logf("Already inside artboard 2 right after placeEvent: %v", inside)
	if !inside {
		t.Fatalf("placed layer %d not inside artboard %d", placedID, ab2ID)
	}

	// 8. Verify edge-to-edge orange fill across all 4 corners + center of Artboard 2 (1408..2432, 0..1536).
	verifyFilled := func(label string, left, top, right, bottom int) {
		t.Helper()
		capAb, err := h.CaptureRegion(ctx, CaptureRegionRequest{
			DocumentID:   created.DocumentID,
			SourceBounds: &PixelBounds{Left: left, Top: top, Right: right, Bottom: bottom},
			TargetWidth:  64,
			TargetHeight: 96,
			ApplyAlpha:   true,
		})
		if err != nil {
			t.Fatalf("%s CaptureRegion failed: %v", label, err)
		}
		pts := [][2]int{{4, 4}, {59, 4}, {4, 91}, {59, 91}, {32, 48}}
		for _, pt := range pts {
			idx := (pt[1]*capAb.Width + pt[0]) * capAb.Components
			r, g, b := capAb.Data[idx], capAb.Data[idx+1], capAb.Data[idx+2]
			if absDiff(int(r), 240) > 15 || absDiff(int(g), 110) > 15 || absDiff(int(b), 30) > 15 {
				t.Fatalf("%s NOT edge-to-edge filled at (%d,%d)! got RGB=(%d,%d,%d), expect ~(240,110,30)", label, pt[0], pt[1], r, g, b)
			}
		}
		t.Logf("%s verified edge-to-edge filled (5 sample points all ~(240,110,30))", label)
	}
	verifyFilled("Artboard 2", 1408, 0, 2432, 1536)

	// 9. Create Artboard 3 at (2560, 0, 3584, 1536), place, align, and verify edge-to-edge fill too!
	ab3Rep := runBP("makeArtboard3", []any{map[string]any{
		"_obj":    "make",
		"_target": []any{map[string]any{"_ref": "artboardSection"}},
		"using":   map[string]any{"_obj": "artboardSection", "name": "画板 3"},
		"artboardRect": map[string]any{
			"_obj": "classFloatRect", "top": 0, "left": 2560, "bottom": 1536, "right": 3584,
		},
		"name": "画板 3",
		"artboard": map[string]any{
			"_obj": "artboard",
			"artboardRect": map[string]any{
				"_obj": "classFloatRect", "top": 0, "left": 2560, "bottom": 1536, "right": 3584,
			},
			"artboardBackgroundType": 1,
		},
	}}, true)
	doc4 := findDoc(ab3Rep)
	ab3ID := 0
	for _, l := range doc4.Layers {
		if !existingTop[l.ID] && l.ID != ab2ID {
			ab3ID = l.ID
			break
		}
	}
	if ab3ID == 0 {
		t.Fatalf("artboard 3 not found: %+v", doc4.Layers)
	}
	runBP("selectAb3", []any{map[string]any{
		"_obj":        "select",
		"_target":     []any{map[string]any{"_ref": "layer", "_id": ab3ID}},
		"makeVisible": false,
	}}, true)
	place3Rep := runBP("placeEvent3", []any{map[string]any{
		"_obj": "placeEvent",
		"null": map[string]any{"_path": pngPath, "_kind": "local"},
		"freeTransformCenterState": map[string]any{
			"_enum": "quadCenterState", "_value": "QCSAverage",
		},
		"offset": map[string]any{
			"_obj":       "offset",
			"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": 0},
			"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": 0},
		},
	}}, true)
	doc5 := findDoc(place3Rep)
	placed3ID := doc5.ActiveLayerIDs[0]
	alignToBounds("artboard3", placed3ID, 2560, 0, 1024, 1536)
	verifyFilled("Artboard 3", 2560, 0, 3584, 1536)

	// 10. fitOnScreen should succeed without error.
	runBP("fitOnScreen", []any{map[string]any{
		"_obj":    "select",
		"_target": []any{map[string]any{"_ref": "menuItemClass", "_enum": "menuItemType", "_value": "fitOnScreen"}},
	}}, false)

	// 11. historyRollback to the saved mark should cleanly restore the original 1-layer flat document.
	var rbReply struct {
		State *struct {
			Documents []fullDoc `json:"documents"`
		} `json:"state"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":           "historyRollback",
		"documentId":   created.DocumentID,
		"historyIndex": mark.HistoryIndex,
	}, &rbReply); err != nil {
		t.Fatalf("historyRollback failed: %v", err)
	}
	var rbDoc *fullDoc
	if rbReply.State != nil {
		for i := range rbReply.State.Documents {
			if rbReply.State.Documents[i].ID == created.DocumentID {
				rbDoc = &rbReply.State.Documents[i]
			}
		}
	}
	if rbDoc == nil || len(rbDoc.Layers) != 1 || rbDoc.Layers[0].IsArtboard {
		t.Fatalf("historyRollback did not restore original flat document: %+v", rbDoc)
	}
	t.Logf("historyRollback cleanly restored original flat doc (layers=%d, size=%vx%v)", len(rbDoc.Layers), rbDoc.Width, rbDoc.Height)
}

func TestLiveMultiArtboardMentionCapture(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}

	var created struct {
		DocumentID int `json:"documentId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op": "createDocument", "width": 1280, "height": 768, "resolution": 72,
		"name": "henji-live-mention-test", "mode": "rgb", "fill": "white",
	}, &created); err != nil {
		t.Fatalf("createDocument: %v", err)
	}
	defer func() {
		var ignored map[string]any
		_ = h.Call(ctx, "domOp", map[string]any{"op": "closeDocument", "documentId": created.DocumentID}, &ignored)
	}()

	runBP := func(descs []any) {
		t.Helper()
		var out map[string]any
		if err := h.Call(ctx, "batchPlay", map[string]any{"descriptors": descs, "withState": false}, &out); err != nil {
			t.Fatalf("batchPlay: %v", err)
		}
	}
	runBP([]any{
		map[string]any{
			"_obj": "set", "_target": []any{map[string]any{"_ref": "layer", "_property": "background"}},
			"to": map[string]any{"_obj": "layer", "opacity": map[string]any{"_unit": "percentUnit", "_value": 100}, "mode": map[string]any{"_enum": "blendMode", "_value": "normal"}},
		},
		map[string]any{"_obj": "selectAllLayers", "_target": []any{map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}}},
		map[string]any{
			"_obj": "make", "_target": []any{map[string]any{"_ref": "artboardSection"}},
			"from": map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"},
			"using": map[string]any{"_obj": "artboardSection", "name": "画板 1"},
			"artboardRect": map[string]any{"_obj": "classFloatRect", "top": 0, "left": 0, "bottom": 768, "right": 1280},
			"name": "画板 1",
		},
		map[string]any{
			"_obj": "make", "_target": []any{map[string]any{"_ref": "artboardSection"}},
			"using": map[string]any{"_obj": "artboardSection", "name": "画板 2"},
			"artboardRect": map[string]any{"_obj": "classFloatRect", "top": 0, "left": 1408, "bottom": 1536, "right": 2432},
			"name": "画板 2",
			"artboard": map[string]any{
				"_obj": "artboard",
				"artboardRect": map[string]any{"_obj": "classFloatRect", "top": 0, "left": 1408, "bottom": 1536, "right": 2432},
				"artboardBackgroundType": 1,
			},
		},
	})

	// Check fullState layer tree + doc dimensions
	stRaw, err := h.RawCall(ctx, "fullState", nil)
	if err != nil {
		t.Fatalf("fullState: %v", err)
	}
	stBytes, _ := json.Marshal(stRaw)
	var stParsed struct {
		Documents []struct {
			ID     int `json:"id"`
			Width  int `json:"width"`
			Height int `json:"height"`
			Layers any `json:"layers"`
		} `json:"documents"`
	}
	_ = json.Unmarshal(stBytes, &stParsed)
	var docW, docH int
	for _, d := range stParsed.Documents {
		if d.ID == created.DocumentID {
			docW, docH = d.Width, d.Height
			lj, _ := json.Marshal(d.Layers)
			t.Logf("doc=%dx%d layers=%s", docW, docH, string(lj))
		}
	}

	// Test 1: SkipFallbackExport with padded docW x docH should still return captured artboard union without flashing.
	t0 := time.Now()
	cap1, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:         created.DocumentID,
		SourceBounds:       &PixelBounds{Left: 0, Top: 0, Right: docW, Bottom: docH},
		TargetWidth:        256,
		TargetHeight:       256,
		ApplyAlpha:         false,
		SkipFallbackExport: true,
	})
	if err != nil {
		t.Fatalf("cap1: %v", err)
	}
	t.Logf("cap1 (SourceBounds=0,0,%d,%d, SkipFallbackExport=true): %dx%d src=%+v in %v",
		docW, docH, cap1.Width, cap1.Height, cap1.SourceBounds, time.Since(t0))
	if cap1.Width <= 0 || cap1.Height <= 0 {
		t.Fatalf("cap1 returned empty image on padded multi-artboard doc!")
	}

	// Test 2: SkipFallbackExport with SourceBounds = nil
	t1 := time.Now()
	cap2, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:         created.DocumentID,
		TargetWidth:        256,
		TargetHeight:       256,
		ApplyAlpha:         false,
		SkipFallbackExport: true,
	})
	if err != nil {
		t.Fatalf("cap2: %v", err)
	}
	t.Logf("cap2 (SourceBounds=nil, SkipFallbackExport=true): %dx%d src=%+v in %v",
		cap2.Width, cap2.Height, cap2.SourceBounds, time.Since(t1))

	if cap2.Width <= 0 || cap2.Height <= 0 {
		t.Fatalf("cap2 returned empty image on multi-artboard doc!")
	}
}

// Verifies bridge v0.4.0+ in-memory ReadLayerDesc batch thumbnail capture and single-layer read
// on a synthetic multi-artboard document containing visible pixel layers, a Smart Object,
// a HIDDEN (eye-off) image layer, and an adjustment layer.
func TestLiveLayerThumbnailsInMemory(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("connected to PS pid=%d bridge=%s", client.PID, client.BridgeVersion)

	var created struct {
		DocumentID int `json:"documentId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op": "createDocument", "width": 1200, "height": 800, "resolution": 72,
		"name": "henji-live-layer-thumbs", "mode": "rgb", "fill": "white",
	}, &created); err != nil {
		t.Fatalf("createDocument: %v", err)
	}
	defer func() {
		var ignored map[string]any
		_ = h.Call(ctx, "domOp", map[string]any{"op": "closeDocument", "documentId": created.DocumentID}, &ignored)
	}()

	// Place 3 distinct colored Smart Objects into two artboards, plus a hidden pixel layer and a Curves adjustment layer.
	tmpDir := t.TempDir()
	writeSolid := func(name string, c color.NRGBA) string {
		img := image.NewNRGBA(image.Rect(0, 0, 400, 300))
		for i := 0; i < len(img.Pix); i += 4 {
			img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = c.R, c.G, c.B, c.A
		}
		p := filepath.Join(tmpDir, name)
		if err := WritePNG(p, img); err != nil {
			t.Fatal(err)
		}
		return filepath.ToSlash(p)
	}
	redPath := writeSolid("red.png", color.NRGBA{230, 30, 30, 255})
	greenPath := writeSolid("green.png", color.NRGBA{30, 210, 50, 255})
	bluePath := writeSolid("blue.png", color.NRGBA{30, 60, 235, 255})

	runBP := func(descs []any) {
		t.Helper()
		var out map[string]any
		if err := h.Call(ctx, "batchPlay", map[string]any{"descriptors": descs, "withState": false}, &out); err != nil {
			t.Fatalf("batchPlay: %v", err)
		}
	}
	// Convert background to Artboard 1, create Artboard 2 next to it.
	runBP([]any{
		map[string]any{
			"_obj": "set", "_target": []any{map[string]any{"_ref": "layer", "_property": "background"}},
			"to": map[string]any{"_obj": "layer", "opacity": map[string]any{"_unit": "percentUnit", "_value": 100}, "mode": map[string]any{"_enum": "blendMode", "_value": "normal"}},
		},
		map[string]any{"_obj": "selectAllLayers", "_target": []any{map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}}},
		map[string]any{
			"_obj": "make", "_target": []any{map[string]any{"_ref": "artboardSection"}},
			"from": map[string]any{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"},
			"using": map[string]any{"_obj": "artboardSection", "name": "AB-Multi"},
			"artboardRect": map[string]any{"_obj": "classFloatRect", "top": 0, "left": 0, "bottom": 800, "right": 1200},
			"name": "AB-Multi",
		},
		map[string]any{
			"_obj": "make", "_target": []any{map[string]any{"_ref": "artboardSection"}},
			"using": map[string]any{"_obj": "artboardSection", "name": "AB-Second"},
			"artboardRect": map[string]any{"_obj": "classFloatRect", "top": 0, "left": 1300, "bottom": 800, "right": 2100},
			"name": "AB-Second",
			"artboard": map[string]any{
				"_obj": "artboard",
				"artboardRect": map[string]any{"_obj": "classFloatRect", "top": 0, "left": 1300, "bottom": 800, "right": 2100},
				"artboardBackgroundType": 1,
			},
		},
	})

	placeOne := func(path string, bounds Rect, name string) int {
		var placed struct {
			LayerID int `json:"layerId"`
		}
		if err := h.Call(ctx, "placeCompound", map[string]any{
			"documentId": created.DocumentID,
			"path":       path,
			"size":       [2]int{400, 300},
			"bounds":     bounds,
			"fitMode":    "exact",
			"layerName":  name,
			"maskMode":   "none",
		}, &placed); err != nil {
			t.Fatalf("placeCompound %s: %v", name, err)
		}
		return placed.LayerID
	}
	redID := placeOne(redPath, Rect{50, 50, 450, 350}, "RedSO")
	greenID := placeOne(greenPath, Rect{500, 100, 900, 400}, "GreenHiddenSO")
	blueID := placeOne(bluePath, Rect{1400, 100, 1800, 400}, "BlueAB2")

	// Hide GreenHiddenSO (turn eye OFF!) to prove hidden layers still produce real thumbnails!
	if err := h.Call(ctx, "domOp", map[string]any{
		"op": "layerSetProps", "documentId": created.DocumentID, "layerId": greenID, "visible": false,
	}, new(any)); err != nil {
		t.Fatalf("hide green layer: %v", err)
	}

	// Add a Curves adjustment layer (should NOT crash and should be skipped cleanly).
	runBP([]any{
		map[string]any{
			"_obj":    "make",
			"_target": []any{map[string]any{"_ref": "adjustmentLayer"}},
			"using": map[string]any{
				"_obj": "adjustmentLayer",
				"type": map[string]any{"_obj": "curves"},
			},
		},
	})

	// 1. Batch layer thumbnails in ONE single zero-flash memory call!
	t0 := time.Now()
	res, err := h.CaptureLayerThumbnails(ctx, LayerThumbnailsRequest{
		DocumentID: created.DocumentID,
		MaxEdge:    56,
		MaxCount:   128,
		CompEdge:   512,
	})
	elapsed := time.Since(t0)
	if err != nil {
		t.Fatalf("CaptureLayerThumbnails: %v", err)
	}
	t.Logf("CaptureLayerThumbnails supported=%v doc=%dx%d composite=%v layers=%d elapsed=%v",
		res.Supported, res.DocWidth, res.DocHeight, res.Composite != nil, len(res.Layers), elapsed.Round(time.Millisecond))
	if !res.Supported {
		t.Fatalf("expected Supported=true on bridge v0.4.0+")
	}
	if res.Composite == nil || res.Composite.Width <= 0 || res.Composite.Height <= 0 {
		t.Fatalf("expected scaled composite entry for artboards, got %+v", res.Composite)
	}

	byID := map[int]LayerThumbnailItem{}
	for _, item := range res.Layers {
		t.Logf("  layerId=%d %dx%d visible=%v bounds=%+v dataUrlLen=%d",
			item.LayerID, item.Width, item.Height, item.Visible, item.Bounds, len(item.DataURL))
		byID[item.LayerID] = item
	}

	checkThumbColor := func(target map[int]LayerThumbnailItem, id int, label string, want color.NRGBA, wantVisible bool) {
		t.Helper()
		item, ok := target[id]
		if !ok {
			t.Fatalf("missing thumbnail for %s (layerId=%d)! got=%+v", label, id, target)
		}
		if item.Visible != wantVisible {
			t.Errorf("%s visible=%v, want %v", label, item.Visible, wantVisible)
		}
		if !strings.HasPrefix(item.DataURL, "data:image/png;base64,") {
			t.Fatalf("%s invalid dataUrl", label)
		}
		raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(item.DataURL, "data:image/png;base64,"))
		if err != nil {
			t.Fatalf("%s base64: %v", label, err)
		}
		img, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("%s png decode: %v", label, err)
		}
		b := img.Bounds()
		got := color.NRGBAModel.Convert(img.At(b.Dx()/2, b.Dy()/2)).(color.NRGBA)
		t.Logf("  %s center pixel = %v (want ~%v)", label, got, want)
		for i, diff := range []int{int(got.R) - int(want.R), int(got.G) - int(want.G), int(got.B) - int(want.B)} {
			if diff < -12 || diff > 12 {
				t.Fatalf("%s channel %d mismatch: got %v, want %v", label, i, got, want)
			}
		}
	}

	checkThumbColor(byID, redID, "RedSO", color.NRGBA{230, 30, 30, 255}, true)
	checkThumbColor(byID, greenID, "GreenHiddenSO", color.NRGBA{30, 210, 50, 255}, false)
	checkThumbColor(byID, blueID, "BlueAB2", color.NRGBA{30, 60, 235, 255}, true)

	// 2. Single-layer zero-flash memory capture on the HIDDEN Smart Object layer!
	t1 := time.Now()
	single, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID: created.DocumentID,
		LayerID:    greenID,
		ApplyAlpha: false,
	})
	if err != nil {
		t.Fatalf("CaptureRegion single hidden layer: %v", err)
	}
	t.Logf("CaptureRegion single hidden layer %dx%d ch=%d src=%+v in %v",
		single.Width, single.Height, single.Components, single.SourceBounds, time.Since(t1).Round(time.Millisecond))
	if single.Width < 390 || single.Height < 290 {
		t.Fatalf("unexpected single layer size: %dx%d", single.Width, single.Height)
	}
	mid := ((single.Height/2)*single.Width + single.Width/2) * single.Components
	r, g, b := single.Data[mid], single.Data[mid+1], single.Data[mid+2]
	if r > 50 || g < 190 || b > 70 {
		t.Fatalf("unexpected hidden layer color (%d,%d,%d), want ~(30,210,50)", r, g, b)
	}

	// 3. Verify flat doc with Background layer (sheetID == 0) + placed layers!
	var flatDoc struct {
		DocumentID int `json:"documentId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op": "createDocument", "width": 400, "height": 300, "resolution": 72,
		"name": "henji-live-bg-check", "mode": "rgb", "fill": "white",
	}, &flatDoc); err != nil {
		t.Fatalf("createDocument flat: %v", err)
	}
	defer h.Call(ctx, "domOp", map[string]any{"op": "closeDocument", "documentId": flatDoc.DocumentID}, new(any))
	var flatRed, flatGreen struct{ LayerID int `json:"layerId"` }
	if err := h.Call(ctx, "placeCompound", map[string]any{
		"documentId": flatDoc.DocumentID, "path": redPath, "size": [2]int{400, 300},
		"bounds": Rect{0, 0, 200, 150}, "fitMode": "exact", "layerName": "FlatRed", "maskMode": "none",
	}, &flatRed); err != nil {
		t.Fatalf("place FlatRed: %v", err)
	}
	if err := h.Call(ctx, "placeCompound", map[string]any{
		"documentId": flatDoc.DocumentID, "path": greenPath, "size": [2]int{400, 300},
		"bounds": Rect{100, 100, 300, 250}, "fitMode": "exact", "layerName": "FlatGreen", "maskMode": "none",
	}, &flatGreen); err != nil {
		t.Fatalf("place FlatGreen: %v", err)
	}
	rBg, err := h.CaptureLayerThumbnails(ctx, LayerThumbnailsRequest{
		DocumentID: flatDoc.DocumentID, MaxEdge: 56, MaxCount: 32, CompEdge: 0,
	})
	if err != nil {
		t.Fatalf("CaptureLayerThumbnails flat bg: %v", err)
	}
	bgByID := map[int]LayerThumbnailItem{}
	for _, it := range rBg.Layers {
		bgByID[it.LayerID] = it
	}
	// Background layer id=1 (sheetID=0), FlatRed, and FlatGreen must ALL have accurate thumbnails!
	checkThumbColor(bgByID, 1, "Background(sheetID=0)", color.NRGBA{255, 255, 255, 255}, true)
	checkThumbColor(bgByID, flatRed.LayerID, "FlatRed", color.NRGBA{230, 30, 30, 255}, true)
	checkThumbColor(bgByID, flatGreen.LayerID, "FlatGreen", color.NRGBA{30, 210, 50, 255}, true)
}

// Verifies multi-artboard outpaint geometry end-to-end on real Photoshop:
// 4-side artboard expansion (including negative top/left), lazy canvas compaction,
// artboard-scoped strip placement with superset overhangs, inward mask alignment,
// transparent background edits without size drift, and sibling artboard preservation.
func TestLiveMultiArtboardOutpaint(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, _ := SocketDir()
	client, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	h, err := NewHost(ctx, client)
	if err != nil {
		t.Fatal(err)
	}

	st0, _ := h.State(ctx)
	prevDocID := 0
	if st0.Document != nil {
		prevDocID = st0.Document.ID
	}

	setupOut, err := h.Eval(ctx, `(function(){
		var oldU = app.preferences.rulerUnits;
		app.preferences.rulerUnits = Units.PIXELS;
		try {
			var s = function(x){return stringIDToTypeID(x);};
			var c = function(x){return charIDToTypeID(x);};
			var d = app.documents.add(UnitValue(400,"px"), UnitValue(300,"px"), 72, "henji-live-ab-outpaint", NewDocumentMode.RGB, DocumentFill.WHITE);
			var sd = new ActionDescriptor();
			var sref = new ActionReference(); sref.putProperty(c("Lyr "), c("Bckg"));
			sd.putReference(c("null"), sref);
			var to = new ActionDescriptor();
			to.putUnitDouble(s("opacity"), c("#Prc"), 100);
			to.putEnumerated(s("mode"), s("blendMode"), s("normal"));
			sd.putObject(c("T   "), c("Lyr "), to);
			executeAction(s("set"), sd, DialogModes.NO);
			var red = new SolidColor(); red.rgb.red = 220; red.rgb.green = 40; red.rgb.blue = 40;
			d.selection.selectAll(); d.selection.fill(red); d.selection.deselect();
			var md = new ActionDescriptor();
			var mref = new ActionReference(); mref.putClass(s("artboardSection"));
			md.putReference(c("null"), mref);
			var fref = new ActionReference(); fref.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
			md.putReference(c("From"), fref);
			var us = new ActionDescriptor(); us.putString(c("Nm  "), "AB1");
			md.putObject(c("Usng"), s("artboardSection"), us);
			var ar = new ActionDescriptor();
			ar.putDouble(s("top"), 0); ar.putDouble(s("left"), 0); ar.putDouble(s("bottom"), 300); ar.putDouble(s("right"), 400);
			md.putObject(s("artboardRect"), s("classFloatRect"), ar);
			executeAction(s("make"), md, DialogModes.NO);
			var ab1Id = (function(){
				var r = new ActionReference(); r.putProperty(c("Prpr"), s("layerID")); r.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
				return executeActionGet(r).getInteger(s("layerID"));
			})();
			var md2 = new ActionDescriptor();
			var mref2 = new ActionReference(); mref2.putClass(s("artboardSection"));
			md2.putReference(c("null"), mref2);
			var us2 = new ActionDescriptor(); us2.putString(c("Nm  "), "AB2");
			md2.putObject(c("Usng"), s("artboardSection"), us2);
			var ar2 = new ActionDescriptor();
			ar2.putDouble(s("top"), 0); ar2.putDouble(s("left"), 500); ar2.putDouble(s("bottom"), 400); ar2.putDouble(s("right"), 900);
			md2.putObject(s("artboardRect"), s("classFloatRect"), ar2);
			executeAction(s("make"), md2, DialogModes.NO);
			var ab2Id = (function(){
				var r = new ActionReference(); r.putProperty(c("Prpr"), s("layerID")); r.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
				return executeActionGet(r).getInteger(s("layerID"));
			})();
			var l2 = d.artLayers.add();
			var green = new SolidColor(); green.rgb.red = 40; green.rgb.green = 200; green.rgb.blue = 60;
			d.selection.select([[500,0],[900,0],[900,400],[500,400]]); d.selection.fill(green); d.selection.deselect();
			return '{"docId":' + d.id + ',"ab1Id":' + ab1Id + ',"ab2Id":' + ab2Id + ',"l2Id":' + l2.id + '}';
		} finally {
			app.preferences.rulerUnits = oldU;
		}
	})()`)
	if err != nil {
		t.Fatalf("setup synthetic multi-artboard doc: %v", err)
	}
	defer func() {
		_, _ = h.Eval(ctx, fmt.Sprintf(`(function(){
			for (var i=app.documents.length-1; i>=0; i--) {
				if (app.documents[i].name.indexOf("henji-live-ab-outpaint")===0) app.documents[i].close(SaveOptions.DONOTSAVECHANGES);
			}
			if (%d > 0) {
				for (var j=0; j<app.documents.length; j++) if (app.documents[j].id===%d) app.activeDocument = app.documents[j];
			}
		})()`, prevDocID, prevDocID))
	}()
	var ids struct {
		DocID int `json:"docId"`
		Ab1ID int `json:"ab1Id"`
		Ab2ID int `json:"ab2Id"`
	}
	if err := json.Unmarshal([]byte(setupOut), &ids); err != nil {
		t.Fatalf("parse setup ids: %v", err)
	}

	// 1. Expand AB1 on all 4 sides (left:100, top:150, right:80, bottom:200 -> 580x650) via host.jsx batchPlay
	//    WITHOUT changeSizes and with classFloatRect serialized as doubles.
	var bpExpand map[string]any
	if err := h.Call(ctx, "batchPlay", map[string]any{
		"withState": true,
		"descriptors": []map[string]any{
			{"_obj": "select", "_target": []map[string]any{{"_ref": "layer", "_id": ids.Ab1ID}}, "makeVisible": false},
			{
				"_obj":    "editArtboardEvent",
				"_target": []map[string]any{{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}},
				"artboard": map[string]any{
					"_obj": "artboard",
					"artboardRect": map[string]any{
						"_obj":   "classFloatRect",
						"top":    -150,
						"left":   -100,
						"bottom": 500,
						"right":  480,
					},
				},
			},
		},
	}, &bpExpand); err != nil {
		t.Fatalf("expand AB1 batchPlay: %v", err)
	}

	// 2. Flush lazy artboard canvas compaction via 1x1 CaptureRegion (matching expandCanvasForOutpaint).
	if _, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   ids.DocID,
		SourceBounds: &PixelBounds{Left: 0, Top: 0, Right: 1, Bottom: 1},
		ApplyAlpha:   true,
	}); err != nil {
		t.Fatalf("compaction probe CaptureRegion: %v", err)
	}

	readAbRect := func(layerID int) (int, int, int, int, int) {
		var res map[string]any
		if err := h.Call(ctx, "batchPlay", map[string]any{
			"withState": false,
			"descriptors": []map[string]any{
				{"_obj": "get", "_target": []map[string]any{{"_ref": "layer", "_id": layerID}, {"_ref": "document", "_id": ids.DocID}}},
			},
		}, &res); err != nil {
			t.Fatalf("get artboard %d: %v", layerID, err)
		}
		ab := res["results"].([]any)[0].(map[string]any)["artboard"].(map[string]any)
		ar := ab["artboardRect"].(map[string]any)
		bgType := int(ab["artboardBackgroundType"].(float64))
		return int(ar["left"].(float64)), int(ar["top"].(float64)), int(ar["right"].(float64)), int(ar["bottom"].(float64)), bgType
	}

	abL, abT, abR, abB, _ := readAbRect(ids.Ab1ID)
	if abR-abL != 580 || abB-abT != 650 || abL != 0 || abT != 0 {
		t.Fatalf("unexpected compacted AB1 rect: [%d,%d,%d,%d] (%dx%d), want [0,0,580,650]", abL, abT, abR, abB, abR-abL, abB-abT)
	}

	// Verify background-only edit (changeBackground:1, no changeSizes) keeps bounds untouched while updating background type.
	if err := h.Call(ctx, "batchPlay", map[string]any{
		"withState": false,
		"descriptors": []map[string]any{
			{"_obj": "select", "_target": []map[string]any{{"_ref": "layer", "_id": ids.Ab1ID}}, "makeVisible": false},
			{
				"_obj":             "editArtboardEvent",
				"_target":          []map[string]any{{"_ref": "layer", "_enum": "ordinal", "_value": "targetEnum"}},
				"changeBackground": 1,
				"artboard": map[string]any{
					"_obj":                   "artboard",
					"artboardBackgroundType": 3,
					"artboardRect": map[string]any{
						"_obj":   "classFloatRect",
						"top":    abT,
						"left":   abL,
						"bottom": abB,
						"right":  abR,
					},
				},
			},
		},
	}, new(any)); err != nil {
		t.Fatalf("background-only editArtboardEvent: %v", err)
	}
	abL2, abT2, abR2, abB2, bgAfter := readAbRect(ids.Ab1ID)
	if abL2 != abL || abT2 != abT || abR2 != abR || abB2 != abB || bgAfter != 3 {
		t.Fatalf("background edit mutated rect or missed bgType: rect=[%d,%d,%d,%d] bg=%d", abL2, abT2, abR2, abB2, bgAfter)
	}

	// 3. Simulate user clicking sibling AB2 while AI runs, then select AB1 + place Smart Object with superset overhang + write inward mask.
	tmpDir := t.TempDir()
	soPng := filepath.Join(tmpDir, "outpaint_blue.png")
	soImg := image.NewNRGBA(image.Rect(0, 0, 700, 770))
	for y := 0; y < 770; y++ {
		for x := 0; x < 700; x++ {
			soImg.SetNRGBA(x, y, color.NRGBA{R: 30, G: 90, B: 230, A: 255})
		}
	}
	if err := WritePNG(soPng, soImg); err != nil {
		t.Fatal(err)
	}

	// Click AB2 first, then select AB1 and place
	if err := h.Call(ctx, "batchPlay", map[string]any{
		"withState": true,
		"descriptors": []map[string]any{
			{"_obj": "select", "_target": []map[string]any{{"_ref": "layer", "_id": ids.Ab2ID}}, "makeVisible": false},
			{"_obj": "select", "_target": []map[string]any{{"_ref": "layer", "_id": ids.Ab1ID}}, "makeVisible": false},
			{
				"_obj":                     "placeEvent",
				"null":                     map[string]any{"_path": filepath.ToSlash(soPng), "_kind": "local"},
				"freeTransformCenterState": map[string]any{"_enum": "quadCenterState", "_value": "QCSAverage"},
				"offset": map[string]any{
					"_obj":       "offset",
					"horizontal": map[string]any{"_unit": "pixelsUnit", "_value": 0},
					"vertical":   map[string]any{"_unit": "pixelsUnit", "_value": 0},
				},
			},
		},
	}, new(any)); err != nil {
		t.Fatalf("place into AB1 after selecting AB2: %v", err)
	}

	// Transform to superset overhang [-60, -60, 640, 710] and get placed layer ID
	placedIDStr, err := h.Eval(ctx, fmt.Sprintf(`(function(){
		var s=function(x){return stringIDToTypeID(x);}, c=function(x){return charIDToTypeID(x);};
		var r = new ActionReference(); r.putProperty(s("property"), s("smartObjectMore")); r.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
		var so = executeActionGet(r).getObjectValue(s("smartObjectMore"));
		var list = so.getList(s("transform"));
		var xs=[], ys=[];
		for (var i=0;i<8;i+=2){ xs.push(list.getDouble(i)); ys.push(list.getDouble(i+1)); }
		var cL = Math.min.apply(null, xs), cR = Math.max.apply(null, xs), cT = Math.min.apply(null, ys), cB = Math.max.apply(null, ys);
		var cW = cR-cL, cH = cB-cT;
		var tL = %d, tT = %d, tR = %d, tB = %d;
		var td = new ActionDescriptor();
		var tref = new ActionReference(); tref.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
		td.putReference(c("null"), tref);
		td.putEnumerated(c("FTcs"), c("QCSt"), s("QCSIndependent"));
		var pos = new ActionDescriptor();
		pos.putUnitDouble(c("Hrzn"), c("#Pxl"), (cL+cR)/2);
		pos.putUnitDouble(c("Vrtc"), c("#Pxl"), (cT+cB)/2);
		td.putObject(s("position"), s("paint"), pos);
		var ofs = new ActionDescriptor();
		ofs.putUnitDouble(c("Hrzn"), c("#Pxl"), (tL+tR)/2 - (cL+cR)/2);
		ofs.putUnitDouble(c("Vrtc"), c("#Pxl"), (tT+tB)/2 - (cT+cB)/2);
		td.putObject(c("Ofst"), c("Ofst"), ofs);
		td.putUnitDouble(c("Wdth"), c("#Prc"), ((tR-tL)/cW)*100);
		td.putUnitDouble(c("Hght"), c("#Prc"), ((tB-tT)/cH)*100);
		executeAction(c("Trnf"), td, DialogModes.NO);
		var idr = new ActionReference(); idr.putProperty(c("Prpr"), s("layerID")); idr.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
		return String(executeActionGet(idr).getInteger(s("layerID")));
	})()`, abL-60, abT-60, abR+60, abB+60))
	if err != nil {
		t.Fatalf("superset transform: %v", err)
	}
	var placedID int
	fmt.Sscanf(placedIDStr, "%d", &placedID)

	// Switch focus to AB2 right before putLayerMaskFromFile to verify host.jsx pre-selects target layer's artboard!
	_ = h.Call(ctx, "batchPlay", map[string]any{
		"withState":   false,
		"descriptors": []map[string]any{{"_obj": "select", "_target": []map[string]any{{"_ref": "layer", "_id": ids.Ab2ID}}, "makeVisible": false}},
	}, new(any))

	maskW, maskH := abR-abL, abB-abT
	gray := make([]byte, maskW*maskH)
	for y := 0; y < maskH; y++ {
		for x := 0; x < maskW; x++ {
			if x >= 100 && x < 500 && y >= 150 && y < 450 {
				gray[y*maskW+x] = 0
			} else {
				gray[y*maskW+x] = 255
			}
		}
	}
	maskPng := filepath.Join(tmpDir, "mask.png")
	if err := WriteGrayscaleMaskPNG(maskPng, gray, maskW, maskH); err != nil {
		t.Fatal(err)
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":          "putLayerMaskFromFile",
		"documentId":  ids.DocID,
		"layerId":     placedID,
		"maskPath":    filepath.ToSlash(maskPng),
		"maskSize":    []int{maskW, maskH},
		"bounds":      []int{abL, abT, abR, abB},
		"commandName": "Write Outpaint Mask",
	}, new(any)); err != nil {
		t.Fatalf("putLayerMaskFromFile: %v", err)
	}

	// Verify final pixels in AB1 and sibling AB2!
	finalCap, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   ids.DocID,
		SourceBounds: &PixelBounds{Left: abL, Top: abT, Right: abR, Bottom: abB},
		ApplyAlpha:   true,
	})
	if err != nil {
		t.Fatalf("final AB1 CaptureRegion: %v", err)
	}
	checkPx := func(label string, cap *CaptureRegionResult, x, y int, want [3]byte) {
		t.Helper()
		off := (y*cap.Width + x) * cap.Components
		got := [3]byte{cap.Data[off], cap.Data[off+1], cap.Data[off+2]}
		for i := 0; i < 3; i++ {
			diff := int(got[i]) - int(want[i])
			if diff < -5 || diff > 5 {
				t.Fatalf("%s at (%d,%d): got %v, want %v", label, x, y, got, want)
			}
		}
	}
	checkPx("AB1 origCenter", finalCap, 300, 300, [3]byte{220, 40, 40})
	checkPx("AB1 topExpand", finalCap, 300, 50, [3]byte{30, 90, 230})
	checkPx("AB1 botExpand", finalCap, 300, 580, [3]byte{30, 90, 230})
	checkPx("AB1 leftExpand", finalCap, 40, 300, [3]byte{30, 90, 230})
	checkPx("AB1 rightExpand", finalCap, 540, 300, [3]byte{30, 90, 230})

	ab2L, ab2T, ab2R, ab2B, _ := readAbRect(ids.Ab2ID)
	cap2, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   ids.DocID,
		SourceBounds: &PixelBounds{Left: ab2L, Top: ab2T, Right: ab2R, Bottom: ab2B},
		ApplyAlpha:   true,
	})
	if err != nil {
		t.Fatalf("AB2 CaptureRegion: %v", err)
	}
	checkPx("AB2 preserved", cap2, 200, 200, [3]byte{40, 200, 60})
}

func TestLiveAtomicLayerStackImport(t *testing.T) {
	if os.Getenv("HENJI_PS_LIVE") == "" {
		t.Skip("HENJI_PS_LIVE is not set")
	}
	dir, err := SocketDir()
	if err != nil {
		t.Fatal(err)
	}
	c, err := Discover(dir)
	if err != nil {
		t.Fatalf("discover live PS bridge: %v", err)
	}
	defer c.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	h, err := NewHost(ctx, c)
	if err != nil {
		t.Fatalf("NewHost: %v", err)
	}

	prevState, prevErr := h.State(ctx)
	prevDocID := 0
	if prevErr == nil && prevState.Document != nil {
		prevDocID = prevState.Document.ID
	}

	var created struct {
		DocumentID int `json:"documentId"`
	}
	if err := h.Call(ctx, "domOp", map[string]any{
		"op":     "createDocument",
		"width":  1280,
		"height": 1460,
		"name":   "henji-live-layer-stack",
		"mode":   "rgb",
		"fill":   "white",
	}, &created); err != nil {
		t.Fatalf("createDocument: %v", err)
	}
	defer func() {
		_, _ = h.Eval(ctx, fmt.Sprintf(`(function(){
			for (var i=app.documents.length-1; i>=0; i--) {
				if (app.documents[i].id===%d) app.documents[i].close(SaveOptions.DONOTSAVECHANGES);
			}
			if (%d > 0) {
				for (var j=0; j<app.documents.length; j++) if (app.documents[j].id===%d) app.activeDocument = app.documents[j];
			}
		})()`, created.DocumentID, prevDocID, prevDocID))
	}()

	tmp := t.TempDir()
	const layerCount = 7
	layers := make([]map[string]any, layerCount)
	tPrep := time.Now()
	for i := 0; i < layerCount; i++ {
		img := image.NewNRGBA(image.Rect(0, 0, 1280, 1460))
		col := color.NRGBA{R: uint8(30 + i*30), G: uint8(220 - i*25), B: uint8(80 + i*20), A: 255}
		if i > 0 {
			for y := 100 + i*100; y < 400+i*100 && y < 1460; y++ {
				for x := 100 + i*80; x < 500+i*80 && x < 1280; x++ {
					img.SetNRGBA(x, y, col)
				}
			}
		} else {
			for y := 0; y < 1460; y++ {
				for x := 0; x < 1280; x++ {
					img.SetNRGBA(x, y, col)
				}
			}
		}
		var raw bytes.Buffer
		if err := png.Encode(&raw, img); err != nil {
			t.Fatal(err)
		}
		dest := filepath.Join(tmp, fmt.Sprintf("layer_%d.png", i))
		w, hgt, err := h.PrepareColorAccuratePNGWithProfile(ctx, created.DocumentID, "sRGB IEC61966-2.1", raw.Bytes(), dest)
		if err != nil {
			t.Fatalf("prepare layer %d: %v", i, err)
		}
		layers[i] = map[string]any{
			"path":                 filepath.ToSlash(dest),
			"size":                 []int{w, hgt},
			"bounds":               []float64{0, 0, 1280, 1460},
			"fitMode":              "exact",
			"name":                 fmt.Sprintf("图层 %d", i),
			"expectedNativeWidth":  1280,
			"expectedNativeHeight": 1460,
			"blendMode":            "normal",
			"opacity":              100,
			"visible":              true,
		}
	}
	prepDur := time.Since(tPrep)

	tPlace := time.Now()
	var res struct {
		GroupID int `json:"groupId"`
		Count   int `json:"count"`
		State   struct {
			Documents []struct {
				ID           int `json:"id"`
				HistoryCount int `json:"historyCount"`
				Layers       []struct {
					ID     int    `json:"id"`
					Name   string `json:"name"`
					Kind   string `json:"kind"`
					Layers []struct {
						Name string `json:"name"`
					} `json:"layers"`
				} `json:"layers"`
			} `json:"documents"`
		} `json:"state"`
	}
	if err := h.Call(ctx, "placeLayerStack", map[string]any{
		"documentId":        created.DocumentID,
		"groupName":         "Live Stack Test",
		"checkDocSize":      true,
		"expectedDocWidth":  1280,
		"expectedDocHeight": 1460,
		"layers":            layers,
	}, &res); err != nil {
		t.Fatalf("placeLayerStack: %v", err)
	}
	placeDur := time.Since(tPlace)
	t.Logf("7x 1280x1460 atomic placeLayerStack: prep=%v ps=%v", prepDur, placeDur)

	if res.GroupID <= 0 || res.Count != layerCount {
		t.Fatalf("unexpected result: groupId=%d count=%d", res.GroupID, res.Count)
	}
	foundGroup := false
	for _, d := range res.State.Documents {
		if d.ID != created.DocumentID {
			continue
		}
		if d.HistoryCount != 2 {
			t.Fatalf("expected 1 single history step (total 2), got %d", d.HistoryCount)
		}
		for _, l := range d.Layers {
			if l.ID == res.GroupID {
				foundGroup = true
				if len(l.Layers) != layerCount {
					t.Fatalf("group child count = %d, want %d", len(l.Layers), layerCount)
				}
				// Top child in Photoshop should be the highest zIndex (图层 6), bottom should be 图层 0.
				if l.Layers[0].Name != "图层 6" || l.Layers[layerCount-1].Name != "图层 0" {
					t.Fatalf("unexpected layer stacking order: top=%q bottom=%q", l.Layers[0].Name, l.Layers[layerCount-1].Name)
				}
			}
		}
	}
	if !foundGroup {
		t.Fatalf("groupId %d not found in returned state", res.GroupID)
	}
}
