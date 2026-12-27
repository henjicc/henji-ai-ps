package registration

import (
	"math"
	"sort"
)

const (
	photoMaxSamples             = 16_000
	photoMinValidationSamples   = 96
	photoMaxExcludedFrac        = 0.68
	curveMaxDeviation           = 52.0
	curveMinSlope               = 0.42
	curveMaxSlope               = 1.78
	lumaStratBins               = 8
	shadowLumaMax               = 85.0
	midtoneLumaMax              = 170.0
	spatialMaxSamples           = 18_000
	spatialMaxDelta             = 26.0
	spatialBilateralSigma       = 30.0
	spatialBilateralInvSigmaSq  = 1.0 / (spatialBilateralSigma * spatialBilateralSigma)
	spatialDarkAttenOffset      = 8.0
	spatialDarkAttenInvSpan     = 1.0 / 34.0
	spatialDarkAttenMin         = 0.25
	spatialChromaMinLimit       = 4.0
	spatialChromaLumaScale      = 0.14
	spatialMaxPrecompStep       = 24.0
	spatialMinAnchoredFrac      = 0.22
	spatialMinAnchoredSides     = 2
	spatialMinValidationSamples = 64
	spatialMinPeakDelta         = 0.9
)

var (
	curveKnots  = [9]int{0, 32, 64, 96, 128, 160, 192, 224, 255}
	srgbToLin   = initSrgbToLinear()
)

func initSrgbToLinear() [256]float64 {
	var t [256]float64
	for i := 0; i < 256; i++ {
		s := float64(i) / 255.0
		if s <= 0.04045 {
			t[i] = s / 12.92
		} else {
			t[i] = math.Pow((s+0.055)/1.055, 2.4)
		}
	}
	return t
}

func srgbChanToLinear(v float64) float64 {
	if v <= 0 {
		return srgbToLin[0]
	}
	if v >= 255 {
		return srgbToLin[255]
	}
	lo := int(v)
	return srgbToLin[lo] + (srgbToLin[lo+1]-srgbToLin[lo])*(v-float64(lo))
}

func rgbToOklab(r, g, b float64) (float64, float64, float64) {
	lr := srgbChanToLinear(r)
	lg := srgbChanToLinear(g)
	lb := srgbChanToLinear(b)
	l := math.Cbrt(math.Max(0, 0.4122214708*lr+0.5363325363*lg+0.0514459929*lb))
	m := math.Cbrt(math.Max(0, 0.2119034982*lr+0.6806995451*lg+0.1073969566*lb))
	s := math.Cbrt(math.Max(0, 0.0883024619*lr+0.2817188376*lg+0.6299787005*lb))
	return (0.2104542553*l + 0.793617785*m - 0.0040720468*s) * 100.0,
		(1.9779984951*l - 2.428592205*m + 0.4505937099*s) * 100.0,
		(0.0259040371*l + 0.7827717662*m - 0.808675766*s) * 100.0
}

// PreparedSmoothedFrame holds [1,2,1] pre-smoothed RGB and Sobel gradient magnitude.
type PreparedSmoothedFrame struct {
	Width         int
	Height        int
	RGB           []float32 // 3 channels per pixel
	Gradient      []float32
	UnclippedMask []byte
	ValidMask     []byte
}

// PrepareSmoothedFrame runs separable [1,2,1] Gaussian RGB smoothing + local gradient (parallel).
func PrepareSmoothedFrame(frame Frame) PreparedSmoothedFrame {
	w, h, comp := frame.Width, frame.Height, frame.Components
	count := w * h
	src := make([]float32, count*3)
	unclipped := make([]byte, count)
	data := frame.Data
	mask := frame.ValidMask

	parallelFor(h, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			row := y * w
			for x := 0; x < w; x++ {
				i := row + x
				if mask != nil && mask[i] == 0 {
					continue
				}
				o := i * comp
				r, g, b := data[o], data[o], data[o]
				if comp >= 3 {
					g, b = data[o+1], data[o+2]
				}
				d3 := i * 3
				src[d3], src[d3+1], src[d3+2] = float32(r), float32(g), float32(b)
				if r > 1 && r < 254 && g > 1 && g < 254 && b > 1 && b < 254 {
					unclipped[i] = 1
				}
			}
		}
	})

	horiz := make([]float32, count*3)
	rgb := make([]float32, count*3)
	grad := make([]float32, count)
	lastX := w - 1

	if mask == nil {
		parallelFor(h, 64, func(sy0, ey0 int) {
			for y := sy0; y < ey0; y++ {
				row := y * w
				for x := 0; x < w; x++ {
					xl := x - 1
					if xl < 0 {
						xl = 0
					}
					xr := x + 1
					if xr > lastX {
						xr = lastX
					}
					il, ic, ir := (row+xl)*3, (row+x)*3, (row+xr)*3
					horiz[ic] = (src[il] + src[ic]*2 + src[ir]) * 0.25
					horiz[ic+1] = (src[il+1] + src[ic+1]*2 + src[ir+1]) * 0.25
					horiz[ic+2] = (src[il+2] + src[ic+2]*2 + src[ir+2]) * 0.25
				}
			}
		})

		parallelFor(h, 64, func(sy0, ey0 int) {
			for y := sy0; y < ey0; y++ {
				yu := y - 1
				if yu < 0 {
					yu = 0
				}
				yd := y + 1
				if yd >= h {
					yd = h - 1
				}
				rU, rC, rD := yu*w, y*w, yd*w
				for x := 0; x < w; x++ {
					iu, ic, id := (rU+x)*3, (rC+x)*3, (rD+x)*3
					rgb[ic] = (horiz[iu] + horiz[ic]*2 + horiz[id]) * 0.25
					rgb[ic+1] = (horiz[iu+1] + horiz[ic+1]*2 + horiz[id+1]) * 0.25
					rgb[ic+2] = (horiz[iu+2] + horiz[ic+2]*2 + horiz[id+2]) * 0.25
				}
			}
		})
	} else {
		// Mask-aware separable [1,2,1] smoothing so masked-off 0 pixels outside validMask
		// never contaminate boundary seam pixels (exact parity with photometric.ts).
		invW := [5]float32{0, 1, 0.5, 1.0 / 3.0, 0.25}
		parallelFor(h, 64, func(sy0, ey0 int) {
			for y := sy0; y < ey0; y++ {
				row := y * w
				for x := 0; x < w; x++ {
					idx := row + x
					if mask[idx] == 0 {
						continue
					}
					xl := x - 1
					if xl < 0 {
						xl = 0
					}
					xr := x + 1
					if xr > lastX {
						xr = lastX
					}
					wL := unclipped[row+xl]
					wC := unclipped[idx] << 1
					wR := unclipped[row+xr]
					wSum := int(wL) + int(wC) + int(wR)
					il, ic, ir := (row+xl)*3, idx*3, (row+xr)*3
					if wSum == 4 {
						horiz[ic] = (src[il] + src[ic]*2 + src[ir]) * 0.25
						horiz[ic+1] = (src[il+1] + src[ic+1]*2 + src[ir+1]) * 0.25
						horiz[ic+2] = (src[il+2] + src[ic+2]*2 + src[ir+2]) * 0.25
					} else if wSum == 0 {
						horiz[ic], horiz[ic+1], horiz[ic+2] = src[ic], src[ic+1], src[ic+2]
					} else {
						sc := invW[wSum]
						fL, fC, fR := float32(wL), float32(wC), float32(wR)
						horiz[ic] = (src[il]*fL + src[ic]*fC + src[ir]*fR) * sc
						horiz[ic+1] = (src[il+1]*fL + src[ic+1]*fC + src[ir+1]*fR) * sc
						horiz[ic+2] = (src[il+2]*fL + src[ic+2]*fC + src[ir+2]*fR) * sc
					}
				}
			}
		})

		parallelFor(h, 64, func(sy0, ey0 int) {
			for y := sy0; y < ey0; y++ {
				yu := y - 1
				if yu < 0 {
					yu = 0
				}
				yd := y + 1
				if yd >= h {
					yd = h - 1
				}
				rU, rC, rD := yu*w, y*w, yd*w
				for x := 0; x < w; x++ {
					idx := rC + x
					if mask[idx] == 0 {
						continue
					}
					wU := unclipped[rU+x]
					wC := unclipped[idx] << 1
					wD := unclipped[rD+x]
					wSum := int(wU) + int(wC) + int(wD)
					iu, ic, id := (rU+x)*3, idx*3, (rD+x)*3
					if wSum == 4 {
						rgb[ic] = (horiz[iu] + horiz[ic]*2 + horiz[id]) * 0.25
						rgb[ic+1] = (horiz[iu+1] + horiz[ic+1]*2 + horiz[id+1]) * 0.25
						rgb[ic+2] = (horiz[iu+2] + horiz[ic+2]*2 + horiz[id+2]) * 0.25
					} else if wSum == 0 {
						rgb[ic], rgb[ic+1], rgb[ic+2] = horiz[ic], horiz[ic+1], horiz[ic+2]
					} else {
						sc := invW[wSum]
						fU, fC, fD := float32(wU), float32(wC), float32(wD)
						rgb[ic] = (horiz[iu]*fU + horiz[ic]*fC + horiz[id]*fD) * sc
						rgb[ic+1] = (horiz[iu+1]*fU + horiz[ic+1]*fC + horiz[id+1]*fD) * sc
						rgb[ic+2] = (horiz[iu+2]*fU + horiz[ic+2]*fC + horiz[id+2]*fD) * sc
					}
				}
			}
		})
	}

	parallelFor(h-2, 64, func(sy0, ey0 int) {
		for y := 1 + sy0; y < 1+ey0; y++ {
			row := y * w
			for x := 1; x < w-1; x++ {
				i := row + x
				il, ir := (i-1)*3, (i+1)*3
				iu, id := (i-w)*3, (i+w)*3
				lL := 0.299*rgb[il] + 0.587*rgb[il+1] + 0.114*rgb[il+2]
				lR := 0.299*rgb[ir] + 0.587*rgb[ir+1] + 0.114*rgb[ir+2]
				lU := 0.299*rgb[iu] + 0.587*rgb[iu+1] + 0.114*rgb[iu+2]
				lD := 0.299*rgb[id] + 0.587*rgb[id+1] + 0.114*rgb[id+2]
				gx := (lR - lL) * 0.5
				gy := (lD - lU) * 0.5
				grad[i] = float32(math.Hypot(float64(gx), float64(gy)))
			}
		}
	})

	return PreparedSmoothedFrame{
		Width:         w,
		Height:        h,
		RGB:           rgb,
		Gradient:      grad,
		UnclippedMask: unclipped,
		ValidMask:     mask,
	}
}

