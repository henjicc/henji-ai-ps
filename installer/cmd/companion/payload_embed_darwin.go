//go:build embed_companion_ui && darwin

package main

import _ "embed"

//go:embed payload/host-bundle.js.gz
var embeddedHostBundleGzip []byte

//go:embed payload/libhenji_qjs.dylib.gz
var embeddedQjsDLLGzip []byte

func resolveCompanionPayload() (companionPayload, error) {
	return companionPayload{
		BundleGzip: embeddedHostBundleGzip,
		DLLGzip:    embeddedQjsDLLGzip,
	}, nil
}
