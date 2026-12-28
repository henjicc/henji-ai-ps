package registration

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/jpeg"
	"image/png"
	"math"
	"regexp"
	"strings"
	"sync"
)

// EncodeJPEGFast encodes chunky 8-bit RGB (3-ch) or RGBA (4-ch, alpha ignored)
// pixels into standard JFIF Baseline JPEG using Go's compiled encoder (~100x faster
// than pure-JS DCT/Huffman in QuickJS-NG).
func EncodeJPEGFast(pixels []byte, width, height, channels, quality int) []byte {
	if width <= 0 || height <= 0 || width > 65535 || height > 65535 {
		return nil
	}
	if channels != 3 && channels != 4 {
		return nil
	}
	if len(pixels) < width*height*channels {
		return nil
	}
	if quality < 1 {
		quality = 1
	} else if quality > 100 {
		quality = 100
	}

	var rgbaImg *image.RGBA
	if channels == 4 {
		// Go's image/jpeg fast path reads R,G,B directly from *image.RGBA.Pix and ignores A.
		rgbaImg = &image.RGBA{
			Pix:    pixels[:width*height*4],
			Stride: width * 4,
			Rect:   image.Rect(0, 0, width, height),
		}
	} else {
		rgba := make([]byte, width*height*4)
		parallelFor(height, 64, func(sy, ey int) {
			for y := sy; y < ey; y++ {
				sOff := y * width * 3
				dOff := y * width * 4
				for x := 0; x < width; x++ {
					rgba[dOff] = pixels[sOff]
					rgba[dOff+1] = pixels[sOff+1]
					rgba[dOff+2] = pixels[sOff+2]
					rgba[dOff+3] = 255
					sOff += 3
					dOff += 4
				}
			}
		})
		rgbaImg = &image.RGBA{
			Pix:    rgba,
			Stride: width * 4,
			Rect:   image.Rect(0, 0, width, height),
		}
	}

	var buf bytes.Buffer
	buf.Grow(max(4096, (width*height)/4))
	if err := jpeg.Encode(&buf, rgbaImg, &jpeg.Options{Quality: quality}); err != nil {
		return nil
	}
	return buf.Bytes()
}

// BoxDownscaleRGBA performs multi-core area-weighted premultiplied-alpha box downscaling
// for 8-bit chunky RGBA buffers, matching boxDownscaleRgba in src/core/media/png-decoder.ts.
func BoxDownscaleRGBA(src []byte, srcW, srcH, dstW, dstH int) []byte {
	if srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0 || len(src) < srcW*srcH*4 {
		return nil
	}
	if srcW == dstW && srcH == dstH {
		out := make([]byte, srcW*srcH*4)
		copy(out, src[:srcW*srcH*4])
		return out
	}

	allOpaque := true
	nBytes := srcW * srcH * 4
	for i := 3; i < nBytes; i += 4 {
		if src[i] != 255 {
			allOpaque = false
			break
		}
	}

	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)
	u0Arr := make([]float64, dstW)
	u1Arr := make([]float64, dstW)
	ixStartArr := make([]int, dstW)
	ixEndArr := make([]int, dstW)
	for x := 0; x < dstW; x++ {
		u0 := float64(x) * scaleX
		u1 := float64(x+1) * scaleX
		u0Arr[x] = u0
		u1Arr[x] = u1
		ixStartArr[x] = int(math.Floor(u0))
		ixEndArr[x] = clampI(int(math.Ceil(u1))-1, 0, srcW-1)
	}

	out := make([]byte, dstW*dstH*4)

	if allOpaque {
		invScaleX := 1.0 / scaleX
		invScaleY := 1.0 / scaleY
		horiz := make([]float32, srcH*dstW*3)

		parallelFor(srcH, 64, func(sy, ey int) {
			for y := sy; y < ey; y++ {
				srcRow := y * srcW * 4
				hRow := y * dstW * 3
				for x := 0; x < dstW; x++ {
					u0, u1 := u0Arr[x], u1Arr[x]
					ixStart, ixEnd := ixStartArr[x], ixEndArr[x]
					var rSum, gSum, bSum float64
					for ix := ixStart; ix <= ixEnd; ix++ {
						left := float64(ix)
						if u0 > left {
							left = u0
						}
						right := float64(ix + 1)
						if u1 < right {
							right = u1
						}
						wx := right - left
						o := srcRow + ix*4
						rSum += float64(src[o]) * wx
						gSum += float64(src[o+1]) * wx
						bSum += float64(src[o+2]) * wx
					}
					hOff := hRow + x*3
					horiz[hOff] = float32(rSum * invScaleX)
					horiz[hOff+1] = float32(gSum * invScaleX)
					horiz[hOff+2] = float32(bSum * invScaleX)
				}
			}
		})

		parallelFor(dstH, 64, func(sy, ey int) {
			for y := sy; y < ey; y++ {
				v0 := float64(y) * scaleY
				v1 := float64(y+1) * scaleY
				iyStart := int(math.Floor(v0))
				iyEnd := clampI(int(math.Ceil(v1))-1, 0, srcH-1)
				dstRow := y * dstW * 4
				for x := 0; x < dstW; x++ {
					var rSum, gSum, bSum float64
					x3 := x * 3
					for iy := iyStart; iy <= iyEnd; iy++ {
						top := float64(iy)
						if v0 > top {
							top = v0
						}
						bot := float64(iy + 1)
						if v1 < bot {
							bot = v1
						}
						wy := bot - top
						hOff := iy*dstW*3 + x3
						rSum += float64(horiz[hOff]) * wy
						gSum += float64(horiz[hOff+1]) * wy
						bSum += float64(horiz[hOff+2]) * wy
					}
					dOff := dstRow + x*4
					out[dOff] = clampU8(rSum * invScaleY)
					out[dOff+1] = clampU8(gSum * invScaleY)
					out[dOff+2] = clampU8(bSum * invScaleY)
					out[dOff+3] = 255
				}
			}
		})
		return out
	}

	// Alpha-bearing premultiplied area-weighted box filter (parallel).
	cellArea := scaleX * scaleY
	parallelFor(dstH, 32, func(sy, ey int) {
		for y := sy; y < ey; y++ {
			v0 := float64(y) * scaleY
			v1 := float64(y+1) * scaleY
			iyStart := int(math.Floor(v0))
			iyEnd := clampI(int(math.Ceil(v1))-1, 0, srcH-1)
			dstRow := y * dstW * 4
			for x := 0; x < dstW; x++ {
				u0, u1 := u0Arr[x], u1Arr[x]
				ixStart, ixEnd := ixStartArr[x], ixEndArr[x]
				var rSum, gSum, bSum, aSum float64
				for iy := iyStart; iy <= iyEnd; iy++ {
					top := float64(iy)
					if v0 > top {
						top = v0
					}
					bot := float64(iy + 1)
					if v1 < bot {
						bot = v1
					}
					wy := bot - top
					srcRow := iy * srcW * 4
					for ix := ixStart; ix <= ixEnd; ix++ {
						left := float64(ix)
						if u0 > left {
							left = u0
						}
						right := float64(ix + 1)
						if u1 < right {
							right = u1
						}
						w := (right - left) * wy
						o := srcRow + ix*4
						a := float64(src[o+3])
						rSum += float64(src[o]) * a * w
						gSum += float64(src[o+1]) * a * w
						bSum += float64(src[o+2]) * a * w
						aSum += a * w
					}
				}
				dOff := dstRow + x*4
				effAlpha := aSum / cellArea
				if aSum > 1e-6 {
					invA := 1.0 / aSum
					out[dOff] = clampU8(rSum * invA)
					out[dOff+1] = clampU8(gSum * invA)
					out[dOff+2] = clampU8(bSum * invA)
				}
				out[dOff+3] = clampU8(effAlpha)
			}
		}
	})
	return out
}