// --- Curve LUTs & Compiled Photometric Transform (exact match to photometric-curves.ts) ---

func sanitizeCurvePoints(pts []CurvePoint) []CurvePoint {
	if len(pts) == 0 {
		return []CurvePoint{{0, 0}, {255, 255}}
	}
	cp := make([]CurvePoint, len(pts))
	for i, p := range pts {
		cp[i] = CurvePoint{Input: clampI(p.Input, 0, 255), Output: clampI(p.Output, 0, 255)}
	}
	sort.Slice(cp, func(i, j int) bool { return cp[i].Input < cp[j].Input })
	dedup := make([]CurvePoint, 0, len(cp))
	for _, p := range cp {
		if len(dedup) > 0 && dedup[len(dedup)-1].Input == p.Input {
			dedup[len(dedup)-1].Output = p.Output
		} else {
			dedup = append(dedup, p)
		}
	}
	for i := 1; i < len(dedup); i++ {
		if dedup[i].Output < dedup[i-1].Output {
			dedup[i].Output = dedup[i-1].Output
		}
	}
	if len(dedup) < 2 {
		return []CurvePoint{{0, dedup[0].Output}, {255, dedup[0].Output}}
	}
	if len(dedup) > 16 {
		return dedup[:16]
	}
	return dedup
}

func buildAffineCurvePoints(gain, bias float64) []CurvePoint {
	cands := []float64{0, 64, 128, 192, 255}
	if gain > 1e-6 {
		cands = append(cands, -bias/gain, (255.0-bias)/gain)
	}
	seen := make(map[int]bool, len(cands))
	inputs := make([]int, 0, len(cands))
	for _, v := range cands {
		iv := clampI(int(math.Round(v)), 0, 255)
		if !seen[iv] {
			seen[iv] = true
			inputs = append(inputs, iv)
		}
	}
	sort.Ints(inputs)
	pts := make([]CurvePoint, len(inputs))
	for i, in := range inputs {
		pts[i] = CurvePoint{
			Input:  in,
			Output: clampI(int(math.Round(gain*float64(in)+bias)), 0, 255),
		}
	}
	return pts
}

func buildCurveLut(pts []CurvePoint) [256]float32 {
	clean := sanitizeCurvePoints(pts)
	n := len(clean)
	h := make([]float64, n-1)
	delta := make([]float64, n-1)
	for i := 0; i < n-1; i++ {
		h[i] = math.Max(1e-6, float64(clean[i+1].Input-clean[i].Input))
		delta[i] = float64(clean[i+1].Output-clean[i].Output) / h[i]
	}
	m := make([]float64, n)
	m[0] = delta[0]
	m[n-1] = delta[n-2]
	for i := 1; i < n-1; i++ {
		if delta[i-1]*delta[i] <= 0 {
			m[i] = 0
		} else {
			w1 := 2*h[i] + h[i-1]
			w2 := h[i] + 2*h[i-1]
			m[i] = (w1 + w2) / (w1/delta[i-1] + w2/delta[i])
		}
	}
	var lut [256]float32
	last := n - 1
	seg := 0
	for x := 0; x < 256; x++ {
		if x <= clean[0].Input {
			lut[x] = float32(clean[0].Output)
			continue
		}
		if x >= clean[last].Input {
			lut[x] = float32(clean[last].Output)
			continue
		}
		for seg < last-1 && x > clean[seg+1].Input {
			seg++
		}
		p0, p1 := clean[seg], clean[seg+1]
		span := math.Max(1e-6, float64(p1.Input-p0.Input))
		t := float64(x-p0.Input) / span
		t2 := t * t
		t3 := t2 * t
		y := (2*t3-3*t2+1)*float64(p0.Output) +
			(t3-2*t2+t)*span*m[seg] +
			(-2*t3+3*t2)*float64(p1.Output) +
			(t3-t2)*span*m[seg+1]
		lut[x] = float32(clampF(y, 0, 255))
	}
	return lut
}

func invertCurveLut(lut [256]float32) [256]float32 {
	var inv [256]float32
	for y := 0; y < 256; y++ {
		yf := float32(y)
		if yf <= lut[0] {
			inv[y] = 0
			continue
		}
		if yf >= lut[255] {
			inv[y] = 255
			continue
		}
		lo, hi := 0, 255
		for lo+1 < hi {
			mid := (lo + hi) >> 1
			if lut[mid] <= yf {
				lo = mid
			} else {
				hi = mid
			}
		}
		span := lut[hi] - lut[lo]
		if span > 1e-6 {
			inv[y] = float32(lo) + (yf-lut[lo])/span
		} else {
			inv[y] = float32(lo)
		}
	}
	return inv
}

func sampleLut(lut *[256]float32, v float64) float64 {
	if v <= 0 {
		return float64(lut[0])
	}
	if v >= 255 {
		return float64(lut[255])
	}
	lo := int(v)
	return float64(lut[lo]) + float64(lut[lo+1]-lut[lo])*(v-float64(lo))
}

func determinant3x3(r [3][3]float64) float64 {
	return r[0][0]*(r[1][1]*r[2][2]-r[1][2]*r[2][1]) -
		r[0][1]*(r[1][0]*r[2][2]-r[1][2]*r[2][0]) +
		r[0][2]*(r[1][0]*r[2][1]-r[1][1]*r[2][0])
}

func invertColorMatrix(m *PhotometricColorMatrix) *PhotometricColorMatrix {
	if m == nil {
		return nil
	}
	det := determinant3x3(m.Rows)
	if !isFinite(det) || math.Abs(det) < 0.2 {
		return nil
	}
	inv := 1.0 / det
	a, b, c := m.Rows[0][0], m.Rows[0][1], m.Rows[0][2]
	d, e, f := m.Rows[1][0], m.Rows[1][1], m.Rows[1][2]
	g, h, i := m.Rows[2][0], m.Rows[2][1], m.Rows[2][2]
	rows := [3][3]float64{
		{(e*i - f*h) * inv, (c*h - b*i) * inv, (b*f - c*e) * inv},
		{(f*g - d*i) * inv, (a*i - c*g) * inv, (c*d - a*f) * inv},
		{(d*h - e*g) * inv, (b*g - a*h) * inv, (a*e - b*d) * inv},
	}
	o0, o1, o2 := m.Offsets[0], m.Offsets[1], m.Offsets[2]
	return &PhotometricColorMatrix{
		Rows: rows,
		Offsets: [3]float64{
			-(rows[0][0]*o0 + rows[0][1]*o1 + rows[0][2]*o2),
			-(rows[1][0]*o0 + rows[1][1]*o1 + rows[1][2]*o2),
			-(rows[2][0]*o0 + rows[2][1]*o1 + rows[2][2]*o2),
		},
	}
}

// CompiledPhotometric holds precomputed 256-entry forward/inverse LUTs & optional 3x3 matrices.
type CompiledPhotometric struct {
	Luts        [3][256]float32
	InverseLuts [3][256]float32
	ColorMatrix *PhotometricColorMatrix
	InverseMat  *PhotometricColorMatrix
}

