package registration

import (
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"math"
	"strings"

	_ "golang.org/x/image/webp"
)

const (
	pngAlphaOpaqueThreshold     = 252
	pngMeaningfulAlphaMinPixels = 16
	pngMeaningfulAlphaMinRatio  = 0.0005
	pngTinyImageAlphaRatio      = 0.05
)

var pngSig = []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}

// InspectImageBytes performs native compiled Go header/ICC/alpha inspection matching
// src/core/media/image-inspection.ts, eliminating multi-second QuickJS fflate.Unzlib
// scans on RGBA PNGs (~10-25ms instead of 5-12s!).
func InspectImageBytes(raw []byte, mimeHint string) InspectedMedia {
	if len(raw) == 0 {
		return InspectedMedia{Format: "unknown", MimeType: mimeHint, Extension: "png"}
	}

	// 1. SVG detection (check leading XML/SVG text)
	if isSVGBytes(raw) {
		return InspectedMedia{
			Format:             "svg",
			MimeType:           "image/svg+xml",
			Extension:          "svg",
			HasMeaningfulAlpha: true,
			IsVector:           true,
		}
	}

	// 2. PNG
	if len(raw) >= 33 && bytes.Equal(raw[:8], pngSig) {
		return inspectPNG(raw)
	}

	// 3. JPEG
	if len(raw) >= 4 && raw[0] == 0xFF && raw[1] == 0xD8 && raw[2] == 0xFF {
		return inspectJPEG(raw)
	}

	// 4. WebP
	if len(raw) >= 16 && string(raw[:4]) == "RIFF" && string(raw[8:12]) == "WEBP" {
		return inspectWebP(raw)
	}

	// 5. GIF
	if len(raw) >= 10 && (string(raw[:6]) == "GIF87a" || string(raw[:6]) == "GIF89a") {
		w := int(binary.LittleEndian.Uint16(raw[6:8]))
		h := int(binary.LittleEndian.Uint16(raw[8:10]))
		return InspectedMedia{
			Format:             "gif",
			MimeType:           "image/gif",
			Extension:          "gif",
			Width:              w,
			Height:             h,
			HasMeaningfulAlpha: false,
		}
	}

	// 6. BMP
	if len(raw) >= 26 && raw[0] == 'B' && raw[1] == 'M' {
		w := int(int32(binary.LittleEndian.Uint32(raw[18:22])))
		h := int(int32(binary.LittleEndian.Uint32(raw[22:26])))
		if h < 0 {
			h = -h
		}
		return InspectedMedia{
			Format:    "bmp",
			MimeType:  "image/bmp",
			Extension: "bmp",
			Width:     w,
			Height:    h,
		}
	}

	return InspectedMedia{
		Format:    "unknown",
		MimeType:  strings.TrimSpace(mimeHint),
		Extension: "png",
	}
}

func isSVGBytes(raw []byte) bool {
	head := raw
	if len(head) > 512 {
		head = head[:512]
	}
	s := strings.TrimSpace(strings.TrimPrefix(string(head), "\xef\xbb\xbf"))
	ls := strings.ToLower(s)
	return strings.HasPrefix(ls, "<svg") || (strings.HasPrefix(ls, "<?xml") && strings.Contains(ls, "<svg"))
}

func isSrgbIccNameOrBytes(name string, icc []byte) bool {
	ln := strings.ToLower(strings.TrimSpace(name))
	if strings.Contains(ln, "srgb") || strings.Contains(ln, "iec61966") || strings.Contains(ln, "iec 61966") {
		return true
	}
	if len(icc) > 0 {
		low := strings.ToLower(string(icc))
		if strings.Contains(low, "srgb") || strings.Contains(low, "iec61966") || strings.Contains(low, "iec 61966") {
			return true
		}
	}
	return false
}

func inspectPNG(raw []byte) InspectedMedia {
	res := InspectedMedia{
		Format:    "png",
		MimeType:  "image/png",
		Extension: "png",
	}
	res.Width = int(binary.BigEndian.Uint32(raw[16:20]))
	res.Height = int(binary.BigEndian.Uint32(raw[20:24]))
	colorType := raw[25]

	hasSRGB := false
	hasNonSRGBICC := false
	hasCICP := false
	cicpNonSRGB := false
	hasTRNS := false

	pos := 8
	for pos+12 <= len(raw) {
		clen := int(binary.BigEndian.Uint32(raw[pos : pos+4]))
		if clen < 0 || pos+12+clen > len(raw) {
			break
		}
		typ := string(raw[pos+4 : pos+8])
		data := raw[pos+8 : pos+8+clen]
		switch typ {
		case "sRGB":
			hasSRGB = true
		case "tRNS":
			hasTRNS = true
		case "cICP":
			if len(data) >= 3 {
				hasCICP = true
				cicpNonSRGB = data[0] != 1 || data[1] != 13 || data[2] != 0
			}
		case "iCCP":
			if nul := bytes.IndexByte(data, 0); nul >= 0 && nul+2 <= len(data) {
				name := string(data[:nul])
				comp := data[nul+2:]
				var icc []byte
				if zr, err := zlib.NewReader(bytes.NewReader(comp)); err == nil {
					icc, _ = io.ReadAll(io.LimitReader(zr, 4<<20))
					_ = zr.Close()
				}
				if !isSrgbIccNameOrBytes(name, icc) {
					hasNonSRGBICC = true
				}
			}
		case "IDAT":
			pos = len(raw)
			continue
		}
		pos += 12 + clen
	}
	if hasCICP {
		res.HasNonSrgbIcc = cicpNonSRGB
	} else if !hasSRGB && hasNonSRGBICC {
		res.HasNonSrgbIcc = true
	}

	// Color types 4 (Gray+Alpha), 6 (RGBA), or palette/RGB with tRNS may have transparency.
	// Decode with compiled Go image/png (~15-30ms) to check if meaningful alpha is present.
	if colorType == 4 || colorType == 6 || hasTRNS {
		res.HasAlphaChannel = true
		img, err := png.Decode(bytes.NewReader(raw))
		if err == nil {
			res.HasMeaningfulAlpha = imageHasMeaningfulAlpha(img)
		}
	}
	return res
}

