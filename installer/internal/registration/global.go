package registration

import (
	"math"
	"math/bits"
	"runtime"
	"sort"
	"sync"
	"time"
)

const (
	briefDescWords  = 4
	briefDescBits   = briefDescWords * 32
	briefPatchRad   = 11
	huberThreshSq   = 0.0256 // 0.16^2
)

var (
	pyramidScales = [3]float64{1.0, 0.82, 0.67}
	briefPairs    = initBriefPairs()
)

func initBriefPairs() [briefDescBits * 4]int8 {
	var pairs [briefDescBits * 4]int8
	state := uint32(0x6d2b79f5)
	nextRand := func() float64 {
		state = uint32(int32(state^(state>>15))*int32(state|1)) + 0x9e3779b9
		state ^= state + uint32(int32(state^(state>>7))*int32(state|61))
		return float64(state^(state>>14)) / 4294967296.0
	}
	for i := 0; i < briefDescBits; i++ {
		for p := 0; p < 2; p++ {
			angle := nextRand() * math.Pi * 2
			radius := math.Sqrt(nextRand()) * briefPatchRad
			pairs[i*4+p*2] = int8(math.Round(math.Cos(angle) * radius))
			pairs[i*4+p*2+1] = int8(math.Round(math.Sin(angle) * radius))
		}
	}
	return pairs
}

type grayImage struct {
	width     int
	height    int
	data      []float32
	validMask []byte
}

type keypoint struct {
	x, y  float64
	score float64
	desc  [briefDescWords]uint32
}

type pointMatch struct {
	movX, movY float64
	refX, refY float64
	dist       int
}

type gradientField struct {
	width, height int
	gx, gy, mag   []float32
	seamX, seamY  []float32
	validMask     []byte
}

