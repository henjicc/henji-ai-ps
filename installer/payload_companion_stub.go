//go:build !embed_companion || (!windows && !darwin)

package main

func embeddedCompanionBinary() []byte {
	return nil
}
