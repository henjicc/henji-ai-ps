//go:build !windows

package appinstall

// RegisterHJPSFileAssociation is a no-op outside Windows (macOS binds .hjps via Info.plist UTI).
func RegisterHJPSFileAssociation(_ string) error {
	return nil
}

// UnregisterHJPSFileAssociation is a no-op outside Windows.
func UnregisterHJPSFileAssociation() error {
	return nil
}
