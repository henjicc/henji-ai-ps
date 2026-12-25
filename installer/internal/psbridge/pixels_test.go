package psbridge

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func pixelBlock(depth uint16, planes, mask byte, data ...byte) []byte {
	b := make([]byte, 0, 64)
	for _, v := range []uint32{7, 9, 9, 10} { // two pixels
		b = binary.LittleEndian.AppendUint32(b, v)
	}
	b = binary.LittleEndian.AppendUint16(b, depth)
	return append(append(b, planes, mask, 0, 0, 0, 0), data...)
}

func TestDecodePixels(t *testing.T) {
	want := Rect{7, 9, 9, 10}
	r, img, mask, _, err := decodePixels(pixelBlock(8, 3, 1, 1, 2, 3, 4, 5, 6, 0, 200))
	if err != nil || r != want || img.At(1, 0) != (color.NRGBA{2, 4, 6, 255}) || mask.GrayAt(1, 0).Y != 200 {
		t.Fatal(r, img, mask, err)
	}
	// 16-bit values run from 0 to 32768 and must reach full white.
	_, img, mask, _, err = decodePixels(pixelBlock(16, 4, 0, 0, 0, 0, 0x80, 0, 0, 0, 0x80, 0, 0, 0, 0x40, 0, 0x80, 0, 0x80))
	if err != nil || mask != nil || img.At(1, 0) != (color.NRGBA64{0xffff, 0xffff, 0x8000, 0xffff}) {
		t.Fatal(img, mask, err)
	}
	if _, img, mask, _, err = decodePixels(pixelBlock(32, 0, 1, 0, 9)); err != nil || img != nil || mask.GrayAt(1, 0).Y != 9 {
		t.Fatal(img, mask, err)
	}
	if _, _, _, _, err := decodePixels(pixelBlock(8, 3, 1, 1, 2, 3)); err == nil {
		t.Error("truncated data was accepted")
	}
}

func TestTaggedPNGStaysReadable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.png")
	if err := WritePNG(path, image.NewNRGBA(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if img, err := png.Decode(f); err != nil || img.Bounds().Dx() != 3 {
		t.Fatal(img, err)
	}
}

func TestDecodeLayerPack(t *testing.T) {
	icc := []byte("FAKE-ICC")
	b := make([]byte, 0, 128)
	b = append(b, 'H', 'J', 'L', 'T')
	b = binary.LittleEndian.AppendUint16(b, 1) // version
	b = binary.LittleEndian.AppendUint16(b, 1) // flags: hasComposite
	b = binary.LittleEndian.AppendUint32(b, 1280)
	b = binary.LittleEndian.AppendUint32(b, 768)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(icc)))
	b = binary.LittleEndian.AppendUint32(b, 2) // 2 entries
	b = append(b, icc...)

	// Entry 0: composite (sheetID=0xFFFFFFFF), 2x1 RGB (3 planes)
	b = binary.LittleEndian.AppendUint32(b, compositeSheetID)
	for _, v := range []int32{0, 0, 1280, 768} {
		b = binary.LittleEndian.AppendUint32(b, uint32(v))
	}
	b = binary.LittleEndian.AppendUint16(b, 2)
	b = binary.LittleEndian.AppendUint16(b, 1)
	b = append(b, 3, 1, 0, 0)
	b = append(b, 10, 20, 30, 40, 50, 60)

	// Entry 1: bottom-most / hidden layer (sheetID=0), 1x2 RGBA (4 planes), visible=0
	b = binary.LittleEndian.AppendUint32(b, 0)
	for _, v := range []int32{-10, 5, 190, 205} {
		b = binary.LittleEndian.AppendUint32(b, uint32(v))
	}
	b = binary.LittleEndian.AppendUint16(b, 1)
	b = binary.LittleEndian.AppendUint16(b, 2)
	b = append(b, 4, 2, 0, 0) // visible=0, pixelBased=1
	b = append(b, 200, 100, 50, 128, 10, 20, 30, 255)

	pack, err := decodeLayerPack(b)
	if err != nil {
		t.Fatalf("decodeLayerPack failed: %v", err)
	}
	if !pack.HasComposite || pack.DocWidth != 1280 || pack.DocHeight != 768 || string(pack.ICC) != "FAKE-ICC" {
		t.Fatalf("unexpected pack header: %+v", pack)
	}
	if len(pack.Entries) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(pack.Entries))
	}
	if pack.Entries[0].SheetID != compositeSheetID || pack.Entries[0].Img.NRGBAAt(1, 0) != (color.NRGBA{40, 50, 60, 255}) {
		t.Fatalf("unexpected composite entry: %+v", pack.Entries[0])
	}
	e1 := pack.Entries[1]
	if e1.SheetID != 0 || e1.Bounds != (PixelBounds{-10, 5, 190, 205}) || e1.Flags&1 != 0 ||
		e1.Img.NRGBAAt(0, 0) != (color.NRGBA{200, 100, 50, 128}) ||
		e1.Img.NRGBAAt(0, 1) != (color.NRGBA{10, 20, 30, 255}) {
		t.Fatalf("unexpected layer entry: %+v", e1)
	}
	if _, err := decodeLayerPack(b[:len(b)-1]); err == nil {
		t.Fatal("expected truncated layer pack to fail")
	}
	if _, err := decodeLayerPack(pixelBlock(8, 3, 0, 1, 2, 3, 4, 5, 6)); err == nil {
		t.Fatal("expected legacy pixel block not to decode as layer pack")
	}
}

