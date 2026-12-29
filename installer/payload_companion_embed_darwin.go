//go:build embed_companion && darwin

package main

import _ "embed"

//go:embed payload/henji-companion.gz
var releaseCompanionBinGzip []byte

func embeddedCompanionBinary() []byte {
	return gunzipEmbeddedCompanion(releaseCompanionBinGzip)
}
