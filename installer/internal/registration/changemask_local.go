package registration

import (
	"math"
	"sort"
	"sync"
)

// StructuralImage holds 6-sigma RMS-normalized signed Sobel gradients for structural matching.
type StructuralImage struct {
	Width     int
	Height    int
	Gx        []float32
	Gy        []float32
	Mag       []float32
	ValidMask []byte
}

// ChangeMaskResult describes detected edited pixels (white = changed, 0 = unchanged).
type ChangeMaskResult struct {
	Width            int
	Height           int
	Data             []byte
	MaskFraction     float64
	Reliable         bool
	FallbackReason   string
	RetainedFraction float64
}

// BuildStructuralImage computes smoothed normalized-luminance Sobel gradients (parallel).
func BuildStructuralImage(frame Frame) (*StructuralImage, bool) {
	gray, ok := NormalizedLuminance(frame)
	if !ok {
		return nil, false
	}
	w, h := frame.Width, frame.Height
	smoothed := SmoothGray(gray, w, h, frame.ValidMask)
	count := w * h
	gx := make([]float32, count)
	gy := make([]float32, count)
	mag := make([]float32, count)
	mask := frame.ValidMask

	var sqSum float64
	validCount := 0
	var mu sync.Mutex

	parallelFor(h-2, 64, func(sy0, ey0 int) {
		var lSq float64
		lCnt := 0
		for y := 1 + sy0; y < 1+ey0; y++ {
			row := y * w
			for x := 1; x < w-1; x++ {
				idx := row + x
				if mask != nil && (mask[idx] == 0 || mask[idx-1] == 0 || mask[idx+1] == 0 || mask[idx-w] == 0 || mask[idx+w] == 0) {
					continue
				}
				dx := (smoothed[idx+1] - smoothed[idx-1]) * 0.5
				dy := (smoothed[idx+w] - smoothed[idx-w]) * 0.5
				mSq := float64(dx*dx + dy*dy)
				gx[idx] = dx
				gy[idx] = dy
				mag[idx] = float32(math.Sqrt(mSq))
				lSq += mSq
				lCnt++
			}
		}
		mu.Lock()
		sqSum += lSq
		validCount += lCnt
		mu.Unlock()
	})

	rms := math.Sqrt(sqSum / math.Max(1, float64(validCount)))
	norm := float32(math.Max(0.25, rms*6.0))
	invNorm := 1.0 / norm

	parallelFor(h, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			row := y * w
			for x := 0; x < w; x++ {
				i := row + x
				m := mag[i]
				if m <= 0 {
					continue
				}
				if m > norm {
					sc := 1.0 / m
					gx[i] *= sc
					gy[i] *= sc
					mag[i] = 1
				} else {
					gx[i] *= invNorm
					gy[i] *= invNorm
					mag[i] = m * invNorm
				}
			}
		}
	})

	return &StructuralImage{
		Width:     w,
		Height:    h,
		Gx:        gx,
		Gy:        gy,
		Mag:       mag,
		ValidMask: mask,
	}, true
}

// LocalDeformationStructuralScore computes the Huber-weighted signed-gradient agreement
// between two aligned frames (parallelized across rows).
func LocalDeformationStructuralScore(ref, mov Frame, refStruct, movStruct *StructuralImage) float64 {
	if refStruct == nil {
		s, ok := BuildStructuralImage(ref)
		if !ok {
			return math.Inf(-1)
		}
		refStruct = s
	}
	if movStruct == nil {
		s, ok := BuildStructuralImage(mov)
		if !ok {
			return math.Inf(-1)
		}
		movStruct = s
	}
	w, h := refStruct.Width, refStruct.Height
	if w != movStruct.Width || h != movStruct.Height || w < 8 || h < 8 {
		return math.Inf(-1)
	}
	stride := 1
	if w >= 640 || h >= 640 {
		stride = 2
	}
	refGx, refGy, refMag := refStruct.Gx, refStruct.Gy, refStruct.Mag
	movGx, movGy, movMag := movStruct.Gx, movStruct.Gy, movStruct.Mag
	refMask, movMask := ref.ValidMask, mov.ValidMask
	if refMask == nil {
		refMask = refStruct.ValidMask
	}
	if movMask == nil {
		movMask = movStruct.ValidMask
	}

	var totErr, totW float64
	totSamples := 0
	var mu sync.Mutex

	parallelFor(h-4, 64, func(sy0, ey0 int) {
		var wErr, wSum float64
		samples := 0
		for y := 2 + sy0; y < 2+ey0; y++ {
			if (y-2)%stride != 0 {
				continue
			}
			row := y * w
			for x := 2; x < w-2; x += stride {
				idx := row + x
				if refMask != nil && (refMask[idx] == 0 || refMask[idx-1] == 0 || refMask[idx+1] == 0 || refMask[idx-w] == 0 || refMask[idx+w] == 0) {
					continue
				}
				if movMask != nil && (movMask[idx] == 0 || movMask[idx-1] == 0 || movMask[idx+1] == 0 || movMask[idx-w] == 0 || movMask[idx+w] == 0) {
					continue
				}
				ex := float64(refGx[idx] - movGx[idx])
				ey := float64(refGy[idx] - movGy[idx])
				resSq := ex*ex + ey*ey
				robW := 1.0
				if resSq > huberThreshSq {
					robW = 0.16 / math.Sqrt(resSq)
				}
				rMag := refMag[idx]
				mMag := movMag[idx]
				sMag := rMag
				if mMag > sMag {
					sMag = mMag
				}
				wt := robW * (0.04 + float64(sMag))
				wErr += wt * resSq
				wSum += wt
				samples++
			}
		}
		mu.Lock()
		totErr += wErr
		totW += wSum
		totSamples += samples
		mu.Unlock()
	})

	if totSamples < 64 || totW <= 0 {
		return math.Inf(-1)
	}
	return 1.0 - math.Sqrt(totErr/totW)
}

