package registration

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"hash/crc32"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"strings"
	"time"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

var (
	srgbPNGChunk = func() []byte {
		c := make([]byte, 13)
		c[3] = 1
		copy(c[4:8], "sRGB")
		c[8] = 0
		binary.BigEndian.PutUint32(c[9:13], crc32.ChecksumIEEE(c[4:9]))
		return c
	}()
	bilateralLUT = func() [513]float64 {
		var tbl [513]float64
		for i := 0; i <= 512; i++ {
			d := float64(i) * 0.5
			t := d * d * spatialBilateralInvSigmaSq
			tbl[i] = 1.0 / (1.0 + t*(1+t))
		}
		return tbl
	}()
)

func writeChunk(buf *bytes.Buffer, typ string, data []byte) {
	var hdr [8]byte
	binary.BigEndian.PutUint32(hdr[0:4], uint32(len(data)))
	copy(hdr[4:8], typ[:4])
	buf.Write(hdr[:])
	buf.Write(data)
	h := crc32.NewIEEE()
	_, _ = h.Write(hdr[4:8])
	_, _ = h.Write(data)
	var sum [4]byte
	binary.BigEndian.PutUint32(sum[:], h.Sum32())
	buf.Write(sum[:])
}

// EncodePNGFast encodes raw 1/3/4-channel 8-bit pixels into a lossless PNG with an sRGB
// chunk (for RGB/RGBA) using Go's compiled zlib + hardware CRC32 (~25-35ms on 2048x2048).
func EncodePNGFast(pixels []byte, width, height, channels, level int) []byte {
	if width <= 0 || height <= 0 || (channels != 1 && channels != 3 && channels != 4) {
		return nil
	}
	expected := width * height * channels
	if len(pixels) != expected {
		return nil
	}
	level = clampI(level, 0, 9)
	rowStride := width * channels
	scanlineStride := rowStride + 1

	var idat bytes.Buffer
	idat.Grow(expected/2 + 64)
	zw, err := zlib.NewWriterLevel(&idat, level)
	if err != nil {
		return nil
	}
	if level == 0 {
		var zero [1]byte
		for y := 0; y < height; y++ {
			_, _ = zw.Write(zero[:])
			_, _ = zw.Write(pixels[y*rowStride : (y+1)*rowStride])
		}
	} else {
		rowBuf := make([]byte, scanlineStride)
		rowBuf[0] = 1
		for y := 0; y < height; y++ {
			src := pixels[y*rowStride : (y+1)*rowStride]
			copy(rowBuf[1:1+channels], src[:channels])
			switch channels {
			case 3:
				for x := 3; x < rowStride; x += 3 {
					rowBuf[1+x] = src[x] - src[x-3]
					rowBuf[2+x] = src[x+1] - src[x-2]
					rowBuf[3+x] = src[x+2] - src[x-1]
				}
			case 4:
				for x := 4; x < rowStride; x += 4 {
					rowBuf[1+x] = src[x] - src[x-4]
					rowBuf[2+x] = src[x+1] - src[x-3]
					rowBuf[3+x] = src[x+2] - src[x-2]
					rowBuf[4+x] = src[x+3] - src[x-1]
				}
			default:
				for x := 1; x < rowStride; x++ {
					rowBuf[1+x] = src[x] - src[x-1]
				}
			}
			_, _ = zw.Write(rowBuf)
		}
	}
	if err := zw.Close(); err != nil {
		return nil
	}

	colorType := byte(0)
	if channels == 3 {
		colorType = 2
	} else if channels == 4 {
		colorType = 6
	}
	var ihdr [13]byte
	binary.BigEndian.PutUint32(ihdr[0:4], uint32(width))
	binary.BigEndian.PutUint32(ihdr[4:8], uint32(height))
	ihdr[8] = 8
	ihdr[9] = colorType

	var out bytes.Buffer
	out.Grow(8 + 25 + len(srgbPNGChunk) + 12 + idat.Len() + 12)
	out.Write(pngSig)
	writeChunk(&out, "IHDR", ihdr[:])
	if channels == 3 || channels == 4 {
		out.Write(srgbPNGChunk)
	}
	writeChunk(&out, "IDAT", idat.Bytes())
	writeChunk(&out, "IEND", nil)
	return out.Bytes()
}

// BuildSourceToFieldAffine matches buildSourceToFieldAffine in pre-placement-pipeline.ts.
func BuildSourceToFieldAffine(
	srcW, srcH int,
	target, clamped RectBounds,
	fitMode string,
	frameW, frameH int,
	globalTransform *SimilarityTransform,
) SourceToFieldAffine {
	sw := math.Max(1, float64(srcW))
	sh := math.Max(1, float64(srcH))
	cw := math.Max(1, clamped.Width)
	ch := math.Max(1, clamped.Height)
	rw := math.Max(1, float64(frameW))
	rh := math.Max(1, float64(frameH))

	placed := ComputePlacedRect(sw, sh, target, fitMode)
	sU := placed.Width / (sw * cw)
	oU := (placed.Left - clamped.Left) / cw
	sV := placed.Height / (sh * ch)
	oV := (placed.Top - clamped.Top) / ch

	t := identityTransform()
	if globalTransform != nil {
		t = *globalTransform
	}
	a, b, c, d := t.components()
	aspectHOverW := rh / rw
	aspectWOverH := rw / rh

	uAx := a * sU
	uAy := c * aspectHOverW * sV
	uB := a*oU + c*aspectHOverW*oV + (t.Tx+0.5*(1-a-c))/rw

	vAx := b * aspectWOverH * sU
	vAy := d * sV
	vB := b*aspectWOverH*oU + d*oV + (t.Ty+0.5*(1-b-d))/rh

	det := uAx*vAy - uAy*vAx
	invDet := 0.0
	if math.Abs(det) > 1e-12 {
		invDet = 1.0 / det
	}
	return SourceToFieldAffine{
		UAx: uAx, UAy: uAy, UB: uB,
		VAx: vAx, VAy: vAy, VB: vB,
		InvSxDu: vAy * invDet,
		InvSxDv: -uAy * invDet,
		InvSyDu: -vAx * invDet,
		InvSyDv: uAx * invDet,
	}
}

