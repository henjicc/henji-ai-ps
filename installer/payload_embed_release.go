//go:build embed_payload

package main

import _ "embed"

//go:embed payload/plugin.zip
var releasePluginZip []byte

func embeddedPluginZip() []byte {
	return releasePluginZip
}