// DetectChangeMask finds edited regions on a 512px working pair using color-normalized
// RGB + gradient residuals, MAD adaptive thresholding, and 4-connected filtering.
func DetectChangeMask(ref, mov Frame) ChangeMaskResult {
	origW, origH := ref.Width, ref.Height
	smallRef := DownsampleFrameBox(ref, analysisSharedMaxEdge)
	smallMov := DownsampleFrameBox(mov, analysisSharedMaxEdge)
	w, h := smallRef.Width, smallRef.Height
	n := w * h
	if n < 64 {
		return ChangeMaskResult{Width: origW, Height: origH, Data: make([]byte, origW*origH), Reliable: false, FallbackReason: "frame-too-small"}
	}

	refPrep := PrepareSmoothedFrame(smallRef)
	movPrep := PrepareSmoothedFrame(smallMov)

	// Quick robust per-channel gain/bias alignment on low-gradient pixels so global
	// color drift does not trigger false change-mask detections.
	var gains [3]float64
	var biases [3]float64
	for c := 0; c < 3; c++ {
		var sx, sy, sxx, sxy float64
		cnt := 0.0
		for i := 0; i < n; i += 2 {
			if (smallRef.ValidMask != nil && smallRef.ValidMask[i] == 0) ||
				(smallMov.ValidMask != nil && smallMov.ValidMask[i] == 0) {
				continue
			}
			if refPrep.Gradient[i] > 25 || movPrep.Gradient[i] > 25 {
				continue
			}
			x := float64(movPrep.RGB[i*3+c])
			y := float64(refPrep.RGB[i*3+c])
			sx += x
			sy += y
			sxx += x * x
			sxy += x * y
			cnt++
		}
		den := cnt*sxx - sx*sx
		if cnt >= 64 && math.Abs(den) > 1e-4 {
			gains[c] = clampF((cnt*sxy-sx*sy)/den, 0.72, 1.38)
			biases[c] = clampF((sy*sxx-sx*sxy)/den, -36, 36)
		} else {
			gains[c] = 1
			biases[c] = 0
		}
	}

	// Compute per-pixel photometric + structural residual (parallel).
	res := make([]float32, n)
	parallelFor(h, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			row := y * w
			for x := 0; x < w; x++ {
				i := row + x
				if (smallRef.ValidMask != nil && smallRef.ValidMask[i] == 0) ||
					(smallMov.ValidMask != nil && smallMov.ValidMask[i] == 0) {
					continue
				}
				o := i * 3
				dr := float64(refPrep.RGB[o]) - clampF(gains[0]*float64(movPrep.RGB[o])+biases[0], 0, 255)
				dg := float64(refPrep.RGB[o+1]) - clampF(gains[1]*float64(movPrep.RGB[o+1])+biases[1], 0, 255)
				db := float64(refPrep.RGB[o+2]) - clampF(gains[2]*float64(movPrep.RGB[o+2])+biases[2], 0, 255)
				cDiff := math.Sqrt((dr*dr + dg*dg + db*db) / 3.0)
				gDiff := math.Abs(float64(refPrep.Gradient[i] - movPrep.Gradient[i]))
				res[i] = float32(cDiff + 0.45*gDiff)
			}
		}
	})

	// Estimate robust median & MAD on subsampled valid pixels.
	sampleStep := 2
	if n > 120000 {
		sampleStep = 4
	}
	vals := make([]float64, 0, n/sampleStep+1)
	for i := 0; i < n; i += sampleStep {
		if (smallRef.ValidMask != nil && smallRef.ValidMask[i] == 0) ||
			(smallMov.ValidMask != nil && smallMov.ValidMask[i] == 0) {
			continue
		}
		vals = append(vals, float64(res[i]))
	}
	if len(vals) < 64 {
		return ChangeMaskResult{Width: origW, Height: origH, Data: make([]byte, origW*origH), Reliable: false, FallbackReason: "insufficient-valid-pixels"}
	}
	sort.Float64s(vals)
	med := vals[len(vals)/2]
	devs := make([]float64, len(vals))
	for i, v := range vals {
		devs[i] = math.Abs(v - med)
	}
	sort.Float64s(devs)
	mad := devs[len(devs)/2] * 1.4826
	thresh := float32(math.Max(14.0, med+math.Max(4.0, mad*4.2)))

	rawMask := make([]byte, n)
	rawCount := 0
	for i := 0; i < n; i++ {
		if res[i] >= thresh {
			rawMask[i] = 255
			rawCount++
		}
	}

	// Simple morphological open (erode then dilate) to discard tiny alignment specks,
	// followed by 3px expand for safety around edited edges.
	eroded := morphMask(rawMask, w, h, 1, false)
	expanded := morphMask(eroded, w, h, 3, true)

	maskCount := 0
	for _, v := range expanded {
		if v > 0 {
			maskCount++
		}
	}
	frac := float64(maskCount) / float64(n)
	reliable := frac >= 0.0002 && frac <= 0.65
	reason := ""
	if frac < 0.0002 {
		reason = "no-significant-change"
	} else if frac > 0.65 {
		reason = "changed-area-too-large"
	}

	// Upsample mask back to original analysis dimensions if needed.
	finalData := expanded
	if w != origW || h != origH {
		finalData = make([]byte, origW*origH)
		rx := float64(w) / float64(origW)
		ry := float64(h) / float64(origH)
		for y := 0; y < origH; y++ {
			sy := clampI(int(float64(y)*ry), 0, h-1)
			sRow := sy * w
			dRow := y * origW
			for x := 0; x < origW; x++ {
				sx := clampI(int(float64(x)*rx), 0, w-1)
				finalData[dRow+x] = expanded[sRow+sx]
			}
		}
	}

	return ChangeMaskResult{
		Width:            origW,
		Height:           origH,
		Data:             finalData,
		MaskFraction:     frac,
		Reliable:         reliable,
		FallbackReason:   reason,
		RetainedFraction: 1.0 - frac,
	}
}