// ApplyFusedPreBakeMapped executes single-pass multi-core Catmull-Rom 16-tap bicubic
// resampling fusing 4x4 Bicubic Bezier local deformation, dense optical flow, bilateral
// spatial harmonization, and inverse photometric pre-compensation G^-1(G(I)+delta).
// Runs in ~15-30ms on 2048x2048 across multi-core CPUs (~600-800x faster than QuickJS-NG!).
func ApplyFusedPreBakeMapped(
	src []byte, width, height, channels int,
	mapping SourceToFieldAffine,
	flow *DenseOpticalFlowField,
	spatial *SpatialColorField,
	globalModel *PhotometricModel,
	localDef *LocalDeformationResult,
	localFrameW, localFrameH int,
) []byte {
	out := make([]byte, len(src))
	maxX, maxY := width-1, height-1
	rowStride := width * channels

	hasFlow := flow != nil && flow.Accepted && len(flow.Displacements) > 0
	hasLocal := localDef != nil && localDef.Success && len(localDef.BezierControls) == 16
	hasSpatial := spatial != nil && spatial.Accepted && len(spatial.Deltas) > 0
	hasWarp := hasFlow || hasLocal

	var compiled *CompiledPhotometric
	if hasSpatial && globalModel != nil && globalModel.Accepted {
		compiled = CompilePhotometric(globalModel)
	}

	var ctrlDx, ctrlDy [16]float64
	if hasLocal {
		for i := 0; i < 16; i++ {
			ctrlDx[i] = localDef.BezierControls[i].Dx
			ctrlDy[i] = localDef.BezierControls[i].Dy
		}
	}

	flowInvW, flowInvH := 0.0, 0.0
	fgw, fgh, fMaxGx, fMaxGy := 0, 0, 0, 0
	var fDisp []float32
	if hasFlow {
		fgw, fgh = flow.GridWidth, flow.GridHeight
		fMaxGx, fMaxGy = fgw-1, fgh-1
		fDisp = flow.Displacements
		flowInvW = 1.0 / math.Max(1, float64(flow.FrameWidth))
		flowInvH = 1.0 / math.Max(1, float64(flow.FrameHeight))
	}

	localInvW, localInvH := 0.0, 0.0
	if hasLocal {
		localInvW = 1.0 / math.Max(1, float64(localFrameW))
		localInvH = 1.0 / math.Max(1, float64(localFrameH))
	}

	sgw, sgh, sMaxGx, sMaxGy := 0, 0, 0, 0
	var sDeltas, sCellLuma []float32
	if hasSpatial {
		sgw, sgh = spatial.GridWidth, spatial.GridHeight
		sMaxGx, sMaxGy = sgw-1, sgh-1
		sDeltas = spatial.Deltas
		sCellLuma = spatial.CellLuma
	}

	uAx, uAy, uB := mapping.UAx, mapping.UAy, mapping.UB
	vAx, vAy, vB := mapping.VAx, mapping.VAy, mapping.VB
	invSxDu, invSxDv := mapping.InvSxDu, mapping.InvSxDv
	invSyDu, invSyDv := mapping.InvSyDu, mapping.InvSyDv

	hasLuts := compiled != nil
	hasMat := compiled != nil && compiled.ColorMatrix != nil
	hasInvMat := compiled != nil && compiled.InverseMat != nil

	parallelFor(height, 32, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			cy := float64(y) + 0.5
			dstRow := y * rowStride
			for x := 0; x < width; x++ {
				cx := float64(x) + 0.5
				u := uAx*cx + uAy*cy + uB
				v := vAx*cx + vAy*cy + vB
				cu := clampF(u, 0, 1)
				cv := clampF(v, 0, 1)

				dstOff := dstRow + x*channels
				var r, g, b float64
				aOut := byte(255)

				if !hasWarp {
					r = float64(src[dstOff])
					g = float64(src[dstOff+1])
					b = float64(src[dstOff+2])
					if channels == 4 {
						aOut = src[dstOff+3]
					}
				} else {
					var du, dv float64
					if hasFlow {
						fgx := cu * float64(fMaxGx)
						fgy := cv * float64(fMaxGy)
						fx0, fy0 := int(fgx), int(fgy)
						fx1 := clampI(fx0+1, 0, fMaxGx)
						fy1 := clampI(fy0+1, 0, fMaxGy)
						ffx, ffy := fgx-float64(fx0), fgy-float64(fy0)
						i00 := (fy0*fgw + fx0) * 2
						i10 := (fy0*fgw + fx1) * 2
						i01 := (fy1*fgw + fx0) * 2
						i11 := (fy1*fgw + fx1) * 2
						fdx := (float64(fDisp[i00])*(1-ffx)+float64(fDisp[i10])*ffx)*(1-ffy) +
							(float64(fDisp[i01])*(1-ffx)+float64(fDisp[i11])*ffx)*ffy
						fdy := (float64(fDisp[i00+1])*(1-ffx)+float64(fDisp[i10+1])*ffx)*(1-ffy) +
							(float64(fDisp[i01+1])*(1-ffx)+float64(fDisp[i11+1])*ffx)*ffy
						du += fdx * flowInvW
						dv += fdy * flowInvH
					}
					if hasLocal {
						lu := clampF(cu-du, 0, 1)
						lv := clampF(cv-dv, 0, 1)
						bu := bernstein3(lu)
						bv := bernstein3(lv)
						var ldx, ldy float64
						for row := 0; row < 4; row++ {
							wv := bv[row]
							for col := 0; col < 4; col++ {
								wt := wv * bu[col]
								ldx += wt * ctrlDx[row*4+col]
								ldy += wt * ctrlDy[row*4+col]
							}
						}
						du += ldx * localInvW
						dv += ldy * localInvH
					}
					dsx := invSxDu*du + invSxDv*dv
					dsy := invSyDu*du + invSyDv*dv
					sx := clampF(float64(x)-dsx, 0, float64(maxX))
					sy := clampF(float64(y)-dsy, 0, float64(maxY))

					ix, iy := int(sx), int(sy)
					tx, ty := sx-float64(ix), sy-float64(iy)
					tx2 := tx * tx
					tx3 := tx2 * tx
					wx0 := -0.5*tx + tx2 - 0.5*tx3
					wx1 := 1.0 - 2.5*tx2 + 1.5*tx3
					wx2 := 0.5*tx + 2.0*tx2 - 1.5*tx3
					wx3 := -0.5*tx2 + 0.5*tx3

					ty2 := ty * ty
					ty3 := ty2 * ty
					wy0 := -0.5*ty + ty2 - 0.5*ty3
					wy1 := 1.0 - 2.5*ty2 + 1.5*ty3
					wy2 := 0.5*ty + 2.0*ty2 - 1.5*ty3
					wy3 := -0.5*ty2 + 0.5*ty3

					c0 := clampI(ix-1, 0, maxX) * channels
					c1 := ix * channels
					c2 := clampI(ix+1, 0, maxX) * channels
					c3 := clampI(ix+2, 0, maxX) * channels
					r0 := clampI(iy-1, 0, maxY) * rowStride
					r1 := iy * rowStride
					r2 := clampI(iy+1, 0, maxY) * rowStride
					r3 := clampI(iy+2, 0, maxY) * rowStride

					p00, p01, p02, p03 := r0+c0, r0+c1, r0+c2, r0+c3
					p10, p11, p12, p13 := r1+c0, r1+c1, r1+c2, r1+c3
					p20, p21, p22, p23 := r2+c0, r2+c1, r2+c2, r2+c3
					p30, p31, p32, p33 := r3+c0, r3+c1, r3+c2, r3+c3

					r = clampF(
						(float64(src[p00])*wx0+float64(src[p01])*wx1+float64(src[p02])*wx2+float64(src[p03])*wx3)*wy0+
							(float64(src[p10])*wx0+float64(src[p11])*wx1+float64(src[p12])*wx2+float64(src[p13])*wx3)*wy1+
							(float64(src[p20])*wx0+float64(src[p21])*wx1+float64(src[p22])*wx2+float64(src[p23])*wx3)*wy2+
							(float64(src[p30])*wx0+float64(src[p31])*wx1+float64(src[p32])*wx2+float64(src[p33])*wx3)*wy3,
						0, 255)
					g = clampF(
						(float64(src[p00+1])*wx0+float64(src[p01+1])*wx1+float64(src[p02+1])*wx2+float64(src[p03+1])*wx3)*wy0+
							(float64(src[p10+1])*wx0+float64(src[p11+1])*wx1+float64(src[p12+1])*wx2+float64(src[p13+1])*wx3)*wy1+
							(float64(src[p20+1])*wx0+float64(src[p21+1])*wx1+float64(src[p22+1])*wx2+float64(src[p23+1])*wx3)*wy2+
							(float64(src[p30+1])*wx0+float64(src[p31+1])*wx1+float64(src[p32+1])*wx2+float64(src[p33+1])*wx3)*wy3,
						0, 255)
					b = clampF(
						(float64(src[p00+2])*wx0+float64(src[p01+2])*wx1+float64(src[p02+2])*wx2+float64(src[p03+2])*wx3)*wy0+
							(float64(src[p10+2])*wx0+float64(src[p11+2])*wx1+float64(src[p12+2])*wx2+float64(src[p13+2])*wx3)*wy1+
							(float64(src[p20+2])*wx0+float64(src[p21+2])*wx1+float64(src[p22+2])*wx2+float64(src[p23+2])*wx3)*wy2+
							(float64(src[p30+2])*wx0+float64(src[p31+2])*wx1+float64(src[p32+2])*wx2+float64(src[p33+2])*wx3)*wy3,
						0, 255)
					if channels == 4 {
						aOut = src[p11+3]
					}
				}

				if hasSpatial && (channels == 3 || aOut > 0) {
					sgx := clampF(u*float64(sgw)-0.5, 0, float64(sMaxGx))
					sgy := clampF(v*float64(sgh)-0.5, 0, float64(sMaxGy))
					sx0, sy0 := int(sgx), int(sgy)
					sx1 := clampI(sx0+1, 0, sMaxGx)
					sy1 := clampI(sy0+1, 0, sMaxGy)
					sfx, sfy := sgx-float64(sx0), sgy-float64(sy0)
					sw00 := (1 - sfx) * (1 - sfy)
					sw10 := sfx * (1 - sfy)
					sw01 := (1 - sfx) * sfy
					sw11 := sfx * sfy
					sc00, sc10 := sy0*sgw+sx0, sy0*sgw+sx1
					sc01, sc11 := sy1*sgw+sx0, sy1*sgw+sx1
					si00, si10, si01, si11 := sc00*3, sc10*3, sc01*3, sc11*3

					// Evaluate global photometric first if compiled so bilateral weights match fitted space.
					evalR, evalG, evalB := r, g, b
					if hasLuts {
						evalR = sampleLut(&compiled.Luts[0], r)
						evalG = sampleLut(&compiled.Luts[1], g)
						evalB = sampleLut(&compiled.Luts[2], b)
						if hasMat {
							rows, off := compiled.ColorMatrix.Rows, compiled.ColorMatrix.Offsets
							tr := clampF(rows[0][0]*evalR+rows[0][1]*evalG+rows[0][2]*evalB+off[0], 0, 255)
							tg := clampF(rows[1][0]*evalR+rows[1][1]*evalG+rows[1][2]*evalB+off[1], 0, 255)
							tb := clampF(rows[2][0]*evalR+rows[2][1]*evalG+rows[2][2]*evalB+off[2], 0, 255)
							evalR, evalG, evalB = tr, tg, tb
						}
					}
					luma := 0.299*evalR + 0.587*evalG + 0.114*evalB
					if len(sCellLuma) > 0 {
						luIdx := func(d float64) int {
							if d < 0 {
								d = -d
							}
							k := int(d*2.0 + 0.5)
							if k > 512 {
								return 512
							}
							return k
						}
						sw00 *= bilateralLUT[luIdx(luma-float64(sCellLuma[sc00]))]
						sw10 *= bilateralLUT[luIdx(luma-float64(sCellLuma[sc10]))]
						sw01 *= bilateralLUT[luIdx(luma-float64(sCellLuma[sc01]))]
						sw11 *= bilateralLUT[luIdx(luma-float64(sCellLuma[sc11]))]
						if swSum := sw00 + sw10 + sw01 + sw11; swSum > 1e-8 {
							inv := 1.0 / swSum
							sw00 *= inv
							sw10 *= inv
							sw01 *= inv
							sw11 *= inv
						}
					}
					atten := clampF((luma-spatialDarkAttenOffset)*spatialDarkAttenInvSpan, spatialDarkAttenMin, 1.0)
					dr := (float64(sDeltas[si00])*sw00 + float64(sDeltas[si10])*sw10 + float64(sDeltas[si01])*sw01 + float64(sDeltas[si11])*sw11) * atten
					dg := (float64(sDeltas[si00+1])*sw00 + float64(sDeltas[si10+1])*sw10 + float64(sDeltas[si01+1])*sw01 + float64(sDeltas[si11+1])*sw11) * atten
					db := (float64(sDeltas[si00+2])*sw00 + float64(sDeltas[si10+2])*sw10 + float64(sDeltas[si01+2])*sw01 + float64(sDeltas[si11+2])*sw11) * atten

					meanD := (dr + dg + db) / 3.0
					maxC := math.Max(spatialChromaMinLimit, luma*spatialChromaLumaScale)
					dr = meanD + clampF(dr-meanD, -maxC, maxC)
					dg = meanD + clampF(dg-meanD, -maxC, maxC)
					db = meanD + clampF(db-meanD, -maxC, maxC)

					if hasLuts {
						mr := clampF(evalR+dr, 0, 255)
						mg := clampF(evalG+dg, 0, 255)
						mb := clampF(evalB+db, 0, 255)
						if hasInvMat {
							rows, off := compiled.InverseMat.Rows, compiled.InverseMat.Offsets
							xr := clampF(rows[0][0]*mr+rows[0][1]*mg+rows[0][2]*mb+off[0], 0, 255)
							xg := clampF(rows[1][0]*mr+rows[1][1]*mg+rows[1][2]*mb+off[1], 0, 255)
							xb := clampF(rows[2][0]*mr+rows[2][1]*mg+rows[2][2]*mb+off[2], 0, 255)
							mr, mg, mb = xr, xg, xb
						}
						ir := sampleLut(&compiled.InverseLuts[0], mr)
						ig := sampleLut(&compiled.InverseLuts[1], mg)
						ib := sampleLut(&compiled.InverseLuts[2], mb)
						r = clampF(r+clampF(ir-r, -spatialMaxPrecompStep, spatialMaxPrecompStep), 0, 255)
						g = clampF(g+clampF(ig-g, -spatialMaxPrecompStep, spatialMaxPrecompStep), 0, 255)
						b = clampF(b+clampF(ib-b, -spatialMaxPrecompStep, spatialMaxPrecompStep), 0, 255)
					} else {
						r = clampF(r+dr, 0, 255)
						g = clampF(g+dg, 0, 255)
						b = clampF(b+db, 0, 255)
					}
				}

				out[dstOff] = clampU8(r)
				out[dstOff+1] = clampU8(g)
				out[dstOff+2] = clampU8(b)
				if channels == 4 {
					out[dstOff+3] = aOut
				}
			}
		}
	})
	return out
}

