//go:build !darwin

package psdetect

import "os"

func readPlistXMLBytes(plistPath string) ([]byte, error) {
	return os.ReadFile(plistPath)
}