func morphMask(src []byte, w, h, radius int, dilate bool) []byte {
	if radius <= 0 {
		out := make([]byte, len(src))
		copy(out, src)
		return out
	}
	tmp := make([]byte, len(src))
	out := make([]byte, len(src))
	// Separable horizontal pass
	for y := 0; y < h; y++ {
		row := y * w
		for x := 0; x < w; x++ {
			x0 := x - radius
			if x0 < 0 {
				x0 = 0
			}
			x1 := x + radius
			if x1 >= w {
				x1 = w - 1
			}
			if dilate {
				var v byte
				for k := x0; k <= x1; k++ {
					if src[row+k] > 0 {
						v = 255
						break
					}
				}
				tmp[row+x] = v
			} else {
				v := byte(255)
				for k := x0; k <= x1; k++ {
					if src[row+k] == 0 {
						v = 0
						break
					}
				}
				tmp[row+x] = v
			}
		}
	}
	// Separable vertical pass
	for y := 0; y < h; y++ {
		y0 := y - radius
		if y0 < 0 {
			y0 = 0
		}
		y1 := y + radius
		if y1 >= h {
			y1 = h - 1
		}
		row := y * w
		for x := 0; x < w; x++ {
			if dilate {
				var v byte
				for k := y0; k <= y1; k++ {
					if tmp[k*w+x] > 0 {
						v = 255
						break
					}
				}
				out[row+x] = v
			} else {
				v := byte(255)
				for k := y0; k <= y1; k++ {
					if tmp[k*w+x] == 0 {
						v = 0
						break
					}
				}
				out[row+x] = v
			}
		}
	}
	return out
}

