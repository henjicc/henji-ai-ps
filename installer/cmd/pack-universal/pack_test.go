package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func decompressAndHash(t *testing.T, gzPath string) ([]byte, string) {
	t.Helper()
	f, err := os.Open(gzPath)
	if err != nil {
		t.Fatalf("open %s: %v", gzPath, err)
	}
	defer f.Close()
	gzr, err := gzip.NewReader(f)
	if err != nil {
		t.Fatalf("gzip.NewReader(%s): %v", gzPath, err)
	}
	defer gzr.Close()
	raw, err := io.ReadAll(gzr)
	if err != nil {
		t.Fatalf("ReadAll(%s): %v", gzPath, err)
	}
	sum := sha256.Sum256(raw)
	return raw, hex.EncodeToString(sum[:])
}

func TestStageUniversalPayloadsRoundTripAndDeterminism(t *testing.T) {
	tmp := t.TempDir()
	x64Raw := append([]byte("MZ-synthetic-x64-binary-"), bytes.Repeat([]byte("X64PAYLOAD"), 1024)...)
	arm64Raw := append([]byte("MZ-synthetic-arm64-binary-"), bytes.Repeat([]byte("ARM64DATA"), 1024)...)

	x64Path := filepath.Join(tmp, "x64.exe")
	arm64Path := filepath.Join(tmp, "arm64.exe")
	if err := os.WriteFile(x64Path, x64Raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(arm64Path, arm64Raw, 0o644); err != nil {
		t.Fatal(err)
	}

	payloadDir1 := filepath.Join(tmp, "stage1")
	manifest1, err := stageUniversalPayloads(x64Path, arm64Path, payloadDir1, "1.2.3")
	if err != nil {
		t.Fatalf("stageUniversalPayloads(1): %v", err)
	}
	if manifest1.Version != "1.2.3" {
		t.Fatalf("manifest.Version = %q, want 1.2.3", manifest1.Version)
	}

	// Parse written manifest.json back from disk to ensure schema round-trips cleanly.
	rawManifestJSON, err := os.ReadFile(filepath.Join(payloadDir1, "manifest.json"))
	if err != nil {
		t.Fatalf("read manifest.json: %v", err)
	}
	var parsed payloadManifest
	if err := json.Unmarshal(rawManifestJSON, &parsed); err != nil {
		t.Fatalf("unmarshal manifest.json: %v", err)
	}

	for _, tc := range []struct {
		arch     string
		gzFile   string
		wantName string
		wantRaw  []byte
	}{
		{"amd64", "windows-amd64.exe.gz", amd64ExtractedName, x64Raw},
		{"arm64", "windows-arm64.exe.gz", arm64ExtractedName, arm64Raw},
	} {
		ent, ok := parsed.Entries[tc.arch]
		if !ok {
			t.Fatalf("manifest missing arch %s", tc.arch)
		}
		if ent.Filename != tc.wantName {
			t.Fatalf("%s filename = %q, want %q", tc.arch, ent.Filename, tc.wantName)
		}
		if ent.Size != int64(len(tc.wantRaw)) {
			t.Fatalf("%s size = %d, want %d", tc.arch, ent.Size, len(tc.wantRaw))
		}
		if ent.CompressedSize <= 0 || ent.CompressedSize >= ent.Size {
			t.Fatalf("%s compressedSize = %d, expected smaller than raw %d", tc.arch, ent.CompressedSize, ent.Size)
		}
		gotRaw, gotSHA := decompressAndHash(t, filepath.Join(payloadDir1, tc.gzFile))
		if !bytes.Equal(gotRaw, tc.wantRaw) {
			t.Fatalf("%s decompressed bytes mismatch", tc.arch)
		}
		if gotSHA != ent.SHA256 {
			t.Fatalf("%s sha256 = %s, want %s", tc.arch, gotSHA, ent.SHA256)
		}
	}

	// Deterministic gzip output: staging a second time produces identical .gz bytes.
	payloadDir2 := filepath.Join(tmp, "stage2")
	if _, err := stageUniversalPayloads(x64Path, arm64Path, payloadDir2, "1.2.3"); err != nil {
		t.Fatalf("stageUniversalPayloads(2): %v", err)
	}
	for _, f := range []string{"windows-amd64.exe.gz", "windows-arm64.exe.gz", "manifest.json"} {
		b1, err := os.ReadFile(filepath.Join(payloadDir1, f))
		if err != nil {
			t.Fatal(err)
		}
		b2, err := os.ReadFile(filepath.Join(payloadDir2, f))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(b1, b2) {
			t.Fatalf("expected deterministic output for %s", f)
		}
	}
}

func TestStageUniversalPayloadsRejectsMissingOrEmptyInputs(t *testing.T) {
	tmp := t.TempDir()
	validFile := filepath.Join(tmp, "valid.exe")
	emptyFile := filepath.Join(tmp, "empty.exe")
	if err := os.WriteFile(validFile, []byte("MZ-valid"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(emptyFile, nil, 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := stageUniversalPayloads(filepath.Join(tmp, "missing.exe"), validFile, filepath.Join(tmp, "out1"), "1.0.0"); err == nil {
		t.Fatal("expected missing x64 input to fail")
	}
	if _, err := stageUniversalPayloads(validFile, emptyFile, filepath.Join(tmp, "out2"), "1.0.0"); err == nil {
		t.Fatal("expected empty arm64 input to fail")
	}
}