// RegisterImages executes global alignment (3-scale Harris+BRIEF+RANSAC + coarse-to-fine
// multi-core gradient-field structural refinement) matching src/core/registration/register-images.ts.
func RegisterImages(reference, moving Frame, profile Profile) RegistrationResult {
	started := time.Now()
	if reference.Width < 8 || reference.Height < 8 || moving.Width < 8 || moving.Height < 8 {
		return emptyRegResult(started, "invalid-frame-dimensions")
	}

	maxKeypoints := profile.MaxKeypoints
	if maxKeypoints <= 0 {
		maxKeypoints = 540
	}
	ransacIters := profile.RansacIterations
	if ransacIters <= 0 {
		ransacIters = 900
	}
	featureMaxEdge := profile.FeatureMaxEdge
	if featureMaxEdge <= 0 {
		featureMaxEdge = 640
	}
	schedule := profile.RefinementSchedule
	if len(schedule.TranslationSteps) == 0 {
		schedule = defaultPreciseSchedule()
	}

	refGrayData, ok1 := NormalizedLuminance(reference)
	movGrayData, ok2 := NormalizedLuminance(moving)
	if !ok1 || !ok2 {
		return emptyRegResult(started, "insufficient-valid-pixels")
	}
	refFull := grayImage{width: reference.Width, height: reference.Height, data: refGrayData, validMask: reference.ValidMask}
	movFull := grayImage{width: moving.Width, height: moving.Height, data: movGrayData, validMask: moving.ValidMask}

	longEdge := reference.Width
	if reference.Height > longEdge {
		longEdge = reference.Height
	}
	featScale := 1.0
	if longEdge > featureMaxEdge {
		featScale = float64(featureMaxEdge) / float64(longEdge)
	}
	refFeat := resizeGray(refFull, featScale)
	movFeat := resizeGray(movFull, featScale)

	// Detect keypoints in parallel for reference & moving feature pyramids.
	var refKps, movKps []keypoint
	var kpWg sync.WaitGroup
	kpWg.Add(2)
	go func() {
		defer kpWg.Done()
		refKps = detectPyramidKeypoints(refFeat, maxKeypoints)
	}()
	go func() {
		defer kpWg.Done()
		movKps = detectPyramidKeypoints(movFeat, maxKeypoints)
	}()
	kpWg.Wait()

	// Scale keypoint coordinates back to full analysis-frame pixel space.
	invFeatScale := 1.0 / featScale
	if featScale != 1.0 {
		for i := range refKps {
			refKps[i].x *= invFeatScale
			refKps[i].y *= invFeatScale
		}
		for i := range movKps {
			movKps[i].x *= invFeatScale
			movKps[i].y *= invFeatScale
		}
	}

	matches := matchKeypoints(refKps, movKps, 0.88)

	// Build refinement gradient fields in parallel (fine + coarse pyramid).
	var fineRef, fineMov, coarseRef, coarseMov gradientField
	var gfWg sync.WaitGroup
	gfWg.Add(2)
	go func() {
		defer gfWg.Done()
		fineRef = buildGradientField(refFull.data, refFull.width, refFull.height, refFull.validMask)
		if refFull.width >= 160 && refFull.height >= 160 {
			cg := downsampleGrayHalf(refFull)
			coarseRef = buildGradientField(cg.data, cg.width, cg.height, cg.validMask)
		}
	}()
	go func() {
		defer gfWg.Done()
		fineMov = buildGradientField(movFull.data, movFull.width, movFull.height, movFull.validMask)
		if movFull.width >= 160 && movFull.height >= 160 {
			cg := downsampleGrayHalf(movFull)
			coarseMov = buildGradientField(cg.data, cg.width, cg.height, cg.validMask)
		}
	}()
	gfWg.Wait()

	// RANSAC for translation / isotropic similarity / anisotropic scale (rotation disabled).
	const inlierThresh = 3.5
	const maxScaleChange = 0.40
	const maxAnisotropy = 0.08
	const minInliers = 14
	const minCoverage = 0.10

	bestTransform := identityTransform()
	bestModel := "identity"
	var inliers []pointMatch
	medianErr := math.Inf(1)

	if len(matches) >= 4 {
		candIso, isoInliers, isoMed := ransacTransform(matches, ransacIters, inlierThresh, maxScaleChange, false)
		bestTransform = candIso
		inliers = isoInliers
		medianErr = isoMed
		sx, sy, _, _ := candIso.scales()
		if math.Abs(sx-1) < 1e-4 && math.Abs(sy-1) < 1e-4 {
			bestModel = "translation"
		} else {
			bestModel = "similarity"
		}
		if profile.EnableAnisotropicRefinement && len(isoInliers) >= minInliers {
			if candAniso, ok := fitAnisotropicLS(isoInliers, maxScaleChange, maxAnisotropy); ok {
				anisoInl, anisoMed := evaluateInliers(matches, candAniso, inlierThresh)
				if len(anisoInl) >= len(isoInliers) && anisoMed <= isoMed+0.15 {
					bestTransform = candAniso
					inliers = anisoInl
					medianErr = anisoMed
					bestModel = "anisotropic"
				}
			}
		}
	}

	// Score initial transform vs identity before gradient refinement.
	identScore := structuralScoreParallel(fineRef, fineMov, identityTransform(), 2)
	seedScore := structuralScoreParallel(fineRef, fineMov, bestTransform, 2)
	if !isFinite(seedScore) || (len(inliers) < 6 && identScore > seedScore) {
		bestTransform = identityTransform()
		seedScore = identScore
		bestModel = "identity"
	}

	// Multi-level coarse-to-fine gradient-field structural refinement (isotropic & anisotropic).
	isoRefined, isoAfter, isoIters, isoConv := refineGradientField(
		fineRef, fineMov, coarseRef, coarseMov,
		bestTransform, schedule, false, maxScaleChange, maxAnisotropy,
	)

	chosenTransform := isoRefined
	chosenScore := isoAfter
	chosenIters := isoIters
	chosenConv := isoConv
	anisoAccepted := false
	anisoGain := 0.0

	if profile.EnableAnisotropicRefinement {
		// Isotropic pass already converged coarse shifts; refine anisotropic X/Y scale from step <= 0.25px.
		anisoSched := schedule
		startLvl := 0
		for startLvl < len(schedule.TranslationSteps)-1 && schedule.TranslationSteps[startLvl] > 0.25 {
			startLvl++
		}
		if startLvl > 0 {
			anisoSched.TranslationSteps = schedule.TranslationSteps[startLvl:]
			if len(schedule.ScaleSteps) > startLvl {
				anisoSched.ScaleSteps = schedule.ScaleSteps[startLvl:]
			}
			if len(schedule.ScoreStrides) > startLvl {
				anisoSched.ScoreStrides = schedule.ScoreStrides[startLvl:]
			}
		}
		anisoRefined, anisoAfter, anisoIters, anisoConv := refineGradientField(
			fineRef, fineMov, coarseRef, coarseMov,
			isoRefined, anisoSched, true, maxScaleChange, maxAnisotropy,
		)
		anisoGain = anisoAfter - isoAfter
		_, _, _, anisoRatio := anisoRefined.scales()
		if anisoRatio <= maxAnisotropy && anisoGain > 0.0015 {
			chosenTransform = anisoRefined
			chosenScore = anisoAfter
			chosenIters += anisoIters
			chosenConv = anisoConv
			anisoAccepted = true
			bestModel = "anisotropic"
		}
	}

	refinementAccepted := isFinite(chosenScore) && chosenScore >= seedScore-1e-4
	if !refinementAccepted {
		chosenTransform = bestTransform
		chosenScore = seedScore
	}

	// Re-evaluate final inliers & coverage against refined transform.
	if len(matches) > 0 {
		finalInl, finalMed := evaluateInliers(matches, chosenTransform, inlierThresh)
		if len(finalInl) >= len(inliers) {
			inliers = finalInl
			medianErr = finalMed
		}
	}

	sx, sy, sc, aniso := chosenTransform.scales()
	if !anisoAccepted && bestModel != "identity" {
		if math.Abs(sx-1) < 5e-4 && math.Abs(sy-1) < 5e-4 {
			bestModel = "translation"
		} else {
			bestModel = "similarity"
		}
	}

	coverage := computeInlierCoverage(inliers, reference.Width, reference.Height, reference.ValidMask, profile.UseValidMaskCoverage)
	inlierRatio := 0.0
	if len(matches) > 0 {
		inlierRatio = float64(len(inliers)) / float64(len(matches))
	}

	// Estimate changed fraction from residual luminance after alignment.
	changedFrac := estimateChangedFraction(refFull, movFull, chosenTransform)

	// Determine acceptance matching TS criteria (global or local-anchors or refinement-supported).
	success := false
	acceptMode := ""
	reason := ""
	if math.Abs(sc-1) > maxScaleChange || aniso > maxAnisotropy {
		reason = "scale-or-anisotropy-out-of-bounds"
	} else if len(inliers) >= minInliers && coverage >= minCoverage && chosenScore >= 0.30 {
		success = true
		acceptMode = "global"
	} else if len(inliers) >= 6 && chosenScore >= 0.42 && chosenScore >= identScore-0.005 {
		success = true
		acceptMode = "local-anchors"
	} else if chosenScore >= 0.55 && chosenScore > identScore+0.002 {
		success = true
		acceptMode = "local-anchors"
	} else {
		reason = "insufficient-geometric-support"
	}

	conf := clampF(
		0.45*clampF(chosenScore, 0, 1)+0.35*clampF(inlierRatio, 0, 1)+0.20*clampF(coverage*2.5, 0, 1),
		0, 1,
	)
	if !isFinite(medianErr) {
		medianErr = 0
	}

	elapsed := time.Since(started).Milliseconds()
	diag := RegistrationDiagnostics{
		ReferenceKeypoints:    len(refKps),
		MovingKeypoints:       len(movKps),
		Matches:               len(matches),
		Inliers:               len(inliers),
		InlierRatio:           inlierRatio,
		Coverage:              coverage,
		MedianError:           medianErr,
		StructuralScore:       chosenScore,
		ChangedFraction:       changedFrac,
		Scale:                 sc,
		ScaleX:                ptrFloat(sx),
		ScaleY:                ptrFloat(sy),
		Anisotropy:            ptrFloat(aniso),
		AnisotropicAccepted:   ptrBool(anisoAccepted),
		AnisotropicScoreGain:  ptrFloat(anisoGain),
		RotationDegrees:       0,
		TranslationX:          chosenTransform.Tx,
		TranslationY:          chosenTransform.Ty,
		ElapsedMs:             elapsed,
		RefinementScoreBefore: ptrFloat(seedScore),
		RefinementScoreAfter:  ptrFloat(chosenScore),
		RefinementIterations:  ptrInt(chosenIters),
		RefinementAccepted:    ptrBool(refinementAccepted),
		RefinementConverged:   ptrBool(chosenConv),
		FeatureFrameWidth:     ptrInt(refFeat.width),
		FeatureFrameHeight:    ptrInt(refFeat.height),
		RefinementFrameWidth:  ptrInt(refFull.width),
		RefinementFrameHeight: ptrInt(refFull.height),
		AcceptanceMode:        acceptMode,
		CaptureAttempts:       0,
		CaptureStable:         true,
		CaptureDifference:     0,
		Reason:                reason,
	}

	if !success {
		return RegistrationResult{
			Success:     false,
			Model:       "identity",
			Transform:   identityTransform(),
			Confidence:  conf,
			Diagnostics: diag,
		}
	}
	return RegistrationResult{
		Success:     true,
		Model:       bestModel,
		Transform:   chosenTransform,
		Confidence:  conf,
		Diagnostics: diag,
	}
}