// CompilePhotometric builds fast forward/inverse evaluators matching compilePhotometricTransform in TS.
func CompilePhotometric(model *PhotometricModel) *CompiledPhotometric {
	if model == nil {
		return nil
	}
	hasCurve := model.Kind != "identity"
	hasMatrix := model.ColorMatrix != nil
	if !hasCurve && !hasMatrix {
		return nil
	}
	var idLut [256]float32
	for i := 0; i < 256; i++ {
		idLut[i] = float32(i)
	}
	comp := &CompiledPhotometric{
		ColorMatrix: model.ColorMatrix,
		InverseMat:  invertColorMatrix(model.ColorMatrix),
	}
	for ch := 0; ch < 3; ch++ {
		if !hasCurve {
			comp.Luts[ch] = idLut
			comp.InverseLuts[ch] = idLut
			continue
		}
		var pts []CurvePoint
		if model.Kind == "curve" && model.ChannelCurves != nil && len(model.ChannelCurves[ch]) > 0 {
			pts = sanitizeCurvePoints(model.ChannelCurves[ch])
		} else if model.Kind == "luminance" {
			pts = buildAffineCurvePoints(model.BrightnessGain, model.BrightnessBias)
		} else {
			pts = buildAffineCurvePoints(model.Gains[ch], model.Biases[ch])
		}
		comp.Luts[ch] = buildCurveLut(pts)
		comp.InverseLuts[ch] = invertCurveLut(comp.Luts[ch])
	}
	return comp
}

func (c *CompiledPhotometric) applyForward(r, g, b float64) (float64, float64, float64) {
	cr := sampleLut(&c.Luts[0], r)
	cg := sampleLut(&c.Luts[1], g)
	cb := sampleLut(&c.Luts[2], b)
	if c.ColorMatrix == nil {
		return cr, cg, cb
	}
	rows, off := c.ColorMatrix.Rows, c.ColorMatrix.Offsets
	return clampF(rows[0][0]*cr+rows[0][1]*cg+rows[0][2]*cb+off[0], 0, 255),
		clampF(rows[1][0]*cr+rows[1][1]*cg+rows[1][2]*cb+off[1], 0, 255),
		clampF(rows[2][0]*cr+rows[2][1]*cg+rows[2][2]*cb+off[2], 0, 255)
}

// --- Global Photometric Fitting (IRLS Affine + 9-Knot Monotone Curves + 3x3 Color Matrix) ---

type colorSample struct {
	x, y           int
	ref            [3]float64
	mov            [3]float64
	refLab         [3]float64
	movLuma        float64
	lumaBin        int
	priorW         float64
	weight         float64
	isSeam         bool
	validation     bool
	excluded       bool
}

func lumaOf(rgb [3]float64) float64 {
	return 0.299*rgb[0] + 0.587*rgb[1] + 0.114*rgb[2]
}

type validMaskSamplingGeom struct {
	step        int
	seamDistMap []uint16
	invSeamSpan float64
}

func buildValidMaskSamplingGeometry(mask []byte, w, h, maxSamples int) validMaskSamplingGeom {
	total := w * h
	if len(mask) < total || total <= 0 {
		step := int(math.Ceil(math.Sqrt(float64(total) / float64(maxSamples))))
		if step < 2 {
			step = 2
		}
		return validMaskSamplingGeom{step: step}
	}
	validCount := 0
	minX, maxX := w, -1
	minY, maxY := h, -1
	for y := 0; y < h; y++ {
		row := y * w
		for x := 0; x < w; x++ {
			if mask[row+x] != 0 {
				validCount++
				if x < minX {
					minX = x
				}
				if x > maxX {
					maxX = x
				}
				if y < minY {
					minY = y
				}
				if y > maxY {
					maxY = y
				}
			}
		}
	}
	validFrac := float64(validCount) / float64(total)
	var step int
	if validCount > 0 && validFrac < 0.85 {
		minStep := 2
		if validCount < 2000 {
			minStep = 1
		}
		step = int(math.Ceil(math.Sqrt(float64(validCount) / float64(maxSamples))))
		if step < minStep {
			step = minStep
		}
	} else {
		step = int(math.Ceil(math.Sqrt(float64(total) / float64(maxSamples))))
		if step < 2 {
			step = 2
		}
	}
	if validCount <= 0 || validCount >= total {
		return validMaskSamplingGeom{step: step}
	}

	const inf uint16 = 65534
	dist := make([]uint16, total)
	for i := 0; i < total; i++ {
		if mask[i] != 0 {
			dist[i] = inf
		}
	}
	for y := 0; y < h; y++ {
		row := y * w
		for x := 0; x < w; x++ {
			idx := row + x
			d := dist[idx]
			if d == 0 {
				continue
			}
			if x > 0 {
				if dl := dist[idx-1] + 1; dl < d {
					d = dl
				}
			}
			if y > 0 {
				if du := dist[idx-w] + 1; du < d {
					d = du
				}
			}
			dist[idx] = d
		}
	}
	for y := h - 1; y >= 0; y-- {
		row := y * w
		for x := w - 1; x >= 0; x-- {
			idx := row + x
			d := dist[idx]
			if d == 0 {
				continue
			}
			if x+1 < w {
				if dr := dist[idx+1] + 1; dr < d {
					d = dr
				}
			}
			if y+1 < h {
				if dd := dist[idx+w] + 1; dd < d {
					d = dd
				}
			}
			dist[idx] = d
		}
	}
	validW := maxX - minX + 1
	validH := maxY - minY + 1
	if validW < 1 {
		validW = 1
	}
	if validH < 1 {
		validH = 1
	}
	seamSpan := float64(validW)
	if float64(validH) < seamSpan {
		seamSpan = float64(validH)
	}
	return validMaskSamplingGeom{
		step:        step,
		seamDistMap: dist,
		invSeamSpan: 1.0 / seamSpan,
	}
}

