//go:build embed_companion_ui && windows

package main

import _ "embed"

//go:embed payload/host-bundle.js.gz
var embeddedHostBundleGzip []byte

//go:embed payload/henji_qjs.dll.gz
var embeddedQjsDLLGzip []byte

func resolveCompanionPayload() (companionPayload, error) {
	return companionPayload{
		BundleGzip: embeddedHostBundleGzip,
		DLLGzip:    embeddedQjsDLLGzip,
	}, nil
}