// DecodePNGToRGBA decodes a PNG byte buffer into 8-bit chunky RGBA using compiled Go
// image/png, optionally downscaling with multi-core area-weighted box filtering when
// maxEdge > 0 and max(w, h) > maxEdge.
func DecodePNGToRGBA(raw []byte, maxEdge int) (rgba []byte, w, h, srcW, srcH int, ok bool) {
	if len(raw) < 33 || !bytes.Equal(raw[:8], pngSig) {
		return nil, 0, 0, 0, 0, false
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, 0, 0, false
	}
	b := img.Bounds()
	srcW, srcH = b.Dx(), b.Dy()
	if srcW <= 0 || srcH <= 0 || srcW*srcH > 64_000_000 {
		return nil, 0, 0, 0, 0, false
	}

	var pix []byte
	if nrgba, isN := img.(*image.NRGBA); isN && nrgba.Stride == srcW*4 && b.Min.X == 0 && b.Min.Y == 0 {
		pix = nrgba.Pix
	} else if r, isR := img.(*image.RGBA); isR && r.Stride == srcW*4 && b.Min.X == 0 && b.Min.Y == 0 {
		allOpaque := true
		for i := 3; i < len(r.Pix); i += 4 {
			if r.Pix[i] != 255 {
				allOpaque = false
				break
			}
		}
		if allOpaque {
			pix = r.Pix
		}
	}
	if pix == nil {
		dst := image.NewNRGBA(image.Rect(0, 0, srcW, srcH))
		for y := 0; y < srcH; y++ {
			rowOff := y * dst.Stride
			for x := 0; x < srcW; x++ {
				r16, g16, b16, a16 := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
				o := rowOff + x*4
				if a16 == 0 {
					dst.Pix[o], dst.Pix[o+1], dst.Pix[o+2], dst.Pix[o+3] = 0, 0, 0, 0
				} else if a16 == 0xffff {
					dst.Pix[o] = byte(r16 >> 8)
					dst.Pix[o+1] = byte(g16 >> 8)
					dst.Pix[o+2] = byte(b16 >> 8)
					dst.Pix[o+3] = 255
				} else {
					dst.Pix[o] = byte(min(255, (r16*0xffff/a16)>>8))
					dst.Pix[o+1] = byte(min(255, (g16*0xffff/a16)>>8))
					dst.Pix[o+2] = byte(min(255, (b16*0xffff/a16)>>8))
					dst.Pix[o+3] = byte(a16 >> 8)
				}
			}
		}
		pix = dst.Pix
	}

	w, h = srcW, srcH
	if maxEdge > 0 {
		longest := srcW
		if srcH > longest {
			longest = srcH
		}
		if longest > maxEdge {
			scale := float64(maxEdge) / float64(longest)
			w = max(1, int(math.Round(float64(srcW)*scale)))
			h = max(1, int(math.Round(float64(srcH)*scale)))
			pix = BoxDownscaleRGBA(pix, srcW, srcH, w, h)
		}
	}
	return pix, w, h, srcW, srcH, true
}

// --- Native Wide-Gamut sRGB -> Adobe RGB / Display P3 / ProPhoto RGB PNG conversion ---

type rgbIccSpec struct {
	description string
	rXYZ        [3]uint32
	gXYZ        [3]uint32
	bXYZ        [3]uint32
	hasChad     bool
	gammaFixed8 uint16 // 0 = sRGB piecewise 256-entry LUT
}

var (
	reLinearProfile = regexp.MustCompile(`(?i)\s*\(Linear RGB Profile\)\s*`)
	reSrgbProfile   = regexp.MustCompile(`(?i)\bsrgb\b`)
	reAdobeRgb      = regexp.MustCompile(`(?i)\badobe\s*rgb\b`)
	reDisplayP3     = regexp.MustCompile(`(?i)\b(?:display|image)\s*p3\b`)
	reProPhoto      = regexp.MustCompile(`(?i)\bprophoto\b|\bromm\s*rgb\b`)

	srgb8ToLinearLUT = func() [256]float64 {
		var lut [256]float64
		for i := 0; i < 256; i++ {
			u := float64(i) / 255.0
			if u <= 0.04045 {
				lut[i] = u / 12.92
			} else {
				lut[i] = math.Pow((u+0.055)/1.055, 2.4)
			}
		}
		return lut
	}()

	bradfordD65ToD50 = [9]float64{
		1.047886, 0.022919, -0.050216,
		0.029582, 0.990484, -0.017079,
		-0.009252, 0.015073, 0.751678,
	}

	srgbSpec = rgbIccSpec{
		description: "sRGB IEC61966-2.1",
		rXYZ:        [3]uint32{0x00006fa0, 0x000038f5, 0x0000038f},
		gXYZ:        [3]uint32{0x00006296, 0x0000b787, 0x000018da},
		bXYZ:        [3]uint32{0x000024a0, 0x00000f84, 0x0000b6c4},
		hasChad:     true,
	}

	wideGamutSpecs = map[string]rgbIccSpec{
		"adobe-rgb": {
			description: "Adobe RGB (1998)",
			rXYZ:        [3]uint32{0x00009c18, 0x00004fa5, 0x000004fc},
			gXYZ:        [3]uint32{0x0000348d, 0x0000a02c, 0x00000f95},
			bXYZ:        [3]uint32{0x00002631, 0x0000102f, 0x0000be9c},
			hasChad:     true,
			gammaFixed8: 0x0233,
		},
		"display-p3": {
			description: "Display P3",
			rXYZ:        [3]uint32{0x000083df, 0x00003dbf, 0xffffffbb},
			gXYZ:        [3]uint32{0x00004abf, 0x0000b137, 0x00000ab9},
			bXYZ:        [3]uint32{0x00002838, 0x0000110a, 0x0000c8b9},
			hasChad:     true,
		},
		"prophoto-rgb": {
			description: "ProPhoto RGB",
			rXYZ:        [3]uint32{0x0000cc35, 0x000049be, 0x00000000},
			gXYZ:        [3]uint32{0x0000229c, 0x0000b63e, 0x00000000},
			bXYZ:        [3]uint32{0x00000805, 0x00000004, 0x0000d32d},
			hasChad:     false,
			gammaFixed8: 0x01cd,
		},
	}

	wideGamutCacheMu sync.RWMutex
	wideGamutCache   = map[string]*wideGamutTransform{}
)

