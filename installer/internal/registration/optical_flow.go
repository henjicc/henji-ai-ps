package registration

import (
	"math"
	"sort"
	"sync"
)

const (
	flowMinAnchors        = 12
	flowMinAnchoredFrac   = 0.20
	flowMinAnchoredSides  = 2
	flowMinPeakDisp       = 0.35
	flowMaxFrameDisp      = 8.0
	flowMinJacobianDet    = 0.55
	flowMinStructuralGain = 0.002
)

type flowAnchor struct {
	gx, gy     int
	nx, ny     float64
	dx, dy     float64
	score      float64
	weight     float64
	validation bool
	accepted   bool
}

func medianF64(vals []float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	cp := make([]float64, len(vals))
	copy(cp, vals)
	sort.Float64s(cp)
	m := len(cp) / 2
	if len(cp)%2 == 1 {
		return cp[m]
	}
	return 0.5 * (cp[m-1] + cp[m])
}

func sampleFlowDisplacement(gridW, gridH int, disp []float32, nx, ny float64) (float64, float64) {
	gx := clampF(nx*float64(gridW-1), 0, float64(gridW-1))
	gy := clampF(ny*float64(gridH-1), 0, float64(gridH-1))
	x0 := int(math.Floor(gx))
	y0 := int(math.Floor(gy))
	x1 := clampI(x0+1, 0, gridW-1)
	y1 := clampI(y0+1, 0, gridH-1)
	fx := gx - float64(x0)
	fy := gy - float64(y0)
	i00 := (y0*gridW + x0) * 2
	i10 := (y0*gridW + x1) * 2
	i01 := (y1*gridW + x0) * 2
	i11 := (y1*gridW + x1) * 2
	dx := (float64(disp[i00])*(1-fx)+float64(disp[i10])*fx)*(1-fy) +
		(float64(disp[i01])*(1-fx)+float64(disp[i11])*fx)*fy
	dy := (float64(disp[i00+1])*(1-fx)+float64(disp[i10+1])*fx)*(1-fy) +
		(float64(disp[i01+1])*(1-fx)+float64(disp[i11+1])*fx)*fy
	return dx, dy
}

func computeMinJacobianDet(disp []float32, gridW, gridH, frameW, frameH int) float64 {
	cellW := float64(frameW) / math.Max(1, float64(gridW-1))
	cellH := float64(frameH) / math.Max(1, float64(gridH-1))
	minDet := math.Inf(1)
	for y := 0; y < gridH-1; y++ {
		for x := 0; x < gridW-1; x++ {
			i00 := (y*gridW + x) * 2
			i10 := (y*gridW + x + 1) * 2
			i01 := ((y+1)*gridW + x) * 2
			i11 := ((y+1)*gridW + x + 1) * 2
			duxDx := (float64(disp[i10]-disp[i00]) + float64(disp[i11]-disp[i01])) * (0.5 / cellW)
			duxDy := (float64(disp[i01]-disp[i00]) + float64(disp[i11]-disp[i10])) * (0.5 / cellH)
			duyDx := (float64(disp[i10+1]-disp[i00+1]) + float64(disp[i11+1]-disp[i01+1])) * (0.5 / cellW)
			duyDy := (float64(disp[i01+1]-disp[i00+1]) + float64(disp[i11+1]-disp[i10+1])) * (0.5 / cellH)
			det := (1-duxDx)*(1-duyDy) - duxDy*duyDx
			if det < minDet {
				minDet = det
			}
		}
	}
	if !isFinite(minDet) {
		return 1
	}
	return minDet
}

