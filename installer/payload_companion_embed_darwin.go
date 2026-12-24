//go:build embed_companion && darwin

package main

import _ "embed"

//go:embed payload/henji-companion
var releaseCompanionBin []byte

func embeddedCompanionBinary() []byte {
	return releaseCompanionBin
}
