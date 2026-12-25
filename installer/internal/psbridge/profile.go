package psbridge

import (
	"bytes"
	"compress/zlib"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"math"
	"sort"
	"sync"
)

var errProfile = errors.New("unsupported ICC profile")

// profile is an RGB color space described by three curves and a matrix, like nearly all RGB
// working spaces: sRGB, Adobe RGB, Display P3, ProPhoto RGB and their linear variants.
type profile struct {
	toXYZ      [3][3]float64 // linear RGB to D50 XYZ
	linear     [3][]float32  // 65536 encoded values to linear light
	linear8    [3][256]float64
	encodeOnce sync.Once
	encodeLUT  [3][]uint16
}

func (p *profile) initLinear8() {
	for c := range 3 {
		for i := range 256 {
			p.linear8[c][i] = float64(p.linear[c][i*257])
		}
	}
}

func (p *profile) encoderLUTs() [3][]uint16 {
	p.encodeOnce.Do(func() {
		for c := range 3 {
			if c > 0 && len(p.linear[c]) > 0 && len(p.linear[0]) == len(p.linear[c]) && &p.linear[c][0] == &p.linear[0][0] {
				p.encodeLUT[c] = p.encodeLUT[0]
				continue
			}
			p.encodeLUT[c] = encoder(p.linear[c])
		}
	})
	return p.encodeLUT
}

// D50-adapted sRGB, as in the standard sRGB profile.
var srgb = func() *profile {
	curve := make([]float32, 65536)
	for i := range curve {
		v := float64(i) / 65535
		if v <= 0.04045 {
			curve[i] = float32(v / 12.92)
		} else {
			curve[i] = float32(math.Pow((v+0.055)/1.055, 2.4))
		}
	}
	p := &profile{
		toXYZ: [3][3]float64{
			{0.43607, 0.38515, 0.14307},
			{0.22249, 0.71687, 0.06061},
			{0.01392, 0.09708, 0.71410},
		},
		linear: [3][]float32{curve, curve, curve},
	}
	p.initLinear8()
	return p
}()

var (
	parsedProfileMu    sync.RWMutex
	parsedProfileCache = map[[32]byte]*profile{}
)

func parseProfile(b []byte) (*profile, error) {
	if len(b) < 132 || string(b[16:20]) != "RGB " || string(b[20:24]) != "XYZ " {
		return nil, errProfile
	}
	key := sha256.Sum256(b)
	parsedProfileMu.RLock()
	cached, hit := parsedProfileCache[key]
	parsedProfileMu.RUnlock()
	if hit {
		if cached == nil {
			return nil, errProfile
		}
		return cached, nil
	}
	p, err := parseProfileUncached(b)
	parsedProfileMu.Lock()
	if len(parsedProfileCache) >= 32 {
		clear(parsedProfileCache)
	}
	if err != nil {
		parsedProfileCache[key] = nil
	} else {
		parsedProfileCache[key] = p
	}
	parsedProfileMu.Unlock()
	return p, err
}

func parseProfileUncached(b []byte) (*profile, error) {
	type tagSpan struct {
		data   []byte
		offset uint64
		size   uint64
	}
	tags := map[string]tagSpan{}
	n := int(binary.BigEndian.Uint32(b[128:]))
	for i := 0; i < n && 144+i*12 <= len(b); i++ {
		e := b[132+i*12:]
		offset, size := uint64(binary.BigEndian.Uint32(e[4:])), uint64(binary.BigEndian.Uint32(e[8:]))
		if offset+size > uint64(len(b)) {
			return nil, errProfile
		}
		tags[string(e[:4])] = tagSpan{data: b[offset : offset+size], offset: offset, size: size}
	}
	if _, hasTable := tags["A2B0"]; hasTable {
		return nil, errProfile // table-based
	}
	p := &profile{}
	type spanKey struct{ offset, size uint64 }
	curveBySpan := map[spanKey][]float32{}
	for c, name := range []string{"r", "g", "b"} {
		xyz := tags[name+"XYZ"].data
		if len(xyz) < 20 {
			return nil, errProfile
		}
		for row := range 3 {
			p.toXYZ[row][c] = fixed(xyz[8+row*4:])
		}
		trc := tags[name+"TRC"]
		sk := spanKey{trc.offset, trc.size}
		if reused, ok := curveBySpan[sk]; ok {
			p.linear[c] = reused
			continue
		}
		curve, err := parseCurve(trc.data)
		if err != nil {
			return nil, errProfile
		}
		curveBySpan[sk] = curve
		p.linear[c] = curve
	}
	if _, ok := invert(p.toXYZ); !ok {
		return nil, errProfile
	}
	p.initLinear8()
	return p, nil
}