func TestIsOpaqueAndEncodeJPEGDataURL(t *testing.T) {
	opaque := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	for y := 0; y < 4; y++ {
		for x := 0; x < 4; x++ {
			opaque.SetNRGBA(x, y, color.NRGBA{R: 120, G: 180, B: 220, A: 255})
		}
	}
	if !isOpaqueImage(opaque) {
		t.Fatal("expected fully opaque image to report true")
	}
	dataURL, err := encodeJPEGDataURL(opaque, 92)
	if err != nil || !strings.HasPrefix(dataURL, "data:image/jpeg;base64,") {
		t.Fatalf("unexpected JPEG data URL: err=%v prefix=%q", err, dataURL[:min(len(dataURL), 32)])
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(dataURL, "data:image/jpeg;base64,"))
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := jpeg.Decode(bytes.NewReader(raw))
	if err != nil || decoded.Bounds().Dx() != 4 || decoded.Bounds().Dy() != 4 {
		t.Fatalf("failed to decode JPEG data URL: err=%v bounds=%v", err, decoded)
	}

	opaque.SetNRGBA(1, 1, color.NRGBA{R: 120, G: 180, B: 220, A: 128})
	if isOpaqueImage(opaque) {
		t.Fatal("expected image with semi-transparent pixel to report false")
	}
}

