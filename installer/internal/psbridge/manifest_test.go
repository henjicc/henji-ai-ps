package psbridge

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestPinnedManifestAndVersionComparison(t *testing.T) {
	m := PinnedManifest()
	if m.License != "MPL-2.0" {
		t.Fatalf("unexpected license %q", m.License)
	}
	if !strings.HasSuffix(m.Repository, "/henji-ps-bridge") {
		t.Fatalf("unexpected repository %q", m.Repository)
	}
	asset, ok := m.AssetFor("windows", "amd64")
	if !ok || asset.Filename != "HenjiBridge.8li" || len(asset.SHA256) != 64 {
		t.Fatalf("invalid windows-amd64 asset: %+v", asset)
	}
	macAsset, ok := m.AssetFor("darwin", "arm64")
	if !ok || macAsset.Filename != "HenjiBridge.plugin.zip" || len(macAsset.SHA256) != 64 {
		t.Fatalf("invalid darwin-universal asset: %+v", macAsset)
	}

	cases := []struct {
		a, b string
		want int
	}{
		{"0.1.0", "0.2.0", -1},
		{"0.2.0", "0.2.0", 0},
		{"0.2.1", "0.2.0", 1},
		{"1.0.0", "0.9.9", 1},
		{"v0.2.0", "0.2.0", 0},
	}
	for _, tc := range cases {
		got, err := CompareVersion(tc.a, tc.b)
		if err != nil || got != tc.want {
			t.Errorf("CompareVersion(%q, %q) = (%d, %v), want %d", tc.a, tc.b, got, err, tc.want)
		}
	}
	if _, err := CompareVersion("", "0.2.0"); err == nil {
		t.Fatal("expected error for empty version")
	}
}

func TestVerifyBridgeBytesRejectsTamperedPayload(t *testing.T) {
	if err := VerifyBridgeBytes("windows", "amd64", []byte("not-the-real-bridge")); err == nil {
		t.Fatal("expected checksum mismatch error")
	}
	if err := VerifyBridgeBytes("linux", "amd64", []byte("abc")); err == nil {
		t.Fatal("expected unsupported platform error")
	}

	tmp := t.TempDir()
	badFile := filepath.Join(tmp, "HenjiBridge.8li")
	if err := os.WriteFile(badFile, []byte("stale-bridge"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := VerifyBridgeFile("windows", "amd64", badFile); err == nil {
		t.Fatal("expected VerifyBridgeFile to reject stale/tampered bridge binary")
	}
}

func TestVerifyRealBridgeBuildIfConfigured(t *testing.T) {
	build := os.Getenv("HENJI_PS_BRIDGE_BUILD")
	if build == "" {
		t.Skip("HENJI_PS_BRIDGE_BUILD is not set")
	}
	targetFile := filepath.Join(build, DefaultBridgeAssetName(runtime.GOOS))
	if _, err := os.Stat(targetFile); os.IsNotExist(err) && runtime.GOOS == "darwin" {
		t.Skip("HenjiBridge.plugin.zip not packed in HENJI_PS_BRIDGE_BUILD")
	}
	data, err := os.ReadFile(targetFile)
	if err != nil {
		t.Fatal(err)
	}
	if err := VerifyBridgeBytes(runtime.GOOS, runtime.GOARCH, data); err != nil {
		t.Fatal(err)
	}
}

func TestDarwinUniversalAssetFallbackAndBundlePack(t *testing.T) {
	m := BridgeManifest{
		Assets: map[string]BridgeAsset{
			"darwin-universal": {Filename: "HenjiBridge.plugin.zip", SHA256: strings.Repeat("a", 64)},
		},
	}
	for _, arch := range []string{"arm64", "amd64"} {
		asset, ok := m.AssetFor("darwin", arch)
		if !ok || asset.Filename != "HenjiBridge.plugin.zip" {
			t.Fatalf("AssetFor(darwin, %s) = (%+v, %v), want darwin-universal asset", arch, asset, ok)
		}
	}

	tmp := t.TempDir()
	bundleDir := filepath.Join(tmp, "HenjiBridge.plugin")
	_ = os.MkdirAll(filepath.Join(bundleDir, "Contents", "MacOS"), 0o755)
	_ = os.WriteFile(filepath.Join(bundleDir, "Contents", "Info.plist"), []byte(`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.5.0</string></dict></plist>`), 0o644)
	_ = os.WriteFile(filepath.Join(bundleDir, "Contents", "MacOS", "HenjiBridge"), []byte("macho-stub"), 0o644)

	t.Setenv("HENJI_PS_BRIDGE_PATH", bundleDir)
	zipped, src, err := LoadDevBridgeBytes("darwin", "arm64", "")
	if err != nil {
		t.Fatalf("LoadDevBridgeBytes darwin bundle dir failed: %v", err)
	}
	if src != bundleDir || len(zipped) == 0 {
		t.Fatalf("unexpected LoadDevBridgeBytes result: src=%q len=%d", src, len(zipped))
	}
}