type wideGamutTransform struct {
	matrix    [9]float64
	encodeLUT [65536]byte
	iccpChunk []byte
}

func resolveWideGamutKind(profileName string) string {
	norm := strings.ToLower(strings.TrimSpace(reLinearProfile.ReplaceAllString(profileName, " ")))
	if norm == "" || norm == "none" || reSrgbProfile.MatchString(norm) {
		return ""
	}
	if reAdobeRgb.MatchString(norm) {
		return "adobe-rgb"
	}
	if reDisplayP3.MatchString(norm) {
		return "display-p3"
	}
	if reProPhoto.MatchString(norm) {
		return "prophoto-rgb"
	}
	return ""
}

func specToMat3(spec rgbIccSpec) [3][3]float64 {
	f := func(v uint32) float64 { return float64(int32(v)) / 65536.0 }
	return [3][3]float64{
		{f(spec.rXYZ[0]), f(spec.gXYZ[0]), f(spec.bXYZ[0])},
		{f(spec.rXYZ[1]), f(spec.gXYZ[1]), f(spec.bXYZ[1])},
		{f(spec.rXYZ[2]), f(spec.gXYZ[2]), f(spec.bXYZ[2])},
	}
}

func invMat3(m [3][3]float64) [3][3]float64 {
	det := m[0][0]*(m[1][1]*m[2][2]-m[1][2]*m[2][1]) -
		m[0][1]*(m[1][0]*m[2][2]-m[1][2]*m[2][0]) +
		m[0][2]*(m[1][0]*m[2][1]-m[1][1]*m[2][0])
	inv := 1.0 / det
	return [3][3]float64{
		{
			(m[1][1]*m[2][2] - m[1][2]*m[2][1]) * inv,
			(m[0][2]*m[2][1] - m[0][1]*m[2][2]) * inv,
			(m[0][1]*m[1][2] - m[0][2]*m[1][1]) * inv,
		},
		{
			(m[1][2]*m[2][0] - m[1][0]*m[2][2]) * inv,
			(m[0][0]*m[2][2] - m[0][2]*m[2][0]) * inv,
			(m[0][2]*m[1][0] - m[0][0]*m[1][2]) * inv,
		},
		{
			(m[1][0]*m[2][1] - m[1][1]*m[2][0]) * inv,
			(m[0][1]*m[2][0] - m[0][0]*m[2][1]) * inv,
			(m[0][0]*m[1][1] - m[0][1]*m[1][0]) * inv,
		},
	}
}

func mulMat3(a, b [3][3]float64) [3][3]float64 {
	var out [3][3]float64
	for i := 0; i < 3; i++ {
		for j := 0; j < 3; j++ {
			out[i][j] = a[i][0]*b[0][j] + a[i][1]*b[1][j] + a[i][2]*b[2][j]
		}
	}
	return out
}

func buildRGBIccProfile(spec rgbIccSpec) []byte {
	const (
		iccD50X = uint32(0x0000f6d6)
		iccD50Y = uint32(0x00010000)
		iccD50Z = uint32(0x0000d32d)
	)
	buildXYZ := func(x, y, z uint32) []byte {
		b := make([]byte, 20)
		copy(b[0:4], "XYZ ")
		binary.BigEndian.PutUint32(b[8:12], x)
		binary.BigEndian.PutUint32(b[12:16], y)
		binary.BigEndian.PutUint32(b[16:20], z)
		return b
	}
	buildDesc := func(name string) []byte {
		asciiLen := len(name) + 1
		b := make([]byte, 12+asciiLen+8+70)
		copy(b[0:4], "desc")
		binary.BigEndian.PutUint32(b[8:12], uint32(asciiLen))
		copy(b[12:12+len(name)], name)
		return b
	}
	buildText := func(txt string) []byte {
		b := make([]byte, 8+len(txt)+1)
		copy(b[0:4], "text")
		copy(b[8:8+len(txt)], txt)
		return b
	}
	buildChad := func() []byte {
		b := make([]byte, 8+9*4)
		copy(b[0:4], "sf32")
		for i, v := range bradfordD65ToD50 {
			binary.BigEndian.PutUint32(b[8+i*4:12+i*4], uint32(int32(math.Round(v*65536.0))))
		}
		return b
	}
	var trcData []byte
	if spec.gammaFixed8 != 0 {
		trcData = make([]byte, 14)
		copy(trcData[0:4], "curv")
		binary.BigEndian.PutUint32(trcData[8:12], 1)
		binary.BigEndian.PutUint16(trcData[12:14], spec.gammaFixed8)
	} else {
		trcData = make([]byte, 12+256*2)
		copy(trcData[0:4], "curv")
		binary.BigEndian.PutUint32(trcData[8:12], 256)
		for i := 0; i < 256; i++ {
			binary.BigEndian.PutUint16(trcData[12+i*2:14+i*2], uint16(math.Round(srgb8ToLinearLUT[i]*65535.0)))
		}
	}

	type tagEntry struct {
		sig  string
		data []byte
	}
	tags := []tagEntry{
		{"desc", buildDesc(spec.description)},
		{"cprt", buildText("Public Domain")},
		{"wtpt", buildXYZ(iccD50X, iccD50Y, iccD50Z)},
		{"bkpt", buildXYZ(0, 0, 0)},
		{"rXYZ", buildXYZ(spec.rXYZ[0], spec.rXYZ[1], spec.rXYZ[2])},
		{"gXYZ", buildXYZ(spec.gXYZ[0], spec.gXYZ[1], spec.gXYZ[2])},
		{"bXYZ", buildXYZ(spec.bXYZ[0], spec.bXYZ[1], spec.bXYZ[2])},
	}
	if spec.hasChad {
		tags = append(tags, tagEntry{"chad", buildChad()})
	}
	tags = append(tags,
		tagEntry{"rTRC", trcData},
		tagEntry{"gTRC", trcData},
		tagEntry{"bTRC", trcData},
	)

	const headerSize = 128
	tagTableSize := 4 + len(tags)*12
	cursor := headerSize + tagTableSize

	type tagRec struct {
		sig    string
		offset int
		size   int
		data   []byte
	}
	recs := make([]tagRec, 0, len(tags))
	trcOffset := -1
	for _, t := range tags {
		if t.sig == "gTRC" || t.sig == "bTRC" {
			recs = append(recs, tagRec{sig: t.sig, offset: trcOffset, size: len(t.data)})
			continue
		}
		off := cursor
		if t.sig == "rTRC" {
			trcOffset = off
		}
		recs = append(recs, tagRec{sig: t.sig, offset: off, size: len(t.data), data: t.data})
		cursor += (len(t.data) + 3) &^ 3
	}

	prof := make([]byte, cursor)
	binary.BigEndian.PutUint32(prof[0:4], uint32(cursor))
	prof[8] = 0x02
	prof[9] = 0x10
	copy(prof[12:16], "mntr")
	copy(prof[16:20], "RGB ")
	copy(prof[20:24], "XYZ ")
	binary.BigEndian.PutUint16(prof[24:26], 2026)
	binary.BigEndian.PutUint16(prof[26:28], 1)
	binary.BigEndian.PutUint16(prof[28:30], 1)
	copy(prof[36:40], "acsp")
	binary.BigEndian.PutUint32(prof[68:72], iccD50X)
	binary.BigEndian.PutUint32(prof[72:76], iccD50Y)
	binary.BigEndian.PutUint32(prof[76:80], iccD50Z)

	binary.BigEndian.PutUint32(prof[headerSize:headerSize+4], uint32(len(recs)))
	for i, r := range recs {
		base := headerSize + 4 + i*12
		copy(prof[base:base+4], r.sig)
		binary.BigEndian.PutUint32(prof[base+4:base+8], uint32(r.offset))
		binary.BigEndian.PutUint32(prof[base+8:base+12], uint32(r.size))
		if r.data != nil {
			copy(prof[r.offset:], r.data)
		}
	}
	return prof
}