// FitPhotometricModel fits & validates a global non-destructive PhotometricModel
// (affine luminance/RGB, smooth monotone 9-knot RGB Curves, and optional 3x3 Channel Mixer)
// with OKLab perceptual & tone-band safety gates matching src/core/registration/photometric.ts.
func FitPhotometricModel(ref, mov Frame, refPrep, movPrep PreparedSmoothedFrame) *PhotometricModel {
	w, h := ref.Width, ref.Height
	if w != mov.Width || h != mov.Height || w < 16 || h < 16 {
		return &PhotometricModel{Gains: [3]float64{1, 1, 1}, Kind: "identity", BrightnessGain: 1, SaturationScale: 1, RejectionReason: "invalid-frame"}
	}
	geom := buildValidMaskSamplingGeometry(refPrep.ValidMask, w, h, photoMaxSamples)
	step := geom.step
	start := step / 2
	if start < 1 {
		start = 1
	}

	samples := make([]colorSample, 0, photoMaxSamples)
	for y := start; y < h-1; y += step {
		ny := (float64(y) + 0.5) / float64(h)
		for x := start; x < w-1; x += step {
			idx := y*w + x
			if refPrep.UnclippedMask[idx] == 0 || movPrep.UnclippedMask[idx] == 0 {
				continue
			}
			o := idx * 3
			refRGB := [3]float64{float64(refPrep.RGB[o]), float64(refPrep.RGB[o+1]), float64(refPrep.RGB[o+2])}
			movRGB := [3]float64{float64(movPrep.RGB[o]), float64(movPrep.RGB[o+1]), float64(movPrep.RGB[o+2])}
			grad := math.Max(float64(refPrep.Gradient[idx]), float64(movPrep.Gradient[idx]))
			flatW := 1.0 / (1.0 + (grad/22.0)*(grad/22.0))
			nx := (float64(x) + 0.5) / float64(w)
			var isSeam bool
			var seamW float64
			if geom.seamDistMap != nil {
				normEdgeDist := math.Min(1.0, float64(geom.seamDistMap[idx])*geom.invSeamSpan)
				isSeam = normEdgeDist < 0.22
				seamW = 1.0 + 2.2*math.Exp(-normEdgeDist/0.16)
			} else {
				edgeDist := math.Min(math.Min(nx, 1-nx), math.Min(ny, 1-ny))
				isSeam = edgeDist < 0.20
				seamW = 1.0
				if isSeam {
					seamW = 1.65
				}
			}
			gx, gy := x/step, y/step
			hash := uint32(gx*73856093) ^ uint32(gy*19349663)
			mLuma := lumaOf(movRGB)
			bin := clampI(int((mLuma/256.0)*lumaStratBins), 0, lumaStratBins-1)
			rL, rA, rB := rgbToOklab(refRGB[0], refRGB[1], refRGB[2])
			samples = append(samples, colorSample{
				x: x, y: y, ref: refRGB, mov: movRGB,
				refLab:     [3]float64{rL, rA, rB},
				movLuma:    mLuma,
				lumaBin:    bin,
				priorW:     flatW * seamW,
				weight:     1.0,
				isSeam:     isSeam,
				validation: (hash & 3) == 0,
			})
		}
	}

	if len(samples) < photoMinValidationSamples*2 {
		return &PhotometricModel{Gains: [3]float64{1, 1, 1}, Kind: "identity", BrightnessGain: 1, SaturationScale: 1, RejectionReason: "insufficient-samples"}
	}

	// Pass-0 outlier exclusion: reject edited pixels whose raw difference is far above the core.
	rawDiffs := make([]float64, len(samples))
	for i, s := range samples {
		dr, dg, db := s.ref[0]-s.mov[0], s.ref[1]-s.mov[1], s.ref[2]-s.mov[2]
		rawDiffs[i] = math.Sqrt((dr*dr + dg*dg + db*db) / 3.0)
	}
	sortedDiffs := make([]float64, len(rawDiffs))
	copy(sortedDiffs, rawDiffs)
	sort.Float64s(sortedDiffs)
	q25 := sortedDiffs[len(sortedDiffs)/4]
	excThresh := math.Max(18.0, q25*3.8)
	excludedCount := 0
	for i := range samples {
		if rawDiffs[i] > excThresh {
			samples[i].excluded = true
			excludedCount++
		}
	}
	excFrac := float64(excludedCount) / float64(len(samples))
	if excFrac > photoMaxExcludedFrac {
		// Too many excluded: relax exclusion so large global shifts still fit cleanly.
		for i := range samples {
			samples[i].excluded = false
		}
		excFrac = 0
	}

	type evalRes struct {
		rmse, oklabRmse, seamRmse float64
		count                     int
		bandOklab                 [3]float64
		bandCount                 [3]int
		shadowChromaBias          float64
	}
	evaluate := func(mapFn func(r, g, b float64) (float64, float64, float64)) evalRes {
		var r evalRes
		var sqRGB, sqLab, sqSeam float64
		var seamCnt int
		var bSq [3]float64
		var shDa, shDb float64
		shCnt := 0
		for _, s := range samples {
			if !s.validation || s.excluded {
				continue
			}
			pr, pg, pb := mapFn(s.mov[0], s.mov[1], s.mov[2])
			dr, dg, db := pr-s.ref[0], pg-s.ref[1], pb-s.ref[2]
			eSq := (dr*dr + dg*dg + db*db) / 3.0
			sqRGB += eSq
			r.count++
			if s.isSeam {
				sqSeam += eSq
				seamCnt++
			}
			pL, pA, pB := rgbToOklab(pr, pg, pb)
			dL, dA, dB := pL-s.refLab[0], pA-s.refLab[1], pB-s.refLab[2]
			labSq := dL*dL + dA*dA + dB*dB
			sqLab += labSq
			band := 1
			if s.movLuma < shadowLumaMax {
				band = 0
				shDa += dA
				shDb += dB
				shCnt++
			} else if s.movLuma >= midtoneLumaMax {
				band = 2
			}
			bSq[band] += labSq
			r.bandCount[band]++
		}
		if r.count > 0 {
			r.rmse = math.Sqrt(sqRGB / float64(r.count))
			r.oklabRmse = math.Sqrt(sqLab / float64(r.count))
		}
		if seamCnt > 0 {
			r.seamRmse = math.Sqrt(sqSeam / float64(seamCnt))
		}
		for b := 0; b < 3; b++ {
			if r.bandCount[b] > 0 {
				r.bandOklab[b] = math.Sqrt(bSq[b] / float64(r.bandCount[b]))
			}
		}
		if shCnt > 0 {
			r.shadowChromaBias = math.Hypot(shDa/float64(shCnt), shDb/float64(shCnt))
		}
		return r
	}

	baseEval := evaluate(func(r, g, b float64) (float64, float64, float64) { return r, g, b })
	if baseEval.count < photoMinValidationSamples {
		return &PhotometricModel{Gains: [3]float64{1, 1, 1}, Kind: "identity", BrightnessGain: 1, SaturationScale: 1, BaselineRMSE: baseEval.rmse, RMSE: baseEval.rmse, RejectionReason: "insufficient-validation-samples"}
	}

	// Collect active training set.
	train := make([]*colorSample, 0, len(samples))
	for i := range samples {
		if !samples[i].validation && !samples[i].excluded {
			train = append(train, &samples[i])
		}
	}

	// Compute 8-bin luminance stratification scales.
	computeBinScales := func(ws []float64) [lumaStratBins]float64 {
		var tot [lumaStratBins]float64
		var cnt [lumaStratBins]int
		totalW := 0.0
		for i, s := range train {
			w := ws[i] * s.priorW
			if w <= 0 {
				continue
			}
			tot[s.lumaBin] += w
			cnt[s.lumaBin]++
			totalW += w
		}
		var scales [lumaStratBins]float64
		for b := 0; b < lumaStratBins; b++ {
			scales[b] = 1
		}
		if totalW <= 1e-6 {
			return scales
		}
		pop := 0
		minPop := totalW * 0.005
		for b := 0; b < lumaStratBins; b++ {
			if cnt[b] >= 4 && tot[b] >= minPop {
				pop++
			}
		}
		meanW := totalW / math.Max(1, float64(pop))
		for b := 0; b < lumaStratBins; b++ {
			if cnt[b] >= 4 && tot[b] >= minPop {
				scales[b] = clampF(meanW/tot[b], 0.35, 5.0)
			}
		}
		return scales
	}

	// Fit IRLS robust affine candidates: luminance & per-channel RGB.
	fitAffine := func(perChannel bool) ([3]float64, [3]float64) {
		gains := [3]float64{1, 1, 1}
		biases := [3]float64{0, 0, 0}
		ws := make([]float64, len(train))
		for i := range ws {
			ws[i] = 1.0
		}
		resBuf := make([]float64, len(train))
		for iter := 0; iter < 5; iter++ {
			scales := computeBinScales(ws)
			if !perChannel {
				var sw, sx, sy, sxx, sxy float64
				for i, s := range train {
					w := ws[i] * s.priorW * scales[s.lumaBin]
					if w <= 0 {
						continue
					}
					for c := 0; c < 3; c++ {
						x, y := s.mov[c], s.ref[c]
						sw += w
						sx += w * x
						sy += w * y
						sxx += w * x * x
						sxy += w * x * y
					}
				}
				den := sw*sxx - sx*sx
				g, b := 1.0, 0.0
				if sw > 0 && math.Abs(den) > 1e-6 {
					g = clampF((sw*sxy-sx*sy)/den, 0.65, 1.50)
					b = clampF((sy*sxx-sx*sxy)/den, -48, 48)
				}
				gains = [3]float64{g, g, g}
				biases = [3]float64{b, b, b}
			} else {
				for c := 0; c < 3; c++ {
					var sw, sx, sy, sxx, sxy float64
					for i, s := range train {
						w := ws[i] * s.priorW * scales[s.lumaBin]
						if w <= 0 {
							continue
						}
						x, y := s.mov[c], s.ref[c]
						sw += w
						sx += w * x
						sy += w * y
						sxx += w * x * x
						sxy += w * x * y
					}
					den := sw*sxx - sx*sx
					if sw > 0 && math.Abs(den) > 1e-6 {
						gains[c] = clampF((sw*sxy-sx*sy)/den, 0.65, 1.50)
						biases[c] = clampF((sy*sxx-sx*sxy)/den, -48, 48)
					}
				}
			}
			if iter == 4 {
				break
			}
			for i, s := range train {
				dr := gains[0]*s.mov[0] + biases[0] - s.ref[0]
				dg := gains[1]*s.mov[1] + biases[1] - s.ref[1]
				db := gains[2]*s.mov[2] + biases[2] - s.ref[2]
				resBuf[i] = math.Sqrt((dr*dr + dg*dg + db*db) / 3.0)
			}
			cp := make([]float64, len(resBuf))
			copy(cp, resBuf)
			sort.Float64s(cp)
			cut := math.Max(10.0, cp[len(cp)/4]*3.5)
			for i, e := range resBuf {
				if e >= cut {
					ws[i] = 0
				} else {
					r := e / cut
					ws[i] = (1 - r*r) * (1 - r*r)
				}
			}
		}
		return gains, biases
	}

	lumG, lumB := fitAffine(false)
	rgbG, rgbB := fitAffine(true)

	// Fit 9-knot monotone non-linear RGB curves (Tikhonov-regularized 9x9 normal equations).
	fitCurves := func() (*[3][]CurvePoint, bool) {
		if len(train) < 48 {
			return nil, false
		}
		kCount := len(curveKnots)
		var neutralPrior [9]float64
		for j, k := range curveKnots {
			lm := clampF(lumG[0]*float64(k)+lumB[0], 0, 255)
			kn := float64(k) / 255.0
			tb := math.Min(1.0, math.Min(kn, 1-kn)/0.25)
			neutralPrior[j] = float64(k) + tb*(lm-float64(k))
		}
		ws := make([]float64, len(train))
		for i := range ws {
			ws[i] = 1.0
		}

		var outCurves [3][]CurvePoint
		for pass := 0; pass < 3; pass++ {
			scales := computeBinScales(ws)
			var mats [3][]float64
			var rhss [3][]float64
			for c := 0; c < 3; c++ {
				mats[c] = make([]float64, kCount*kCount)
				rhss[c] = make([]float64, kCount)
			}
			totW := 0.0
			for i, s := range train {
				w := ws[i] * s.priorW * scales[s.lumaBin]
				if w <= 0 {
					continue
				}
				totW += w
				for c := 0; c < 3; c++ {
					x := clampF(s.mov[c], 0, 255)
					j := int(x / 32.0)
					if j >= kCount-1 {
						j = kCount - 2
					}
					span := float64(curveKnots[j+1] - curveKnots[j])
					t := clampF((x-float64(curveKnots[j]))/span, 0, 1)
					w0, w1 := 1-t, t
					y := s.ref[c]
					m := mats[c]
					r := rhss[c]
					m[j*kCount+j] += w * w0 * w0
					m[j*kCount+j+1] += w * w0 * w1
					m[(j+1)*kCount+j] += w * w1 * w0
					m[(j+1)*kCount+j+1] += w * w1 * w1
					r[j] += w * w0 * y
					r[j+1] += w * w1 * y
				}
			}
			if totW <= 1e-6 {
				return nil, false
			}
			regPrior := totW * 0.008
			regSmooth := totW * 0.035
			for c := 0; c < 3; c++ {
				m := mats[c]
				r := rhss[c]
				for j := 0; j < kCount; j++ {
					m[j*kCount+j] += regPrior
					r[j] += regPrior * neutralPrior[j]
				}
				// Second-difference curvature smoothness penalty
				for j := 1; j < kCount-1; j++ {
					// (y_{j-1} - 2 y_j + y_{j+1})^2
					m[(j-1)*kCount+(j-1)] += regSmooth
					m[(j-1)*kCount+j] -= 2 * regSmooth
					m[(j-1)*kCount+(j+1)] += regSmooth
					m[j*kCount+(j-1)] -= 2 * regSmooth
					m[j*kCount+j] += 4 * regSmooth
					m[j*kCount+(j+1)] -= 2 * regSmooth
					m[(j+1)*kCount+(j-1)] += regSmooth
					m[(j+1)*kCount+j] -= 2 * regSmooth
					m[(j+1)*kCount+(j+1)] += regSmooth
				}
				sol, ok := solveLinearN(m, r, kCount)
				if !ok {
					return nil, false
				}
				// Project onto monotone slope & max-deviation bounds
				out := make([]float64, kCount)
				for j, k := range curveKnots {
					out[j] = clampF(sol[j], math.Max(0, float64(k)-curveMaxDeviation), math.Min(255, float64(k)+curveMaxDeviation))
				}
				for sw := 0; sw < 16; sw++ {
					for j := 0; j < kCount-1; j++ {
						dx := float64(curveKnots[j+1] - curveKnots[j])
						minS, maxS := dx*curveMinSlope, dx*curveMaxSlope
						diff := out[j+1] - out[j]
						if diff < minS {
							fix := 0.5 * (minS - diff)
							out[j] -= fix
							out[j+1] += fix
						} else if diff > maxS {
							fix := 0.5 * (diff - maxS)
							out[j] += fix
							out[j+1] -= fix
						}
					}
					for j, k := range curveKnots {
						out[j] = clampF(out[j], math.Max(0, float64(k)-curveMaxDeviation), math.Min(255, float64(k)+curveMaxDeviation))
					}
				}
				for j := 1; j < kCount; j++ {
					if out[j] < out[j-1] {
						out[j] = out[j-1]
					}
				}
				pts := make([]CurvePoint, kCount)
				for j, k := range curveKnots {
					pts[j] = CurvePoint{Input: k, Output: int(math.Round(out[j]))}
				}
				outCurves[c] = sanitizeCurvePoints(pts)
			}
			if pass == 2 {
				break
			}
			var luts [3][256]float32
			for c := 0; c < 3; c++ {
				luts[c] = buildCurveLut(outCurves[c])
			}
			resBuf := make([]float64, len(train))
			for i, s := range train {
				dr := sampleLut(&luts[0], s.mov[0]) - s.ref[0]
				dg := sampleLut(&luts[1], s.mov[1]) - s.ref[1]
				db := sampleLut(&luts[2], s.mov[2]) - s.ref[2]
				resBuf[i] = math.Sqrt((dr*dr + dg*dg + db*db) / 3.0)
			}
			cp := make([]float64, len(resBuf))
			copy(cp, resBuf)
			sort.Float64s(cp)
			cut := math.Max(9.0, cp[len(cp)/4]*3.5)
			for i, e := range resBuf {
				if e >= cut {
					ws[i] = 0
				} else {
					r := e / cut
					ws[i] = (1 - r*r) * (1 - r*r)
				}
			}
		}
		return &outCurves, true
	}

	// Candidate selection with perceptual OKLab + tone-band + shadow-chroma safety gates.
	passesSafety := func(ev evalRes) bool {
		if ev.rmse > baseEval.rmse-0.25 {
			return false
		}
		if ev.oklabRmse > baseEval.oklabRmse-0.08 {
			return false
		}
		if ev.shadowChromaBias > baseEval.shadowChromaBias+0.60 {
			return false
		}
		for b := 0; b < 3; b++ {
			if ev.bandCount[b] >= 32 {
				if ev.bandOklab[b] > baseEval.bandOklab[b]+0.35 && ev.bandOklab[b] > baseEval.bandOklab[b]*1.15 {
					return false
				}
			}
		}
		return true
	}

	bestKind := "identity"
	bestGains := [3]float64{1, 1, 1}
	bestBiases := [3]float64{0, 0, 0}
	var bestCurves *[3][]CurvePoint
	bestEval := baseEval

	// 1. Evaluate luminance affine
	lumEval := evaluate(func(r, g, b float64) (float64, float64, float64) {
		return clampF(lumG[0]*r+lumB[0], 0, 255), clampF(lumG[1]*g+lumB[1], 0, 255), clampF(lumG[2]*b+lumB[2], 0, 255)
	})
	if passesSafety(lumEval) && lumEval.oklabRmse < bestEval.oklabRmse-0.08 {
		bestKind, bestGains, bestBiases, bestEval = "luminance", lumG, lumB, lumEval
	}

	// 2. Evaluate per-channel RGB affine
	rgbEval := evaluate(func(r, g, b float64) (float64, float64, float64) {
		return clampF(rgbG[0]*r+rgbB[0], 0, 255), clampF(rgbG[1]*g+rgbB[1], 0, 255), clampF(rgbG[2]*b+rgbB[2], 0, 255)
	})
	if passesSafety(rgbEval) && rgbEval.oklabRmse < bestEval.oklabRmse-0.08 {
		bestKind, bestGains, bestBiases, bestEval = "rgb", rgbG, rgbB, rgbEval
	}

	// 3. Evaluate 9-knot monotone non-linear RGB curves
	if curves, ok := fitCurves(); ok {
		var luts [3][256]float32
		for c := 0; c < 3; c++ {
			luts[c] = buildCurveLut(curves[c])
		}
		cEval := evaluate(func(r, g, b float64) (float64, float64, float64) {
			return sampleLut(&luts[0], r), sampleLut(&luts[1], g), sampleLut(&luts[2], b)
		})
		if passesSafety(cEval) && cEval.oklabRmse < bestEval.oklabRmse-0.06 {
			bestKind, bestGains, bestBiases, bestCurves, bestEval = "curve", rgbG, rgbB, curves, cEval
		}
	}

	// 4. Optional cross-channel 3x3 ColorMatrix (Channel Mixer) on top of winning curves.
	var bestMatrix *PhotometricColorMatrix
	if bestKind != "identity" && len(train) >= 96 {
		tmpModel := &PhotometricModel{
			Gains:          bestGains,
			Biases:         bestBiases,
			Kind:           bestKind,
			ChannelCurves:  bestCurves,
			BrightnessGain: lumG[0],
			BrightnessBias: lumB[0],
		}
		if comp := CompilePhotometric(tmpModel); comp != nil {
			if mat := fitCrossChannelMatrix(train, comp); mat != nil {
				mEval := evaluate(func(r, g, b float64) (float64, float64, float64) {
					cr := sampleLut(&comp.Luts[0], r)
					cg := sampleLut(&comp.Luts[1], g)
					cb := sampleLut(&comp.Luts[2], b)
					return clampF(mat.Rows[0][0]*cr+mat.Rows[0][1]*cg+mat.Rows[0][2]*cb+mat.Offsets[0], 0, 255),
						clampF(mat.Rows[1][0]*cr+mat.Rows[1][1]*cg+mat.Rows[1][2]*cb+mat.Offsets[1], 0, 255),
						clampF(mat.Rows[2][0]*cr+mat.Rows[2][1]*cg+mat.Rows[2][2]*cb+mat.Offsets[2], 0, 255)
				})
				if passesSafety(mEval) && mEval.oklabRmse < bestEval.oklabRmse-0.12 {
					bestMatrix = mat
					bestEval = mEval
				}
			}
		}
	}

	improvement := baseEval.rmse - bestEval.rmse
	relGain := improvement / math.Max(1.0, baseEval.rmse)
	accepted := bestKind != "identity" && (improvement >= 0.45 && relGain >= 0.045)
	rej := ""
	if !accepted {
		rej = "photometric-improvement-too-small"
		bestKind = "identity"
		bestGains = [3]float64{1, 1, 1}
		bestBiases = [3]float64{0, 0, 0}
		bestCurves = nil
		bestMatrix = nil
	}

	return &PhotometricModel{
		Gains:                 bestGains,
		Biases:                bestBiases,
		Kind:                  bestKind,
		ChannelCurves:         bestCurves,
		ColorMatrix:           bestMatrix,
		Accepted:              accepted,
		RejectionReason:       rej,
		BrightnessGain:        lumG[0],
		BrightnessBias:        lumB[0],
		SaturationScale:       1.0,
		RMSE:                  bestEval.rmse,
		BaselineRMSE:          baseEval.rmse,
		OklabRMSE:             ptrFloat(bestEval.oklabRmse),
		BaselineOklabRMSE:     ptrFloat(baseEval.oklabRmse),
		SeamRMSE:              ptrFloat(bestEval.seamRmse),
		BaselineSeamRMSE:      ptrFloat(baseEval.seamRmse),
		ValidationImprovement: improvement,
		ExcludedFraction:      excFrac,
		ValidationSamples:     baseEval.count,
		Iterations:            5,
		Samples:               len(samples),
	}
}