func emptyRegResult(started time.Time, reason string) RegistrationResult {
	return RegistrationResult{
		Success:   false,
		Model:     "identity",
		Transform: identityTransform(),
		Diagnostics: RegistrationDiagnostics{
			ChangedFraction: 1,
			Scale:           1,
			ElapsedMs:       time.Since(started).Milliseconds(),
			CaptureStable:   true,
			Reason:          reason,
		},
	}
}

func defaultPreciseSchedule() RefinementSchedule {
	return RefinementSchedule{
		TranslationSteps:  []float64{1, 0.5, 0.25, 0.125, 0.0625, 0.03125},
		AngleStepsDegrees: []float64{0.08, 0.04, 0.02, 0.01, 0.005, 0.0025},
		ScaleSteps:        []float64{0.0015, 0.00075, 0.000375, 0.0001875, 0.00009375, 0.000046875},
		ScoreStrides:      []int{4, 4, 3, 3, 2, 2},
		MaxPassesPerLevel: 4,
	}
}

func isFinite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func resizeGray(src grayImage, scale float64) grayImage {
	if math.Abs(scale-1.0) < 1e-6 {
		return src
	}
	dstW := clampI(int(math.Round(float64(src.width)*scale)), 16, src.width)
	dstH := clampI(int(math.Round(float64(src.height)*scale)), 16, src.height)
	out := make([]float32, dstW*dstH)
	var outMask []byte
	if src.validMask != nil {
		outMask = make([]byte, dstW*dstH)
	}
	invScale := 1.0 / scale
	maxSX := src.width - 1
	maxSY := src.height - 1

	x0Arr := make([]int, dstW)
	x1Arr := make([]int, dstW)
	fxArr := make([]float32, dstW)
	mxArr := make([]int, dstW)
	for x := 0; x < dstW; x++ {
		sx := math.Min(float64(maxSX), (float64(x)+0.5)*invScale-0.5)
		x0 := 0
		if sx > 0 {
			x0 = int(math.Floor(sx))
		}
		x1 := x0 + 1
		if x1 > maxSX {
			x1 = maxSX
		}
		x0Arr[x], x1Arr[x] = x0, x1
		fxArr[x] = float32(sx - float64(x0))
		mxArr[x] = clampI(int(math.Round(sx)), 0, maxSX)
	}

	parallelFor(dstH, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			sy := math.Min(float64(maxSY), (float64(y)+0.5)*invScale-0.5)
			y0 := 0
			if sy > 0 {
				y0 = int(math.Floor(sy))
			}
			y1 := y0 + 1
			if y1 > maxSY {
				y1 = maxSY
			}
			fy := float32(sy - float64(y0))
			invFy := 1 - fy
			r0 := y0 * src.width
			r1 := y1 * src.width
			oRow := y * dstW
			mRow := clampI(int(math.Round(sy)), 0, maxSY) * src.width
			for x := 0; x < dstW; x++ {
				x0, x1 := x0Arr[x], x1Arr[x]
				fx := fxArr[x]
				invFx := 1 - fx
				top := src.data[r0+x0]*invFx + src.data[r0+x1]*fx
				bot := src.data[r1+x0]*invFx + src.data[r1+x1]*fx
				out[oRow+x] = top*invFy + bot*fy
				if outMask != nil {
					outMask[oRow+x] = src.validMask[mRow+mxArr[x]]
				}
			}
		}
	})
	return grayImage{width: dstW, height: dstH, data: out, validMask: outMask}
}

func downsampleGrayHalf(src grayImage) grayImage {
	nw := src.width / 2
	if nw < 8 {
		nw = 8
	}
	nh := src.height / 2
	if nh < 8 {
		nh = 8
	}
	out := make([]float32, nw*nh)
	var outMask []byte
	if src.validMask != nil {
		outMask = make([]byte, nw*nh)
	}
	w, h := src.width, src.height
	data, mask := src.data, src.validMask
	parallelFor(nh, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			sy := y * 2
			if sy > h-2 {
				sy = h - 2
			}
			for x := 0; x < nw; x++ {
				sx := x * 2
				if sx > w-2 {
					sx = w - 2
				}
				i00 := sy*w + sx
				i10 := i00 + 1
				i01 := i00 + w
				i11 := i01 + 1
				if mask == nil {
					out[y*nw+x] = (data[i00] + data[i10] + data[i01] + data[i11]) * 0.25
				} else {
					var sum float32
					cnt := 0
					if mask[i00] != 0 {
						sum += data[i00]
						cnt++
					}
					if mask[i10] != 0 {
						sum += data[i10]
						cnt++
					}
					if mask[i01] != 0 {
						sum += data[i01]
						cnt++
					}
					if mask[i11] != 0 {
						sum += data[i11]
						cnt++
					}
					if cnt > 0 {
						out[y*nw+x] = sum / float32(cnt)
						if cnt >= 3 {
							outMask[y*nw+x] = 255
						}
					}
				}
			}
		}
	})
	return grayImage{width: nw, height: nh, data: out, validMask: outMask}
}

func detectPyramidKeypoints(base grayImage, totalLimit int) []keypoint {
	limits := [3]int{
		int(math.Round(float64(totalLimit) * 0.50)),
		int(math.Round(float64(totalLimit) * 0.30)),
		totalLimit - int(math.Round(float64(totalLimit)*0.80)),
	}
	var all []keypoint
	for idx, sc := range pyramidScales {
		lvl := resizeGray(base, sc)
		smoothed := grayImage{
			width:     lvl.width,
			height:    lvl.height,
			data:      SmoothGray(lvl.data, lvl.width, lvl.height, lvl.validMask),
			validMask: lvl.validMask,
		}
		kps := detectHarrisLevel(smoothed, sc, limits[idx])
		all = append(all, kps...)
	}
	return all
}

