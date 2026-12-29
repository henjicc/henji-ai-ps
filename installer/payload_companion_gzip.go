package main

import (
	"bytes"
	"compress/gzip"
	"io"
)

func gunzipEmbeddedCompanion(gz []byte) []byte {
	if len(gz) == 0 {
		return nil
	}
	zr, err := gzip.NewReader(bytes.NewReader(gz))
	if err != nil {
		return nil
	}
	defer zr.Close()
	raw, err := io.ReadAll(zr)
	if err != nil || len(raw) == 0 {
		return nil
	}
	return raw
}