func isRgbDocumentMode(mode any) bool {
	switch v := mode.(type) {
	case string:
		n := strings.ToLower(strings.TrimSpace(v))
		return n == "rgbcolormode" || n == "rgbcolor" || n == "rgb"
	case map[string]any:
		if inner, ok := v["_value"]; ok {
			return isRgbDocumentMode(inner)
		}
	}
	return false
}

func decodeImageFullRGBA(raw []byte) (pix []byte, w, h int, ok bool) {
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, false
	}
	b := img.Bounds()
	w, h = b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil, 0, 0, false
	}
	if nrgba, isNRGBA := img.(*image.NRGBA); isNRGBA && nrgba.Stride == w*4 && b.Min.X == 0 && b.Min.Y == 0 {
		return nrgba.Pix, w, h, true
	}
	if rgba, isRGBA := img.(*image.RGBA); isRGBA && rgba.Stride == w*4 && b.Min.X == 0 && b.Min.Y == 0 {
		// Standard 24-bit RGB PNG decodes to opaque *image.RGBA (alpha=255 everywhere, premul == straight).
		allOpaque := true
		for i := 3; i < len(rgba.Pix); i += 4 {
			if rgba.Pix[i] != 255 {
				allOpaque = false
				break
			}
		}
		if allOpaque {
			return rgba.Pix, w, h, true
		}
	}
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	xdraw.Copy(dst, image.Point{}, img, b, xdraw.Src, nil)
	return dst.Pix, w, h, true
}

func stripOpaqueAlpha(rgba []byte) ([]byte, int) {
	for i := 3; i < len(rgba); i += 4 {
		if rgba[i] != 255 {
			return rgba, 4
		}
	}
	n := len(rgba) / 4
	rgb := make([]byte, n*3)
	for s, d := 0, 0; s < len(rgba); s, d = s+4, d+3 {
		rgb[d] = rgba[s]
		rgb[d+1] = rgba[s+1]
		rgb[d+2] = rgba[s+2]
	}
	return rgb, 3
}