func buildPNGIccpChunk(name string, icc []byte) []byte {
	var zbuf bytes.Buffer
	zw, _ := zlib.NewWriterLevel(&zbuf, 6)
	_, _ = zw.Write(icc)
	_ = zw.Close()
	comp := zbuf.Bytes()

	payloadLen := len(name) + 2 + len(comp)
	chunk := make([]byte, 12+payloadLen)
	binary.BigEndian.PutUint32(chunk[0:4], uint32(payloadLen))
	copy(chunk[4:8], "iCCP")
	copy(chunk[8:8+len(name)], name)
	chunk[8+len(name)] = 0
	chunk[8+len(name)+1] = 0
	copy(chunk[8+len(name)+2:], comp)
	binary.BigEndian.PutUint32(chunk[8+payloadLen:], crc32.ChecksumIEEE(chunk[4:8+payloadLen]))
	return chunk
}

func getWideGamutTransform(kind string) *wideGamutTransform {
	wideGamutCacheMu.RLock()
	tr := wideGamutCache[kind]
	wideGamutCacheMu.RUnlock()
	if tr != nil {
		return tr
	}

	spec := wideGamutSpecs[kind]
	m := mulMat3(invMat3(specToMat3(spec)), specToMat3(srgbSpec))
	tr = &wideGamutTransform{
		matrix: [9]float64{
			m[0][0], m[0][1], m[0][2],
			m[1][0], m[1][1], m[1][2],
			m[2][0], m[2][1], m[2][2],
		},
	}
	for i := 0; i < 65536; i++ {
		s := float64(i) / 65535.0
		lin := s * s
		var enc float64
		switch kind {
		case "adobe-rgb":
			enc = math.Pow(lin, 256.0/563.0)
		case "prophoto-rgb":
			enc = math.Pow(lin, 256.0/461.0)
		default:
			if lin <= 0.0031308 {
				enc = lin * 12.92
			} else {
				enc = 1.055*math.Pow(lin, 1.0/2.4) - 0.055
			}
		}
		tr.encodeLUT[i] = clampU8(enc * 255.0)
	}
	tr.iccpChunk = buildPNGIccpChunk(spec.description, buildRGBIccProfile(spec))

	wideGamutCacheMu.Lock()
	wideGamutCache[kind] = tr
	wideGamutCacheMu.Unlock()
	return tr
}

func isSrgbConvertiblePNG(raw []byte) bool {
	if len(raw) < 33 || !bytes.Equal(raw[:8], pngSig) {
		return false
	}
	hasIHDR, hasSRGB, hasNonSrgbChunk := false, false, false
	pos := 8
	for pos+12 <= len(raw) {
		length := int(binary.BigEndian.Uint32(raw[pos : pos+4]))
		if length < 0 || pos+12+length > len(raw) {
			return false
		}
		typ := string(raw[pos+4 : pos+8])
		dataStart := pos + 8
		switch typ {
		case "IHDR":
			if length < 13 || hasIHDR {
				return false
			}
			hasIHDR = true
			ct := raw[dataStart+9]
			if ct != 2 && ct != 3 && ct != 6 {
				return false
			}
		case "iCCP", "cICP":
			return false
		case "sRGB":
			hasSRGB = true
		case "gAMA", "cHRM":
			hasNonSrgbChunk = true
		case "IDAT", "IEND":
			pos = len(raw)
			continue
		}
		pos += 12 + length
	}
	return hasIHDR && (hasSRGB || !hasNonSrgbChunk)
}

func replacePNGSrgbWithIccp(pngBytes, iccpChunk []byte) []byte {
	var out bytes.Buffer
	out.Grow(len(pngBytes) + len(iccpChunk))
	out.Write(pngBytes[:8])
	pos := 8
	inserted := false
	for pos+12 <= len(pngBytes) {
		length := int(binary.BigEndian.Uint32(pngBytes[pos : pos+4]))
		nextPos := pos + 12 + length
		if length < 0 || nextPos > len(pngBytes) {
			return pngBytes
		}
		typ := string(pngBytes[pos+4 : pos+8])
		if typ != "sRGB" {
			out.Write(pngBytes[pos:nextPos])
		}
		if typ == "IHDR" && !inserted {
			out.Write(iccpChunk)
			inserted = true
		}
		pos = nextPos
	}
	return out.Bytes()
}