// CreateUnchangedRegistrationFrames masks out changed pixels from both reference & moving frames.
func CreateUnchangedRegistrationFrames(ref, mov Frame, transform SimilarityTransform, mask ChangeMaskResult) (Frame, Frame, float64) {
	n := ref.Width * ref.Height
	refMask := make([]byte, n)
	retained := 0
	for i := 0; i < n; i++ {
		origValid := ref.ValidMask == nil || ref.ValidMask[i] != 0
		if origValid && mask.Data[i] <= 32 {
			refMask[i] = 255
			retained++
		}
	}
	movMask := make([]byte, n)
	a, b, c, d := transform.components()
	if a == 1 && b == 0 && c == 0 && d == 1 && transform.Tx == 0 && transform.Ty == 0 {
		for i := 0; i < n; i++ {
			if (mov.ValidMask == nil || mov.ValidMask[i] != 0) && mask.Data[i] <= 32 {
				movMask[i] = 255
			}
		}
	} else {
		for y := 0; y < mov.Height; y++ {
			for x := 0; x < mov.Width; x++ {
				idx := y*mov.Width + x
				if mov.ValidMask != nil && mov.ValidMask[idx] == 0 {
					continue
				}
				rx := int(math.Round(a*float64(x) + c*float64(y) + transform.Tx))
				ry := int(math.Round(b*float64(x) + d*float64(y) + transform.Ty))
				if rx < 0 || ry < 0 || rx >= ref.Width || ry >= ref.Height {
					continue
				}
				if mask.Data[ry*ref.Width+rx] <= 32 {
					movMask[idx] = 255
				}
			}
		}
	}
	outRef := ref
	outRef.ValidMask = refMask
	outMov := mov
	outMov.ValidMask = movMask
	return outRef, outMov, float64(retained) / math.Max(1, float64(n))
}

// --- 4x4 Bicubic Bezier Local Deformation (exact Photoshop customEnvelopeWarp basis) ---

var bernstein3Inv = [4][4]float64{
	{1, 0, 0, 0},
	{-5.0 / 6.0, 3, -1.5, 1.0 / 3.0},
	{1.0 / 3.0, -1.5, 3, -5.0 / 6.0},
	{0, 0, 0, 1},
}

func bernstein3(t float64) [4]float64 {
	s := 1 - t
	return [4]float64{s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t}
}

func surfaceGridToBezierControls(samples []BezierControlOffset) []BezierControlOffset {
	if len(samples) != 16 {
		cp := make([]BezierControlOffset, len(samples))
		copy(cp, samples)
		return cp
	}
	var tmpX, tmpY [16]float64
	for row := 0; row < 4; row++ {
		for col := 0; col < 4; col++ {
			var sx, sy float64
			for k := 0; k < 4; k++ {
				w := bernstein3Inv[col][k]
				pt := samples[row*4+k]
				sx += w * pt.Dx
				sy += w * pt.Dy
			}
			tmpX[row*4+col] = sx
			tmpY[row*4+col] = sy
		}
	}
	out := make([]BezierControlOffset, 16)
	for row := 0; row < 4; row++ {
		for col := 0; col < 4; col++ {
			var sx, sy float64
			for k := 0; k < 4; k++ {
				w := bernstein3Inv[row][k]
				sx += w * tmpX[k*4+col]
				sy += w * tmpY[k*4+col]
			}
			out[row*4+col] = BezierControlOffset{Dx: sx, Dy: sy}
		}
	}
	return out
}

func evaluateBezierDisplacement(controls []BezierControlOffset, u, v float64) (float64, float64) {
	bu := bernstein3(clampF(u, 0, 1))
	bv := bernstein3(clampF(v, 0, 1))
	var dx, dy float64
	for row := 0; row < 4; row++ {
		wv := bv[row]
		for col := 0; col < 4; col++ {
			w := wv * bu[col]
			c := controls[row*4+col]
			dx += w * c.Dx
			dy += w * c.Dy
		}
	}
	return dx, dy
}