// RunPrePlacementPipeline executes the complete in-memory pre-placement alignment,
// local Bezier deformation, diffeomorphic optical flow, OKLab global photometric +
// bilateral spatial harmonization, and native Catmull-Rom + PNG pre-bake in multi-core Go.
func RunPrePlacementPipeline(meta PrePlacementMeta, imageBytes, refData, refValidMask []byte) (PrePlacementPlan, []byte, []byte) {
	if meta.OutpaintMode {
		return runOutpaintPrePlacementPipeline(meta, imageBytes, refData, refValidMask)
	}
	tTotal := time.Now()
	var timing PrePlacementTiming

	fallback := func(reason string) (PrePlacementPlan, []byte, []byte) {
		timing.PrecomputeTotalMs = time.Since(tTotal).Milliseconds()
		return PrePlacementPlan{
			Mode:           "ps_fallback",
			FallbackReason: reason,
			Timing:         timing,
		}, nil, nil
	}

	if !meta.AutoAlignmentEnabled && !meta.ColorCorrectionEnabled {
		return fallback("postprocess-disabled")
	}
	if !isRgbDocumentMode(meta.DocumentMode) {
		return fallback("non-rgb-document")
	}
	if meta.Media.IsVector {
		return fallback("vector-media")
	}
	if meta.Media.HasMeaningfulAlpha {
		return fallback("meaningful-alpha")
	}
	if meta.Media.HasNonSrgbIcc {
		return fallback("non-srgb-icc")
	}
	if meta.DocumentBounds == nil || meta.DocumentBounds.Width <= 0 || meta.DocumentBounds.Height <= 0 {
		return fallback("missing-document-bounds")
	}
	if meta.RefWidth <= 0 || meta.RefHeight <= 0 || len(refData) < meta.RefWidth*meta.RefHeight*meta.RefComponents {
		return fallback("missing-registration-reference")
	}
	clamped, ok := ClampRegionToDocument(meta.TargetRegion, *meta.DocumentBounds)
	if !ok {
		return fallback("bounds-out-of-document")
	}
	if meta.AutoAlignmentEnabled &&
		(meta.TargetRegion.Left < -1 ||
			meta.TargetRegion.Top < -1 ||
			meta.TargetRegion.Right > float64(meta.DocumentBounds.Width)+1 ||
			meta.TargetRegion.Bottom > float64(meta.DocumentBounds.Height)+1) {
		return fallback("clipped-out-of-bounds-selection")
	}

	var refMask []byte
	if len(refValidMask) == meta.RefWidth*meta.RefHeight {
		refMask = refValidMask
	}
	regRef := Frame{
		Width:      meta.RefWidth,
		Height:     meta.RefHeight,
		Components: meta.RefComponents,
		Data:       refData,
		ValidMask:  refMask,
	}

	// Step 1: Decode image once at full native resolution (compiled Go image.Decode).
	tDecode := time.Now()
	srcRGBA, srcW, srcH, decOK := decodeImageFullRGBA(imageBytes)
	timing.DecodeMs = time.Since(tDecode).Milliseconds()
	if !decOK {
		return fallback("decode-unavailable")
	}

	// Step 2: Project onto analysis reference frame (parallel box/bilinear).
	tRender := time.Now()
	fitMode := ChooseFitModeForMedia(meta.Media, meta.TargetRegion)
	baselineFrame, rOK := RenderSourceToReferenceFrame(
		srcRGBA, srcW, srcH, srcW, srcH,
		meta.TargetRegion, *meta.DocumentBounds,
		regRef.Width, regRef.Height, fitMode,
	)
	timing.RenderMs = time.Since(tRender).Milliseconds()
	if !rOK {
		return fallback("baseline-render-unavailable")
	}

	var regResult *RegistrationResult
	applyGlobal := false
	var localDef *LocalDeformationResult
	var localScale *float64
	var flowField *DenseOpticalFlowField
	alignedFrame := baselineFrame
	colorInputFrame := baselineFrame

	var sharedSmallRef *Frame
	var sharedSmallAligned *Frame
	getSmallRef := func() Frame {
		if sharedSmallRef == nil {
			f := DownsampleFrameBox(regRef, analysisSharedMaxEdge)
			sharedSmallRef = &f
		}
		return *sharedSmallRef
	}

	// Step 3: Global Alignment + Pass-2 Change-Aware Refinement + Local 4x4 Bezier + Rollback + Optical Flow.
	if meta.AutoAlignmentEnabled {
		tGlobal := time.Now()
		res := RegisterImages(regRef, baselineFrame, meta.RegistrationProfile)

		var reusableMask *ChangeMaskResult
		highConfSkip := !meta.AutomaticMaskEnabled &&
			!res.Diagnostics.Forced &&
			res.Confidence >= pass2SkipMinConfidence &&
			res.Diagnostics.InlierRatio >= pass2SkipMinInlierRatio &&
			res.Diagnostics.ChangedFraction < pass2SkipMaxChangedFraction
		if res.Success && highConfSkip {
			res.Diagnostics.ChangeAwareRefinementApplied = ptrBool(false)
			res.Diagnostics.ChangeAwareRefinementReason = "pass1-high-confidence-early-exit"
		}
		if res.Success && !highConfSkip && (meta.AutomaticMaskEnabled || res.Diagnostics.ChangedFraction >= changeAwareRefinementThresh) {
			alignedPass1 := WarpFrameByGlobalTransform(baselineFrame, res.Transform)
			cm := DetectChangeMask(regRef, alignedPass1)
			reusableMask = &cm
			if cm.Reliable && cm.RetainedFraction >= minUnchangedFraction {
				uRef, uMov, retained := CreateUnchangedRegistrationFrames(regRef, baselineFrame, res.Transform, cm)
				if retained >= minUnchangedFraction {
					pass2 := RegisterImages(uRef, uMov, meta.RegistrationProfile)
					scoreBefore := res.Diagnostics.StructuralScore
					scoreAfter := pass2.Diagnostics.StructuralScore
					if pass2.Success && scoreAfter > scoreBefore+0.0005 {
						tDelta := math.Hypot(pass2.Transform.Tx-res.Transform.Tx, pass2.Transform.Ty-res.Transform.Ty)
						res = pass2
						res.Diagnostics.ChangeAwareRefinementApplied = ptrBool(true)
						res.Diagnostics.ChangeAwareMaskFraction = ptrFloat(cm.MaskFraction)
						res.Diagnostics.ChangeAwareRetainedFraction = ptrFloat(retained)
						res.Diagnostics.ChangeAwareScoreBefore = ptrFloat(scoreBefore)
						res.Diagnostics.ChangeAwareScoreAfter = ptrFloat(scoreAfter)
						res.Diagnostics.ChangeAwareScoreGain = ptrFloat(scoreAfter - scoreBefore)
						if tDelta > 2.5 {
							reusableMask = nil
						}
					} else {
						res.Diagnostics.ChangeAwareRefinementApplied = ptrBool(false)
						res.Diagnostics.ChangeAwareMaskFraction = ptrFloat(cm.MaskFraction)
						res.Diagnostics.ChangeAwareRetainedFraction = ptrFloat(retained)
						res.Diagnostics.ChangeAwareRefinementReason = "pass2-did-not-improve"
					}
				}
			}
		}
		timing.GlobalMs = time.Since(tGlobal).Milliseconds()
		res.Diagnostics.ElapsedMs = timing.GlobalMs
		regResult = &res

		if res.Success {
			applyGlobal = true
			globallyAligned := WarpFrameByGlobalTransform(baselineFrame, res.Transform)
			alignedFrame = globallyAligned

			// Step 3b: Change mask + Layer 2 Local 4x4 Bezier deformation
			tCM := time.Now()
			var localMask ChangeMaskResult
			if reusableMask != nil {
				localMask = *reusableMask
			} else {
				localMask = DetectChangeMask(regRef, globallyAligned)
			}
			timing.ChangeMaskMs = time.Since(tCM).Milliseconds()

			evalRef, evalMov := regRef, globallyAligned
			retainedFrac := 1.0
			if localMask.Reliable && localMask.RetainedFraction >= minUnchangedFraction {
				evalRef, evalMov, retainedFrac = CreateUnchangedRegistrationFrames(regRef, globallyAligned, identityTransform(), localMask)
			}
			res.Diagnostics.LocalDeformationMaskReliable = ptrBool(localMask.Reliable)
			res.Diagnostics.LocalDeformationMaskReason = localMask.FallbackReason
			res.Diagnostics.LocalDeformationMaskFraction = ptrFloat(localMask.MaskFraction)
			res.Diagnostics.LocalDeformationRetainedFraction = ptrFloat(retainedFrac)

			tLocal := time.Now()
			refStruct, _ := BuildStructuralImage(evalRef)
			movStruct, _ := BuildStructuralImage(evalMov)
			combinedMov := CombineEvaluationMask(evalMov, evalRef.ValidMask)
			baseScore := LocalDeformationStructuralScore(evalRef, combinedMov, refStruct, movStruct)

			if isFinite(baseScore) && baseScore >= earlyExitStructuralScore {
				res.Diagnostics.LocalDeformationApplied = ptrBool(false)
				res.Diagnostics.LocalDeformationScoreBefore = ptrFloat(baseScore)
				res.Diagnostics.LocalDeformationReason = "global alignment already meets structural precision"
			} else {
				def := EstimateLocalDeformation(evalRef, evalMov, refStruct, movStruct)
				targetW := meta.TargetRegion.Width
				if targetW <= 0 {
					targetW = meta.TargetRegion.Right - meta.TargetRegion.Left
				}
				targetH := meta.TargetRegion.Height
				if targetH <= 0 {
					targetH = meta.TargetRegion.Bottom - meta.TargetRegion.Top
				}
				maxDocDisp := math.Max(
					def.MaxDisplacement*targetW/float64(regRef.Width),
					def.MaxDisplacement*targetH/float64(regRef.Height),
				)
				res.Diagnostics.LocalDeformationAcceptedPoints = ptrInt(def.AcceptedPoints)
				res.Diagnostics.LocalDeformationCoverage = ptrFloat(def.Coverage)
				res.Diagnostics.LocalDeformationScoreBefore = ptrFloat(def.ScoreBefore)
				res.Diagnostics.LocalDeformationScoreAfter = ptrFloat(def.ScoreAfter)
				res.Diagnostics.LocalDeformationScoreGain = ptrFloat(def.ScoreGain)
				res.Diagnostics.LocalDeformationMaxDisplacement = ptrFloat(def.MaxDisplacement)
				res.Diagnostics.LocalDeformationMaxDocDisplacement = ptrFloat(maxDocDisp)
				res.Diagnostics.LocalDeformationRemovedTranslationX = ptrFloat(def.RemovedTranslationX)
				res.Diagnostics.LocalDeformationRemovedTranslationY = ptrFloat(def.RemovedTranslationY)

				if !def.Success {
					res.Diagnostics.LocalDeformationApplied = ptrBool(false)
					res.Diagnostics.LocalDeformationReason = def.Reason
				} else if maxDocDisp > maxLocalDocDisplacement {
					res.Diagnostics.LocalDeformationApplied = ptrBool(false)
					res.Diagnostics.LocalDeformationReason = "local deformation exceeds document-space safety limit"
				} else {
					for _, sc := range [3]float64{1.0, 0.5, -0.5} {
						cand := WarpFrameByLocalDeformation(globallyAligned, def, sc)
						maskedCand := CombineEvaluationMask(cand, evalRef.ValidMask)
						candScore := LocalDeformationStructuralScore(evalRef, maskedCand, refStruct, nil)
						actualGain := candScore - baseScore
						if isFinite(actualGain) && actualGain >= minLocalActualScoreGain {
							dCopy := def
							scCopy := sc
							localDef = &dCopy
							localScale = &scCopy
							alignedFrame = cand
							res.Diagnostics.LocalDeformationApplied = ptrBool(true)
							res.Diagnostics.LocalDeformationAppliedScale = ptrFloat(sc)
							res.Diagnostics.LocalDeformationActualScoreGain = ptrFloat(actualGain)
							break
						}
					}
					if localDef == nil {
						res.Diagnostics.LocalDeformationApplied = ptrBool(false)
						res.Diagnostics.LocalDeformationReason = "no tested local warp amplitude improved the actual render"
					}
				}
			}
			timing.LocalDeformMs = time.Since(tLocal).Milliseconds()

			// Step 4: Baseline safety rollback check
			tRb := time.Now()
			alignedScore := LocalDeformationStructuralScore(evalRef, CombineEvaluationMask(alignedFrame, evalRef.ValidMask), refStruct, nil)
			baseStructScore := LocalDeformationStructuralScore(evalRef, CombineEvaluationMask(baselineFrame, evalRef.ValidMask), refStruct, nil)
			timing.RollbackMs = time.Since(tRb).Milliseconds()

			if isFinite(alignedScore) && isFinite(baseStructScore) && alignedScore < baseStructScore-baselineRollbackTolerance {
				res.Success = false
				res.Diagnostics.BaselineRollbackApplied = ptrBool(true)
				res.Diagnostics.LocalDeformationApplied = ptrBool(false)
				res.Diagnostics.Reason = "aligned render degraded below selection fit baseline"
				applyGlobal = false
				localDef = nil
				localScale = nil
				alignedFrame = baselineFrame
			}

			// Step 5: Layer 4 Dense Optical Flow on shared 512px pair
			if res.Success {
				tFlow := time.Now()
				curScore := alignedScore
				if isFinite(curScore) && curScore >= earlyExitStructuralScore {
					res.Diagnostics.OpticalFlowApplied = ptrBool(false)
					res.Diagnostics.OpticalFlowScoreBefore = ptrFloat(curScore)
					res.Diagnostics.OpticalFlowReason = "aligned render already meets structural precision"
				} else {
					smallRef := getSmallRef()
					sa := DownsampleFrameBox(alignedFrame, analysisSharedMaxEdge)
					sharedSmallAligned = &sa
					smallEvalRef := smallRef
					smallEvalMov := sa
					if evalRef.ValidMask != nil {
						smallEvalRef.ValidMask = DownsampleValidMaskStrict(evalRef.ValidMask, evalRef.Width, evalRef.Height, smallRef.Width, smallRef.Height, smallRef.ValidMask)
						smallEvalMov.ValidMask = DownsampleValidMaskStrict(evalRef.ValidMask, evalRef.Width, evalRef.Height, sa.Width, sa.Height, sa.ValidMask)
					}
					rawFlow := EstimateDenseOpticalFlow(smallEvalRef, smallEvalMov, nil, nil, 0, false)
					if rawFlow == nil {
						res.Diagnostics.OpticalFlowApplied = ptrBool(false)
						res.Diagnostics.OpticalFlowReason = "optical-flow estimation unavailable"
					} else {
						scaled := ScaleOpticalFlowFieldToFrame(*rawFlow, regRef.Width, regRef.Height)
						targetW := meta.TargetRegion.Right - meta.TargetRegion.Left
						targetH := meta.TargetRegion.Bottom - meta.TargetRegion.Top
						maxDocDisp := math.Max(
							scaled.MaxDisplacement*targetW/float64(regRef.Width),
							scaled.MaxDisplacement*targetH/float64(regRef.Height),
						)
						res.Diagnostics.OpticalFlowAnchors = ptrInt(scaled.AcceptedAnchors)
						res.Diagnostics.OpticalFlowMaxDocumentDisplacement = ptrFloat(maxDocDisp)
						res.Diagnostics.OpticalFlowMinJacobianDet = ptrFloat(scaled.MinJacobianDet)
						res.Diagnostics.OpticalFlowScoreBefore = ptrFloat(scaled.ScoreBefore)
						res.Diagnostics.OpticalFlowScoreAfter = ptrFloat(scaled.ScoreAfter)

						if !scaled.Accepted {
							res.Diagnostics.OpticalFlowApplied = ptrBool(false)
							res.Diagnostics.OpticalFlowReason = scaled.RejectionReason
						} else if maxDocDisp > maxFlowDocDisplacement {
							res.Diagnostics.OpticalFlowApplied = ptrBool(false)
							res.Diagnostics.OpticalFlowReason = "optical-flow displacement exceeds document-space safety limit"
						} else {
							flowField = &scaled
							res.Diagnostics.OpticalFlowApplied = ptrBool(true)
							if meta.AutomaticMaskEnabled {
								colorInputFrame = WarpFrameByOpticalFlow(alignedFrame, scaled)
							}
							warpedSmall := WarpFrameByOpticalFlow(sa, scaled)
							sharedSmallAligned = &warpedSmall
						}
					}
				}
				timing.OpticalFlowMs = time.Since(tFlow).Milliseconds()
			}
			if flowField == nil || !meta.AutomaticMaskEnabled {
				colorInputFrame = alignedFrame
			}
		} else {
			colorInputFrame = baselineFrame
		}
		regResult = &res
	}

	// Step 6a: Automatic selective composite change mask (when enabled)
	var selectiveComposite *SelectiveCompositeResult
	var autoMaskBytes []byte
	if meta.AutomaticMaskEnabled && regResult != nil {
		tMask := time.Now()
		if !regResult.Success || regResult.Diagnostics.Forced {
			selectiveComposite = &SelectiveCompositeResult{
				Applied: false,
				Reason:  "registration is not safe for selective compositing",
			}
		} else {
			sc, mBytes := ComputeSelectiveCompositeMask(regRef, colorInputFrame, meta.TargetRegion, meta.FeatherRadius)
			selectiveComposite = &sc
			autoMaskBytes = mBytes
		}
		timing.AutoMaskMs = time.Since(tMask).Milliseconds()
	}

	// Step 6b: Shared 512px Global Photometric (Curves + Channel Mixer) + Stage 3a Spatial Harmonization
	var photometric *PhotometricModel
	var spatialField *SpatialColorField
	var colorSkipReason *string
	colorMode := "independent"
	if meta.AutoAlignmentEnabled {
		if regResult != nil && regResult.Success {
			colorMode = "aligned"
		} else if regResult != nil && regResult.Diagnostics.BaselineRollbackApplied != nil && *regResult.Diagnostics.BaselineRollbackApplied {
			colorMode = "rollback_fallback"
		} else {
			colorMode = "rejected_fallback"
		}
	}

	if meta.ColorCorrectionEnabled {
		if meta.AutoAlignmentEnabled && regResult != nil && regResult.Success && regResult.Diagnostics.Forced {
			s := "forced-geometry-is-not-safe-for-color-fitting"
			colorSkipReason = &s
		} else {
			tPhoto := time.Now()
			colorRef := getSmallRef()
			var colorMov Frame
			if sharedSmallAligned != nil {
				colorMov = *sharedSmallAligned
			} else {
				colorMov = DownsampleFrameBox(colorInputFrame, analysisSharedMaxEdge)
			}
			refPrep := PrepareSmoothedFrame(colorRef)
			movPrep := PrepareSmoothedFrame(colorMov)
			photometric = FitPhotometricModel(colorRef, colorMov, refPrep, movPrep)
			timing.PhotometricMs = time.Since(tPhoto).Milliseconds()

			if regResult != nil && photometric != nil {
				regResult.Photometric = photometric
				regResult.Diagnostics.PhotometricKind = photometric.Kind
				regResult.Diagnostics.PhotometricAccepted = ptrBool(photometric.Accepted)
				regResult.Diagnostics.PhotometricRejectionReason = photometric.RejectionReason
				regResult.Diagnostics.PhotometricBaselineRMSE = ptrFloat(photometric.BaselineRMSE)
				regResult.Diagnostics.ColorRMSE = ptrFloat(photometric.RMSE)
				regResult.Diagnostics.PhotometricImprovement = ptrFloat(photometric.ValidationImprovement)
				regResult.Diagnostics.PhotometricExcludedFraction = ptrFloat(photometric.ExcludedFraction)
				regResult.Diagnostics.PhotometricHasColorMatrix = ptrBool(photometric.ColorMatrix != nil)
				regResult.Diagnostics.PhotometricOklabRMSE = photometric.OklabRMSE
				regResult.Diagnostics.PhotometricBaselineOklabRMSE = photometric.BaselineOklabRMSE
			}

			tSpatial := time.Now()
			spatialField = FitSpatialColorField(colorRef, colorMov, photometric, refPrep, movPrep)
			timing.SpatialMs = time.Since(tSpatial).Milliseconds()
		}
	}

	// Step 7: Native-resolution multi-core Catmull-Rom + Spatial Harmonization pre-bake + Fast PNG Encode!
	preBaked := false
	localPreBaked := false
	var overrideBytes []byte
	overrideExt := ""

	acceptedFlow := flowField != nil && flowField.Accepted
	acceptedSpatial := meta.ColorCorrectionEnabled && colorSkipReason == nil && spatialField != nil && spatialField.Accepted
	acceptedLocal := localDef != nil && localScale != nil

	if (acceptedFlow || acceptedSpatial) && srcW*srcH <= maxPrebakePixels {
		tBake := time.Now()
		var gTrans *SimilarityTransform
		if applyGlobal && regResult != nil && regResult.Success {
			t := regResult.Transform
			gTrans = &t
		}
		mapping := BuildSourceToFieldAffine(
			srcW, srcH, meta.TargetRegion, clamped, fitMode,
			regRef.Width, regRef.Height, gTrans,
		)
		det := mapping.UAx*mapping.VAy - mapping.UAy*mapping.VAx
		if isFinite(det) && math.Abs(det) > 1e-12 {
			compactPix, compactCh := stripOpaqueAlpha(srcRGBA)
			var scaledLocal *LocalDeformationResult
			if acceptedLocal {
				sl := ScaleLocalDeformation(*localDef, *localScale)
				scaledLocal = &sl
			}
			var useFlow *DenseOpticalFlowField
			if acceptedFlow {
				useFlow = flowField
			}
			var useSpatial *SpatialColorField
			var usePhoto *PhotometricModel
			if acceptedSpatial {
				useSpatial = spatialField
				usePhoto = photometric
			}
			baked := ApplyFusedPreBakeMapped(
				compactPix, srcW, srcH, compactCh,
				mapping, useFlow, useSpatial, usePhoto,
				scaledLocal, regRef.Width, regRef.Height,
			)
			encoded := EncodePNGFast(baked, srcW, srcH, compactCh, 1)
			if len(encoded) > 0 {
				preBaked = true
				localPreBaked = acceptedLocal
				overrideBytes = encoded
				overrideExt = "png"
			}
		}
		timing.BakeMs = time.Since(tBake).Milliseconds()
	}

	timing.PrecomputeTotalMs = time.Since(tTotal).Milliseconds()
	return PrePlacementPlan{
		Mode:                     "in_memory",
		RegistrationResult:       regResult,
		ApplyGlobalTransform:     applyGlobal,
		LocalDeformation:         localDef,
		LocalDeformationScale:    localScale,
		OpticalFlowField:         flowField,
		Photometric:              photometric,
		SpatialField:             spatialField,
		ColorSkipReason:          colorSkipReason,
		ColorMode:                colorMode,
		SelectiveComposite:       selectiveComposite,
		PreBakedSmartObject:      preBaked,
		LocalDeformationPreBaked: localPreBaked,
		OverrideExtension:        overrideExt,
		Timing:                   timing,
	}, overrideBytes, autoMaskBytes
}

