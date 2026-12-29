//go:build embed_bridge && darwin

package main

import (
	_ "embed"
	"runtime"

	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

//go:embed payload/HenjiBridge.plugin.zip
var releaseBridgeBinary []byte

func embeddedBridgeBinary() ([]byte, error) {
	if err := psbridge.VerifyBridgeBytes(runtime.GOOS, runtime.GOARCH, releaseBridgeBinary); err != nil {
		return nil, err
	}
	return releaseBridgeBinary, nil
}