func fixed(b []byte) float64 { return float64(int32(binary.BigEndian.Uint32(b))) / 65536 }

func parseCurve(b []byte) ([]float32, error) {
	if len(b) < 12 {
		return nil, errProfile
	}
	var f func(x float64) float64
	switch string(b[:4]) {
	case "curv":
		n := int(binary.BigEndian.Uint32(b[8:]))
		if n < 0 || len(b) < 12+n*2 {
			return nil, errProfile
		}
		at := func(i int) float64 { return float64(binary.BigEndian.Uint16(b[12+i*2:])) }
		switch n {
		case 0:
			f = func(x float64) float64 { return x }
		case 1:
			gamma := at(0) / 256
			f = func(x float64) float64 { return math.Pow(x, gamma) }
		default:
			f = func(x float64) float64 {
				pos := x * float64(n-1)
				i := min(int(pos), n-2)
				return (at(i) + (at(i+1)-at(i))*(pos-float64(i))) / 65535
			}
		}
	case "para":
		kind := int(binary.BigEndian.Uint16(b[8:]))
		counts := []int{1, 3, 4, 5, 7}
		if kind >= len(counts) || len(b) < 12+counts[kind]*4 {
			return nil, errProfile
		}
		var v [7]float64 // g a b c d e f
		for i := range counts[kind] {
			v[i] = fixed(b[12+i*4:])
		}
		g, a, bb, c, d, e, ff := v[0], v[1], v[2], v[3], v[4], v[5], v[6]
		switch kind {
		case 0:
			a, d = 1, -1
		case 1, 2:
			if a == 0 {
				return nil, errProfile
			}
			e, ff, c, d = c, c, 0, -bb/a
		}
		f = func(x float64) float64 {
			if x >= d {
				return math.Pow(max(a*x+bb, 0), g) + e
			}
			return c*x + ff
		}
	default:
		return nil, errProfile
	}
	curve := make([]float32, 65536)
	for i := range curve {
		v := f(float64(i) / 65535)
		if math.IsNaN(v) || (i > 0 && float32(v) < curve[i-1]) {
			return nil, errProfile // cannot be inverted
		}
		curve[i] = float32(v)
	}
	return curve, nil
}

// encoder inverts a curve: linear light in 65536 steps to encoded values. The steps are
// spaced by square root, as dark tones need far finer ones.
func encoder(curve []float32) []uint16 {
	out := make([]uint16, 65536)
	for i := range out {
		v := float64(i) / 65535
		target := float32(v * v)
		at := sort.Search(len(curve), func(k int) bool { return curve[k] >= target })
		if at == len(curve) {
			at--
		}
		if at > 0 && target-curve[at-1] < curve[at]-target {
			at--
		}
		out[i] = uint16(at)
	}
	return out
}

func (p *profile) toSRGB(img image.Image, deep bool) image.Image { return convert(img, p, srgb, deep) }
func (p *profile) fromSRGB(img image.Image, deep bool) image.Image {
	return convert(img, srgb, p, deep)
}

// same reports whether converting would change values by no more than rounding noise.
func (p *profile) same(q *profile) bool {
	for i := range 3 {
		for j := range 3 {
			if math.Abs(p.toXYZ[i][j]-q.toXYZ[i][j]) > 0.001 {
				return false
			}
		}
		for k := 0; k < 65536; k += 257 {
			if math.Abs(float64(p.linear[i][k]-q.linear[i][k])) > 0.001 {
				return false
			}
		}
	}
	return true
}

