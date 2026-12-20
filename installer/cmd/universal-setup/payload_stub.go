//go:build !universal_payload

package main

var (
	embeddedManifestJSON []byte
	embeddedAMD64Gz      []byte
	embeddedARM64Gz      []byte
)
