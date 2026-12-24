package psbridge

import (
	"context"
	"fmt"
	"image"
	"image/color"
	"os"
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
