//go:build embed_companion && windows

package main

import _ "embed"

//go:embed payload/henji-companion.exe
var releaseCompanionExe []byte

func embeddedCompanionBinary() []byte {
	return releaseCompanionExe
}
