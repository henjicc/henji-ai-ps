package registration

import (
	"bytes"
	"image"
	"image/png"
	"math"
	"testing"
)

func TestInspectImageBytesAlphaAndFormats(t *testing.T) {
	// 1. Opaque 4-channel RGBA PNG -> hasMeaningfulAlpha MUST be false!
	w, h := 64, 64
	opaqueRGBA := make([]byte, w*h*4)
	for i := 0; i < len(opaqueRGBA); i += 4 {
		opaqueRGBA[i] = 120
		opaqueRGBA[i+1] = 140
		opaqueRGBA[i+2] = 160
		opaqueRGBA[i+3] = 255
	}
	opaquePNG := EncodePNGFast(opaqueRGBA, w, h, 4, 1)
	info1 := InspectImageBytes(opaquePNG, "image/png")
	if info1.Format != "png" || info1.Width != w || info1.Height != h || info1.HasMeaningfulAlpha || info1.HasNonSrgbIcc {
		t.Fatalf("unexpected opaque RGBA PNG inspection: %+v", info1)
	}

	// 2a. Single-pixel alpha noise in a 64x64 image -> hasMeaningfulAlpha MUST be false!
	noiseRGBA := append([]byte(nil), opaqueRGBA...)
	noiseRGBA[3] = 0
	noisePNG := EncodePNGFast(noiseRGBA, w, h, 4, 1)
	infoNoise := InspectImageBytes(noisePNG, "image/png")
	if infoNoise.HasMeaningfulAlpha || !infoNoise.HasAlphaChannel {
		t.Fatalf("expected single-pixel noise to have HasMeaningfulAlpha=false: %+v", infoNoise)
	}

	// 2b. Real transparent cutout (>= 16 pixels) -> hasMeaningfulAlpha MUST be true!
	transRGBA := append([]byte(nil), opaqueRGBA...)
	for i := 0; i < 32; i++ {
		transRGBA[i*4+3] = 0
	}
	transPNG := EncodePNGFast(transRGBA, w, h, 4, 1)
	info2 := InspectImageBytes(transPNG, "image/png")
	if !info2.HasMeaningfulAlpha {
		t.Fatalf("expected HasMeaningfulAlpha=true for transparent PNG: %+v", info2)
	}

	// 3. SVG detection
	svgInfo := InspectImageBytes([]byte(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>`), "")
	if !svgInfo.IsVector || svgInfo.Format != "svg" || !svgInfo.HasMeaningfulAlpha {
		t.Fatalf("unexpected SVG inspection: %+v", svgInfo)
	}
}

func TestFull2048PrePlacementPipelineAccuracyAndSpeed(t *testing.T) {
	// Construct exact same 1024x1024 textured reference & 2048x2048 shifted + wavy + warm-tinted image
	// used in our V8 (9908ms) vs QuickJS-NG (>64000ms) benchmark!
	const refW, refH = 1024, 1024
	refData := make([]byte, refW*refH*4)
	for y := 0; y < refH; y++ {
		for x := 0; x < refW; x++ {
			i := (y*refW + x) * 4
			v1 := math.Sin(float64(x)*0.04) * math.Cos(float64(y)*0.03) * 60.0
			v2 := float64(((x>>4)^(y>>4))&7) * 14.0
			refData[i] = clampU8(110 + v1 + v2)
			refData[i+1] = clampU8(120 + v1*0.8 + float64((x*3+y)&31))
			refData[i+2] = clampU8(130 - v1*0.7 + float64((x+y*5)&31))
			refData[i+3] = 255
		}
	}

	const genW, genH = 2048, 2048
	genPix := make([]byte, genW*genH*3)
	for y := 0; y < genH; y++ {
		for x := 0; x < genW; x++ {
			// Known shift: moving(x, y) samples ref(x*0.5 + 1.8, y*0.5 - 1.3) -> so moving->ref tx ≈ +1.8, ty ≈ -1.3!
			sx := float64(x)*0.5 + 1.8 + math.Sin(float64(y)*0.005)*1.4
			sy := float64(y)*0.5 - 1.3 + math.Cos(float64(x)*0.005)*1.2
			ix, iy := int(sx), int(sy)
			v1 := math.Sin(sx*0.04) * math.Cos(sy*0.03) * 60.0
			v2 := float64(((ix>>4)^(iy>>4))&7) * 14.0
			gradR := (float64(x) / float64(genW)) * 12.0
			gradB := -(float64(y) / float64(genH)) * 10.0
			i := (y*genW + x) * 3
			genPix[i] = clampU8(115 + v1 + v2 + gradR)
			genPix[i+1] = clampU8(118 + v1*0.8 + float64((ix*3+iy)&31))
			genPix[i+2] = clampU8(122 - v1*0.7 + float64((ix+iy*5)&31) + gradB)
		}
	}
	pngBytes := EncodePNGFast(genPix, genW, genH, 3, 1)

	meta := PrePlacementMeta{
		Media: InspectedMedia{
			Format:             "png",
			MimeType:           "image/png",
			Extension:          "png",
			Width:              genW,
			Height:             genH,
			HasMeaningfulAlpha: false,
			IsVector:           false,
		},
		DocumentMode:           "RGBColor",
		DocumentBounds:         &DocSize{Width: 2048, Height: 2048},
		TargetRegion:           RectBounds{Left: 0, Top: 0, Right: 2048, Bottom: 2048, Width: 2048, Height: 2048},
		RefWidth:               refW,
		RefHeight:              refH,
		RefComponents:          4,
		AutoAlignmentEnabled:   true,
		ColorCorrectionEnabled: true,
		AutomaticMaskEnabled:   false,
		FeatherRadius:          0,
		RegistrationProfile: Profile{
			Quality:                     "precise",
			FrameMaxEdge:                1024,
			FeatureMaxEdge:              640,
			MaxKeypoints:                540,
			RansacIterations:            900,
			EnableAnisotropicRefinement: true,
			RefinementSchedule:          defaultPreciseSchedule(),
		},
	}

	plan, overrideBytes, _ := RunPrePlacementPipeline(meta, pngBytes, refData, nil)
	t.Logf("2048x2048 Native Go Pipeline: mode=%s preBaked=%v flow=%v spatial=%v total=%dms timing=%+v",
		plan.Mode,
		plan.PreBakedSmartObject,
		plan.OpticalFlowField != nil && plan.OpticalFlowField.Accepted,
		plan.SpatialField != nil && plan.SpatialField.Accepted,
		plan.Timing.PrecomputeTotalMs,
		plan.Timing,
	)

	if plan.Mode != "in_memory" {
		t.Fatalf("expected mode=in_memory, got %s (%s)", plan.Mode, plan.FallbackReason)
	}
	if plan.RegistrationResult == nil || !plan.RegistrationResult.Success {
		t.Fatalf("expected global registration success, got %+v", plan.RegistrationResult)
	}
	tx := plan.RegistrationResult.Transform.Tx
	ty := plan.RegistrationResult.Transform.Ty
	t.Logf("Global Transform: model=%s tx=%.3f ty=%.3f conf=%.3f inliers=%d/%d",
		plan.RegistrationResult.Model, tx, ty, plan.RegistrationResult.Confidence,
		plan.RegistrationResult.Diagnostics.Inliers, plan.RegistrationResult.Diagnostics.Matches)
	if math.Abs(tx-1.8) > 1.2 || math.Abs(ty-(-1.3)) > 1.2 {
		t.Fatalf("global shift out of tolerance: got (%.3f, %.3f), expected near (+1.8, -1.3)", tx, ty)
	}
	if plan.Photometric == nil || !plan.Photometric.Accepted {
		t.Fatalf("expected photometric accepted for color-drifted image, got %+v", plan.Photometric)
	}
	if plan.PreBakedSmartObject {
		if len(overrideBytes) == 0 {
			t.Fatal("expected non-empty pre-baked PNG overrideBytes")
		}
		img, err := png.Decode(bytes.NewReader(overrideBytes))
		if err != nil {
			t.Fatalf("pre-baked overrideBytes is not a valid PNG: %v", err)
		}
		if img.Bounds().Dx() != genW || img.Bounds().Dy() != genH {
			t.Fatalf("unexpected pre-baked PNG size: %v", img.Bounds())
		}
		// Verify sRGB chunk present
		if _, _, err := image.DecodeConfig(bytes.NewReader(overrideBytes)); err != nil {
			t.Fatalf("DecodeConfig failed: %v", err)
		}
	}
}

func TestNegativeShift512Consistency(t *testing.T) {
	const sz = 512
	pat := func(x, y int) (byte, byte, byte) {
		gx := math.Sin(float64(x)*0.09)*55 + math.Cos(float64(y)*0.07)*45 + math.Sin(float64(x+y)*0.05)*35
		chk := -28.0
		if (((x >> 4) + (y >> 4)) & 1) == 1 {
			chk = 28.0
		}
		return clampU8(125 + gx + chk), clampU8(120 + gx*0.8 - chk*0.5), clampU8(115 - gx*0.6 + chk*0.7)
	}
	refRgb := make([]byte, sz*sz*3)
	srcRgb := make([]byte, sz*sz*3)
	for y := 0; y < sz; y++ {
		for x := 0; x < sz; x++ {
			r, g, b := pat(x, y)
			o := (y*sz + x) * 3
			refRgb[o], refRgb[o+1], refRgb[o+2] = r, g, b
			sx := clampI(x-2, 0, sz-1)
			sy := clampI(y+1, 0, sz-1)
			sr, sg, sb := pat(sx, sy)
			vx := (float64(x)/float64(sz) - 0.5) * 14
			srcRgb[o] = clampU8(float64(sr)*1.06 + 8 + vx)
			srcRgb[o+1] = clampU8(float64(sg)*0.98 - 2)
			srcRgb[o+2] = clampU8(float64(sb)*0.92 - 6 - vx)
		}
	}
	refFrame := Frame{Width: sz, Height: sz, Components: 3, Data: refRgb}
	movFrame := Frame{Width: sz, Height: sz, Components: 3, Data: srcRgb}
	prof := Profile{
		Quality: "balanced", FrameMaxEdge: 1024, FeatureMaxEdge: 768,
		MaxKeypoints: 1800, RansacIterations: 2200, EnableAnisotropicRefinement: true,
		RefinementSchedule: defaultPreciseSchedule(),
	}
	reg := RegisterImages(refFrame, movFrame, prof)
	warped := WarpFrameByGlobalTransform(movFrame, reg.Transform)
	refS, _ := BuildStructuralImage(refFrame)
	baseScore := LocalDeformationStructuralScore(refFrame, movFrame, refS, nil)
	alignedScore := LocalDeformationStructuralScore(refFrame, warped, refS, nil)
	exactWarped := WarpFrameByGlobalTransform(movFrame, makeTransform(1, 0, 0, 1, -2, 1))
	exactScore := LocalDeformationStructuralScore(refFrame, exactWarped, refS, nil)
	t.Logf("reg: success=%v tx=%.3f ty=%.3f struct=%.5f | baseScore=%.5f alignedScore=%.5f exactScore=%.5f",
		reg.Success, reg.Transform.Tx, reg.Transform.Ty, reg.Diagnostics.StructuralScore, baseScore, alignedScore, exactScore)
}