func detectHarrisLevel(img grayImage, origScale float64, limit int) []keypoint {
	w, h := img.width, img.height
	margin := briefPatchRad + 3
	if w <= margin*2 || h <= margin*2 || limit <= 0 {
		return nil
	}
	data := img.data
	mask := img.validMask
	response := make([]float32, w*h)

	xEnd := w - margin
	yEnd := h - margin
	validRad := briefPatchRad + 1

	// Compute Harris corner response in parallel across horizontal stripes.
	var maxMu sync.Mutex
	var maxResp float32
	parallelFor(yEnd-margin, 32, func(sy0, ey0 int) {
		yStart := margin + sy0
		yStop := margin + ey0
		localMax := float32(0)
		for y := yStart; y < yStop; y++ {
			yRow := y * w
			topRow := (y - validRad) * w
			botRow := (y + validRad) * w
			for x := margin; x < xEnd; x++ {
				if mask != nil && (mask[yRow+x] == 0 ||
					mask[topRow+x-validRad] == 0 || mask[topRow+x+validRad] == 0 ||
					mask[botRow+x-validRad] == 0 || mask[botRow+x+validRad] == 0) {
					continue
				}
				var sxx, syy, sxy float64
				for oy := -1; oy <= 1; oy++ {
					rr := (y + oy) * w
					for ox := -1; ox <= 1; ox++ {
						idx := rr + x + ox
						gx := float64(data[idx+1] - data[idx-1])
						gy := float64(data[idx+w] - data[idx-w])
						sxx += gx * gx
						syy += gy * gy
						sxy += gx * gy
					}
				}
				trace := sxx + syy
				sc := float32(sxx*syy - sxy*sxy - 0.045*trace*trace)
				response[yRow+x] = sc
				if sc > localMax {
					localMax = sc
				}
			}
		}
		if localMax > 0 {
			maxMu.Lock()
			if localMax > maxResp {
				maxResp = localMax
			}
			maxMu.Unlock()
		}
	})

	if maxResp <= 0 {
		return nil
	}
	thresh := maxResp * 0.012
	type cand struct {
		x, y  float64
		score float32
	}
	var cands []cand
	for y := margin; y < yEnd; y += 2 {
		for x := margin; x < xEnd; x += 2 {
			sc := response[y*w+x]
			if sc <= thresh {
				continue
			}
			localMax := true
			for oy := -2; oy <= 2 && localMax; oy++ {
				rr := (y + oy) * w
				for ox := -2; ox <= 2; ox++ {
					if response[rr+x+ox] > sc {
						localMax = false
						break
					}
				}
			}
			if !localMax {
				continue
			}
			left := float64(response[y*w+x-1])
			right := float64(response[y*w+x+1])
			up := float64(response[(y-1)*w+x])
			down := float64(response[(y+1)*w+x])
			scf := float64(sc)
			subX, subY := 0.0, 0.0
			if dx := left - 2*scf + right; dx < -1e-9 {
				subX = clampF(0.5*(left-right)/dx, -0.5, 0.5)
			}
			if dy := up - 2*scf + down; dy < -1e-9 {
				subY = clampF(0.5*(up-down)/dy, -0.5, 0.5)
			}
			cands = append(cands, cand{x: float64(x) + subX, y: float64(y) + subY, score: sc})
		}
	}

	sort.Slice(cands, func(i, j int) bool { return cands[i].score > cands[j].score })

	const gridCols, gridRows = 8, 8
	perCell := (limit + gridCols*gridRows - 1) / (gridCols * gridRows)
	if perCell < 1 {
		perCell = 1
	}
	var counts [gridCols * gridRows]int
	out := make([]keypoint, 0, limit)
	invScale := 1.0 / origScale
	for _, c := range cands {
		col := clampI(int((c.x/float64(w))*gridCols), 0, gridCols-1)
		row := clampI(int((c.y/float64(h))*gridRows), 0, gridRows-1)
		cell := row*gridCols + col
		if counts[cell] >= perCell {
			continue
		}
		counts[cell]++
		out = append(out, keypoint{
			x:     c.x * invScale,
			y:     c.y * invScale,
			score: float64(c.score),
			desc:  describeBrief(img, c.x, c.y),
		})
		if len(out) >= limit {
			break
		}
	}
	return out
}

func describeBrief(img grayImage, fx, fy float64) [briefDescWords]uint32 {
	var desc [briefDescWords]uint32
	cx := int(math.Round(fx))
	cy := int(math.Round(fy))
	w := img.width
	data := img.data
	for i := 0; i < briefDescBits; i++ {
		ax := cx + int(briefPairs[i*4])
		ay := cy + int(briefPairs[i*4+1])
		bx := cx + int(briefPairs[i*4+2])
		by := cy + int(briefPairs[i*4+3])
		if data[ay*w+ax] > data[by*w+bx] {
			desc[i>>5] |= 1 << uint(i&31)
		}
	}
	return desc
}

func hammingDist(a, b [briefDescWords]uint32) int {
	return bits.OnesCount32(a[0]^b[0]) +
		bits.OnesCount32(a[1]^b[1]) +
		bits.OnesCount32(a[2]^b[2]) +
		bits.OnesCount32(a[3]^b[3])
}

func matchKeypoints(refKps, movKps []keypoint, ratioThresh float64) []pointMatch {
	if len(refKps) == 0 || len(movKps) == 0 {
		return nil
	}
	const maxHamming = 44
	bestRefForMov := make([]int, len(movKps))
	bestDistForMov := make([]int, len(movKps))
	for i := range bestRefForMov {
		bestRefForMov[i] = -1
	}

	parallelFor(len(movKps), 64, func(start, end int) {
		for mi := start; mi < end; mi++ {
			md := movKps[mi].desc
			bestD, secondD := 999, 999
			bestIdx := -1
			for ri := range refKps {
				d := hammingDist(md, refKps[ri].desc)
				if d < bestD {
					secondD = bestD
					bestD = d
					bestIdx = ri
				} else if d < secondD {
					secondD = d
				}
			}
			if bestIdx >= 0 && bestD <= maxHamming && (secondD == 0 || float64(bestD) <= float64(secondD)*ratioThresh) {
				bestRefForMov[mi] = bestIdx
				bestDistForMov[mi] = bestD
			}
		}
	})

	// Mutual/deduplicated best match per reference keypoint.
	bestMovForRef := make([]int, len(refKps))
	bestDistForRef := make([]int, len(refKps))
	for i := range bestMovForRef {
		bestMovForRef[i] = -1
		bestDistForRef[i] = 999
	}
	for mi, ri := range bestRefForMov {
		if ri < 0 {
			continue
		}
		if bestDistForMov[mi] < bestDistForRef[ri] {
			bestDistForRef[ri] = bestDistForMov[mi]
			bestMovForRef[ri] = mi
		}
	}

	matches := make([]pointMatch, 0, len(movKps)/2)
	for ri, mi := range bestMovForRef {
		if mi < 0 {
			continue
		}
		matches = append(matches, pointMatch{
			movX: movKps[mi].x,
			movY: movKps[mi].y,
			refX: refKps[ri].x,
			refY: refKps[ri].y,
			dist: bestDistForRef[ri],
		})
	}
	return matches
}

