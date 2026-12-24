package psbridge

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/png"
	"os"
	"runtime"
	"slices"
	"sync"
)

// Pixel blocks carry separate color planes; henji-ps-bridge README documents the layout.
const pixelHeader = 24

var errPixels = errors.New("像素数据不完整")

// decodePixels returns the captured area, its colors, the selection if any, and the document's ICC profile.
func decodePixels(b []byte) (r Rect, img image.Image, mask *image.Gray, icc []byte, err error) {
	if len(b) < pixelHeader {
		return r, nil, nil, nil, errPixels
	}
	var v [4]int
	for i := range v {
		v[i] = int(int32(binary.LittleEndian.Uint32(b[i*4:])))
		r[i] = float64(v[i])
	}
	w, h := v[2]-v[0], v[3]-v[1]
	depth, planes, hasMask := int(binary.LittleEndian.Uint16(b[16:])), int(b[18]), b[19] != 0
	iccSize := int(binary.LittleEndian.Uint32(b[20:]))
	b = b[pixelHeader:]
	if w <= 0 || h <= 0 || planes > 4 || (planes > 0 && depth != 8 && depth != 16) {
		return r, nil, nil, nil, errPixels
	}
	count := w * h
	plane := count * depth / 8
	need := plane * planes
	if hasMask {
		need += count
	}
	if len(b) != need+iccSize {
		return r, nil, nil, nil, errPixels
	}
	icc = b[need:]
	if hasMask {
		mask = &image.Gray{Pix: b[plane*planes : need : need], Stride: w, Rect: image.Rect(0, 0, w, h)}
	}
	if planes == 0 { // only the selection: the document is not plain RGB
		return r, nil, mask, icc, nil
	}
	if depth == 8 {
		dst := image.NewNRGBA(image.Rect(0, 0, w, h))
		eachRow(h, func(y int) {
			row := dst.Pix[y*dst.Stride:][:w*4]
			for c := 0; c < 4; c++ {
				if c >= planes {
					for x := 0; x < w; x++ {
						row[x*4+c] = 0xff
					}
					continue
				}
				for x, p := range b[plane*c+y*w:][:w] {
					row[x*4+c] = p
				}
			}
		})
		return r, dst, mask, icc, nil
	}
	dst := image.NewNRGBA64(image.Rect(0, 0, w, h))
	eachRow(h, func(y int) {
		row := dst.Pix[y*dst.Stride:][:w*8]
		for c := 0; c < 4; c++ {
			for x := 0; x < w; x++ {
				p := uint32(0xffff)
				if c < planes { // Photoshop's 16-bit range is 0 to 32768
					p = min(uint32(binary.LittleEndian.Uint16(b[plane*c+(y*w+x)*2:]))*0xffff+16384, 0xffff<<15) >> 15
				}
				binary.BigEndian.PutUint16(row[x*8+c*2:], uint16(p))
			}
		}
	})
	return r, dst, mask, icc, nil
}

func eachRow(h int, fn func(y int)) {
	workers := min(runtime.GOMAXPROCS(0), 8, h)
	var wg sync.WaitGroup
	for i := range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for y := h * i / workers; y < h*(i+1)/workers; y++ {
				fn(y)
			}
		}()
	}
	wg.Wait()
}

// alphaImage carries a mask as the transparency of a black image.
func alphaImage(m *image.Gray) *image.NRGBA {
	dst := image.NewNRGBA(m.Rect)
	for i, a := range m.Pix {
		dst.Pix[i*4+3] = a
	}
	return dst
}

var srgbChunk = []byte{0, 0, 0, 1, 's', 'R', 'G', 'B', 0, 0xae, 0xce, 0x1c, 0xe9}

// WritePNG saves img quickly rather than small, tagged as sRGB.
func WritePNG(path string, img image.Image) error { return writePNG(path, img, srgbChunk) }

func writePNG(path string, img image.Image, colorChunk []byte) error {
	var b bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.BestSpeed}).Encode(&b, img); err != nil {
		return err
	}
	const afterIHDR = 8 + 25
	return os.WriteFile(path, slices.Insert(b.Bytes(), afterIHDR, colorChunk...), 0o600)
}
