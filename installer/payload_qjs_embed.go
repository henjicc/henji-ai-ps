//go:build embed_companion && windows

package main

import _ "embed"

//go:embed cmd/companion/payload/henji_qjs.dll.gz
var releaseQjsDLLGzip []byte

func embeddedQjsDLLGzip() []byte {
	return releaseQjsDLLGzip
}