func minMeaningfulAlphaCount(totalPixels int) int {
	if totalPixels <= 0 {
		return 1
	}
	tiny := int(math.Ceil(float64(totalPixels) * pngTinyImageAlphaRatio))
	if tiny > pngMeaningfulAlphaMinPixels {
		tiny = pngMeaningfulAlphaMinPixels
	}
	ratio := int(math.Ceil(float64(totalPixels) * pngMeaningfulAlphaMinRatio))
	m := tiny
	if ratio > m {
		m = ratio
	}
	if m < 1 {
		m = 1
	}
	return m
}

func imageHasMeaningfulAlpha(img image.Image) bool {
	b := img.Bounds()
	minCount := minMeaningfulAlphaCount(b.Dx() * b.Dy())
	count := 0
	switch m := img.(type) {
	case *image.NRGBA:
		pix := m.Pix
		for i := 3; i < len(pix); i += 4 {
			if pix[i] < pngAlphaOpaqueThreshold {
				count++
				if count >= minCount {
					return true
				}
			}
		}
		return false
	case *image.RGBA:
		pix := m.Pix
		for i := 3; i < len(pix); i += 4 {
			if pix[i] < pngAlphaOpaqueThreshold {
				count++
				if count >= minCount {
					return true
				}
			}
		}
		return false
	case *image.NRGBA64:
		pix := m.Pix
		thresh := uint16(pngAlphaOpaqueThreshold) * 257
		for i := 6; i+1 < len(pix); i += 8 {
			a := uint16(pix[i])<<8 | uint16(pix[i+1])
			if a < thresh {
				count++
				if count >= minCount {
					return true
				}
			}
		}
		return false
	default:
		thresh := uint32(pngAlphaOpaqueThreshold) * 257
		for y := b.Min.Y; y < b.Max.Y; y++ {
			for x := b.Min.X; x < b.Max.X; x++ {
				_, _, _, a := img.At(x, y).RGBA()
				if a < thresh {
					count++
					if count >= minCount {
						return true
					}
				}
			}
		}
		return false
	}
}

func inspectJPEG(raw []byte) InspectedMedia {
	res := InspectedMedia{
		Format:    "jpeg",
		MimeType:  "image/jpeg",
		Extension: "jpg",
	}
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(raw)); err == nil {
		res.Width = cfg.Width
		res.Height = cfg.Height
	}
	// Scan APP2 ICC_PROFILE segments quickly for non-sRGB ICC profiles.
	var iccBuf bytes.Buffer
	pos := 2
	for pos+4 <= len(raw) {
		if raw[pos] != 0xFF {
			break
		}
		marker := raw[pos+1]
		if marker == 0xDA || marker == 0xD9 {
			break
		}
		if marker == 0xD8 || (marker >= 0xD0 && marker <= 0xD7) || marker == 0x01 {
			pos += 2
			continue
		}
		segLen := int(binary.BigEndian.Uint16(raw[pos+2 : pos+4]))
		if segLen < 2 || pos+2+segLen > len(raw) {
			break
		}
		if marker == 0xE2 && segLen > 16 && bytes.HasPrefix(raw[pos+4:pos+4+12], []byte("ICC_PROFILE\x00")) {
			iccBuf.Write(raw[pos+18 : pos+2+segLen])
		}
		pos += 2 + segLen
	}
	if iccBuf.Len() > 0 && !isSrgbIccNameOrBytes("", iccBuf.Bytes()) {
		res.HasNonSrgbIcc = true
	}
	return res
}

func inspectWebP(raw []byte) InspectedMedia {
	res := InspectedMedia{
		Format:    "webp",
		MimeType:  "image/webp",
		Extension: "webp",
	}
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(raw)); err == nil {
		res.Width = cfg.Width
		res.Height = cfg.Height
	}
	// Check VP8X flags for alpha (bit 4) or ICC (bit 5), or VP8L lossless alpha.
	checkAlpha := false
	if len(raw) >= 30 && string(raw[12:16]) == "VP8X" {
		flags := raw[20]
		if flags&0x10 != 0 {
			checkAlpha = true
		}
	} else if len(raw) >= 25 && string(raw[12:16]) == "VP8L" {
		checkAlpha = true
	}
	if checkAlpha {
		if img, _, err := image.Decode(bytes.NewReader(raw)); err == nil {
			res.HasMeaningfulAlpha = imageHasMeaningfulAlpha(img)
		}
	}
	return res
}