// ConvertSRGBPNGForTargetProfile performs multi-core native sRGB -> wide-gamut RGB
// (Adobe RGB 1998, Display P3, ProPhoto RGB) pixel conversion + iCCP embedding,
// matching convertSrgbPngForTargetProfile in src/core/media/srgb-tagging.ts (~150x faster).
func ConvertSRGBPNGForTargetProfile(pngBytes []byte, targetProfileName string) []byte {
	kind := resolveWideGamutKind(targetProfileName)
	if kind == "" || !isSrgbConvertiblePNG(pngBytes) {
		return pngBytes
	}
	rgba, w, h, _, _, ok := DecodePNGToRGBA(pngBytes, 0)
	if !ok {
		return pngBytes
	}
	hasAlpha := false
	for i := 3; i < len(rgba); i += 4 {
		if rgba[i] != 255 {
			hasAlpha = true
			break
		}
	}

	tr := getWideGamutTransform(kind)
	m := tr.matrix
	lut := &tr.encodeLUT
	channels := 3
	if hasAlpha {
		channels = 4
	}
	outPixels := make([]byte, w*h*channels)

	parallelFor(h, 64, func(sy, ey int) {
		for y := sy; y < ey; y++ {
			src := y * w * 4
			dst := y * w * channels
			if hasAlpha {
				for x := 0; x < w; x++ {
					lr := srgb8ToLinearLUT[rgba[src]]
					lg := srgb8ToLinearLUT[rgba[src+1]]
					lb := srgb8ToLinearLUT[rgba[src+2]]
					rv := m[0]*lr + m[1]*lg + m[2]*lb
					gv := m[3]*lr + m[4]*lg + m[5]*lb
					bv := m[6]*lr + m[7]*lg + m[8]*lb
					outPixels[dst] = lookupWideGamut(lut, rv)
					outPixels[dst+1] = lookupWideGamut(lut, gv)
					outPixels[dst+2] = lookupWideGamut(lut, bv)
					outPixels[dst+3] = rgba[src+3]
					src += 4
					dst += 4
				}
			} else {
				for x := 0; x < w; x++ {
					lr := srgb8ToLinearLUT[rgba[src]]
					lg := srgb8ToLinearLUT[rgba[src+1]]
					lb := srgb8ToLinearLUT[rgba[src+2]]
					rv := m[0]*lr + m[1]*lg + m[2]*lb
					gv := m[3]*lr + m[4]*lg + m[5]*lb
					bv := m[6]*lr + m[7]*lg + m[8]*lb
					outPixels[dst] = lookupWideGamut(lut, rv)
					outPixels[dst+1] = lookupWideGamut(lut, gv)
					outPixels[dst+2] = lookupWideGamut(lut, bv)
					src += 4
					dst += 3
				}
			}
		}
	})

	encoded := EncodePNGFast(outPixels, w, h, channels, 1)
	if len(encoded) == 0 {
		return pngBytes
	}
	return replacePNGSrgbWithIccp(encoded, tr.iccpChunk)
}

func lookupWideGamut(lut *[65536]byte, lin float64) byte {
	if lin <= 0 {
		return 0
	}
	if lin >= 1 {
		return 255
	}
	idx := int(math.Sqrt(lin)*65535.0 + 0.5)
	if idx < 0 {
		idx = 0
	} else if idx > 65535 {
		idx = 65535
	}
	return lut[idx]
}

// --- Native Outpaint Mirror-Reflection + 3-Pass Separable Box Blur + Texture Jitter ---

func mirrorIndex(coord, start, length int) int {
	if length <= 1 {
		return start
	}
	rel := coord - start
	period := 2 * (length - 1)
	rel = ((rel % period) + period) % period
	if rel >= length {
		rel = period - rel
	}
	return start + rel
}

func hash2dNormalized(x, y int32) float64 {
	h := x*374761393 + y*668265263
	h = (h ^ int32(uint32(h)>>13)) * 1274126177
	h ^= int32(uint32(h) >> 16)
	return float64(uint32(h)) / 4294967295.0
}

// OutpaintMirrorBlur executes Strategy B (Local ComfyUI outpaint canvas fill)
// in multi-core Go, matching fillOutpaintRegionMirrorBlur in canvas-composer.ts (~200x faster).
func OutpaintMirrorBlur(rgba []byte, w, h, vL, vT, vR, vB int) []byte {
	if w <= 0 || h <= 0 {
		return nil
	}
	byteLen := w * h * 4
	out := make([]byte, byteLen)
	if len(rgba) > 0 {
		copy(out, rgba[:min(byteLen, len(rgba))])
	}
	vL = clampI(vL, 0, w)
	vT = clampI(vT, 0, h)
	vR = clampI(vR, vL, w)
	vB = clampI(vB, vT, h)
	validW := vR - vL
	validH := vB - vT
	if validW <= 0 || validH <= 0 || (vL == 0 && vT == 0 && vR == w && vB == h) {
		return out
	}

	bufA := make([]float32, w*h*3)
	bufB := make([]float32, w*h*3)
	srcXMap := make([]int, w)
	for x := 0; x < w; x++ {
		if x >= vL && x < vR {
			srcXMap[x] = x
		} else {
			srcXMap[x] = mirrorIndex(x, vL, validW)
		}
	}

	parallelFor(h, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			sy := y
			if y < vT || y >= vB {
				sy = mirrorIndex(y, vT, validH)
			}
			srcRow := sy * w
			dstRow := y * w
			for x := 0; x < w; x++ {
				sOff := (srcRow + srcXMap[x]) * 4
				dOff := (dstRow + x) * 3
				bufA[dOff] = float32(out[sOff])
				bufA[dOff+1] = float32(out[sOff+1])
				bufA[dOff+2] = float32(out[sOff+2])
			}
		}
	})

	longEdge := w
	if h > longEdge {
		longEdge = h
	}
	targetRadius := clampI(int(math.Round(float64(longEdge)*0.025)), 14, 36)
	boxRadius := max(1, int(math.Round(float64(targetRadius)*0.58)))
	invWindow := float32(1.0 / float64(boxRadius*2+1))
	maxX, maxY := w-1, h-1

	for pass := 0; pass < 3; pass++ {
		// Horizontal pass (parallel over rows)
		parallelFor(h, 64, func(sy0, ey0 int) {
			for y := sy0; y < ey0; y++ {
				row := y * w
				firstOff := row * 3
				rad1 := float32(boxRadius + 1)
				sumR := bufA[firstOff] * rad1
				sumG := bufA[firstOff+1] * rad1
				sumB := bufA[firstOff+2] * rad1
				for dx := 1; dx <= boxRadius; dx++ {
					ix := dx
					if ix > maxX {
						ix = maxX
					}
					o := (row + ix) * 3
					sumR += bufA[o]
					sumG += bufA[o+1]
					sumB += bufA[o+2]
				}
				for x := 0; x < w; x++ {
					outOff := (row + x) * 3
					bufB[outOff] = sumR * invWindow
					bufB[outOff+1] = sumG * invWindow
					bufB[outOff+2] = sumB * invWindow
					remX := x - boxRadius
					if remX < 0 {
						remX = 0
					}
					addX := x + boxRadius + 1
					if addX > maxX {
						addX = maxX
					}
					remOff := (row + remX) * 3
					addOff := (row + addX) * 3
					sumR += bufA[addOff] - bufA[remOff]
					sumG += bufA[addOff+1] - bufA[remOff+1]
					sumB += bufA[addOff+2] - bufA[remOff+2]
				}
			}
		})

		// Vertical pass (parallel over column strips)
		parallelFor(w, 64, func(sx0, ex0 int) {
			rad1 := float32(boxRadius + 1)
			for x := sx0; x < ex0; x++ {
				firstOff := x * 3
				sumR := bufB[firstOff] * rad1
				sumG := bufB[firstOff+1] * rad1
				sumB := bufB[firstOff+2] * rad1
				for dy := 1; dy <= boxRadius; dy++ {
					iy := dy
					if iy > maxY {
						iy = maxY
					}
					o := (iy*w + x) * 3
					sumR += bufB[o]
					sumG += bufB[o+1]
					sumB += bufB[o+2]
				}
				for y := 0; y < h; y++ {
					outOff := (y*w + x) * 3
					bufA[outOff] = sumR * invWindow
					bufA[outOff+1] = sumG * invWindow
					bufA[outOff+2] = sumB * invWindow
					remY := y - boxRadius
					if remY < 0 {
						remY = 0
					}
					addY := y + boxRadius + 1
					if addY > maxY {
						addY = maxY
					}
					remOff := (remY*w + x) * 3
					addOff := (addY*w + x) * 3
					sumR += bufB[addOff] - bufB[remOff]
					sumG += bufB[addOff+1] - bufB[remOff+1]
					sumB += bufB[addOff+2] - bufB[remOff+2]
				}
			}
		})
	}

	parallelFor(h, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			inValidY := y >= vT && y < vB
			row := y * w
			for x := 0; x < w; x++ {
				if inValidY && x >= vL && x < vR {
					continue
				}
				sOff := (row + x) * 3
				dOff := (row + x) * 4
				coarse := hash2dNormalized(int32(x>>2), int32(y>>2))
				fine := hash2dNormalized(int32(x), int32(y))
				jitter := math.Round(((coarse*0.7+fine*0.3)*2.0 - 1.0) * 4.0)
				out[dOff] = clampU8(float64(bufA[sOff]) + jitter)
				out[dOff+1] = clampU8(float64(bufA[sOff+1]) + jitter)
				out[dOff+2] = clampU8(float64(bufA[sOff+2]) + jitter)
				out[dOff+3] = 255
			}
		}
	})
	return out
}