// WarpFrameByOpticalFlow warps a Frame bilinearly by DenseOpticalFlowField (parallelized).
func WarpFrameByOpticalFlow(moving Frame, field DenseOpticalFlowField) Frame {
	w, h, comp := moving.Width, moving.Height, moving.Components
	out := make([]byte, len(moving.Data))
	var outMask []byte
	if moving.ValidMask != nil {
		outMask = make([]byte, w*h)
	}
	gw, gh := field.GridWidth, field.GridHeight
	maxGx, maxGy := gw-1, gh-1
	disp := field.Displacements
	scaleX := float64(w) / math.Max(1, float64(field.FrameWidth))
	scaleY := float64(h) / math.Max(1, float64(field.FrameHeight))
	invW, invH := 1.0/float64(w), 1.0/float64(h)
	maxX, maxY := w-1, h-1
	maxClampX, maxClampY := float64(w)-1.001, float64(h)-1.001

	x0Off := make([]int, w)
	x1Off := make([]int, w)
	fxArr := make([]float64, w)
	for x := 0; x < w; x++ {
		gx := clampF((float64(x)+0.5)*invW*float64(maxGx), 0, float64(maxGx))
		gx0 := int(gx)
		gx1 := gx0 + 1
		if gx1 > maxGx {
			gx1 = maxGx
		}
		x0Off[x] = gx0 * 2
		x1Off[x] = gx1 * 2
		fxArr[x] = gx - float64(gx0)
	}

	data := moving.Data
	mask := moving.ValidMask
	parallelFor(h, 64, func(sy0, ey0 int) {
		rowDisp := make([]float64, gw*2)
		for y := sy0; y < ey0; y++ {
			gy := clampF((float64(y)+0.5)*invH*float64(maxGy), 0, float64(maxGy))
			gy0 := int(gy)
			gy1 := gy0 + 1
			if gy1 > maxGy {
				gy1 = maxGy
			}
			fyG := gy - float64(gy0)
			invFyG := 1 - fyG
			r0Base := gy0 * gw * 2
			r1Base := gy1 * gw * 2
			for i := 0; i < gw*2; i++ {
				rowDisp[i] = float64(disp[r0Base+i])*invFyG + float64(disp[r1Base+i])*fyG
			}

			rowIdx := y * w
			for x := 0; x < w; x++ {
				o0, o1 := x0Off[x], x1Off[x]
				fxG := fxArr[x]
				invFxG := 1 - fxG
				dx := (rowDisp[o0]*invFxG + rowDisp[o1]*fxG) * scaleX
				dy := (rowDisp[o0+1]*invFxG + rowDisp[o1+1]*fxG) * scaleY
				sx := clampF(float64(x)-dx, 0, maxClampX)
				sy := clampF(float64(y)-dy, 0, maxClampY)
				x0, y0 := int(sx), int(sy)
				x1 := x0 + 1
				if x1 > maxX {
					x1 = maxX
				}
				y1 := y0 + 1
				if y1 > maxY {
					y1 = maxY
				}
				fx := sx - float64(x0)
				fy := sy - float64(y0)
				invFx, invFy := 1-fx, 1-fy
				w00, w10, w01, w11 := invFx*invFy, fx*invFy, invFx*fy, fx*fy
				idx := rowIdx + x
				dstOff := idx * comp
				p00, p10 := y0*w+x0, y0*w+x1
				p01, p11 := y1*w+x0, y1*w+x1
				o00, o10, o01, o11 := p00*comp, p10*comp, p01*comp, p11*comp
				for ch := 0; ch < comp; ch++ {
					out[dstOff+ch] = clampU8(
						float64(data[o00+ch])*w00 + float64(data[o10+ch])*w10 +
							float64(data[o01+ch])*w01 + float64(data[o11+ch])*w11,
					)
				}
				if outMask != nil {
					if mask[p00] != 0 && mask[p10] != 0 && mask[p01] != 0 && mask[p11] != 0 {
						outMask[idx] = 255
					}
				}
			}
		}
	})
	return Frame{Width: w, Height: h, Components: comp, Data: out, ValidMask: outMask}
}

