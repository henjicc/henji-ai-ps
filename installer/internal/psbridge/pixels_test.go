package psbridge

import (
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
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