// UpscaleGrayscaleMask performs multi-core bilinear upscaling of an 8-bit grayscale mask,
// matching upscaleMask in src/photoshop/commands/change-mask.ts.
func UpscaleGrayscaleMask(src []byte, srcW, srcH, dstW, dstH int) []byte {
	if srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0 || len(src) < srcW*srcH {
		return nil
	}
	out := make([]byte, dstW*dstH)
	if srcW == dstW && srcH == dstH {
		copy(out, src[:srcW*srcH])
		return out
	}

	x0Arr := make([]int, dstW)
	x1Arr := make([]int, dstW)
	fxArr := make([]float64, dstW)
	for x := 0; x < dstW; x++ {
		sx := 0.0
		if dstW > 1 {
			sx = float64(x) * float64(srcW-1) / float64(dstW-1)
		}
		x0 := int(math.Floor(sx))
		x1 := min(srcW-1, x0+1)
		x0Arr[x], x1Arr[x], fxArr[x] = x0, x1, sx-float64(x0)
	}

	parallelFor(dstH, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			sy := 0.0
			if dstH > 1 {
				sy = float64(y) * float64(srcH-1) / float64(dstH-1)
			}
			y0 := int(math.Floor(sy))
			y1 := min(srcH-1, y0+1)
			fy := sy - float64(y0)
			invFy := 1.0 - fy
			r0 := y0 * srcW
			r1 := y1 * srcW
			dstRow := y * dstW
			for x := 0; x < dstW; x++ {
				fx := fxArr[x]
				x0, x1 := x0Arr[x], x1Arr[x]
				top := float64(src[r0+x0])*(1-fx) + float64(src[r0+x1])*fx
				bot := float64(src[r1+x0])*(1-fx) + float64(src[r1+x1])*fx
				out[dstRow+x] = clampU8(top*invFy + bot*fy)
			}
		}
	})
	return out
}

// ComputeSelectiveCompositeMask builds a document-feather-aware automatic change mask
// for selective compositing (`automaticMaskEnabled = true`), keeping the entire 7-stage
// pre-placement pipeline inside multi-core Go instead of falling back to pure QuickJS.
func ComputeSelectiveCompositeMask(
	ref, aligned Frame,
	targetRegion RectBounds,
	featherRadius float64,
) (SelectiveCompositeResult, []byte) {
	w, h := ref.Width, ref.Height
	if w < 16 || h < 16 || aligned.Width != w || aligned.Height != h {
		return SelectiveCompositeResult{
			Applied:       false,
			Reason:        "final mask is unavailable",
			CaptureStable: true,
		}, nil
	}
	cm := DetectChangeMask(ref, aligned)
	targetW := targetRegion.Width
	if targetW <= 0 {
		targetW = targetRegion.Right - targetRegion.Left
	}
	targetH := targetRegion.Height
	if targetH <= 0 {
		targetH = targetRegion.Bottom - targetRegion.Top
	}
	docToAnalysis := math.Min(
		float64(w)/math.Max(1, targetW),
		float64(h)/math.Max(1, targetH),
	)
	analysisFeather := math.Max(0, math.Round(featherRadius*docToAnalysis))
	extraExpand := int(math.Max(0, math.Round(analysisFeather*2)-3))
	maskData := cm.Data
	if extraExpand > 0 && len(maskData) == w*h {
		maskData = morphMask(maskData, w, h, min(extraExpand, 24), true)
	}

	maskPixels := 0
	borderPixels := 0
	borderTotal := 0
	for y := 0; y < h; y++ {
		row := y * w
		isBorderY := y < 2 || y >= h-2
		for x := 0; x < w; x++ {
			v := maskData[row+x]
			if v > 0 {
				maskPixels++
			}
			if isBorderY || x < 2 || x >= w-2 {
				borderTotal++
				if v > 0 {
					borderPixels++
				}
			}
		}
	}
	total := w * h
	maskFrac := float64(maskPixels) / math.Max(1, float64(total))
	borderFrac := float64(borderPixels) / math.Max(1, float64(borderTotal))

	reliable := cm.Reliable && maskFrac >= 0.0002 && maskFrac <= 0.65
	reason := cm.FallbackReason
	if reliable && maskFrac < 0.0002 {
		reliable = false
		reason = "no-significant-change"
	} else if reliable && maskFrac > 0.65 {
		reliable = false
		reason = "changed-area-too-large"
	}
	conf := 0.0
	if reliable {
		// Reward clean localized edits away from full-frame spillover.
		conf = clampF(0.85-0.35*borderFrac, 0.35, 0.98)
		if conf < 0.5 {
			reliable = false
			reason = "final mask confidence is too low"
		}
	}

	diag := SelectiveCompositeMaskDiagnostics{
		Width:            w,
		Height:           h,
		ValidPixels:      total,
		MaskPixels:       maskPixels,
		MaskFraction:     maskFrac,
		BorderFraction:   borderFrac,
		Confidence:       conf,
		Reliable:         reliable,
		FallbackReason:   reason,
	}
	res := SelectiveCompositeResult{
		Applied:       reliable,
		CaptureStable: true,
		Mask: &SelectiveCompositeMaskMeta{
			Width:       w,
			Height:      h,
			Diagnostics: diag,
		},
	}
	if !reliable {
		res.Reason = reason
		if res.Reason == "" {
			res.Reason = "final mask is unreliable"
		}
	}
	return res, maskData
}

