package psbridge

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"os"
	"runtime"
	"sync"
)

// Pixel blocks carry separate color planes; henji-ps-bridge README documents the layout.
const (
	pixelHeader      = 24
	layerPackHeader  = 24
	layerEntryHeader = 28
	compositeSheetID = 0xFFFFFFFF
)

var (
	errPixels    = errors.New("像素数据不完整")
	errLayerPack = errors.New("图层像素包无效")
)

// LayerPackEntry represents one decoded item from a v0.4.0+ 'HJLT' binary layer pack.
// SheetID == compositeSheetID (0xFFFFFFFF) denotes the optional scaled merged document composite;
// 0..N-1 denotes the 0-based ReadLayerDesc::sheetID stack index.
type LayerPackEntry struct {
	SheetID uint32
	Bounds  PixelBounds
	Width   int
	Height  int
	Planes  int
	Flags   uint8
	Img     *image.NRGBA
}

// LayerPack holds the decoded entries and shared document ICC profile from a single bridge capture.
type LayerPack struct {
	DocWidth     int
	DocHeight    int
	HasComposite bool
	ICC          []byte
	Entries      []LayerPackEntry
}

func decodeLayerPack(b []byte) (*LayerPack, error) {
	if len(b) < layerPackHeader || string(b[:4]) != "HJLT" {
		return nil, errLayerPack
	}
	version := binary.LittleEndian.Uint16(b[4:6])
	if version != 1 {
		return nil, errLayerPack
	}
	flags := binary.LittleEndian.Uint16(b[6:8])
	docW := int(binary.LittleEndian.Uint32(b[8:12]))
	docH := int(binary.LittleEndian.Uint32(b[12:16]))
	iccSize := int(binary.LittleEndian.Uint32(b[16:20]))
	count := int(binary.LittleEndian.Uint32(b[20:24]))
	pos := layerPackHeader
	if iccSize < 0 || pos+iccSize > len(b) {
		return nil, errLayerPack
	}
	var icc []byte
	if iccSize > 0 {
		icc = b[pos : pos+iccSize]
		pos += iccSize
	}
	if count < 0 || count > 1024 {
		return nil, errLayerPack
	}
	entries := make([]LayerPackEntry, 0, count)
	for i := 0; i < count; i++ {
		if pos+layerEntryHeader > len(b) {
			return nil, errLayerPack
		}
		eh := b[pos : pos+layerEntryHeader]
		pos += layerEntryHeader
		sheetID := binary.LittleEndian.Uint32(eh[0:4])
		left := int(int32(binary.LittleEndian.Uint32(eh[4:8])))
		top := int(int32(binary.LittleEndian.Uint32(eh[8:12])))
		right := int(int32(binary.LittleEndian.Uint32(eh[12:16])))
		bottom := int(int32(binary.LittleEndian.Uint32(eh[16:20])))
		w := int(binary.LittleEndian.Uint16(eh[20:22]))
		h := int(binary.LittleEndian.Uint16(eh[22:24]))
		planes := int(eh[24])
		eflags := eh[25]
		if w <= 0 || h <= 0 || (planes != 3 && planes != 4) {
			return nil, errLayerPack
		}
		need := w * h * planes
		if pos+need > len(b) {
			return nil, errLayerPack
		}
		raw := b[pos : pos+need]
		pos += need
		img := image.NewNRGBA(image.Rect(0, 0, w, h))
		if planes == 4 {
			copy(img.Pix, raw)
		} else {
			for p := 0; p < w*h; p++ {
				s := p * 3
				d := p * 4
				img.Pix[d] = raw[s]
				img.Pix[d+1] = raw[s+1]
				img.Pix[d+2] = raw[s+2]
				img.Pix[d+3] = 0xff
			}
		}
		entries = append(entries, LayerPackEntry{
			SheetID: sheetID,
			Bounds:  PixelBounds{Left: left, Top: top, Right: right, Bottom: bottom},
			Width:   w,
			Height:  h,
			Planes:  planes,
			Flags:   eflags,
			Img:     img,
		})
	}
	return &LayerPack{
		DocWidth:     docW,
		DocHeight:    docH,
		HasComposite: flags&1 != 0,
		ICC:          icc,
		Entries:      entries,
	}, nil
}

func encodePNGDataURL(img image.Image) (string, error) {
	var b bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.BestSpeed}).Encode(&b, img); err != nil {
		return "", err
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(b.Bytes()), nil
}

func encodeJPEGDataURL(img image.Image, quality int) (string, error) {
	if quality <= 0 || quality > 100 {
		quality = 92
	}
	var b bytes.Buffer
	if err := jpeg.Encode(&b, img, &jpeg.Options{Quality: quality}); err != nil {
		return "", err
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(b.Bytes()), nil
}

func isOpaqueImage(img image.Image) bool {
	if nrgba, ok := img.(*image.NRGBA); ok {
		pix := nrgba.Pix
		for i := 3; i < len(pix); i += 4 {
			if pix[i] != 0xff {
				return false
			}
		}
		return true
	}
	if op, ok := img.(interface{ Opaque() bool }); ok {
		return op.Opaque()
	}
	return false
}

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
			switch planes {
			case 4:
				p0 := b[y*w:][:w]
				p1 := b[plane+y*w:][:w]
				p2 := b[plane*2+y*w:][:w]
				p3 := b[plane*3+y*w:][:w]
				for x := 0; x < w; x++ {
					off := x * 4
					row[off] = p0[x]
					row[off+1] = p1[x]
					row[off+2] = p2[x]
					row[off+3] = p3[x]
				}
			case 3:
				p0 := b[y*w:][:w]
				p1 := b[plane+y*w:][:w]
				p2 := b[plane*2+y*w:][:w]
				for x := 0; x < w; x++ {
					off := x * 4
					row[off] = p0[x]
					row[off+1] = p1[x]
					row[off+2] = p2[x]
					row[off+3] = 0xff
				}
			default:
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
	raw := b.Bytes()
	const afterIHDR = 8 + 25
	if len(colorChunk) == 0 || len(raw) < afterIHDR {
		return os.WriteFile(path, raw, 0o600)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(raw[:afterIHDR]); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(colorChunk); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(raw[afterIHDR:]); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}