func evaluateInliers(matches []pointMatch, t SimilarityTransform, thresh float64) ([]pointMatch, float64) {
	a, b, c, d := t.components()
	threshSq := thresh * thresh
	inliers := make([]pointMatch, 0, len(matches))
	errs := make([]float64, 0, len(matches))
	for _, m := range matches {
		px := a*m.movX + c*m.movY + t.Tx
		py := b*m.movX + d*m.movY + t.Ty
		dx := px - m.refX
		dy := py - m.refY
		eSq := dx*dx + dy*dy
		if eSq <= threshSq {
			inliers = append(inliers, m)
			errs = append(errs, math.Sqrt(eSq))
		}
	}
	if len(errs) == 0 {
		return nil, math.Inf(1)
	}
	sort.Float64s(errs)
	return inliers, errs[len(errs)/2]
}

func fitIsotropicLS(pts []pointMatch, maxScaleChange float64) (SimilarityTransform, bool) {
	n := float64(len(pts))
	if n < 2 {
		return identityTransform(), false
	}
	var mx, my, rx, ry float64
	for _, p := range pts {
		mx += p.movX
		my += p.movY
		rx += p.refX
		ry += p.refY
	}
	mx /= n
	my /= n
	rx /= n
	ry /= n
	var num, den float64
	for _, p := range pts {
		dxM, dyM := p.movX-mx, p.movY-my
		dxR, dyR := p.refX-rx, p.refY-ry
		num += dxM*dxR + dyM*dyR
		den += dxM*dxM + dyM*dyM
	}
	if den < 1e-6 {
		return makeTransform(1, 0, 0, 1, rx-mx, ry-my), true
	}
	sc := num / den
	if !isFinite(sc) || math.Abs(sc-1) > maxScaleChange {
		return identityTransform(), false
	}
	return makeTransform(sc, 0, 0, sc, rx-sc*mx, ry-sc*my), true
}

func fitAnisotropicLS(pts []pointMatch, maxScaleChange, maxAniso float64) (SimilarityTransform, bool) {
	n := float64(len(pts))
	if n < 4 {
		return identityTransform(), false
	}
	var mx, my, rx, ry float64
	for _, p := range pts {
		mx += p.movX
		my += p.movY
		rx += p.refX
		ry += p.refY
	}
	mx /= n
	my /= n
	rx /= n
	ry /= n
	var numX, denX, numY, denY float64
	for _, p := range pts {
		dxM, dyM := p.movX-mx, p.movY-my
		dxR, dyR := p.refX-rx, p.refY-ry
		numX += dxM * dxR
		denX += dxM * dxM
		numY += dyM * dyR
		denY += dyM * dyM
	}
	if denX < 1e-3 || denY < 1e-3 {
		return identityTransform(), false
	}
	sx := numX / denX
	sy := numY / denY
	if !isFinite(sx) || !isFinite(sy) {
		return identityTransform(), false
	}
	if math.Abs(sx-1) > maxScaleChange || math.Abs(sy-1) > maxScaleChange {
		return identityTransform(), false
	}
	aniso := math.Abs(sx-sy) / math.Max(1e-6, math.Max(sx, sy))
	if aniso > maxAniso {
		return identityTransform(), false
	}
	return makeTransform(sx, 0, 0, sy, rx-sx*mx, ry-sy*my), true
}

func ransacTransform(matches []pointMatch, iters int, thresh, maxScaleChange float64, _ bool) (SimilarityTransform, []pointMatch, float64) {
	n := len(matches)
	if n == 0 {
		return identityTransform(), nil, math.Inf(1)
	}
	bestT := identityTransform()
	bestInl, bestMed := evaluateInliers(matches, bestT, thresh)

	state := uint32(0x12345678)
	nextInt := func(bound int) int {
		state = uint32(int32(state^(state>>15))*int32(state|1)) + 0x9e3779b9
		state ^= state + uint32(int32(state^(state>>7))*int32(state|61))
		return int(uint64(state) % uint64(bound))
	}

	// Test pure translations from top matches first.
	transTries := n
	if transTries > 120 {
		transTries = 120
	}
	for i := 0; i < transTries; i++ {
		m := matches[i]
		cand := makeTransform(1, 0, 0, 1, m.refX-m.movX, m.refY-m.movY)
		inl, med := evaluateInliers(matches, cand, thresh)
		if len(inl) > len(bestInl) || (len(inl) == len(bestInl) && med < bestMed) {
			bestT, bestInl, bestMed = cand, inl, med
		}
	}

	// Deterministic 2-point RANSAC for isotropic similarity (no rotation).
	for iter := 0; iter < iters && n >= 2; iter++ {
		i1 := nextInt(n)
		i2 := nextInt(n - 1)
		if i2 >= i1 {
			i2++
		}
		m1, m2 := matches[i1], matches[i2]
		dmx, dmy := m2.movX-m1.movX, m2.movY-m1.movY
		den := dmx*dmx + dmy*dmy
		if den < 16 {
			continue
		}
		drx, dry := m2.refX-m1.refX, m2.refY-m1.refY
		sc := (dmx*drx + dmy*dry) / den
		if !isFinite(sc) || math.Abs(sc-1) > maxScaleChange {
			continue
		}
		tx := 0.5 * ((m1.refX - sc*m1.movX) + (m2.refX - sc*m2.movX))
		ty := 0.5 * ((m1.refY - sc*m1.movY) + (m2.refY - sc*m2.movY))
		cand := makeTransform(sc, 0, 0, sc, tx, ty)
		inl, med := evaluateInliers(matches, cand, thresh)
		if len(inl) > len(bestInl) || (len(inl) == len(bestInl) && med < bestMed) {
			bestT, bestInl, bestMed = cand, inl, med
		}
	}

	if len(bestInl) >= 3 {
		if refit, ok := fitIsotropicLS(bestInl, maxScaleChange); ok {
			inl, med := evaluateInliers(matches, refit, thresh)
			if len(inl) >= len(bestInl) {
				bestT, bestInl, bestMed = refit, inl, med
			}
		}
	}
	return bestT, bestInl, bestMed
}

func computeInlierCoverage(inliers []pointMatch, w, h int, validMask []byte, useValidMask bool) float64 {
	if len(inliers) < 3 || w <= 0 || h <= 0 {
		return 0
	}
	minX, minY := math.Inf(1), math.Inf(1)
	maxX, maxY := math.Inf(-1), math.Inf(-1)
	for _, p := range inliers {
		if p.refX < minX {
			minX = p.refX
		}
		if p.refX > maxX {
			maxX = p.refX
		}
		if p.refY < minY {
			minY = p.refY
		}
		if p.refY > maxY {
			maxY = p.refY
		}
	}
	area := math.Max(0, maxX-minX) * math.Max(0, maxY-minY)
	denom := float64(w * h)
	if useValidMask && len(validMask) >= w*h {
		validCount := 0
		for i := 0; i < w*h; i++ {
			if validMask[i] != 0 {
				validCount++
			}
		}
		if validCount > 0 {
			denom = float64(validCount)
		}
	}
	return clampF(area/denom, 0, 1)
}

