//go:build embed_companion && darwin

package main

import _ "embed"

//go:embed cmd/companion/payload/libhenji_qjs.dylib.gz
var releaseQjsDylibGzip []byte

func embeddedQjsDLLGzip() []byte {
	return releaseQjsDylibGzip
}