func fitCrossChannelMatrix(train []*colorSample, comp *CompiledPhotometric) *PhotometricColorMatrix {
	var mat PhotometricColorMatrix
	const ridge = 450.0
	for ch := 0; ch < 3; ch++ {
		m := make([]float64, 16)
		rhs := make([]float64, 4)
		for _, s := range train {
			w := s.priorW
			if w <= 0 {
				continue
			}
			cr := sampleLut(&comp.Luts[0], s.mov[0])
			cg := sampleLut(&comp.Luts[1], s.mov[1])
			cb := sampleLut(&comp.Luts[2], s.mov[2])
			feat := [4]float64{cr, cg, cb, 1.0}
			y := s.ref[ch]
			for r := 0; r < 4; r++ {
				rhs[r] += w * feat[r] * y
				for c := 0; c < 4; c++ {
					m[r*4+c] += w * feat[r] * feat[c]
				}
			}
		}
		// Ridge pull toward identity row
		for k := 0; k < 3; k++ {
			m[k*4+k] += ridge
		}
		rhs[ch] += ridge
		m[15] += ridge * 0.25
		sol, ok := solveLinearN(m, rhs, 4)
		if !ok {
			return nil
		}
		// Keep off-diagonals conservative so Channel Mixer never causes wild color casts.
		for k := 0; k < 3; k++ {
			if k == ch {
				if sol[k] < 0.72 || sol[k] > 1.32 {
					return nil
				}
			} else if math.Abs(sol[k]) > 0.28 {
				return nil
			}
		}
		if math.Abs(sol[3]) > 24.0 {
			return nil
		}
		mat.Rows[ch] = [3]float64{sol[0], sol[1], sol[2]}
		mat.Offsets[ch] = sol[3]
	}
	if det := determinant3x3(mat.Rows); !isFinite(det) || det < 0.45 || det > 2.2 {
		return nil
	}
	return &mat
}

