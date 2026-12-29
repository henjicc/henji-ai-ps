//go:build !windows && !darwin

package nativeui

// ClipboardImageItem represents one image decoded from the system clipboard.
type ClipboardImageItem struct {
	DataURL string
	Name    string
}

// ReadClipboardImages returns clipboard images on platforms that support it.
func ReadClipboardImages(int) ([]ClipboardImageItem, error) {
	return nil, nil
}
