//go:build darwin

package psdetect

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"time"
)

func readPlistXMLBytes(plistPath string) ([]byte, error) {
	raw, err := os.ReadFile(plistPath)
	if err != nil {
		return nil, err
	}
	// Binary plists start with the 8-byte magic header "bplist00".
	if bytes.HasPrefix(raw, []byte("bplist")) {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		out, cerr := exec.CommandContext(ctx, "/usr/bin/plutil", "-convert", "xml1", "-o", "-", plistPath).Output()
		if cerr == nil && len(out) > 0 {
			return out, nil
		}
	}
	return raw, nil
}