func estimateChangedFraction(ref, mov grayImage, t SimilarityTransform) float64 {
	a, b, c, d := t.components()
	det := a*d - b*c
	if math.Abs(det) < 1e-8 {
		return 1
	}
	invDet := 1.0 / det
	ia, ic, ib, id := d*invDet, -c*invDet, -b*invDet, a*invDet
	w, h := ref.width, ref.height
	changed, total := 0, 0
	const stride = 4
	for y := 4; y < h-4; y += stride {
		for x := 4; x < w-4; x += stride {
			idx := y*w + x
			if ref.validMask != nil && ref.validMask[idx] == 0 {
				continue
			}
			mx := int(math.Round(ia*(float64(x)-t.Tx) + ic*(float64(y)-t.Ty)))
			my := int(math.Round(ib*(float64(x)-t.Tx) + id*(float64(y)-t.Ty)))
			if mx < 0 || my < 0 || mx >= mov.width || my >= mov.height {
				continue
			}
			mIdx := my*mov.width + mx
			if mov.validMask != nil && mov.validMask[mIdx] == 0 {
				continue
			}
			total++
			if math.Abs(float64(ref.data[idx]-mov.data[mIdx])) > 0.32 {
				changed++
			}
		}
	}
	if total == 0 {
		return 1
	}
	return float64(changed) / float64(total)
}

func buildSeamTable(size int) []float32 {
	tbl := make([]float32, size)
	inv := 1.0 / math.Max(1, float64(size))
	invScale := -1.0 / 0.14
	for i := 0; i < size; i++ {
		d := math.Min(float64(i)*inv, float64(size-1-i)*inv)
		tbl[i] = float32(1.0 + 0.35*math.Exp(d*invScale))
	}
	return tbl
}

func buildGradientField(gray []float32, width, height int, mask []byte) gradientField {
	smoothed := SmoothGray(gray, width, height, mask)
	count := width * height
	gx := make([]float32, count)
	gy := make([]float32, count)
	mag := make([]float32, count)

	var sqSum float64
	validCount := 0
	var sumMu sync.Mutex

	parallelFor(height-2, 64, func(sy0, ey0 int) {
		var lSq float64
		lCnt := 0
		for y := 1 + sy0; y < 1+ey0; y++ {
			row := y * width
			for x := 1; x < width-1; x++ {
				idx := row + x
				if mask != nil && (mask[idx] == 0 || mask[idx-1] == 0 || mask[idx+1] == 0 || mask[idx-width] == 0 || mask[idx+width] == 0) {
					continue
				}
				dx := (smoothed[idx+1] - smoothed[idx-1]) * 0.5
				dy := (smoothed[idx+width] - smoothed[idx-width]) * 0.5
				mSq := float64(dx*dx + dy*dy)
				gx[idx] = dx
				gy[idx] = dy
				mag[idx] = float32(math.Sqrt(mSq))
				lSq += mSq
				lCnt++
			}
		}
		sumMu.Lock()
		sqSum += lSq
		validCount += lCnt
		sumMu.Unlock()
	})

	rms := math.Sqrt(sqSum / math.Max(1, float64(validCount)))
	norm := float32(math.Max(0.25, rms*6.0))
	invNorm := 1.0 / norm
	clipThresh := norm * 1.5

	parallelFor(height, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			row := y * width
			for x := 0; x < width; x++ {
				i := row + x
				m := mag[i]
				if m <= 0 {
					continue
				}
				if m > clipThresh {
					sc := 1.5 / m
					gx[i] *= sc
					gy[i] *= sc
					mag[i] = 1.5
				} else {
					gx[i] *= invNorm
					gy[i] *= invNorm
					mag[i] = m * invNorm
				}
			}
		}
	})

	return gradientField{
		width:     width,
		height:    height,
		gx:        gx,
		gy:        gy,
		mag:       mag,
		seamX:     buildSeamTable(width),
		seamY:     buildSeamTable(height),
		validMask: mask,
	}
}

