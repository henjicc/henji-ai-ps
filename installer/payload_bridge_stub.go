//go:build !embed_bridge || (!windows && !darwin)

package main

import (
	"os"
	"runtime"

	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

func embeddedBridgeBinary() ([]byte, error) {
	exe, _ := os.Executable()
	data, _, err := psbridge.LoadDevBridgeBytes(runtime.GOOS, runtime.GOARCH, exe)
	return data, err
}