const (
	outpaintCoverEps         = 1e-4
	outpaintMinPhysicalScale = 0.78
	outpaintMaxPhysicalScale = 1.28
	outpaintMaxSafeBoost     = 1.08
)

func registrationPlacementParams(t SimilarityTransform, frameW, frameH int, regionW, regionH float64) (scaleX, scaleY, angleDeg, offsetX, offsetY float64) {
	a, b, c, d := t.components()
	scaleX = math.Hypot(a, b)
	scaleY = math.Hypot(c, d)
	angleDeg = math.Atan2(b, a) * 180.0 / math.Pi
	cx := float64(frameW-1) / 2.0
	cy := float64(frameH-1) / 2.0
	mcx := a*cx + c*cy + t.Tx
	mcy := b*cx + d*cy + t.Ty
	offsetX = (mcx - cx) * regionW / math.Max(1, float64(frameW))
	offsetY = (mcy - cy) * regionH / math.Max(1, float64(frameH))
	return
}

func doesTransformCoverRegionGo(placed RectBounds, t SimilarityTransform, req RectBounds, frameW, frameH int, placementRegion RectBounds) bool {
	if placed.Width <= 0 || placed.Height <= 0 || req.Width <= 0 || req.Height <= 0 {
		return false
	}
	scaleX, scaleY, angle, offX, offY := registrationPlacementParams(t, frameW, frameH, placementRegion.Width, placementRegion.Height)
	if !isFinite(scaleX) || !isFinite(scaleY) || !isFinite(angle) || !isFinite(offX) || !isFinite(offY) || scaleX <= 0 || scaleY <= 0 {
		return false
	}
	ncx := placed.Left + placed.Width/2.0 + offX
	ncy := placed.Top + placed.Height/2.0 + offY
	shw := (placed.Width / 2.0) * scaleX
	shh := (placed.Height / 2.0) * scaleY
	rad := angle * math.Pi / 180.0
	cosA, sinA := math.Cos(rad), math.Sin(rad)
	corners := [4][2]float64{
		{req.Left, req.Top},
		{req.Right, req.Top},
		{req.Right, req.Bottom},
		{req.Left, req.Bottom},
	}
	for _, pt := range corners {
		dx := pt[0] - ncx
		dy := pt[1] - ncy
		lx := dx*cosA + dy*sinA
		ly := -dx*sinA + dy*cosA
		if math.Abs(lx) > shw+outpaintCoverEps || math.Abs(ly) > shh+outpaintCoverEps {
			return false
		}
	}
	return true
}

