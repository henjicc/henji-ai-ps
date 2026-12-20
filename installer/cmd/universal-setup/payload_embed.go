//go:build universal_payload

package main

import _ "embed"

//go:embed payload/manifest.json
var embeddedManifestJSON []byte

//go:embed payload/windows-amd64.exe.gz
var embeddedAMD64Gz []byte

//go:embed payload/windows-arm64.exe.gz
var embeddedARM64Gz []byte