// structuralScoreParallel evaluates the exact seam-weighted Huber signed-gradient
// structural score across CPU cores (~150x faster than QuickJS-NG!).
func structuralScoreParallel(ref, mov gradientField, t SimilarityTransform, stride int) float64 {
	if stride < 1 {
		stride = 1
	}
	a, b, c, d := t.components()
	det := a*d - b*c
	if math.Abs(det) < 1e-8 {
		return math.Inf(-1)
	}
	invDet := 1.0 / det
	ia, ic, ib, id := d*invDet, -c*invDet, -b*invDet, a*invDet
	ttx, tty := t.Tx, t.Ty

	refW, refH := ref.width, ref.height
	movW, movH := mov.width, mov.height
	maxMovX, maxMovY := movW-1, movH-1
	if refW < 8 || refH < 8 {
		return math.Inf(-1)
	}

	// Precompute Y rows to iterate.
	yCount := (refH - 6 + stride - 1) / stride
	if yCount <= 0 {
		return math.Inf(-1)
	}

	// Axis-aligned fast path (b==0 && c==0, rotation disabled).
	axisAligned := ib == 0 && ic == 0 && ia > 0
	var colX, colX0 []int
	var colFx, colSeam []float32
	if axisAligned {
		baseMx := -ia * ttx
		colX = make([]int, 0, refW/stride+1)
		colX0 = make([]int, 0, refW/stride+1)
		colFx = make([]float32, 0, refW/stride+1)
		colSeam = make([]float32, 0, refW/stride+1)
		for x := 3; x < refW-3; x += stride {
			mx := ia*float64(x) + baseMx
			x0 := int(math.Floor(mx))
			if x0 < 0 || x0 >= maxMovX {
				continue
			}
			colX = append(colX, x)
			colX0 = append(colX0, x0)
			colFx = append(colFx, float32(mx-float64(x0)))
			colSeam = append(colSeam, ref.seamX[x])
		}
		if len(colX) == 0 {
			return math.Inf(-1)
		}
	}

	type acc struct {
		errSum, wSum float64
		samples      int
	}
	workers := runtime.GOMAXPROCS(0)
	if workers > 12 {
		workers = 12
	}
	if yCount < 64 {
		workers = 1
	}
	parts := make([]acc, workers)
	chunk := (yCount + workers - 1) / workers

	runWorker := func(wi, sIdx, eIdx int) {
		var wErr, wSum float64
		samples := 0
		refGx, refGy, refMag, refMask := ref.gx, ref.gy, ref.mag, ref.validMask
		movGx, movGy, movMag, movMask := mov.gx, mov.gy, mov.mag, mov.validMask
		seamY := ref.seamY

		for yi := sIdx; yi < eIdx; yi++ {
			y := 3 + yi*stride
			if y >= refH-3 {
				break
			}
			refRow := y * refW
			syWeight := float64(seamY[y])
			if axisAligned {
				my := id * (float64(y) - tty)
				y0 := int(math.Floor(my))
				if y0 < 0 || y0 >= maxMovY {
					continue
				}
				fy := float32(my - float64(y0))
				invFy := 1 - fy
				movRow0 := y0 * movW
				movRow1 := movRow0 + movW
				if refMask == nil && movMask == nil {
					for ci, x := range colX {
						x0 := colX0[ci]
						refIdx := refRow + x
						i00 := movRow0 + x0
						i10 := i00 + 1
						i01 := movRow1 + x0
						i11 := i01 + 1
						fx := colFx[ci]
						invFx := 1 - fx
						w00 := invFx * invFy
						w10 := fx * invFy
						w01 := invFx * fy
						w11 := fx * fy
						mgx := movGx[i00]*w00 + movGx[i10]*w10 + movGx[i01]*w01 + movGx[i11]*w11
						mgy := movGy[i00]*w00 + movGy[i10]*w10 + movGy[i01]*w01 + movGy[i11]*w11
						mmag := movMag[i00]*w00 + movMag[i10]*w10 + movMag[i01]*w01 + movMag[i11]*w11
						ex := float64(refGx[refIdx] - mgx)
						ey := float64(refGy[refIdx] - mgy)
						resSq := ex*ex + ey*ey
						robW := 1.0
						if resSq > huberThreshSq {
							robW = 0.16 / math.Sqrt(resSq)
						}
						rMag := refMag[refIdx]
						sMag := rMag
						if mmag > sMag {
							sMag = mmag
						}
						sxW := float64(colSeam[ci])
						seamW := sxW
						if syWeight > seamW {
							seamW = syWeight
						}
						wt := robW * (0.05 + float64(sMag)) * seamW
						wErr += wt * resSq
						wSum += wt
						samples++
					}
				} else {
					for ci, x := range colX {
						refIdx := refRow + x
						if refMask != nil && refMask[refIdx] == 0 {
							continue
						}
						x0 := colX0[ci]
						i00 := movRow0 + x0
						i10 := i00 + 1
						i01 := movRow1 + x0
						i11 := i01 + 1
						if movMask != nil && (movMask[i00] == 0 || movMask[i10] == 0 || movMask[i01] == 0 || movMask[i11] == 0) {
							continue
						}
						fx := colFx[ci]
						invFx := 1 - fx
						w00 := invFx * invFy
						w10 := fx * invFy
						w01 := invFx * fy
						w11 := fx * fy
						mgx := movGx[i00]*w00 + movGx[i10]*w10 + movGx[i01]*w01 + movGx[i11]*w11
						mgy := movGy[i00]*w00 + movGy[i10]*w10 + movGy[i01]*w01 + movGy[i11]*w11
						mmag := movMag[i00]*w00 + movMag[i10]*w10 + movMag[i01]*w01 + movMag[i11]*w11
						ex := float64(refGx[refIdx] - mgx)
						ey := float64(refGy[refIdx] - mgy)
						resSq := ex*ex + ey*ey
						robW := 1.0
						if resSq > huberThreshSq {
							robW = 0.16 / math.Sqrt(resSq)
						}
						rMag := refMag[refIdx]
						sMag := rMag
						if mmag > sMag {
							sMag = mmag
						}
						sxW := float64(colSeam[ci])
						seamW := sxW
						if syWeight > seamW {
							seamW = syWeight
						}
						wt := robW * (0.05 + float64(sMag)) * seamW
						wErr += wt * resSq
						wSum += wt
						samples++
					}
				}
			} else {
				for x := 3; x < refW-3; x += stride {
					refIdx := refRow + x
					if refMask != nil && refMask[refIdx] == 0 {
						continue
					}
					mx := ia*(float64(x)-ttx) + ic*(float64(y)-tty)
					my := ib*(float64(x)-ttx) + id*(float64(y)-tty)
					x0 := int(math.Floor(mx))
					y0 := int(math.Floor(my))
					if x0 < 0 || x0 >= maxMovX || y0 < 0 || y0 >= maxMovY {
						continue
					}
					i00 := y0*movW + x0
					i10 := i00 + 1
					i01 := i00 + movW
					i11 := i01 + 1
					if movMask != nil && (movMask[i00] == 0 || movMask[i10] == 0 || movMask[i01] == 0 || movMask[i11] == 0) {
						continue
					}
					fx := float32(mx - float64(x0))
					fy := float32(my - float64(y0))
					invFx, invFy := 1-fx, 1-fy
					w00, w10, w01, w11 := invFx*invFy, fx*invFy, invFx*fy, fx*fy
					mgx := movGx[i00]*w00 + movGx[i10]*w10 + movGx[i01]*w01 + movGx[i11]*w11
					mgy := movGy[i00]*w00 + movGy[i10]*w10 + movGy[i01]*w01 + movGy[i11]*w11
					mmag := movMag[i00]*w00 + movMag[i10]*w10 + movMag[i01]*w01 + movMag[i11]*w11
					ex := float64(refGx[refIdx] - mgx)
					ey := float64(refGy[refIdx] - mgy)
					resSq := ex*ex + ey*ey
					robW := 1.0
					if resSq > huberThreshSq {
						robW = 0.16 / math.Sqrt(resSq)
					}
					rMag := refMag[refIdx]
					sMag := rMag
					if mmag > sMag {
						sMag = mmag
					}
					sxW := float64(ref.seamX[x])
					seamW := sxW
					if syWeight > seamW {
						seamW = syWeight
					}
					wt := robW * (0.05 + float64(sMag)) * seamW
					wErr += wt * resSq
					wSum += wt
					samples++
				}
			}
		}
		parts[wi] = acc{errSum: wErr, wSum: wSum, samples: samples}
	}

	if workers == 1 {
		runWorker(0, 0, yCount)
	} else {
		var wg sync.WaitGroup
		for w := 0; w < workers; w++ {
			s := w * chunk
			if s >= yCount {
				continue
			}
			e := s + chunk
			if e > yCount {
				e = yCount
			}
			wg.Add(1)
			go func(wi, s0, e0 int) {
				defer wg.Done()
				runWorker(wi, s0, e0)
			}(w, s, e)
		}
		wg.Wait()
	}

	var totErr, totW float64
	totSamples := 0
	for _, p := range parts {
		totErr += p.errSum
		totW += p.wSum
		totSamples += p.samples
	}
	if totSamples < 120 || totW <= 0 {
		return math.Inf(-1)
	}
	return 1.0 - math.Sqrt(totErr/totW)
}