func TestPyramidCompositeEdgeAndRegionCrop(t *testing.T) {
	// 4000x3000 full canvas -> 160x120 preview uses compact mipmap edge.
	edge, srcArea, dstArea, ok := computePyramidCompEdge(4000, 3000, &PixelBounds{0, 0, 4000, 3000}, 160, 120)
	if !ok || edge != 200 || srcArea <= dstArea*4 {
		t.Fatalf("unexpected full-canvas pyramid calc: edge=%d src=%d dst=%d ok=%v", edge, srcArea, dstArea, ok)
	}
	// Multi-artboard document (3000x1500) requesting right-half artboard (1500x1500) at 160x160.
	edge, _, _, ok = computePyramidCompEdge(3000, 1500, &PixelBounds{1500, 0, 3000, 1500}, 160, 160)
	if !ok || edge != 400 {
		t.Fatalf("unexpected artboard pyramid calc: edge=%d ok=%v", edge, ok)
	}
	// High-res 2048px export must bypass the 1024px mipmap cap to keep full precision.
	if _, _, _, ok := computePyramidCompEdge(4000, 3000, &PixelBounds{0, 0, 4000, 3000}, 2048, 1536); ok {
		t.Fatal("expected 2048px target to bypass 1024px pyramid cap")
	}

	// Synthesize a 40x20 scaled composite representing a 4000x2000 doc:
	// left half pure red, right half semi-transparent blue.
	comp := image.NewNRGBA(image.Rect(0, 0, 40, 20))
	for y := 0; y < 20; y++ {
		for x := 0; x < 40; x++ {
			if x < 20 {
				comp.SetNRGBA(x, y, color.NRGBA{R: 240, G: 20, B: 10, A: 255})
			} else {
				comp.SetNRGBA(x, y, color.NRGBA{R: 0, G: 0, B: 200, A: 128})
			}
		}
	}
	docBounds := PixelBounds{0, 0, 4000, 2000}

	// Crop left artboard with alpha preserved (4 components).
	leftRes := extractScaledCompositeRegion(comp, docBounds, &PixelBounds{0, 0, 2000, 2000}, 10, 10, false)
	if leftRes == nil || leftRes.Width != 10 || leftRes.Height != 10 || leftRes.Components != 4 {
		t.Fatalf("unexpected left artboard result: %+v", leftRes)
	}
	if leftRes.Data[0] != 240 || leftRes.Data[1] != 20 || leftRes.Data[2] != 10 || leftRes.Data[3] != 255 {
		t.Fatalf("unexpected left artboard pixel: %v", leftRes.Data[:4])
	}

	// Crop right artboard with applyAlpha=true -> white-matted 3-channel RGB.
	rightRes := extractScaledCompositeRegion(comp, docBounds, &PixelBounds{2000, 0, 4000, 2000}, 10, 10, true)
	if rightRes == nil || rightRes.Width != 10 || rightRes.Height != 10 || rightRes.Components != 3 {
		t.Fatalf("unexpected right artboard result: %+v", rightRes)
	}
	// Semi-transparent blue (0, 0, 200, a=128) over white -> (~127, ~127, ~227).
	if rightRes.Data[0] < 120 || rightRes.Data[0] > 135 || rightRes.Data[2] < 220 {
		t.Fatalf("expected white-matted semi-transparent blue, got RGB=%v", rightRes.Data[:3])
	}
}

func TestNonOverlappingRegionAndNormalizeGrayAndSingularMatrix(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 10, 10))
	emptyColor := extractColorRegion(img, 0, 0, 10, 10, &PixelBounds{100, 100, 120, 120}, 10, 10, true, false)
	if emptyColor.Width != 0 || emptyColor.Height != 0 || len(emptyColor.Data) != 0 {
		t.Fatalf("expected empty result for non-overlapping color region, got %+v", emptyColor)
	}
	mask := image.NewGray(image.Rect(0, 0, 10, 10))
	emptyGray := extractGrayRegion(mask, 0, 0, &PixelBounds{100, 100, 120, 120}, 10, 10)
	if emptyGray.HasSelection || emptyGray.Width != 0 {
		t.Fatalf("expected empty result for non-overlapping gray region, got %+v", emptyGray)
	}

	// Pure green (0, 255, 0) must yield ~150 luma, not 0 (regression for R,R,R bug).
	gray, err := NormalizeGrayBuffer([]byte{0, 255, 0, 255}, 1, 1, 4)
	if err != nil || len(gray) != 1 || gray[0] < 145 || gray[0] > 155 {
		t.Fatalf("expected green luma ~150, got %v err=%v", gray, err)
	}

	// Singular matrix must fail cleanly instead of producing NaN / panicking.
	singular := [3][3]float64{{1, 2, 3}, {2, 4, 6}, {0, 0, 0}}
	if _, ok := invert(singular); ok {
		t.Fatal("expected singular matrix invert to return ok=false")
	}
}
