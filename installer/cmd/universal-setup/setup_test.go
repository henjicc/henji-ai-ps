package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSelectNativeArch(t *testing.T) {
	cases := []struct {
		name        string
		machine     uint16
		wantArch    string
		wantErrPart string
	}{
		{
			name:     "ARM64 native machine selects arm64 even under x64 Prism emulation",
			machine:  imageFileMachineARM64,
			wantArch: "arm64",
		},
		{
			name:     "AMD64 native machine selects amd64",
			machine:  imageFileMachineAMD64,
			wantArch: "amd64",
		},
		{
			name:        "x86 32-bit machine is rejected with clear Chinese message",
			machine:     imageFileMachineI386,
			wantErrPart: "32 位",
		},
		{
			name:        "unknown machine code is rejected",
			machine:     0x1234,
			wantErrPart: "0x1234",
		},
		{
			name:        "zero machine code is rejected",
			machine:     0,
			wantErrPart: "不支持",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := selectNativeArch(tc.machine)
			if tc.wantErrPart != "" {
				if err == nil {
					t.Fatalf("selectNativeArch(0x%04X) = %q, nil; want error containing %q", tc.machine, got, tc.wantErrPart)
				}
				if !strings.Contains(err.Error(), tc.wantErrPart) {
					t.Fatalf("selectNativeArch(0x%04X) error = %q, want substring %q", tc.machine, err.Error(), tc.wantErrPart)
				}
				return
			}
			if err != nil {
				t.Fatalf("selectNativeArch(0x%04X) unexpected err: %v", tc.machine, err)
			}
			if got != tc.wantArch {
				t.Fatalf("selectNativeArch(0x%04X) = %q, want %q", tc.machine, got, tc.wantArch)
			}
		})
	}
}

func TestProcessorArchFallbackMapping(t *testing.T) {
	if got, err := selectNativeArch(processorArchToMachine(processorArchARM64)); err != nil || got != "arm64" {
		t.Fatalf("fallback ARM64 = (%q, %v), want (arm64, nil)", got, err)
	}
	if got, err := selectNativeArch(processorArchToMachine(processorArchAMD64)); err != nil || got != "amd64" {
		t.Fatalf("fallback AMD64 = (%q, %v), want (amd64, nil)", got, err)
	}
	if _, err := selectNativeArch(processorArchToMachine(processorArchIntel)); err == nil {
		t.Fatal("expected fallback Intel x86 to be rejected")
	}
	if _, err := selectNativeArch(processorArchToMachine(5)); err == nil {
		t.Fatal("expected fallback unknown arch 5 to be rejected")
	}
}

func gzipBytesForTest(t *testing.T, raw []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	gzw, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		t.Fatalf("gzip.NewWriterLevel: %v", err)
	}
	if _, err := gzw.Write(raw); err != nil {
		t.Fatalf("gzw.Write: %v", err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatalf("gzw.Close: %v", err)
	}
	sum := sha256.Sum256(raw)
	return buf.Bytes(), hex.EncodeToString(sum[:])
}