func resolveCoverSafeTransformGo(
	placed RectBounds,
	t SimilarityTransform,
	req RectBounds,
	frameW, frameH int,
	placementRegion RectBounds,
) (apply bool, safe SimilarityTransform, status string, requiredBoost float64) {
	scaleX, scaleY, angle, offX, offY := registrationPlacementParams(t, frameW, frameH, placementRegion.Width, placementRegion.Height)
	if !isFinite(scaleX) || !isFinite(scaleY) || !isFinite(angle) || !isFinite(offX) || !isFinite(offY) ||
		scaleX < outpaintMinPhysicalScale || scaleX > outpaintMaxPhysicalScale ||
		scaleY < outpaintMinPhysicalScale || scaleY > outpaintMaxPhysicalScale {
		return false, identityTransform(), "invalid_transform", math.Inf(1)
	}
	if doesTransformCoverRegionGo(placed, t, req, frameW, frameH, placementRegion) {
		return true, t, "passed", 1.0
	}
	ncx := placed.Left + placed.Width/2.0 + offX
	ncy := placed.Top + placed.Height/2.0 + offY
	shw := (placed.Width / 2.0) * scaleX
	shh := (placed.Height / 2.0) * scaleY
	rad := angle * math.Pi / 180.0
	cosA, sinA := math.Cos(rad), math.Sin(rad)
	corners := [4][2]float64{
		{req.Left, req.Top},
		{req.Right, req.Top},
		{req.Right, req.Bottom},
		{req.Left, req.Bottom},
	}
	maxLX, maxLY := 0.0, 0.0
	for _, pt := range corners {
		dx := pt[0] - ncx
		dy := pt[1] - ncy
		if v := math.Abs(dx*cosA + dy*sinA); v > maxLX {
			maxLX = v
		}
		if v := math.Abs(-dx*sinA + dy*cosA); v > maxLY {
			maxLY = v
		}
	}
	boostX := math.Inf(1)
	if shw > 0 {
		boostX = maxLX / shw
	}
	boostY := math.Inf(1)
	if shh > 0 {
		boostY = maxLY / shh
	}
	requiredBoost = math.Max(1.0, math.Max(boostX, boostY))
	if !isFinite(requiredBoost) || requiredBoost > outpaintMaxSafeBoost {
		return false, identityTransform(), "coverage_guard_rejected", requiredBoost
	}
	kX := 1.0
	if boostX > 1.0+outpaintCoverEps {
		kX = boostX + 2e-4
	}
	kY := 1.0
	if boostY > 1.0+outpaintCoverEps {
		kY = boostY + 2e-4
	}
	if scaleX*kX > outpaintMaxPhysicalScale || scaleY*kY > outpaintMaxPhysicalScale {
		return false, identityTransform(), "coverage_guard_rejected", requiredBoost
	}
	a, b, c, d := t.components()
	fcx := float64(frameW-1) / 2.0
	fcy := float64(frameH-1) / 2.0
	mcx := a*fcx + c*fcy + t.Tx
	mcy := b*fcx + d*fcy + t.Ty
	na, nb := a*kX, b*kX
	nc, nd := c*kY, d*kY
	comp := SimilarityTransform{
		A:  na,
		B:  nb,
		C:  ptrFloat(nc),
		D:  ptrFloat(nd),
		Tx: mcx - (na*fcx + nc*fcy),
		Ty: mcy - (nb*fcx + nd*fcy),
	}
	if doesTransformCoverRegionGo(placed, comp, req, frameW, frameH, placementRegion) {
		return true, comp, "compensated", requiredBoost
	}
	return false, identityTransform(), "coverage_guard_rejected", requiredBoost
}