func clampUnit(v float64) float64 {
	if !(v >= 0) {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func convert(img image.Image, from, to *profile, deep bool) image.Image {
	if from.same(to) {
		return img
	}
	invTo, ok := invert(to.toXYZ)
	if !ok {
		return img
	}
	m := multiply(invTo, from.toXYZ)
	encode := to.encoderLUTs()
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()

	// Fast zero-closure path for 8-bit NRGBA -> 8-bit NRGBA (the 99% companion case).
	if !deep {
		if src, ok := img.(*image.NRGBA); ok {
			dst := image.NewNRGBA(image.Rect(0, 0, w, h))
			m00, m01, m02 := m[0][0], m[0][1], m[0][2]
			m10, m11, m12 := m[1][0], m[1][1], m[1][2]
			m20, m21, m22 := m[2][0], m[2][1], m[2][2]
			l0, l1, l2 := &from.linear8[0], &from.linear8[1], &from.linear8[2]
			e0, e1, e2 := encode[0], encode[1], encode[2]
			oX, oY := b.Min.X, b.Min.Y
			eachRow(h, func(y int) {
				sRow := src.Pix[src.PixOffset(oX, oY+y):]
				dRow := dst.Pix[y*dst.Stride:]
				for x := 0; x < w; x++ {
					off := x * 4
					r := l0[sRow[off]]
					g := l1[sRow[off+1]]
					bl := l2[sRow[off+2]]
					v0 := clampUnit(m00*r + m01*g + m02*bl)
					v1 := clampUnit(m10*r + m11*g + m12*bl)
					v2 := clampUnit(m20*r + m21*g + m22*bl)
					dRow[off] = byte((uint32(e0[int(math.Sqrt(v0)*65535+0.5)]) + 128) / 257)
					dRow[off+1] = byte((uint32(e1[int(math.Sqrt(v1)*65535+0.5)]) + 128) / 257)
					dRow[off+2] = byte((uint32(e2[int(math.Sqrt(v2)*65535+0.5)]) + 128) / 257)
					dRow[off+3] = sRow[off+3]
				}
			})
			return dst
		}
	}

	at := pixelReader(img)
	pixel := func(x, y int) (out [4]uint16) {
		in := at(x, y)
		r, g, bl := float64(from.linear[0][in[0]]), float64(from.linear[1][in[1]]), float64(from.linear[2][in[2]])
		for c := range 3 {
			v := clampUnit(m[c][0]*r + m[c][1]*g + m[c][2]*bl)
			out[c] = encode[c][int(math.Sqrt(v)*65535+0.5)]
		}
		out[3] = in[3]
		return out
	}
	if !deep {
		dst := image.NewNRGBA(image.Rect(0, 0, w, h))
		eachRow(h, func(y int) {
			for x := range w {
				for c, v := range pixel(x, y) {
					dst.Pix[y*dst.Stride+x*4+c] = byte((uint32(v) + 128) / 257)
				}
			}
		})
		return dst
	}
	dst := image.NewNRGBA64(image.Rect(0, 0, w, h))
	eachRow(h, func(y int) {
		for x := range w {
			for c, v := range pixel(x, y) {
				binary.BigEndian.PutUint16(dst.Pix[y*dst.Stride+x*8+c*2:], v)
			}
		}
	})
	return dst
}

// pixelReader returns straight-alpha 16-bit values, avoiding slow conversions for common types.
func pixelReader(img image.Image) func(x, y int) [4]uint16 {
	o := img.Bounds().Min
	switch m := img.(type) {
	case *image.NRGBA:
		return func(x, y int) [4]uint16 {
			p := m.Pix[m.PixOffset(o.X+x, o.Y+y):]
			return [4]uint16{uint16(p[0]) * 257, uint16(p[1]) * 257, uint16(p[2]) * 257, uint16(p[3]) * 257}
		}
	case *image.NRGBA64:
		return func(x, y int) [4]uint16 {
			p := m.NRGBA64At(o.X+x, o.Y+y)
			return [4]uint16{p.R, p.G, p.B, p.A}
		}
	}
	return func(x, y int) [4]uint16 {
		r, g, b, a := img.At(o.X+x, o.Y+y).RGBA()
		if a == 0 {
			return [4]uint16{}
		}
		return [4]uint16{uint16(r * 0xffff / a), uint16(g * 0xffff / a), uint16(b * 0xffff / a), uint16(a)}
	}
}

func multiply(a, b [3][3]float64) (m [3][3]float64) {
	for i := range 3 {
		for j := range 3 {
			for k := range 3 {
				m[i][j] += a[i][k] * b[k][j]
			}
		}
	}
	return m
}

func invert(m [3][3]float64) (r [3][3]float64, ok bool) {
	det := 0.0
	for i := range 3 {
		det += m[0][i] * (m[1][(i+1)%3]*m[2][(i+2)%3] - m[1][(i+2)%3]*m[2][(i+1)%3])
	}
	if math.IsNaN(det) || math.IsInf(det, 0) || math.Abs(det) < 1e-12 {
		return r, false
	}
	for i := range 3 {
		for j := range 3 {
			r[j][i] = (m[(i+1)%3][(j+1)%3]*m[(i+2)%3][(j+2)%3] - m[(i+1)%3][(j+2)%3]*m[(i+2)%3][(j+1)%3]) / det
		}
	}
	return r, true
}

func iccChunk(icc []byte) []byte {
	var body bytes.Buffer
	body.WriteString("iCCPdocument\x00\x00")
	z := zlib.NewWriter(&body)
	z.Write(icc)
	z.Close()
	b := binary.BigEndian.AppendUint32(nil, uint32(body.Len()-4))
	b = append(b, body.Bytes()...)
	return binary.BigEndian.AppendUint32(b, crc32.ChecksumIEEE(body.Bytes()))
}
