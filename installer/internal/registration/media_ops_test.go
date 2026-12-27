package registration

import (
	"bytes"
	"image/jpeg"
	"testing"
	"time"
)

func TestNativeMediaOpsSpeedAndAccuracy(t *testing.T) {
	// 1. EncodeJPEGFast on 2048x2048 RGB (3-ch) and RGBA (4-ch)
	const w, h = 2048, 2048
	rgb := make([]byte, w*h*3)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			o := (y*w + x) * 3
			rgb[o] = byte((x * 3 + y) & 255)
			rgb[o+1] = byte((x + y*5) & 255)
			rgb[o+2] = byte((x ^ y) & 255)
		}
	}
	t0 := time.Now()
	jpg := EncodeJPEGFast(rgb, w, h, 3, 92)
	jpgMs := time.Since(t0).Milliseconds()
	if len(jpg) < 1000 || jpg[0] != 0xFF || jpg[1] != 0xD8 {
		t.Fatalf("invalid JPEG output len=%d", len(jpg))
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(jpg))
	if err != nil || cfg.Width != w || cfg.Height != h {
		t.Fatalf("DecodeConfig failed: %v (%+v)", err, cfg)
	}

	// 2. DecodePNGToRGBA + BoxDownscaleRGBA on 2048x2048 -> 1024x1024
	pngBytes := EncodePNGFast(rgb, w, h, 3, 1)
	t1 := time.Now()
	decRGBA, dw, dh, sw, sh, ok := DecodePNGToRGBA(pngBytes, 1024)
	decMs := time.Since(t1).Milliseconds()
	if !ok || dw != 1024 || dh != 1024 || sw != w || sh != h || len(decRGBA) != 1024*1024*4 {
		t.Fatalf("DecodePNGToRGBA failed: ok=%v %dx%d src=%dx%d len=%d", ok, dw, dh, sw, sh, len(decRGBA))
	}

	// 3. Wide-gamut sRGB -> Display P3 conversion + iCCP verification
	t2 := time.Now()
	p3Png := ConvertSRGBPNGForTargetProfile(pngBytes, "Display P3")
	p3Ms := time.Since(t2).Milliseconds()
	if bytes.Equal(p3Png, pngBytes) {
		t.Fatal("expected Display P3 conversion to modify PNG bytes")
	}
	if !bytes.Contains(p3Png, []byte("iCCPDisplay P3\x00")) {
		t.Fatal("expected embedded Display P3 iCCP chunk")
	}
	if bytes.Contains(p3Png, []byte("sRGB")) {
		t.Fatal("PNG must not keep sRGB chunk after iCCP replacement")
	}
	// Idempotency check: re-converting an already-tagged PNG returns untouched bytes
	if !bytes.Equal(ConvertSRGBPNGForTargetProfile(p3Png, "Display P3"), p3Png) {
		t.Fatal("expected wide-gamut conversion to be idempotent")
	}
	// sRGB target returns untouched bytes
	if !bytes.Equal(ConvertSRGBPNGForTargetProfile(pngBytes, "sRGB IEC61966-2.1"), pngBytes) {
		t.Fatal("expected sRGB target profile to return bytes untouched")
	}

	// 4. OutpaintMirrorBlur on 1024x1024 (with 640x640 interior validRect preserved bit-for-bit)
	const ow, oh = 1024, 1024
	inRGBA := make([]byte, ow*oh*4)
	for i := 0; i < len(inRGBA); i += 4 {
		inRGBA[i] = 180
		inRGBA[i+1] = 110
		inRGBA[i+2] = 60
		inRGBA[i+3] = 255
	}
	t3 := time.Now()
	blurred := OutpaintMirrorBlur(inRGBA, ow, oh, 192, 192, 832, 832)
	blurMs := time.Since(t3).Milliseconds()
	if len(blurred) != len(inRGBA) {
		t.Fatalf("OutpaintMirrorBlur len mismatch: %d", len(blurred))
	}
	// Core pixel preserved exact:
	coreOff := (500*ow + 500) * 4
	if blurred[coreOff] != 180 || blurred[coreOff+1] != 110 || blurred[coreOff+2] != 60 {
		t.Fatalf("core pixel altered: %v", blurred[coreOff:coreOff+4])
	}

	// 5. UpscaleGrayscaleMask 512x512 -> 2048x2048
	smallMask := make([]byte, 512*512)
	for y := 128; y < 384; y++ {
		for x := 128; x < 384; x++ {
			smallMask[y*512+x] = 255
		}
	}
	t4 := time.Now()
	upMask := UpscaleGrayscaleMask(smallMask, 512, 512, 2048, 2048)
	upMs := time.Since(t4).Milliseconds()
	if len(upMask) != 2048*2048 || upMask[1024*2048+1024] != 255 || upMask[0] != 0 {
		t.Fatalf("UpscaleGrayscaleMask mismatch")
	}

	t.Logf("Native Go Media Ops (2048x2048): encodeJpeg=%dms decodePng+downscale=%dms wideGamutP3=%dms outpaintMirrorBlur(1024)=%dms upscaleMask(2048)=%dms",
		jpgMs, decMs, p3Ms, blurMs, upMs)
}