func TestResolveAndExtractVerifiedPayloadRoundTrip(t *testing.T) {
	rawAMD64 := append([]byte("MZ-synthetic-amd64-"), bytes.Repeat([]byte("A"), 4096)...)
	rawARM64 := append([]byte("MZ-synthetic-arm64-"), bytes.Repeat([]byte("B"), 3072)...)
	gzAMD64, shaAMD64 := gzipBytesForTest(t, rawAMD64)
	gzARM64, shaARM64 := gzipBytesForTest(t, rawARM64)

	manifest := payloadManifest{
		Version: "0.1.7",
		Entries: map[string]payloadEntry{
			"amd64": {
				Filename:       "HenjiAI-PS-windows-x64-installer.exe",
				Size:           int64(len(rawAMD64)),
				SHA256:         shaAMD64,
				CompressedSize: int64(len(gzAMD64)),
			},
			"arm64": {
				Filename:       "HenjiAI-PS-windows-arm64-installer.exe",
				Size:           int64(len(rawARM64)),
				SHA256:         shaARM64,
				CompressedSize: int64(len(gzARM64)),
			},
		},
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	gzMap := map[string][]byte{
		"amd64": gzAMD64,
		"arm64": gzARM64,
	}

	baseTmp := t.TempDir()
	for _, tc := range []struct {
		arch string
		want []byte
	}{
		{"amd64", rawAMD64},
		{"arm64", rawARM64},
	} {
		entry, gzBytes, err := resolvePayload(manifestBytes, tc.arch, gzMap)
		if err != nil {
			t.Fatalf("resolvePayload(%s): %v", tc.arch, err)
		}
		tempDir, exePath, err := extractVerifiedPayload(baseTmp, 4242, entry, gzBytes)
		if err != nil {
			t.Fatalf("extractVerifiedPayload(%s): %v", tc.arch, err)
		}
		if !strings.HasPrefix(filepath.Base(tempDir), tempDirPrefix+"4242-") {
			t.Fatalf("unexpected tempDir name: %s", tempDir)
		}
		got, err := os.ReadFile(exePath)
		if err != nil {
			t.Fatalf("ReadFile(%s): %v", exePath, err)
		}
		if !bytes.Equal(got, tc.want) {
			t.Fatalf("extracted %s bytes mismatch (len %d vs %d)", tc.arch, len(got), len(tc.want))
		}
		if err := removeDirWithRetry(tempDir, 3*time.Second); err != nil {
			t.Fatalf("removeDirWithRetry(%s): %v", tempDir, err)
		}
	}
}

func TestExtractRejectsTamperingSizeMismatchAndUnsafeFilenames(t *testing.T) {
	raw := []byte("MZ-synthetic-native-payload-data")
	gz, goodSHA := gzipBytesForTest(t, raw)

	// 1. SHA-256 mismatch cleans up its temp directory automatically.
	baseTmp := t.TempDir()
	badEntry := payloadEntry{
		Filename: "HenjiAI-PS-windows-x64-installer.exe",
		Size:     int64(len(raw)),
		SHA256:   strings.Repeat("0", 64),
	}
	if _, _, err := extractVerifiedPayload(baseTmp, 100, badEntry, gz); err == nil {
		t.Fatal("expected SHA-256 mismatch error")
	}
	if entries, err := os.ReadDir(baseTmp); err != nil || len(entries) != 0 {
		t.Fatalf("expected failed extraction to leave 0 temp dirs, got %d (err=%v)", len(entries), err)
	}

	// 2. Declared size smaller than actual uncompressed stream (zip-bomb / mismatch guard).
	sizeMismatchEntry := payloadEntry{
		Filename: "HenjiAI-PS-windows-x64-installer.exe",
		Size:     int64(len(raw) - 5),
		SHA256:   goodSHA,
	}
	if _, _, err := extractVerifiedPayload(baseTmp, 101, sizeMismatchEntry, gz); err == nil {
		t.Fatal("expected size mismatch error")
	}
	if entries, err := os.ReadDir(baseTmp); err != nil || len(entries) != 0 {
		t.Fatalf("expected size mismatch cleanup to leave 0 temp dirs, got %d (err=%v)", len(entries), err)
	}

	// 3. Unsafe filenames are rejected before touching disk.
	for _, badName := range []string{"../evil.exe", `sub\a.exe`, "a/b.exe", "installer.bat", ""} {
		if isValidSafeExeFilename(badName) {
			t.Fatalf("expected filename %q to be rejected", badName)
		}
	}

	// 4. Empty manifest (unpacked stub build) produces clear error.
	if _, _, err := resolvePayload(nil, "amd64", nil); err == nil {
		t.Fatal("expected empty manifest to fail cleanly")
	}
}