// --- Stage 3a: Bilateral Poisson Spatial Harmonization Field ---

type spatialSample struct {
	x, y       int
	nx, ny     float64
	ref        [3]float64
	refLuma    float64
	delta      [3]float64
	flatW      float64
	isSeam     bool
	validation bool
	excluded   bool
}

// FitSpatialColorField fits an ultra-low-frequency bilateral harmonic residual field
// matching src/core/registration/spatial-harmonization.ts.
func FitSpatialColorField(
	ref, mov Frame,
	globalModel *PhotometricModel,
	refPrep, movPrep PreparedSmoothedFrame,
) *SpatialColorField {
	return FitSpatialColorFieldWithMode(ref, mov, globalModel, refPrep, movPrep, false)
}

// FitSpatialColorFieldWithMode supports standard full-frame mode and outpaint seam mode
// (anchored on validMask interior seams with stronger screened outward decay to 0).
func FitSpatialColorFieldWithMode(
	ref, mov Frame,
	globalModel *PhotometricModel,
	refPrep, movPrep PreparedSmoothedFrame,
	outpaintMode bool,
) *SpatialColorField {
	w, h := ref.Width, ref.Height
	if w != mov.Width || h != mov.Height || w < 24 || h < 24 {
		return nil
	}
	var compiled *CompiledPhotometric
	if globalModel != nil && globalModel.Accepted {
		compiled = CompilePhotometric(globalModel)
	}

	maxDelta := spatialMaxDelta
	if outpaintMode {
		maxDelta = 18.0
	}

	var geom validMaskSamplingGeom
	if outpaintMode && len(refPrep.ValidMask) == w*h {
		geom = buildValidMaskSamplingGeometry(refPrep.ValidMask, w, h, spatialMaxSamples)
	} else {
		step := int(math.Ceil(math.Sqrt(float64(w*h) / float64(spatialMaxSamples))))
		if step < 2 {
			step = 2
		}
		geom.step = step
	}
	step := geom.step
	start := step / 2
	if start < 1 {
		start = 1
	}

	samples := make([]spatialSample, 0, spatialMaxSamples)
	for y := start; y < h-1; y += step {
		ny := (float64(y) + 0.5) / float64(h)
		for x := start; x < w-1; x += step {
			idx := y*w + x
			if refPrep.UnclippedMask[idx] == 0 || movPrep.UnclippedMask[idx] == 0 {
				continue
			}
			o := idx * 3
			r0, r1, r2 := float64(refPrep.RGB[o]), float64(refPrep.RGB[o+1]), float64(refPrep.RGB[o+2])
			m0, m1, m2 := float64(movPrep.RGB[o]), float64(movPrep.RGB[o+1]), float64(movPrep.RGB[o+2])
			g0, g1, g2 := m0, m1, m2
			if compiled != nil {
				g0, g1, g2 = compiled.applyForward(m0, m1, m2)
			}
			grad := math.Max(float64(refPrep.Gradient[idx]), float64(movPrep.Gradient[idx]))
			flatW := 1.0 / (1.0 + (grad/24.0)*(grad/24.0))
			nx := (float64(x) + 0.5) / float64(w)
			var isSeam bool
			if geom.seamDistMap != nil {
				isSeam = float64(geom.seamDistMap[idx])*geom.invSeamSpan < 0.22
			} else {
				edgeD := math.Min(math.Min(nx, 1-nx), math.Min(ny, 1-ny))
				isSeam = edgeD < 0.20
			}
			gx, gy := x/step, y/step
			hash := uint32(gx*73856093) ^ uint32(gy*19349663)
			samples = append(samples, spatialSample{
				x: x, y: y, nx: nx, ny: ny,
				ref:        [3]float64{r0, r1, r2},
				refLuma:    0.299*r0 + 0.587*r1 + 0.114*r2,
				delta:      [3]float64{r0 - g0, r1 - g1, r2 - g2},
				flatW:      flatW,
				isSeam:     isSeam,
				validation: (hash & 3) == 0,
			})
		}
	}
	if len(samples) < 200 {
		return nil
	}

	// Exclude edited-region high-residual outliers via robust MAD.
	mags := make([]float64, len(samples))
	for i, s := range samples {
		mags[i] = math.Sqrt((s.delta[0]*s.delta[0] + s.delta[1]*s.delta[1] + s.delta[2]*s.delta[2]) / 3.0)
	}
	cpMags := make([]float64, len(mags))
	copy(cpMags, mags)
	sort.Float64s(cpMags)
	med := cpMags[len(cpMags)/2]
	cut := math.Max(14.0, med*3.2)
	for i, m := range mags {
		if m > cut {
			samples[i].excluded = true
		}
	}

	aspect := float64(w) / float64(h)
	gridW, gridH := 24, 24
	if w >= h {
		gridH = clampI(int(math.Round(24.0/aspect)), 10, 24)
	} else {
		gridW = clampI(int(math.Round(24.0*aspect)), 10, 24)
	}
	cellCount := gridW * gridH
	buckets := make([][]int, cellCount)
	for i, s := range samples {
		if s.validation || s.excluded {
			continue
		}
		cx := clampI(int(s.nx*float64(gridW)), 0, gridW-1)
		cy := clampI(int(s.ny*float64(gridH)), 0, gridH-1)
		idx := cy*gridW + cx
		buckets[idx] = append(buckets[idx], i)
	}

	target := make([]float32, cellCount*3)
	cellWeight := make([]float32, cellCount)
	cellLuma := make([]float32, cellCount)
	hasLuma := make([]byte, cellCount)
	anchoredCells := 0
	anchoredLumaSum := 0.0

	var validCellFlags, seamCellFlags []byte
	validCellCount := cellCount
	totalSeamBoundaryCells := 0
	if outpaintMode && len(refPrep.ValidMask) == w*h {
		validCellFlags = make([]byte, cellCount)
		cellValidPx := make([]int, cellCount)
		cellTotalPx := make([]int, cellCount)
		scanStep := step
		if scanStep > 4 {
			scanStep = 4
		}
		if scanStep < 1 {
			scanStep = 1
		}
		for y := 0; y < h; y += scanStep {
			cy := clampI(int(((float64(y)+0.5)/float64(h))*float64(gridH)), 0, gridH-1)
			rowOff := y * w
			cellRow := cy * gridW
			for x := 0; x < w; x += scanStep {
				cx := clampI(int(((float64(x)+0.5)/float64(w))*float64(gridW)), 0, gridW-1)
				cIdx := cellRow + cx
				cellTotalPx[cIdx]++
				if refPrep.ValidMask[rowOff+x] != 0 {
					cellValidPx[cIdx]++
				}
			}
		}
		validCellCount = 0
		for i := 0; i < cellCount; i++ {
			if cellTotalPx[i] > 0 && float64(cellValidPx[i])/float64(cellTotalPx[i]) >= 0.20 {
				validCellFlags[i] = 1
				validCellCount++
			}
		}
		seamCellFlags = make([]byte, cellCount)
		for cy := 0; cy < gridH; cy++ {
			for cx := 0; cx < gridW; cx++ {
				idx := cy*gridW + cx
				if validCellFlags[idx] == 0 {
					continue
				}
				touchesExp := (cx > 0 && validCellFlags[idx-1] == 0) ||
					(cx+1 < gridW && validCellFlags[idx+1] == 0) ||
					(cy > 0 && validCellFlags[idx-gridW] == 0) ||
					(cy+1 < gridH && validCellFlags[idx+gridW] == 0)
				if touchesExp {
					seamCellFlags[idx] = 1
					totalSeamBoundaryCells++
				}
			}
		}
	}

	for cy := 0; cy < gridH; cy++ {
		for cx := 0; cx < gridW; cx++ {
			idx := cy*gridW + cx
			bkt := buckets[idx]
			if len(bkt) < 3 {
				continue
			}
			anchoredCells++
			borderScale := 1.0
			if outpaintMode && seamCellFlags != nil {
				if seamCellFlags[idx] != 0 {
					borderScale = 2.5
				}
			} else if cx < 2 || cx >= gridW-2 || cy < 2 || cy >= gridH-2 {
				borderScale = 2.0
			}
			cellWeight[idx] = float32(borderScale * math.Min(1.0, float64(len(bkt))/8.0))

			// Majority luminance filtering on cross-edge cells.
			lumas := make([]float64, len(bkt))
			for k, si := range bkt {
				lumas[k] = samples[si].refLuma
			}
			sort.Float64s(lumas)
			medL := lumas[len(lumas)/2]

			var kept []int
			for _, si := range bkt {
				if math.Abs(samples[si].refLuma-medL) <= spatialBilateralSigma {
					kept = append(kept, si)
				}
			}
			if len(kept) < 3 {
				kept = bkt
			}
			var lSum, lW float64
			for _, si := range kept {
				lSum += samples[si].refLuma * samples[si].flatW
				lW += samples[si].flatW
			}
			meanL := medL
			if lW > 1e-6 {
				meanL = lSum / lW
			}
			cellLuma[idx] = float32(meanL)
			hasLuma[idx] = 1
			anchoredLumaSum += meanL

			for c := 0; c < 3; c++ {
				var vSum, wSum float64
				for _, si := range kept {
					vSum += samples[si].delta[c] * samples[si].flatW
					wSum += samples[si].flatW
				}
				if wSum > 1e-6 {
					target[idx*3+c] = float32(vSum / wSum)
				}
			}
		}
	}

	// Propagate luminance into unanchored hole cells.
	fallbackLuma := float32(128)
	if anchoredCells > 0 {
		fallbackLuma = float32(anchoredLumaSum / float64(anchoredCells))
	}
	filled := make([]byte, cellCount)
	copy(filled, hasLuma)
	for stepIter := 0; stepIter < gridW+gridH; stepIter++ {
		nextL := make([]float32, cellCount)
		copy(nextL, cellLuma)
		nextF := make([]byte, cellCount)
		copy(nextF, filled)
		updated := false
		for cy := 0; cy < gridH; cy++ {
			for cx := 0; cx < gridW; cx++ {
				idx := cy*gridW + cx
				if filled[idx] != 0 {
					continue
				}
				var sum float32
				cnt := 0
				if cx > 0 && filled[idx-1] != 0 {
					sum += cellLuma[idx-1]
					cnt++
				}
				if cx+1 < gridW && filled[idx+1] != 0 {
					sum += cellLuma[idx+1]
					cnt++
				}
				if cy > 0 && filled[idx-gridW] != 0 {
					sum += cellLuma[idx-gridW]
					cnt++
				}
				if cy+1 < gridH && filled[idx+gridW] != 0 {
					sum += cellLuma[idx+gridW]
					cnt++
				}
				if cnt > 0 {
					nextL[idx] = sum / float32(cnt)
					nextF[idx] = 1
					updated = true
				}
			}
		}
		cellLuma = nextL
		filled = nextF
		if !updated {
			break
		}
	}
	for i := 0; i < cellCount; i++ {
		if filled[i] == 0 {
			cellLuma[i] = fallbackLuma
		}
	}

	// Bilateral edge weights + SOR harmonic diffusion (80 iterations on <=24x24 grid -> <0.1ms).
	edgeH := make([]float64, cellCount)
	edgeV := make([]float64, cellCount)
	for cy := 0; cy < gridH; cy++ {
		for cx := 0; cx < gridW; cx++ {
			idx := cy*gridW + cx
			if cx+1 < gridW {
				dl := float64(cellLuma[idx] - cellLuma[idx+1])
				t := dl * dl * spatialBilateralInvSigmaSq
				edgeH[idx] = 1.0 / (1.0 + t*(1+t))
			}
			if cy+1 < gridH {
				dl := float64(cellLuma[idx] - cellLuma[idx+gridW])
				t := dl * dl * spatialBilateralInvSigmaSq
				edgeV[idx] = 1.0 / (1.0 + t*(1+t))
			}
		}
	}

	deltas := make([]float32, len(target))
	copy(deltas, target)
	const lambdaLap = 1.8
	const lambdaZero = 0.04
	const outpaintUnanchoredLambdaZero = 0.18
	const omega = 1.45
	for iter := 0; iter < 80; iter++ {
		for cy := 0; cy < gridH; cy++ {
			for cx := 0; cx < gridW; cx++ {
				idx := cy*gridW + cx
				wt := float64(cellWeight[idx])
				var s0, s1, s2, nbW float64
				if cx > 0 {
					ew := edgeH[idx-1]
					n := (idx - 1) * 3
					s0 += float64(deltas[n]) * ew
					s1 += float64(deltas[n+1]) * ew
					s2 += float64(deltas[n+2]) * ew
					nbW += ew
				}
				if cx+1 < gridW {
					ew := edgeH[idx]
					n := (idx + 1) * 3
					s0 += float64(deltas[n]) * ew
					s1 += float64(deltas[n+1]) * ew
					s2 += float64(deltas[n+2]) * ew
					nbW += ew
				}
				if cy > 0 {
					ew := edgeV[idx-gridW]
					n := (idx - gridW) * 3
					s0 += float64(deltas[n]) * ew
					s1 += float64(deltas[n+1]) * ew
					s2 += float64(deltas[n+2]) * ew
					nbW += ew
				}
				if cy+1 < gridH {
					ew := edgeV[idx]
					n := (idx + gridW) * 3
					s0 += float64(deltas[n]) * ew
					s1 += float64(deltas[n+1]) * ew
					s2 += float64(deltas[n+2]) * ew
					nbW += ew
				}
				cellZero := lambdaZero
				if outpaintMode && validCellFlags != nil && validCellFlags[idx] == 0 {
					cellZero = outpaintUnanchoredLambdaZero
				}
				den := wt + lambdaLap*nbW + cellZero
				o := idx * 3
				gs0 := (wt*float64(target[o]) + lambdaLap*s0) / den
				gs1 := (wt*float64(target[o+1]) + lambdaLap*s1) / den
				gs2 := (wt*float64(target[o+2]) + lambdaLap*s2) / den
				deltas[o] = float32(clampF(float64(deltas[o])+omega*(gs0-float64(deltas[o])), -maxDelta, maxDelta))
				deltas[o+1] = float32(clampF(float64(deltas[o+1])+omega*(gs1-float64(deltas[o+1])), -maxDelta, maxDelta))
				deltas[o+2] = float32(clampF(float64(deltas[o+2])+omega*(gs2-float64(deltas[o+2])), -maxDelta, maxDelta))
			}
		}
	}

	maxAbs := 0.0
	for _, d := range deltas {
		if a := math.Abs(float64(d)); a > maxAbs {
			maxAbs = a
		}
	}

	// Perimeter / seam anchor check
	anchoredFrac := float64(anchoredCells) / float64(cellCount)
	if outpaintMode && validCellFlags != nil {
		denom := validCellCount
		if denom < 1 {
			denom = 1
		}
		anchoredFrac = float64(anchoredCells) / float64(denom)
	}
	anchoredSides := 0
	outpaintSeamAnchored := true
	if outpaintMode && seamCellFlags != nil && totalSeamBoundaryCells > 0 {
		anchoredSeamCells := 0
		for i := 0; i < cellCount; i++ {
			if seamCellFlags[i] != 0 && hasLuma[i] != 0 {
				anchoredSeamCells++
			}
		}
		seamFrac := float64(anchoredSeamCells) / float64(totalSeamBoundaryCells)
		outpaintSeamAnchored = anchoredSeamCells >= 2 && seamFrac >= 0.35
		if outpaintSeamAnchored {
			anchoredSides = anchoredSeamCells
			if anchoredSides > 4 {
				anchoredSides = 4
			}
		}
	} else {
		sideHit := func(pred func(cx, cy int) bool) bool {
			tot, hit := 0, 0
			for cy := 0; cy < gridH; cy++ {
				for cx := 0; cx < gridW; cx++ {
					if !pred(cx, cy) {
						continue
					}
					tot++
					if hasLuma[cy*gridW+cx] != 0 {
						hit++
					}
				}
			}
			return tot > 0 && float64(hit)/float64(tot) >= 0.25
		}
		if sideHit(func(cx, cy int) bool { return cy < 2 }) {
			anchoredSides++
		}
		if sideHit(func(cx, cy int) bool { return cy >= gridH-2 }) {
			anchoredSides++
		}
		if sideHit(func(cx, cy int) bool { return cx < 2 }) {
			anchoredSides++
		}
		if sideHit(func(cx, cy int) bool { return cx >= gridW-2 }) {
			anchoredSides++
		}
	}

	// Held-out validation check
	sampleSpatial := func(nx, ny, luma float64) (float64, float64, float64) {
		gx := clampF(nx*float64(gridW)-0.5, 0, float64(gridW-1))
		gy := clampF(ny*float64(gridH)-0.5, 0, float64(gridH-1))
		x0, y0 := int(gx), int(gy)
		x1 := clampI(x0+1, 0, gridW-1)
		y1 := clampI(y0+1, 0, gridH-1)
		fx, fy := gx-float64(x0), gy-float64(y0)
		c00, c10 := y0*gridW+x0, y0*gridW+x1
		c01, c11 := y1*gridW+x0, y1*gridW+x1
		bw := func(c int, base float64) float64 {
			d := luma - float64(cellLuma[c])
			t := d * d * spatialBilateralInvSigmaSq
			return base / (1.0 + t*(1+t))
		}
		w00 := bw(c00, (1-fx)*(1-fy))
		w10 := bw(c10, fx*(1-fy))
		w01 := bw(c01, (1-fx)*fy)
		w11 := bw(c11, fx*fy)
		wSum := w00 + w10 + w01 + w11
		if wSum <= 1e-8 {
			return 0, 0, 0
		}
		inv := 1.0 / wSum
		i00, i10, i01, i11 := c00*3, c10*3, c01*3, c11*3
		return (float64(deltas[i00])*w00 + float64(deltas[i10])*w10 + float64(deltas[i01])*w01 + float64(deltas[i11])*w11) * inv,
			(float64(deltas[i00+1])*w00 + float64(deltas[i10+1])*w10 + float64(deltas[i01+1])*w01 + float64(deltas[i11+1])*w11) * inv,
			(float64(deltas[i00+2])*w00 + float64(deltas[i10+2])*w10 + float64(deltas[i01+2])*w01 + float64(deltas[i11+2])*w11) * inv
	}

	var baseSq, afterSq, baseSeamSq, afterSeamSq float64
	var baseShadowSq, afterShadowSq, baseShDa, baseShDb, afterShDa, afterShDb float64
	valCnt, seamCnt, shadowCnt := 0, 0, 0
	for _, s := range samples {
		if !s.validation || s.excluded {
			continue
		}
		bR := clampF(s.ref[0]-s.delta[0], 0, 255)
		bG := clampF(s.ref[1]-s.delta[1], 0, 255)
		bB := clampF(s.ref[2]-s.delta[2], 0, 255)
		bL := 0.299*bR + 0.587*bG + 0.114*bB
		p0, p1, p2 := sampleSpatial(s.nx, s.ny, bL)
		atten := clampF((bL-spatialDarkAttenOffset)*spatialDarkAttenInvSpan, spatialDarkAttenMin, 1.0)
		p0 *= atten
		p1 *= atten
		p2 *= atten
		meanP := (p0 + p1 + p2) / 3.0
		maxC := math.Max(spatialChromaMinLimit, bL*spatialChromaLumaScale)
		p0 = meanP + clampF(p0-meanP, -maxC, maxC)
		p1 = meanP + clampF(p1-meanP, -maxC, maxC)
		p2 = meanP + clampF(p2-meanP, -maxC, maxC)

		bSq := (s.delta[0]*s.delta[0] + s.delta[1]*s.delta[1] + s.delta[2]*s.delta[2]) / 3.0
		e0, e1, e2 := s.delta[0]-p0, s.delta[1]-p1, s.delta[2]-p2
		aSq := (e0*e0 + e1*e1 + e2*e2) / 3.0
		baseSq += bSq
		afterSq += aSq
		valCnt++
		if s.isSeam {
			baseSeamSq += bSq
			afterSeamSq += aSq
			seamCnt++
		}
		if s.refLuma < shadowLumaMax {
			baseShadowSq += bSq
			afterShadowSq += aSq
			shadowCnt++
			_, rA, rB := rgbToOklab(s.ref[0], s.ref[1], s.ref[2])
			_, bA, bBl := rgbToOklab(bR, bG, bB)
			baseShDa += bA - rA
			baseShDb += bBl - rB
			_, aA, aBl := rgbToOklab(clampF(bR+p0, 0, 255), clampF(bG+p1, 0, 255), clampF(bB+p2, 0, 255))
			afterShDa += aA - rA
			afterShDb += aBl - rB
		}
	}

	baseRmse := math.Sqrt(baseSq / math.Max(1, float64(valCnt)))
	rmse := math.Sqrt(afterSq / math.Max(1, float64(valCnt)))
	baseSeamRmse := math.Sqrt(baseSeamSq / math.Max(1, float64(seamCnt)))
	seamRmse := math.Sqrt(afterSeamSq / math.Max(1, float64(seamCnt)))
	baseShadowRmse := math.Sqrt(baseShadowSq / math.Max(1, float64(shadowCnt)))
	shadowRmse := math.Sqrt(afterShadowSq / math.Max(1, float64(shadowCnt)))
	baseShadowBias := 0.0
	afterShadowBias := 0.0
	if shadowCnt > 0 {
		baseShadowBias = math.Hypot(baseShDa/float64(shadowCnt), baseShDb/float64(shadowCnt))
		afterShadowBias = math.Hypot(afterShDa/float64(shadowCnt), afterShDb/float64(shadowCnt))
	}
	shadowDegraded := shadowCnt >= 32 && (shadowRmse > baseShadowRmse+0.15 || afterShadowBias > baseShadowBias+0.45)

	overallGain := baseRmse - rmse
	overallRel := overallGain / math.Max(1.0, baseRmse)
	seamGain := baseSeamRmse - seamRmse
	seamRel := seamGain / math.Max(1.0, baseSeamRmse)
	seamGainThresh := 0.55
	seamRelThresh := 0.10
	if outpaintMode {
		seamGainThresh = 0.45
		seamRelThresh = 0.08
	}

	rej := ""
	insufficientAnchors := anchoredFrac < spatialMinAnchoredFrac || anchoredSides < spatialMinAnchoredSides
	if outpaintMode {
		insufficientAnchors = anchoredFrac < spatialMinAnchoredFrac || !outpaintSeamAnchored
	}
	if insufficientAnchors {
		rej = "insufficient spatial anchors"
	} else if valCnt < spatialMinValidationSamples {
		rej = "insufficient validation samples"
	} else if maxAbs < spatialMinPeakDelta {
		rej = "spatial residual is negligible"
	} else if shadowDegraded {
		rej = "spatial field degraded shadow tone or chroma"
	} else if rmse > baseRmse-0.1 || (seamCnt >= 16 && seamRmse > baseSeamRmse) {
		rej = "spatial field did not improve validation error"
	} else if !(overallGain >= 0.35 && overallRel >= 0.06) && !(seamCnt >= 16 && seamGain >= seamGainThresh && seamRel >= seamRelThresh) {
		rej = "spatial improvement is too small"
	}

	return &SpatialColorField{
		GridWidth:         gridW,
		GridHeight:        gridH,
		Deltas:            deltas,
		CellLuma:          cellLuma,
		Accepted:          rej == "",
		RejectionReason:   rej,
		BaselineRMSE:      baseRmse,
		RMSE:              rmse,
		BaselineSeamRMSE:  baseSeamRmse,
		SeamRMSE:          seamRmse,
		MaxAbsDelta:       maxAbs,
		AnchoredFraction:  anchoredFrac,
		AnchoredSides:     anchoredSides,
		ValidationSamples: valCnt,
	}
}
