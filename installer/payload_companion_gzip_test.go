package main

import (
	"bytes"
	"compress/gzip"
	"testing"
)

func TestGunzipEmbeddedCompanionRoundTrip(t *testing.T) {
	want := []byte("MZ-henji-companion-binary-payload-test-data")
	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		t.Fatalf("new gzip writer: %v", err)
	}
	if _, err := zw.Write(want); err != nil {
		t.Fatalf("gzip write: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}

	got := gunzipEmbeddedCompanion(buf.Bytes())
	if !bytes.Equal(got, want) {
		t.Fatalf("round-trip mismatch: got %q, want %q", got, want)
	}
	if gunzipEmbeddedCompanion(nil) != nil {
		t.Fatal("expected nil for empty input")
	}
	if gunzipEmbeddedCompanion([]byte("not-gzip")) != nil {
		t.Fatal("expected nil for corrupt gzip input")
	}
}