type centeredParams struct {
	logScaleX, logScaleY float64
	dx, dy               float64
}

func toCentered(t SimilarityTransform, w, h int) centeredParams {
	cx, cy := float64(w)*0.5, float64(h)*0.5
	sx, sy, _, _ := t.scales()
	a, b, c, d := t.components()
	return centeredParams{
		logScaleX: math.Log(math.Max(1e-6, sx)),
		logScaleY: math.Log(math.Max(1e-6, sy)),
		dx:        a*cx + c*cy + t.Tx - cx,
		dy:        b*cx + d*cy + t.Ty - cy,
	}
}

func fromCentered(p centeredParams, w, h int) SimilarityTransform {
	sx := math.Exp(p.logScaleX)
	sy := math.Exp(p.logScaleY)
	cx, cy := float64(w)*0.5, float64(h)*0.5
	return makeTransform(sx, 0, 0, sy, cx+p.dx-sx*cx, cy+p.dy-sy*cy)
}

// refineGradientField performs multi-level coarse-to-fine coordinate-descent refinement
// over centered (dx, dy, logScaleX, logScaleY) using parallel structuralScore evaluations.
func refineGradientField(
	fineRef, fineMov, coarseRef, coarseMov gradientField,
	initial SimilarityTransform,
	schedule RefinementSchedule,
	anisotropic bool,
	maxScaleChange, maxAniso float64,
) (SimilarityTransform, float64, int, bool) {
	w, h := fineRef.width, fineRef.height
	cur := toCentered(initial, w, h)
	if !anisotropic {
		avg := 0.5 * (cur.logScaleX + cur.logScaleY)
		cur.logScaleX, cur.logScaleY = avg, avg
	}

	minLogS := math.Log(math.Max(0.2, 1.0-maxScaleChange))
	maxLogS := math.Log(1.0 + maxScaleChange)
	clampParams := func(p centeredParams) centeredParams {
		p.logScaleX = clampF(p.logScaleX, minLogS, maxLogS)
		p.logScaleY = clampF(p.logScaleY, minLogS, maxLogS)
		if !anisotropic {
			avg := 0.5 * (p.logScaleX + p.logScaleY)
			p.logScaleX, p.logScaleY = avg, avg
		} else if diff := p.logScaleX - p.logScaleY; math.Abs(diff) > maxAniso {
			mid := 0.5 * (p.logScaleX + p.logScaleY)
			half := 0.5 * maxAniso
			if diff > 0 {
				p.logScaleX, p.logScaleY = mid+half, mid-half
			} else {
				p.logScaleX, p.logScaleY = mid-half, mid+half
			}
		}
		return p
	}

	levels := len(schedule.TranslationSteps)
	maxPasses := schedule.MaxPassesPerLevel
	if maxPasses <= 0 {
		maxPasses = 4
	}
	transOnlyFrom := -1
	if schedule.TranslationOnlyFromLevel != nil {
		transOnlyFrom = *schedule.TranslationOnlyFromLevel
	}

	iters := 0
	converged := true

	for lvl := 0; lvl < levels; lvl++ {
		tStep := schedule.TranslationSteps[lvl]
		sStep := 0.0
		if lvl < len(schedule.ScaleSteps) {
			sStep = schedule.ScaleSteps[lvl]
		}
		if transOnlyFrom >= 0 && lvl >= transOnlyFrom {
			sStep = 0
		}
		stride := 2
		if lvl < len(schedule.ScoreStrides) && schedule.ScoreStrides[lvl] > 0 {
			stride = schedule.ScoreStrides[lvl]
		}

		// Use half-res coarse gradient field on the coarsest levels (step >= 0.5px) for extra speed!
		useCoarse := tStep >= 0.5 && coarseRef.width > 0 && coarseMov.width > 0
		var evalField func(p centeredParams) float64
		if useCoarse {
			cStride := stride / 2
			if cStride < 1 {
				cStride = 1
			}
			scaleRatioX := float64(coarseRef.width) / float64(w)
			scaleRatioY := float64(coarseRef.height) / float64(h)
			evalField = func(p centeredParams) float64 {
				cp := centeredParams{
					logScaleX: p.logScaleX,
					logScaleY: p.logScaleY,
					dx:        p.dx * scaleRatioX,
					dy:        p.dy * scaleRatioY,
				}
				return structuralScoreParallel(coarseRef, coarseMov, fromCentered(cp, coarseRef.width, coarseRef.height), cStride)
			}
		} else {
			evalField = func(p centeredParams) float64 {
				return structuralScoreParallel(fineRef, fineMov, fromCentered(p, w, h), stride)
			}
		}

		curScore := evalField(cur)
		levelMoved := false
		for pass := 0; pass < maxPasses; pass++ {
			improved := false
			// 1. Translation X
			for _, dir := range [2]float64{-1, 1} {
				cand := cur
				cand.dx += dir * tStep
				iters++
				if sc := evalField(cand); sc > curScore+1e-6 {
					cur, curScore, improved = cand, sc, true
					break
				}
			}
			// 2. Translation Y
			for _, dir := range [2]float64{-1, 1} {
				cand := cur
				cand.dy += dir * tStep
				iters++
				if sc := evalField(cand); sc > curScore+1e-6 {
					cur, curScore, improved = cand, sc, true
					break
				}
			}
			// 3. Scale
			if sStep > 0 {
				if !anisotropic {
					for _, dir := range [2]float64{-1, 1} {
						cand := cur
						cand.logScaleX += dir * sStep
						cand.logScaleY += dir * sStep
						cand = clampParams(cand)
						iters++
						if sc := evalField(cand); sc > curScore+1e-6 {
							cur, curScore, improved = cand, sc, true
							break
						}
					}
				} else {
					for _, dir := range [2]float64{-1, 1} {
						cand := cur
						cand.logScaleX += dir * sStep
						cand = clampParams(cand)
						iters++
						if sc := evalField(cand); sc > curScore+1e-6 {
							cur, curScore, improved = cand, sc, true
							break
						}
					}
					for _, dir := range [2]float64{-1, 1} {
						cand := cur
						cand.logScaleY += dir * sStep
						cand = clampParams(cand)
						iters++
						if sc := evalField(cand); sc > curScore+1e-6 {
							cur, curScore, improved = cand, sc, true
							break
						}
					}
				}
			}
			if !improved {
				break
			}
			levelMoved = true
			if pass == maxPasses-1 {
				converged = false
			}
		}
		_ = levelMoved
	}

	finalT := fromCentered(cur, w, h)
	finalScore := structuralScoreParallel(fineRef, fineMov, finalT, 2)
	return finalT, finalScore, iters, converged
}