// RestoreCanvasMeta describes the parameters for RestoreCanvasPixels matching
// restoreRgbToWhiteCanvas & restorePixelsToTransparentCanvas in imaging-capture.ts.
type RestoreCanvasMeta struct {
	SrcW       int        `json:"srcW"`
	SrcH       int        `json:"srcH"`
	Components int        `json:"components"`
	BitKind    int        `json:"bitKind"` // 0=uint8, 1=uint16LE, 2=float32LE
	SrcBounds  [4]float64 `json:"srcBounds"`
	Level      int        `json:"level"`
	ReqBounds  [4]float64 `json:"reqBounds"`
	DstW       int        `json:"dstW"`
	DstH       int        `json:"dstH"`
	WhiteMat   bool       `json:"whiteMat"`
}

func rawToUint8(raw []byte, bitKind int) []byte {
	switch bitKind {
	case 1: // uint16 LE -> uint8
		n := len(raw) / 2
		out := make([]byte, n)
		parallelFor(n, 16384, func(s, e int) {
			for i := s; i < e; i++ {
				v := binary.LittleEndian.Uint16(raw[i*2 : i*2+2])
				out[i] = byte((uint32(v)*255 + 32767) / 65535)
			}
		})
		return out
	case 2: // float32 LE -> uint8
		n := len(raw) / 4
		out := make([]byte, n)
		parallelFor(n, 16384, func(s, e int) {
			for i := s; i < e; i++ {
				f := math.Float32frombits(binary.LittleEndian.Uint32(raw[i*4 : i*4+4]))
				out[i] = clampU8(float64(f) * 255.0)
			}
		})
		return out
	default:
		return raw
	}
}

func boundsApproxEqual(a, b [4]float64) bool {
	return math.Abs(a[0]-b[0]) < 1e-3 &&
		math.Abs(a[1]-b[1]) < 1e-3 &&
		math.Abs(a[2]-b[2]) < 1e-3 &&
		math.Abs(a[3]-b[3]) < 1e-3
}

