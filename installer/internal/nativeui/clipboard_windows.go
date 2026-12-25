//go:build windows

package nativeui

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	clipUser32           = windows.NewLazySystemDLL("user32.dll")
	clipKernel32         = windows.NewLazySystemDLL("kernel32.dll")
	clipShell32          = windows.NewLazySystemDLL("shell32.dll")
	procOpenClipboard    = clipUser32.NewProc("OpenClipboard")
	procCloseClipboard   = clipUser32.NewProc("CloseClipboard")
	procGetClipboardData = clipUser32.NewProc("GetClipboardData")
	procIsClipFmtAvail   = clipUser32.NewProc("IsClipboardFormatAvailable")
	procGlobalLock       = clipKernel32.NewProc("GlobalLock")
	procGlobalUnlock     = clipKernel32.NewProc("GlobalUnlock")
	procGlobalSize       = clipKernel32.NewProc("GlobalSize")
	procDragQueryFileW   = clipShell32.NewProc("DragQueryFileW")
)

const (
	cfDIB   = 8
	cfHDrop = 15
	cfDIBV5 = 17
)

// ClipboardImageItem represents one image decoded from the Windows clipboard.
type ClipboardImageItem struct {
	DataURL string
	Name    string
}

// ReadClipboardImages reads image files (CF_HDROP) or bitmap pixels (CF_DIB / CF_DIBV5)
// from the Windows clipboard and encodes them as reference-ready data URLs.
func ReadClipboardImages(maxEdge int) ([]ClipboardImageItem, error) {
	if r, _, _ := procOpenClipboard.Call(0); r == 0 {
		return nil, errors.New("cannot open clipboard")
	}
	defer procCloseClipboard.Call()

	// 1. Check file drop list (e.g. copied image files in Explorer).
	if r, _, _ := procIsClipFmtAvail.Call(cfHDrop); r != 0 {
		hDrop, _, _ := procGetClipboardData.Call(cfHDrop)
		if hDrop != 0 {
			count, _, _ := procDragQueryFileW.Call(hDrop, ^uintptr(0), 0, 0)
			var out []ClipboardImageItem
			for i := uintptr(0); i < count && len(out) < 12; i++ {
				n, _, _ := procDragQueryFileW.Call(hDrop, i, 0, 0)
				if n == 0 || n > 4096 {
					continue
				}
				buf := make([]uint16, n+1)
				procDragQueryFileW.Call(hDrop, i, uintptr(unsafe.Pointer(&buf[0])), n+1)
				p := syscall.UTF16ToString(buf)
				if !isSupportedImageExt(p) {
					continue
				}
				if dataURL, name, err := LoadLocalImageFileAsRefDataURL(p, maxEdge); err == nil {
					out = append(out, ClipboardImageItem{DataURL: dataURL, Name: name})
				}
			}
			if len(out) > 0 {
				return out, nil
			}
		}
	}

	// 2. Check DIB / DIBV5 bitmap data (screenshots, PS Copy Merged, browser Copy Image).
	for _, fmtID := range []uintptr{cfDIBV5, cfDIB} {
		if r, _, _ := procIsClipFmtAvail.Call(fmtID); r == 0 {
			continue
		}
		hMem, _, _ := procGetClipboardData.Call(fmtID)
		if hMem == 0 {
			continue
		}
		sz, _, _ := procGlobalSize.Call(hMem)
		if sz < 40 || sz > 128<<20 {
			continue
		}
		ptr, _, _ := procGlobalLock.Call(hMem)
		if ptr == 0 {
			continue
		}
		raw := make([]byte, int(sz))
		copy(raw, unsafe.Slice((*byte)(unsafe.Pointer(ptr)), int(sz)))
		procGlobalUnlock.Call(hMem)

		img, err := decodeWinDIB(raw)
		if err != nil {
			continue
		}
		var pngBuf bytes.Buffer
		if err := png.Encode(&pngBuf, img); err != nil {
			continue
		}
		dataURL, err := EncodeImageBytesToRefDataURL(pngBuf.Bytes(), maxEdge)
		if err != nil {
			continue
		}
		return []ClipboardImageItem{{DataURL: dataURL, Name: "clipboard.png"}}, nil
	}

	return nil, nil
}

func isSupportedImageExt(p string) bool {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp":
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return true
		}
	}
	return false
}

func decodeWinDIB(dib []byte) (image.Image, error) {
	if len(dib) < 40 {
		return nil, errors.New("short DIB header")
	}
	hdrSize := int(binary.LittleEndian.Uint32(dib[0:4]))
	if hdrSize < 40 || hdrSize > len(dib) {
		return nil, errors.New("invalid DIB header size")
	}
	width := int(int32(binary.LittleEndian.Uint32(dib[4:8])))
	heightSigned := int(int32(binary.LittleEndian.Uint32(dib[8:12])))
	topDown := heightSigned < 0
	height := heightSigned
	if height < 0 {
		height = -height
	}
	if width <= 0 || height <= 0 || width > 16384 || height > 16384 {
		return nil, errors.New("unsupported DIB dimensions")
	}
	bitCount := int(binary.LittleEndian.Uint16(dib[14:16]))
	compression := binary.LittleEndian.Uint32(dib[16:20])
	clrUsed := int(binary.LittleEndian.Uint32(dib[32:36]))

	// Support BI_RGB (0) and BI_BITFIELDS (3) for 24-bit and 32-bit clipboards.
	if (bitCount != 24 && bitCount != 32) || (compression != 0 && compression != 3) {
		return nil, errors.New("unsupported DIB pixel format")
	}
	offset := hdrSize
	if hdrSize == 40 && compression == 3 {
		offset += 12
	}
	if clrUsed > 0 {
		offset += clrUsed * 4
	}
	rowStride := ((width*bitCount + 31) / 32) * 4
	if offset+rowStride*height > len(dib) {
		return nil, errors.New("truncated DIB pixel buffer")
	}

	out := image.NewNRGBA(image.Rect(0, 0, width, height))
	hasNonZeroAlpha := false
	if bitCount == 32 {
		for y := 0; y < height && !hasNonZeroAlpha; y++ {
			row := dib[offset+y*rowStride : offset+(y+1)*rowStride]
			for x := 0; x < width; x++ {
				if row[x*4+3] != 0 {
					hasNonZeroAlpha = true
					break
				}
			}
		}
	}

	for y := 0; y < height; y++ {
		srcY := height - 1 - y
		if topDown {
			srcY = y
		}
		row := dib[offset+srcY*rowStride : offset+(srcY+1)*rowStride]
		for x := 0; x < width; x++ {
			if bitCount == 32 {
				b := row[x*4+0]
				g := row[x*4+1]
				r := row[x*4+2]
				a := uint8(255)
				if hasNonZeroAlpha {
					a = row[x*4+3]
				}
				out.SetNRGBA(x, y, color.NRGBA{R: r, G: g, B: b, A: a})
			} else {
				b := row[x*3+0]
				g := row[x*3+1]
				r := row[x*3+2]
				out.SetNRGBA(x, y, color.NRGBA{R: r, G: g, B: b, A: 255})
			}
		}
	}
	return out, nil
}