// runOutpaintPrePlacementPipeline executes Outpaint's Layer 1 validMask global alignment,
// cover-safe guard, seam-focused Stage 1+2 Global Photometric (Curves + Channel Mixer),
// Stage 3a outpaint-safe bilateral spatial harmonization (with outward screened decay to 0),
// and native-resolution spatial pre-bake in multi-core Go (<0.5s vs ~30s in QuickJS).
func runOutpaintPrePlacementPipeline(meta PrePlacementMeta, imageBytes, refData, refValidMask []byte) (PrePlacementPlan, []byte, []byte) {
	tTotal := time.Now()
	var timing PrePlacementTiming

	fallback := func(reason string) (PrePlacementPlan, []byte, []byte) {
		timing.PrecomputeTotalMs = time.Since(tTotal).Milliseconds()
		return PrePlacementPlan{
			Mode:           "ps_fallback",
			FallbackReason: reason,
			Timing:         timing,
		}, nil, nil
	}

	if !meta.AutoAlignmentEnabled && !meta.ColorCorrectionEnabled {
		return fallback("postprocess-disabled")
	}
	if meta.Media.IsVector {
		return fallback("vector-media")
	}
	if meta.RefWidth <= 0 || meta.RefHeight <= 0 || len(refData) < meta.RefWidth*meta.RefHeight*meta.RefComponents {
		return fallback("missing-registration-reference")
	}
	placeW := meta.TargetRegion.Width
	if placeW <= 0 {
		placeW = meta.TargetRegion.Right - meta.TargetRegion.Left
	}
	placeH := meta.TargetRegion.Height
	if placeH <= 0 {
		placeH = meta.TargetRegion.Bottom - meta.TargetRegion.Top
	}
	if placeW <= 0 || placeH <= 0 {
		return fallback("invalid-placement-region")
	}
	docPlacement := RectBounds{
		Left:   meta.TargetRegion.Left,
		Top:    meta.TargetRegion.Top,
		Right:  meta.TargetRegion.Left + placeW,
		Bottom: meta.TargetRegion.Top + placeH,
		Width:  placeW,
		Height: placeH,
	}
	reqCov := docPlacement
	if meta.OutpaintRequiredCoverage != nil && meta.OutpaintRequiredCoverage.Width > 0 && meta.OutpaintRequiredCoverage.Height > 0 {
		reqCov = *meta.OutpaintRequiredCoverage
	}

	var refMask []byte
	if len(refValidMask) == meta.RefWidth*meta.RefHeight {
		refMask = refValidMask
	}
	regRef := Frame{
		Width:      meta.RefWidth,
		Height:     meta.RefHeight,
		Components: meta.RefComponents,
		Data:       refData,
		ValidMask:  refMask,
	}

	// Step 1: Decode image once at full native resolution.
	tDecode := time.Now()
	srcRGBA, srcW, srcH, decOK := decodeImageFullRGBA(imageBytes)
	timing.DecodeMs = time.Since(tDecode).Milliseconds()
	if !decOK {
		return fallback("decode-unavailable")
	}

	// Step 2: Project in docPlacementRegion-local space with strict "cover" fit so
	// negative superset margins stay aligned 1:1 with registrationReference.
	tRender := time.Now()
	localPlace := RectBounds{Left: 0, Top: 0, Right: placeW, Bottom: placeH, Width: placeW, Height: placeH}
	localDoc := DocSize{Width: int(math.Round(placeW)), Height: int(math.Round(placeH))}
	if localDoc.Width < 1 {
		localDoc.Width = 1
	}
	if localDoc.Height < 1 {
		localDoc.Height = 1
	}
	baselineFrame, rOK := RenderSourceToReferenceFrame(
		srcRGBA, srcW, srcH, srcW, srcH,
		localPlace, localDoc,
		regRef.Width, regRef.Height, "cover",
	)
	timing.RenderMs = time.Since(tRender).Milliseconds()
	if !rOK {
		return fallback("baseline-render-unavailable")
	}

	// Step 3: Strictly Layer 1 Global Registration on validMask + Cover-Safe Guard.
	var regResult *RegistrationResult
	var safeTransform *SimilarityTransform
	applyGlobal := false
	coverStatus := "not_applicable"
	var reqBoostPtr *float64
	alignedFrame := baselineFrame

	if meta.AutoAlignmentEnabled {
		tGlobal := time.Now()
		prof := meta.RegistrationProfile
		prof.UseValidMaskCoverage = true
		res := RegisterImages(regRef, baselineFrame, prof)
		timing.GlobalMs = time.Since(tGlobal).Milliseconds()
		res.Diagnostics.ElapsedMs = timing.GlobalMs
		regResult = &res

		if res.Success {
			geomW := float64(srcW)
			geomH := float64(srcH)
			if meta.Media.Width > 0 && meta.Media.Height > 0 {
				geomW = float64(meta.Media.Width)
				geomH = float64(meta.Media.Height)
			}
			placedRect := ComputePlacedRect(geomW, geomH, docPlacement, "cover")
			okCover, guarded, st, boost := resolveCoverSafeTransformGo(
				placedRect, res.Transform, reqCov, regRef.Width, regRef.Height, docPlacement,
			)
			coverStatus = st
			if isFinite(boost) {
				reqBoostPtr = ptrFloat(boost)
			}
			if okCover {
				applyGlobal = true
				gt := guarded
				safeTransform = &gt
				alignedFrame = WarpFrameByGlobalTransform(baselineFrame, guarded)
			}
		}
	}

	// Step 4: Seam-focused Stage 1+2 Global Photometric + Stage 3a Outpaint-Safe Spatial Harmonization.
	var photometric *PhotometricModel
	var spatialField *SpatialColorField
	if meta.ColorCorrectionEnabled {
		tPhoto := time.Now()
		colorRef := DownsampleFrameBox(regRef, analysisSharedMaxEdge)
		if regRef.ValidMask != nil {
			colorRef.ValidMask = DownsampleValidMaskStrict(regRef.ValidMask, regRef.Width, regRef.Height, colorRef.Width, colorRef.Height, colorRef.ValidMask)
		}
		colorMov := DownsampleFrameBox(alignedFrame, analysisSharedMaxEdge)
		if alignedFrame.ValidMask != nil {
			colorMov.ValidMask = DownsampleValidMaskStrict(alignedFrame.ValidMask, alignedFrame.Width, alignedFrame.Height, colorMov.Width, colorMov.Height, colorMov.ValidMask)
		}
		refPrep := PrepareSmoothedFrame(colorRef)
		movPrep := PrepareSmoothedFrame(colorMov)
		photometric = FitPhotometricModel(colorRef, colorMov, refPrep, movPrep)
		timing.PhotometricMs = time.Since(tPhoto).Milliseconds()

		// Only run pixel pre-bake spatial harmonization on RGB sRGB-compatible documents.
		if isRgbDocumentMode(meta.DocumentMode) && !meta.Media.HasNonSrgbIcc {
			tSpatial := time.Now()
			spatialField = FitSpatialColorFieldWithMode(colorRef, colorMov, photometric, refPrep, movPrep, true)
			timing.SpatialMs = time.Since(tSpatial).Milliseconds()
		}
	}

	// Step 5: Pre-bake accepted outpaint spatial harmonization at full native resolution
	// (no warp; preserves editable Photoshop Curves / Channel Mixer Smart Filters via G^-1 pre-compensation).
	preBaked := false
	var overrideBytes []byte
	overrideExt := ""
	if meta.ColorCorrectionEnabled && spatialField != nil && spatialField.Accepted && srcW*srcH <= maxPrebakePixels {
		tBake := time.Now()
		mapping := BuildSourceToFieldAffine(
			srcW, srcH, localPlace, localPlace, "cover",
			regRef.Width, regRef.Height, safeTransform,
		)
		det := mapping.UAx*mapping.VAy - mapping.UAy*mapping.VAx
		if isFinite(det) && math.Abs(det) > 1e-12 {
			compactPix, compactCh := stripOpaqueAlpha(srcRGBA)
			baked := ApplyFusedPreBakeMapped(
				compactPix, srcW, srcH, compactCh,
				mapping, nil, spatialField, photometric,
				nil, regRef.Width, regRef.Height,
			)
			encoded := EncodePNGFast(baked, srcW, srcH, compactCh, 1)
			if len(encoded) > 0 {
				preBaked = true
				overrideBytes = encoded
				overrideExt = "png"
			}
		}
		timing.BakeMs = time.Since(tBake).Milliseconds()
	}

	timing.PrecomputeTotalMs = time.Since(tTotal).Milliseconds()
	colorMode := "independent"
	if meta.AutoAlignmentEnabled {
		if applyGlobal {
			colorMode = "aligned"
		} else {
			colorMode = "rejected_fallback"
		}
	}
	return PrePlacementPlan{
		Mode:                      "in_memory",
		RegistrationResult:        regResult,
		ApplyGlobalTransform:      applyGlobal,
		SafeRegistrationTransform: safeTransform,
		OutpaintCoverGuardStatus:  coverStatus,
		OutpaintRequiredBoost:     reqBoostPtr,
		Photometric:               photometric,
		SpatialField:              spatialField,
		ColorMode:                 colorMode,
		PreBakedSmartObject:       preBaked,
		OverrideExtension:         overrideExt,
		Timing:                    timing,
	}, overrideBytes, nil
}
