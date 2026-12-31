//go:build !embed_companion || (!windows && !darwin)

package main

func embeddedQjsDLLGzip() []byte {
	return nil
}