func solveLinearN(mat []float64, rhs []float64, n int) ([]float64, bool) {
	a := make([]float64, n*n)
	copy(a, mat)
	b := make([]float64, n)
	copy(b, rhs)
	for col := 0; col < n; col++ {
		pivRow := col
		pivAbs := math.Abs(a[col*n+col])
		for row := col + 1; row < n; row++ {
			if v := math.Abs(a[row*n+col]); v > pivAbs {
				pivAbs = v
				pivRow = row
			}
		}
		if pivAbs < 1e-11 {
			return nil, false
		}
		if pivRow != col {
			for k := col; k < n; k++ {
				a[col*n+k], a[pivRow*n+k] = a[pivRow*n+k], a[col*n+k]
			}
			b[col], b[pivRow] = b[pivRow], b[col]
		}
		diag := a[col*n+col]
		for row := col + 1; row < n; row++ {
			f := a[row*n+col] / diag
			if f == 0 {
				continue
			}
			for k := col; k < n; k++ {
				a[row*n+k] -= f * a[col*n+k]
			}
			b[row] -= f * b[col]
		}
	}
	x := make([]float64, n)
	for row := n - 1; row >= 0; row-- {
		sum := b[row]
		for k := row + 1; k < n; k++ {
			sum -= a[row*n+k] * x[k]
		}
		x[row] = sum / a[row*n+row]
		if !isFinite(x[row]) {
			return nil, false
		}
	}
	return x, true
}

func localPatchScore(ref, mov *StructuralImage, cx, cy, radius int, dx, dy float64, stride int) (score, texture, validFrac float64) {
	refW, refH := ref.Width, ref.Height
	movW, movH := mov.Width, mov.Height
	maxMovX, maxMovY := movW-1, movH-1

	shiftX := int(math.Floor(-dx))
	shiftY := int(math.Floor(-dy))
	fx := float32(-dx - float64(shiftX))
	fy := float32(-dy - float64(shiftY))
	isInt := fx == 0 && fy == 0
	invFx, invFy := 1-fx, 1-fy
	w00, w10, w01, w11 := invFx*invFy, fx*invFy, invFx*fy, fx*fy

	var wErr, wSum, texSum float64
	samples, possible := 0, 0
	refMask, movMask := ref.ValidMask, mov.ValidMask

	for y := cy - radius; y <= cy+radius; y += stride {
		if y < 1 || y >= refH-1 {
			continue
		}
		refRow := y * refW
		y0 := y + shiftY
		yOk := y0 >= 0 && y0 < maxMovY
		movRow0 := y0 * movW
		movRow1 := movRow0 + movW
		for x := cx - radius; x <= cx+radius; x += stride {
			if x < 1 || x >= refW-1 {
				continue
			}
			possible++
			if !yOk {
				continue
			}
			idx := refRow + x
			if refMask != nil && refMask[idx] == 0 {
				continue
			}
			x0 := x + shiftX
			if x0 < 0 || x0 >= maxMovX {
				continue
			}
			i00 := movRow0 + x0
			i10 := i00 + 1
			i01 := movRow1 + x0
			i11 := i01 + 1
			if movMask != nil && (movMask[i00] == 0 || movMask[i10] == 0 || movMask[i01] == 0 || movMask[i11] == 0) {
				continue
			}
			var mgx, mgy, mmag float32
			if isInt {
				mgx, mgy, mmag = mov.Gx[i00], mov.Gy[i00], mov.Mag[i00]
			} else {
				mgx = mov.Gx[i00]*w00 + mov.Gx[i10]*w10 + mov.Gx[i01]*w01 + mov.Gx[i11]*w11
				mgy = mov.Gy[i00]*w00 + mov.Gy[i10]*w10 + mov.Gy[i01]*w01 + mov.Gy[i11]*w11
				mmag = mov.Mag[i00]*w00 + mov.Mag[i10]*w10 + mov.Mag[i01]*w01 + mov.Mag[i11]*w11
			}
			ex := float64(ref.Gx[idx] - mgx)
			ey := float64(ref.Gy[idx] - mgy)
			resSq := ex*ex + ey*ey
			robW := 1.0
			if resSq > huberThreshSq {
				robW = 0.16 / math.Sqrt(resSq)
			}
			rMag := ref.Mag[idx]
			sMag := rMag
			if mmag > sMag {
				sMag = mmag
			}
			wt := robW * (0.04 + float64(sMag))
			wErr += wt * resSq
			wSum += wt
			texSum += float64(rMag)
			samples++
		}
	}
	validFrac = float64(samples) / math.Max(1, float64(possible))
	if samples < 64 || wSum <= 0 {
		return math.Inf(-1), 0, validFrac
	}
	return 1.0 - math.Sqrt(wErr/wSum), texSum / float64(samples), validFrac
}

