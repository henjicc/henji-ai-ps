//go:build !embed_payload

package main

import (
	"os"
	"path/filepath"
)

// embeddedPluginZip returns nil in dev builds unless an adjacent `henji-ai-ps.zip` exists.
func embeddedPluginZip() []byte {
	if exe, err := os.Executable(); err == nil {
		if raw, err := os.ReadFile(filepath.Join(filepath.Dir(exe), "henji-ai-ps.zip")); err == nil {
			return raw
		}
	}
	return nil
}