// RestoreCanvasPixels performs multi-core 8/16/32-bit normalization, white-matting or
// alpha preservation, and premultiplied-alpha bilinear placement onto dstW x dstH,
// matching restoreRgbToWhiteCanvas & restorePixelsToTransparentCanvas (~30-80x faster).
func RestoreCanvasPixels(raw []byte, m RestoreCanvasMeta) ([]byte, int) {
	if m.DstW <= 0 || m.DstH <= 0 {
		return nil, 0
	}
	if m.SrcW <= 0 || m.SrcH <= 0 || len(raw) == 0 {
		if m.WhiteMat {
			out := make([]byte, m.DstW*m.DstH*3)
			for i := range out {
				out[i] = 255
			}
			return out, 3
		}
		return make([]byte, m.DstW*m.DstH*4), 4
	}

	bytes8 := rawToUint8(raw, m.BitKind)
	pixelCount := m.SrcW * m.SrcH
	var srcBuf []byte
	var srcCh int

	if m.WhiteMat {
		srcCh = 3
		if m.Components == 3 && len(bytes8) >= pixelCount*3 {
			srcBuf = bytes8[:pixelCount*3]
		} else {
			rgb := make([]byte, pixelCount*3)
			switch {
			case m.Components == 4 && len(bytes8) >= pixelCount*4:
				parallelFor(m.SrcH, 64, func(sy, ey int) {
					for y := sy; y < ey; y++ {
						s := y * m.SrcW * 4
						d := y * m.SrcW * 3
						for x := 0; x < m.SrcW; x++ {
							a := uint32(bytes8[s+3])
							if a == 255 {
								rgb[d], rgb[d+1], rgb[d+2] = bytes8[s], bytes8[s+1], bytes8[s+2]
							} else if a == 0 {
								rgb[d], rgb[d+1], rgb[d+2] = 255, 255, 255
							} else {
								inv := 255 - a
								rgb[d] = byte((uint32(bytes8[s])*a + 255*inv + 127) / 255)
								rgb[d+1] = byte((uint32(bytes8[s+1])*a + 255*inv + 127) / 255)
								rgb[d+2] = byte((uint32(bytes8[s+2])*a + 255*inv + 127) / 255)
							}
							s += 4
							d += 3
						}
					}
				})
			case m.Components == 2 && len(bytes8) >= pixelCount*2:
				for i := 0; i < pixelCount; i++ {
					g := uint32(bytes8[i*2])
					a := uint32(bytes8[i*2+1])
					v := byte(255)
					if a == 255 {
						v = byte(g)
					} else if a > 0 {
						v = byte((g*a + 255*(255-a) + 127) / 255)
					}
					d := i * 3
					rgb[d], rgb[d+1], rgb[d+2] = v, v, v
				}
			case m.Components == 1 && len(bytes8) >= pixelCount:
				for i := 0; i < pixelCount; i++ {
					v := bytes8[i]
					d := i * 3
					rgb[d], rgb[d+1], rgb[d+2] = v, v, v
				}
			default:
				for i := range rgb {
					rgb[i] = 255
				}
			}
			srcBuf = rgb
		}
	} else {
		switch {
		case m.Components == 4 && len(bytes8) >= pixelCount*4:
			srcBuf, srcCh = bytes8[:pixelCount*4], 4
		case m.Components == 3 && len(bytes8) >= pixelCount*3:
			srcBuf, srcCh = bytes8[:pixelCount*3], 3
		case m.Components == 2 && len(bytes8) >= pixelCount*2:
			rgba := make([]byte, pixelCount*4)
			for i := 0; i < pixelCount; i++ {
				g, a := bytes8[i*2], bytes8[i*2+1]
				d := i * 4
				rgba[d], rgba[d+1], rgba[d+2], rgba[d+3] = g, g, g, a
			}
			srcBuf, srcCh = rgba, 4
		case m.Components == 1 && len(bytes8) >= pixelCount:
			rgb := make([]byte, pixelCount*3)
			for i := 0; i < pixelCount; i++ {
				g := bytes8[i]
				d := i * 3
				rgb[d], rgb[d+1], rgb[d+2] = g, g, g
			}
			srcBuf, srcCh = rgb, 3
		default:
			return make([]byte, m.DstW*m.DstH*4), 4
		}
	}

	level := m.Level
	if level < 0 {
		level = 0
	}
	exactBounds := level == 0 && m.SrcW == m.DstW && m.SrcH == m.DstH && boundsApproxEqual(m.SrcBounds, m.ReqBounds)
	if exactBounds {
		// Copy if pointing directly into caller's slice.
		out := make([]byte, len(srcBuf))
		copy(out, srcBuf)
		return out, srcCh
	}

	outCh := 3
	if !m.WhiteMat {
		trimmed := level > 0 || !boundsApproxEqual(m.SrcBounds, m.ReqBounds)
		if srcCh == 4 || trimmed {
			outCh = 4
		}
	}
	out := make([]byte, m.DstW*m.DstH*outCh)
	if m.WhiteMat {
		for i := range out {
			out[i] = 255
		}
	}

	reqW := m.ReqBounds[2] - m.ReqBounds[0]
	reqH := m.ReqBounds[3] - m.ReqBounds[1]
	if reqW <= 0 || reqH <= 0 {
		return out, outCh
	}
	levelScale := math.Pow(2, float64(level))
	actL := m.SrcBounds[0] * levelScale
	actT := m.SrcBounds[1] * levelScale
	actR := m.SrcBounds[2] * levelScale
	actB := m.SrcBounds[3] * levelScale

	dstL := ((actL - m.ReqBounds[0]) / reqW) * float64(m.DstW)
	dstT := ((actT - m.ReqBounds[1]) / reqH) * float64(m.DstH)
	dstWidth := ((actR - actL) / reqW) * float64(m.DstW)
	dstHeight := ((actB - actT) / reqH) * float64(m.DstH)
	if dstWidth <= 0 || dstHeight <= 0 {
		return out, outCh
	}
	dstR := dstL + dstWidth
	dstB := dstT + dstHeight

	xStart := max(0, int(math.Floor(dstL+0.5)))
	yStart := max(0, int(math.Floor(dstT+0.5)))
	xEnd := min(m.DstW, int(math.Ceil(dstR-0.5)))
	yEnd := min(m.DstH, int(math.Ceil(dstB-0.5)))
	if xStart >= xEnd {
		xStart = clampI(int(math.Floor(dstL)), 0, m.DstW-1)
		xEnd = min(m.DstW, xStart+1)
	}
	if yStart >= yEnd {
		yStart = clampI(int(math.Floor(dstT)), 0, m.DstH-1)
		yEnd = min(m.DstH, yStart+1)
	}

	maxSrcX := m.SrcW - 1
	maxSrcY := m.SrcH - 1
	xSpan := xEnd - xStart
	x0Arr := make([]int, xSpan)
	x1Arr := make([]int, xSpan)
	fxArr := make([]float64, xSpan)
	for xi := 0; xi < xSpan; xi++ {
		x := xStart + xi
		u := clampF(((float64(x)+0.5-dstL)/dstWidth)*float64(m.SrcW)-0.5, 0, float64(maxSrcX))
		x0 := int(math.Floor(u))
		x1 := min(maxSrcX, x0+1)
		x0Arr[xi], x1Arr[xi], fxArr[xi] = x0, x1, u-float64(x0)
	}

	ySpan := yEnd - yStart
	parallelFor(ySpan, 32, func(sy0, ey0 int) {
		for yi := sy0; yi < ey0; yi++ {
			y := yStart + yi
			v := clampF(((float64(y)+0.5-dstT)/dstHeight)*float64(m.SrcH)-0.5, 0, float64(maxSrcY))
			y0 := int(math.Floor(v))
			y1 := min(maxSrcY, y0+1)
			fy := v - float64(y0)
			invFy := 1.0 - fy
			row0 := y0 * m.SrcW
			row1 := y1 * m.SrcW
			dstRow := y * m.DstW

			for xi := 0; xi < xSpan; xi++ {
				x := xStart + xi
				x0, x1, fx := x0Arr[xi], x1Arr[xi], fxArr[xi]
				invFx := 1.0 - fx
				i00 := (row0 + x0) * srcCh
				i10 := (row0 + x1) * srcCh
				i01 := (row1 + x0) * srcCh
				i11 := (row1 + x1) * srcCh
				dst := (dstRow + x) * outCh

				if srcCh == 4 {
					w00 := invFx * invFy
					w10 := fx * invFy
					w01 := invFx * fy
					w11 := fx * fy
					a00 := float64(srcBuf[i00+3])
					a10 := float64(srcBuf[i10+3])
					a01 := float64(srcBuf[i01+3])
					a11 := float64(srcBuf[i11+3])
					alpha := a00*w00 + a10*w10 + a01*w01 + a11*w11
					if alpha >= 0.5 {
						invA := 1.0 / alpha
						for c := 0; c < 3; c++ {
							pm := float64(srcBuf[i00+c])*a00*w00 +
								float64(srcBuf[i10+c])*a10*w10 +
								float64(srcBuf[i01+c])*a01*w01 +
								float64(srcBuf[i11+c])*a11*w11
							out[dst+c] = clampU8(pm * invA)
						}
						if outCh == 4 {
							out[dst+3] = clampU8(alpha)
						}
					} else {
						out[dst], out[dst+1], out[dst+2] = 0, 0, 0
						if outCh == 4 {
							out[dst+3] = 0
						}
					}
				} else {
					for c := 0; c < srcCh; c++ {
						top := float64(srcBuf[i00+c])*invFx + float64(srcBuf[i10+c])*fx
						bot := float64(srcBuf[i01+c])*invFx + float64(srcBuf[i11+c])*fx
						out[dst+c] = clampU8(top*invFy + bot*fy)
					}
					if outCh == 4 && srcCh == 3 {
						out[dst+3] = 255
					}
				}
			}
		}
	})
	return out, outCh
}