// EstimateLocalDeformation estimates a 4x4 Bicubic Bezier displacement field across all 16
// cells in parallel, matching src/core/registration/local-deformation.ts.
func EstimateLocalDeformation(ref, mov Frame, refStruct, movStruct *StructuralImage) LocalDeformationResult {
	const (
		cols              = 4
		rows              = 4
		minAccepted       = 6
		minLocalScore     = 0.80
		minLocalGain      = 0.0005
		minTexture        = 0.018
		minGlobalGain     = 0.00075
		minValidPatchFrac = 0.50
	)
	origW, origH := ref.Width, ref.Height
	fail := func(reason string, scoreBefore float64) LocalDeformationResult {
		return LocalDeformationResult{
			Success:     false,
			Columns:     cols,
			Rows:        rows,
			Points:      make([]LocalDeformationPoint, 16),
			ScoreBefore: scoreBefore,
			ScoreAfter:  scoreBefore,
			Reason:      reason,
		}
	}
	if origW < 64 || origH < 64 {
		return fail("frame-too-small", 0)
	}

	// Run patch search on <=512px analysis resolution for speed + noise immunity, then scale dx/dy.
	workRef, workMov := ref, mov
	workRefS, workMovS := refStruct, movStruct
	scaleFactor := 1.0
	longEdge := origW
	if origH > longEdge {
		longEdge = origH
	}
	if longEdge > analysisSharedMaxEdge {
		workRef = DownsampleFrameBox(ref, analysisSharedMaxEdge)
		workMov = DownsampleFrameBox(mov, analysisSharedMaxEdge)
		scaleFactor = float64(origW) / float64(workRef.Width)
		workRefS, _ = BuildStructuralImage(workRef)
		workMovS, _ = BuildStructuralImage(workMov)
	} else {
		if workRefS == nil {
			workRefS, _ = BuildStructuralImage(workRef)
		}
		if workMovS == nil {
			workMovS, _ = BuildStructuralImage(workMov)
		}
	}
	if workRefS == nil || workMovS == nil {
		return fail("structural-image-unavailable", 0)
	}

	scoreBefore := LocalDeformationStructuralScore(workRef, workMov, workRefS, workMovS)
	if !isFinite(scoreBefore) {
		return fail("invalid-baseline-score", 0)
	}

	w, h := workRef.Width, workRef.Height
	minEdge := w
	if h < minEdge {
		minEdge = h
	}
	patchRad := clampI(int(math.Round(float64(minEdge)*0.095)), 16, 48)
	searchRad := clampI(int(math.Round(float64(minEdge)*0.018)), 4, 8)
	baseStride := 1
	if patchRad >= 24 {
		baseStride = 2
	}
	coarseStride := 2
	if patchRad >= 36 {
		coarseStride = 4
	} else if patchRad >= 24 {
		coarseStride = 3
	}

	points := make([]LocalDeformationPoint, 16)
	var wg sync.WaitGroup
	wg.Add(16)
	for idx := 0; idx < 16; idx++ {
		go func(i int) {
			defer wg.Done()
			r := i / cols
			c := i % cols
			u := float64(c) / float64(cols-1)
			v := float64(r) / float64(rows-1)
			cx := clampI(int(math.Round(float64(patchRad)+u*float64(w-1-patchRad*2))), patchRad, w-1-patchRad)
			cy := clampI(int(math.Round(float64(patchRad)+v*float64(h-1-patchRad*2))), patchRad, h-1-patchRad)

			zeroSc, tex, vFrac := localPatchScore(workRefS, workMovS, cx, cy, patchRad, 0, 0, baseStride)
			pt := LocalDeformationPoint{U: u, V: v, Score: zeroSc, ZeroScore: zeroSc, Texture: tex, ValidFraction: vFrac}
			if !isFinite(zeroSc) || tex < minTexture || vFrac < minValidPatchFrac {
				points[i] = pt
				return
			}

			// Coarse 2px scan
			evenR := searchRad - (searchRad & 1)
			cDx, cDy := 0, 0
			cBest := math.Inf(-1)
			for dy := -evenR; dy <= evenR; dy += 2 {
				for dx := -evenR; dx <= evenR; dx += 2 {
					s, _, _ := localPatchScore(workRefS, workMovS, cx, cy, patchRad, float64(dx), float64(dy), coarseStride)
					if s > cBest {
						cBest, cDx, cDy = s, dx, dy
					}
				}
			}

			// Fine integer hill-climb around coarse peak
			bestDx, bestDy := 0.0, 0.0
			bestSc := zeroSc
			sx, sy := cDx, cDy
			for pass := 0; pass < 3; pass++ {
				moved := false
				for dy := sy - 1; dy <= sy+1; dy++ {
					for dx := sx - 1; dx <= sx+1; dx++ {
						if dx < -searchRad || dx > searchRad || dy < -searchRad || dy > searchRad {
							continue
						}
						s, _, _ := localPatchScore(workRefS, workMovS, cx, cy, patchRad, float64(dx), float64(dy), baseStride)
						if s > bestSc {
							bestSc, bestDx, bestDy, moved = s, float64(dx), float64(dy), true
						}
					}
				}
				if !moved || (int(bestDx) == sx && int(bestDy) == sy) {
					break
				}
				sx, sy = int(bestDx), int(bestDy)
			}

			// Sub-pixel compass refinement (0.25 -> 0.125 -> 0.0625)
			for _, step := range [3]float64{0.25, 0.125, 0.0625} {
				ox, oy := bestDx, bestDy
				for _, d := range [4][2]float64{{-step, 0}, {step, 0}, {0, -step}, {0, step}} {
					nx := clampF(ox+d[0], -float64(searchRad), float64(searchRad))
					ny := clampF(oy+d[1], -float64(searchRad), float64(searchRad))
					s, _, _ := localPatchScore(workRefS, workMovS, cx, cy, patchRad, nx, ny, baseStride)
					if s > bestSc {
						bestSc, bestDx, bestDy = s, nx, ny
					}
				}
			}

			accepted := bestSc >= minLocalScore && (bestSc >= zeroSc+minLocalGain || zeroSc >= 0.88)
			pt.Dx = bestDx
			pt.Dy = bestDy
			pt.Score = bestSc
			pt.Accepted = accepted
			points[i] = pt
		}(idx)
	}
	wg.Wait()

	// Remove residual global translation & linear scale so local warp stays purely non-rigid.
	var accIdx []int
	for i, p := range points {
		if p.Accepted {
			accIdx = append(accIdx, i)
		}
	}
	if len(accIdx) < minAccepted {
		return fail("insufficient-accepted-local-points", scoreBefore)
	}

	var meanDx, meanDy float64
	for _, i := range accIdx {
		meanDx += points[i].Dx
		meanDy += points[i].Dy
	}
	meanDx /= float64(len(accIdx))
	meanDy /= float64(len(accIdx))

	// Solve weighted regularized 16x16 Bezier surface fit (smooth Laplacian prior on 4x4 grid).
	mat := make([]float64, 16*16)
	rhsX := make([]float64, 16)
	rhsY := make([]float64, 16)
	const lambdaSmooth = 0.65
	const lambdaZero = 0.04

	for i := 0; i < 16; i++ {
		if points[i].Accepted {
			wPt := clampF(points[i].Texture*8.0, 0.5, 2.0)
			mat[i*16+i] += wPt
			rhsX[i] += wPt * (points[i].Dx - meanDx)
			rhsY[i] += wPt * (points[i].Dy - meanDy)
		}
		mat[i*16+i] += lambdaZero
		r, c := i/4, i%4
		addEdge := func(nb int) {
			mat[i*16+i] += lambdaSmooth
			mat[i*16+nb] -= lambdaSmooth
		}
		if c > 0 {
			addEdge(i - 1)
		}
		if c < 3 {
			addEdge(i + 1)
		}
		if r > 0 {
			addEdge(i - 4)
		}
		if r < 3 {
			addEdge(i + 4)
		}
	}

	solX, okX := solveLinearN(mat, rhsX, 16)
	solY, okY := solveLinearN(mat, rhsY, 16)
	if !okX || !okY {
		return fail("bezier-solve-failed", scoreBefore)
	}

	surf := make([]BezierControlOffset, 16)
	maxDispWork := 0.0
	for i := 0; i < 16; i++ {
		surf[i] = BezierControlOffset{Dx: solX[i], Dy: solY[i]}
		points[i].Dx = solX[i] * scaleFactor
		points[i].Dy = solY[i] * scaleFactor
		if m := math.Hypot(solX[i], solY[i]); m > maxDispWork {
			maxDispWork = m
		}
	}
	if maxDispWork < 0.20 {
		return fail("local-deformation-negligible", scoreBefore)
	}

	controlsWork := surfaceGridToBezierControls(surf)
	// Evaluate warped score at working resolution.
	candResWork := LocalDeformationResult{
		Success:        true,
		Columns:        cols,
		Rows:           rows,
		BezierControls: controlsWork,
	}
	warpedWork := WarpFrameByLocalDeformation(workMov, candResWork, 1.0)
	scoreAfter := LocalDeformationStructuralScore(workRef, warpedWork, workRefS, nil)
	gain := scoreAfter - scoreBefore
	if !isFinite(scoreAfter) || gain < minGlobalGain {
		return fail("local-deformation-insufficient-gain", scoreBefore)
	}

	// Scale Bezier control points back to original analysis frame dimensions.
	controlsOrig := make([]BezierControlOffset, 16)
	for i, c := range controlsWork {
		controlsOrig[i] = BezierControlOffset{Dx: c.Dx * scaleFactor, Dy: c.Dy * scaleFactor}
	}

	return LocalDeformationResult{
		Success:             true,
		Columns:             cols,
		Rows:                rows,
		Points:              points,
		BezierControls:      controlsOrig,
		AcceptedPoints:      len(accIdx),
		Coverage:            float64(len(accIdx)) / 16.0,
		ScoreBefore:         scoreBefore,
		ScoreAfter:          scoreAfter,
		ScoreGain:           gain,
		MaxDisplacement:     maxDispWork * scaleFactor,
		RemovedTranslationX: meanDx * scaleFactor,
		RemovedTranslationY: meanDy * scaleFactor,
	}
}

