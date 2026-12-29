//go:build darwin

package nativeui

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
)

// ClipboardImageItem represents one image decoded from the macOS pasteboard.
type ClipboardImageItem struct {
	DataURL string
	Name    string
}

// ReadClipboardImages reads copied image files (Finder file URLs) or bitmap representations
// (PNG, TIFF from screenshots / Photoshop Copy, JPEG, WebP, GIF) from NSPasteboard.
func ReadClipboardImages(maxEdge int) (items []ClipboardImageItem, err error) {
	defer func() {
		// Guard against headless unit tests invoking clipboard before mygo.App is initialized.
		if recover() != nil {
			items = nil
			err = nil
		}
	}()

	// 1. Check copied local image files (e.g. Cmd+C on image files in Finder).
	if paths, ferr := mygo.Clipboard.ReadFiles(); ferr == nil && len(paths) > 0 {
		var out []ClipboardImageItem
		for _, p := range paths {
			if len(out) >= 12 {
				break
			}
			if !isSupportedMacImageFile(p) {
				continue
			}
			if dataURL, name, lerr := LoadLocalImageFileAsRefDataURL(p, maxEdge); lerr == nil {
				out = append(out, ClipboardImageItem{DataURL: dataURL, Name: name})
			}
		}
		if len(out) > 0 {
			return out, nil
		}
	}

	// 2. Check raster pasteboard items (MyGo's darwin backend also converts public.tiff to PNG).
	formats := []transfer.Format{
		transfer.PNG,
		transfer.Format("image/jpeg"),
		transfer.Format("image/webp"),
		transfer.Format("image/gif"),
	}
	data, rerr := mygo.Clipboard.Read(formats...)
	if rerr != nil {
		return nil, nil
	}
	var out []ClipboardImageItem
	for _, item := range data.Items() {
		if len(out) >= 12 {
			break
		}
		for _, f := range formats {
			raw, ierr := item.Read(f)
			if ierr != nil || len(raw) == 0 {
				continue
			}
			dataURL, eerr := EncodeImageBytesToRefDataURL(raw, maxEdge)
			if eerr != nil {
				continue
			}
			out = append(out, ClipboardImageItem{DataURL: dataURL, Name: "clipboard.png"})
			break
		}
	}
	return out, nil
}

func isSupportedMacImageFile(p string) bool {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp":
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return true
		}
	}
	return false
}
