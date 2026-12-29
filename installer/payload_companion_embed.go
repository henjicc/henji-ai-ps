//go:build embed_companion && windows

package main

import _ "embed"

//go:embed payload/henji-companion.exe.gz
var releaseCompanionExeGzip []byte

func embeddedCompanionBinary() []byte {
	return gunzipEmbeddedCompanion(releaseCompanionExeGzip)
}