// ScaleLocalDeformation returns a copy of def with displacements scaled by factor.
func ScaleLocalDeformation(def LocalDeformationResult, scale float64) LocalDeformationResult {
	cp := def
	cp.Points = make([]LocalDeformationPoint, len(def.Points))
	for i, p := range def.Points {
		p.Dx *= scale
		p.Dy *= scale
		cp.Points[i] = p
	}
	if len(def.BezierControls) > 0 {
		cp.BezierControls = make([]BezierControlOffset, len(def.BezierControls))
		for i, c := range def.BezierControls {
			cp.BezierControls[i] = BezierControlOffset{Dx: c.Dx * scale, Dy: c.Dy * scale}
		}
	}
	cp.MaxDisplacement *= math.Abs(scale)
	return cp
}

// WarpFrameByLocalDeformation resamples frame by a 4x4 Bicubic Bezier displacement field (parallel).
func WarpFrameByLocalDeformation(frame Frame, def LocalDeformationResult, scale float64) Frame {
	if !def.Success || len(def.BezierControls) != 16 || scale == 0 {
		return frame
	}
	w, h, comp := frame.Width, frame.Height, frame.Components
	out := make([]byte, len(frame.Data))
	var outMask []byte
	if frame.ValidMask != nil {
		outMask = make([]byte, w*h)
	}
	maxX, maxY := float64(w-1), float64(h-1)
	invW, invH := 1.0/math.Max(1, float64(w)), 1.0/math.Max(1, float64(h))
	controls := def.BezierControls
	data := frame.Data
	mask := frame.ValidMask

	// Precompute 1D Bernstein U basis across columns.
	bu := make([][4]float64, w)
	for x := 0; x < w; x++ {
		bu[x] = bernstein3((float64(x) + 0.5) * invW)
	}

	parallelFor(h, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			bv := bernstein3((float64(y) + 0.5) * invH)
			var rowCx, rowCy [4]float64
			for col := 0; col < 4; col++ {
				rowCx[col] = (bv[0]*controls[col].Dx + bv[1]*controls[4+col].Dx + bv[2]*controls[8+col].Dx + bv[3]*controls[12+col].Dx) * scale
				rowCy[col] = (bv[0]*controls[col].Dy + bv[1]*controls[4+col].Dy + bv[2]*controls[8+col].Dy + bv[3]*controls[12+col].Dy) * scale
			}
			rowIdx := y * w
			for x := 0; x < w; x++ {
				b := bu[x]
				dx := rowCx[0]*b[0] + rowCx[1]*b[1] + rowCx[2]*b[2] + rowCx[3]*b[3]
				dy := rowCy[0]*b[0] + rowCy[1]*b[1] + rowCy[2]*b[2] + rowCy[3]*b[3]
				sx := clampF(float64(x)-dx, 0, maxX)
				sy := clampF(float64(y)-dy, 0, maxY)
				x0 := int(math.Floor(sx))
				y0 := int(math.Floor(sy))
				x1 := x0 + 1
				if x1 >= w {
					x1 = w - 1
				}
				y1 := y0 + 1
				if y1 >= h {
					y1 = h - 1
				}
				fx := sx - float64(x0)
				fy := sy - float64(y0)
				invFx, invFy := 1-fx, 1-fy
				w00, w10, w01, w11 := invFx*invFy, fx*invFy, invFx*fy, fx*fy
				p00, p10 := y0*w+x0, y0*w+x1
				p01, p11 := y1*w+x0, y1*w+x1
				idx := rowIdx + x
				dstOff := idx * comp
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