// EstimateDenseOpticalFlow estimates a smooth, strictly diffeomorphic dense harmonic
// optical-flow field with parallel ZNCC anchor matching across all CPU cores.
func EstimateDenseOpticalFlow(
	reference, moving Frame,
	refStruct, movStruct *StructuralImage,
	externalScoreBefore float64,
	hasExternalScore bool,
) *DenseOpticalFlowField {
	w, h := reference.Width, reference.Height
	if w != moving.Width || h != moving.Height || w < 96 || h < 96 {
		return nil
	}
	rawRef, ok1 := NormalizedLuminance(reference)
	rawMov, ok2 := NormalizedLuminance(moving)
	if !ok1 || !ok2 {
		return nil
	}
	refGray := SmoothGray(rawRef, w, h, reference.ValidMask)
	movGray := SmoothGray(rawMov, w, h, moving.ValidMask)

	aspect := float64(w) / float64(h)
	anchorCols := clampI(int(math.Round(14.0)), 8, 14)
	anchorRows := clampI(int(math.Round(14.0)), 8, 14)
	if w >= h {
		anchorRows = clampI(int(math.Round(14.0/aspect)), 8, 14)
	} else {
		anchorCols = clampI(int(math.Round(14.0*aspect)), 8, 14)
	}
	minEdge := w
	if h < minEdge {
		minEdge = h
	}
	patchRad := clampI(int(math.Round(float64(minEdge)/22.0)), 9, 20)
	searchRad := clampI(int(math.Round(float64(minEdge)/140.0)), 3, 5)
	marginX := math.Min(float64(patchRad+searchRad+2), float64(w)*0.1)
	marginY := math.Min(float64(patchRad+searchRad+2), float64(h)*0.1)
	stride := 1
	if patchRad >= 14 {
		stride = 2
	}

	refMask, movMask := reference.ValidMask, moving.ValidMask
	hasMasks := refMask != nil || movMask != nil
	totalAnchors := anchorRows * anchorCols
	anchors := make([]flowAnchor, totalAnchors)

	evalPatchZncc := func(cx, cy, dx, dy int) (float64, float64) {
		var sumR, sumM, sumRR, sumMM, sumRM float64
		count, total := 0, 0
		for oy := -patchRad; oy <= patchRad; oy += stride {
			ry := cy + oy
			my := ry - dy
			if ry < 0 || ry >= h || my < 0 || my >= h {
				continue
			}
			rRow := ry * w
			mRow := my * w
			for ox := -patchRad; ox <= patchRad; ox += stride {
				rx := cx + ox
				mx := rx - dx
				if rx < 0 || rx >= w || mx < 0 || mx >= w {
					continue
				}
				total++
				rIdx := rRow + rx
				mIdx := mRow + mx
				if hasMasks && ((refMask != nil && refMask[rIdx] == 0) || (movMask != nil && movMask[mIdx] == 0)) {
					continue
				}
				rv := float64(refGray[rIdx])
				mv := float64(movGray[mIdx])
				sumR += rv
				sumM += mv
				sumRR += rv * rv
				sumMM += mv * mv
				sumRM += rv * mv
				count++
			}
		}
		validRatio := 0.0
		if total > 0 {
			validRatio = float64(count) / float64(total)
		}
		if count < 36 || validRatio < 0.55 {
			return -1, validRatio
		}
		cntF := float64(count)
		varR := sumRR - (sumR*sumR)/cntF
		varM := sumMM - (sumM*sumM)/cntF
		if varR < cntF*0.002 || varM < cntF*0.002 {
			return -1, validRatio
		}
		cov := sumRM - (sumR*sumM)/cntF
		return cov / math.Sqrt(varR*varM), validRatio
	}

	// Evaluate all ~196 anchors in parallel across CPU cores!
	cacheSpan := searchRad*2 + 3
	cacheOff := searchRad + 1
	parallelFor(totalAnchors, 4, func(start, end int) {
		cache := make([]float64, cacheSpan*cacheSpan)
		for idx := start; idx < end; idx++ {
			row := idx / anchorCols
			col := idx % anchorCols
			cy := int(math.Round(marginY + (float64(row)/float64(anchorRows-1))*(float64(h-1)-marginY*2)))
			cx := int(math.Round(marginX + (float64(col)/float64(anchorCols-1))*(float64(w-1)-marginX*2)))
			nx := (float64(cx) + 0.5) / float64(w)
			ny := (float64(cy) + 0.5) / float64(h)

			zeroSc, validRatio := evalPatchZncc(cx, cy, 0, 0)
			bestScore := zeroSc
			bestDx, bestDy := 0, 0

			for i := range cache {
				cache[i] = math.NaN()
			}
			cache[cacheOff*cacheSpan+cacheOff] = zeroSc
			evalCached := func(dx, dy int) float64 {
				ci := (dy+cacheOff)*cacheSpan + (dx + cacheOff)
				if !math.IsNaN(cache[ci]) {
					return cache[ci]
				}
				v, _ := evalPatchZncc(cx, cy, dx, dy)
				cache[ci] = v
				return v
			}

			if validRatio >= 0.55 && zeroSc > -0.99 {
				for dy := -searchRad; dy <= searchRad; dy += 2 {
					for dx := -searchRad; dx <= searchRad; dx += 2 {
						if dx == 0 && dy == 0 {
							continue
						}
						if s := evalCached(dx, dy); s > bestScore {
							bestScore, bestDx, bestDy = s, dx, dy
						}
					}
				}
				cDx, cDy := bestDx, bestDy
				for dy := cDy - 1; dy <= cDy+1; dy++ {
					for dx := cDx - 1; dx <= cDx+1; dx++ {
						if dx < -searchRad || dx > searchRad || dy < -searchRad || dy > searchRad {
							continue
						}
						if s := evalCached(dx, dy); s > bestScore {
							bestScore, bestDx, bestDy = s, dx, dy
						}
					}
				}
			}

			subDx, subDy := float64(bestDx), float64(bestDy)
			if bestScore >= 0.76 {
				sL := evalCached(bestDx-1, bestDy)
				sR := evalCached(bestDx+1, bestDy)
				sU := evalCached(bestDx, bestDy-1)
				sD := evalCached(bestDx, bestDy+1)
				if denX := sL - 2*bestScore + sR; sL > 0 && sR > 0 && denX < -1e-6 {
					subDx += clampF(0.5*(sL-sR)/denX, -0.5, 0.5)
				}
				if denY := sU - 2*bestScore + sD; sU > 0 && sD > 0 && denY < -1e-6 {
					subDy += clampF(0.5*(sU-sD)/denY, -0.5, 0.5)
				}
			}

			isBorder := row <= 1 || row >= anchorRows-2 || col <= 1 || col >= anchorCols-2
			wt := 1.0
			if isBorder {
				wt = 1.8
			}
			hash := uint32(col*73856093) ^ uint32(row*19349663)
			accepted := bestScore >= 0.76 &&
				math.Hypot(subDx, subDy) <= float64(searchRad)+0.5 &&
				(bestScore >= zeroSc+0.002 || zeroSc >= 0.86)
			if !accepted {
				subDx, subDy = 0, 0
			}
			anchors[idx] = flowAnchor{
				gx: col, gy: row, nx: nx, ny: ny,
				dx: subDx, dy: subDy, score: bestScore,
				weight: wt, validation: (hash & 3) == 0, accepted: accepted,
			}
		}
	})

	// Local-neighborhood median outlier rejection.
	for i := range anchors {
		if !anchors[i].accepted {
			continue
		}
		var nDx, nDy []float64
		for j := range anchors {
			if i == j || !anchors[j].accepted {
				continue
			}
			dxG := anchors[j].gx - anchors[i].gx
			dyG := anchors[j].gy - anchors[i].gy
			if dxG >= -2 && dxG <= 2 && dyG >= -2 && dyG <= 2 {
				nDx = append(nDx, anchors[j].dx)
				nDy = append(nDy, anchors[j].dy)
			}
		}
		if len(nDx) < 3 {
			continue
		}
		medX := medianF64(nDx)
		medY := medianF64(nDy)
		diffs := make([]float64, len(nDx))
		for k := range nDx {
			diffs[k] = math.Hypot(nDx[k]-medX, nDy[k]-medY)
		}
		limit := math.Max(1.8, medianF64(diffs)*3.0)
		if math.Hypot(anchors[i].dx-medX, anchors[i].dy-medY) > limit {
			anchors[i].accepted = false
		}
	}

	var acceptedList []flowAnchor
	for _, a := range anchors {
		if a.accepted {
			acceptedList = append(acceptedList, a)
		}
	}
	anchoredFrac := float64(len(acceptedList)) / float64(len(anchors))

	sideRatio := func(pred func(flowAnchor) bool) float64 {
		tot, hit := 0, 0
		for _, a := range anchors {
			if !pred(a) {
				continue
			}
			tot++
			if a.accepted {
				hit++
			}
		}
		if tot == 0 {
			return 0
		}
		return float64(hit) / float64(tot)
	}
	anchoredSides := 0
	if sideRatio(func(a flowAnchor) bool { return a.gy <= 1 }) >= 0.25 {
		anchoredSides++
	}
	if sideRatio(func(a flowAnchor) bool { return a.gy >= anchorRows-2 }) >= 0.25 {
		anchoredSides++
	}
	if sideRatio(func(a flowAnchor) bool { return a.gx <= 1 }) >= 0.25 {
		anchoredSides++
	}
	if sideRatio(func(a flowAnchor) bool { return a.gx >= anchorCols-2 }) >= 0.25 {
		anchoredSides++
	}

	gridW, gridH := 20, 20
	if w >= h {
		gridH = clampI(int(math.Round(20.0/aspect)), 10, 20)
	} else {
		gridW = clampI(int(math.Round(20.0*aspect)), 10, 20)
	}
	cellCount := gridW * gridH
	target := make([]float32, cellCount*2)
	cellWeight := make([]float32, cellCount)
	for _, a := range acceptedList {
		if a.validation {
			continue
		}
		cx := clampI(int(math.Round(a.nx*float64(gridW-1))), 0, gridW-1)
		cy := clampI(int(math.Round(a.ny*float64(gridH-1))), 0, gridH-1)
		idx := cy*gridW + cx
		target[idx*2] += float32(a.dx * a.weight)
		target[idx*2+1] += float32(a.dy * a.weight)
		cellWeight[idx] += float32(a.weight)
	}
	for i := 0; i < cellCount; i++ {
		if cellWeight[i] > 0 {
			target[i*2] /= cellWeight[i]
			target[i*2+1] /= cellWeight[i]
		}
	}

	// Screened harmonic PDE SOR solver (90 iterations on <=20x20 grid -> <0.1ms!).
	disp := make([]float32, len(target))
	copy(disp, target)
	const lambdaLap = 2.2
	const lambdaZero = 0.02
	const omega = 1.5
	for iter := 0; iter < 90; iter++ {
		for cy := 0; cy < gridH; cy++ {
			for cx := 0; cx < gridW; cx++ {
				idx := cy*gridW + cx
				wt := float64(cellWeight[idx])
				var sumX, sumY float64
				nb := 0.0
				if cx > 0 {
					n := (idx - 1) * 2
					sumX += float64(disp[n])
					sumY += float64(disp[n+1])
					nb++
				}
				if cx+1 < gridW {
					n := (idx + 1) * 2
					sumX += float64(disp[n])
					sumY += float64(disp[n+1])
					nb++
				}
				if cy > 0 {
					n := (idx - gridW) * 2
					sumX += float64(disp[n])
					sumY += float64(disp[n+1])
					nb++
				}
				if cy+1 < gridH {
					n := (idx + gridW) * 2
					sumX += float64(disp[n])
					sumY += float64(disp[n+1])
					nb++
				}
				den := wt + lambdaLap*nb + lambdaZero
				o := idx * 2
				gsX := (wt*float64(target[o]) + lambdaLap*sumX) / den
				gsY := (wt*float64(target[o+1]) + lambdaLap*sumY) / den
				disp[o] = float32(clampF(float64(disp[o])+omega*(gsX-float64(disp[o])), -flowMaxFrameDisp, flowMaxFrameDisp))
				disp[o+1] = float32(clampF(float64(disp[o+1])+omega*(gsY-float64(disp[o+1])), -flowMaxFrameDisp, flowMaxFrameDisp))
			}
		}
	}

	minJac := computeMinJacobianDet(disp, gridW, gridH, w, h)
	for damp := 0; damp < 6 && minJac < flowMinJacobianDet; damp++ {
		for i := range disp {
			disp[i] *= 0.7
		}
		minJac = computeMinJacobianDet(disp, gridW, gridH, w, h)
	}

	maxDisp := 0.0
	for i := 0; i < len(disp); i += 2 {
		if m := math.Hypot(float64(disp[i]), float64(disp[i+1])); m > maxDisp {
			maxDisp = m
		}
	}

	var heldErrBeforeSq, heldErrAfterSq float64
	heldCount := 0
	for _, a := range acceptedList {
		if !a.validation {
			continue
		}
		heldCount++
		heldErrBeforeSq += a.dx*a.dx + a.dy*a.dy
		px, py := sampleFlowDisplacement(gridW, gridH, disp, a.nx, a.ny)
		ex, ey := a.dx-px, a.dy-py
		heldErrAfterSq += ex*ex + ey*ey
	}
	heldBefore := math.Sqrt(heldErrBeforeSq / math.Max(1, float64(heldCount)))
	heldAfter := math.Sqrt(heldErrAfterSq / math.Max(1, float64(heldCount)))

	if refStruct == nil || refStruct.Width != w || refStruct.Height != h {
		refStruct, _ = BuildStructuralImage(reference)
	}
	scoreBefore := externalScoreBefore
	if !hasExternalScore || !isFinite(scoreBefore) {
		scoreBefore = LocalDeformationStructuralScore(reference, moving, refStruct, movStruct)
	}
	scoreAfter := scoreBefore
	rejReason := ""

	field := &DenseOpticalFlowField{
		GridWidth:          gridW,
		GridHeight:         gridH,
		FrameWidth:         w,
		FrameHeight:        h,
		Displacements:      disp,
		AcceptedAnchors:    len(acceptedList),
		AnchoredFraction:   anchoredFrac,
		AnchoredSides:      anchoredSides,
		MaxDisplacement:    maxDisp,
		MinJacobianDet:     minJac,
		ScoreBefore:        scoreBefore,
		HeldOutErrorBefore: heldBefore,
		HeldOutErrorAfter:  heldAfter,
	}

	if len(acceptedList) < flowMinAnchors || anchoredFrac < flowMinAnchoredFrac {
		rejReason = "insufficient optical-flow anchors"
	} else if anchoredSides < flowMinAnchoredSides {
		rejReason = "optical-flow anchors lack perimeter coverage"
	} else if minJac < flowMinJacobianDet {
		rejReason = "optical-flow field is not diffeomorphic"
	} else if maxDisp < flowMinPeakDisp {
		rejReason = "residual optical-flow drift is negligible"
	} else if heldCount >= 4 && heldBefore >= 0.3 && heldAfter > heldBefore*0.82 {
		rejReason = "held-out optical-flow validation did not improve enough"
	} else {
		warped := WarpFrameByOpticalFlow(moving, *field)
		scoreAfter = LocalDeformationStructuralScore(reference, warped, refStruct, nil)
		if !isFinite(scoreAfter) || scoreAfter-scoreBefore < flowMinStructuralGain {
			rejReason = "optical-flow structural gain is too small"
		}
	}

	field.ScoreAfter = scoreAfter
	field.Accepted = rejReason == ""
	field.RejectionReason = rejReason
	return field
}

// ScaleOpticalFlowFieldToFrame scales displacement vectors from analysis resolution to targetWidth x targetHeight.
func ScaleOpticalFlowFieldToFrame(field DenseOpticalFlowField, targetW, targetH int) DenseOpticalFlowField {
	if field.FrameWidth == targetW && field.FrameHeight == targetH {
		return field
	}
	sx := float32(float64(targetW) / math.Max(1, float64(field.FrameWidth)))
	sy := float32(float64(targetH) / math.Max(1, float64(field.FrameHeight)))
	disp := make([]float32, len(field.Displacements))
	maxD := 0.0
	for i := 0; i < len(field.Displacements); i += 2 {
		dx := field.Displacements[i] * sx
		dy := field.Displacements[i+1] * sy
		disp[i], disp[i+1] = dx, dy
		if m := math.Hypot(float64(dx), float64(dy)); m > maxD {
			maxD = m
		}
	}
	field.FrameWidth = targetW
	field.FrameHeight = targetH
	field.Displacements = disp
	field.MaxDisplacement = maxD
	return field
}

// Keep sync imported cleanly if used in future extensions.
var _ = sync.Mutex{}
