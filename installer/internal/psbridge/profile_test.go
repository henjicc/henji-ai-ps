package psbridge

import (
	"encoding/binary"
	"image"
	"image/color"
	"math"
	"testing"
)

// adobeRGB builds a minimal profile from the published Adobe RGB (1998) numbers.
func adobeRGB() []byte {
	b := make([]byte, 128)
	copy(b[16:], "RGB XYZ ")
	b = binary.BigEndian.AppendUint32(b, 6)
	offset := uint32(132 + 6*12)
	var data []byte
	tag := func(name string, body []byte) {
		b = append(b, name...)
		b = binary.BigEndian.AppendUint32(b, offset+uint32(len(data)))
		b = binary.BigEndian.AppendUint32(b, uint32(len(body)))
		data = append(data, body...)
	}
	for i, xyz := range [][3]float64{{0.60974, 0.31111, 0.01947}, {0.20528, 0.62567, 0.06087}, {0.14919, 0.06322, 0.74457}} {
		body := []byte("XYZ \x00\x00\x00\x00")
		for _, v := range xyz {
			body = binary.BigEndian.AppendUint32(body, uint32(math.Round(v*65536)))
		}
		tag("rgb"[i:i+1]+"XYZ", body)
		tag("rgb"[i:i+1]+"TRC", []byte("curv\x00\x00\x00\x00\x00\x00\x00\x01\x02\x33"))
	}
	return append(b, data...)
}

func TestProfileConversion(t *testing.T) {
	p, err := parseProfile(adobeRGB())
	if err != nil {
		t.Fatal(err)
	}
	src := image.NewNRGBA(image.Rect(0, 0, 4, 1))
	colors := []color.NRGBA{{0, 255, 0, 255}, {200, 60, 40, 128}, {128, 128, 128, 255}, {3, 2, 1, 255}}
	for i, c := range colors {
		src.SetNRGBA(i, 0, c)
	}
	wide := p.fromSRGB(src, true)
	// Reference: pure sRGB green is 144, 255, 60 in Adobe RGB (1998); published matrices differ in the last digit.
	if r, g, b, _ := wide.At(0, 0).RGBA(); r/257 != 144 || g/257 < 254 || b/257 < 59 || b/257 > 61 {
		t.Errorf("green became %d %d %d", r/257, g/257, b/257)
	}
	back := p.toSRGB(wide, false).(*image.NRGBA)
	for i, want := range colors {
		if got := back.NRGBAAt(i, 0); got != want {
			t.Errorf("%v came back as %v", want, got)
		}
	}
	if srgb.toSRGB(src, true) != image.Image(src) {
		t.Error("sRGB pixels were converted")
	}
	if _, err := parseProfile(adobeRGB()[:200]); err == nil {
		t.Error("truncated profile was accepted")
	}
}
