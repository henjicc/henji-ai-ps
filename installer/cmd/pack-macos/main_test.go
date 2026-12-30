package main

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
)

func TestBuildICNSProducesValidMultiResContainer(t *testing.T) {
	raw, err := buildICNS()
	if err != nil {
		t.Fatalf("buildICNS failed: %v", err)
	}
	if len(raw) < 16 {
		t.Fatalf("icns unexpectedly short: %d bytes", len(raw))
	}
	if string(raw[:4]) != "icns" {
		t.Fatalf("invalid magic %q, want icns", string(raw[:4]))
	}
	totalLen := binary.BigEndian.Uint32(raw[4:8])
	if int(totalLen) != len(raw) {
		t.Fatalf("header length %d != actual %d", totalLen, len(raw))
	}

	seen := map[string]bool{}
	offset := 8
	for offset+8 <= len(raw) {
		tag := string(raw[offset : offset+4])
		chunkLen := int(binary.BigEndian.Uint32(raw[offset+4 : offset+8]))
		if chunkLen <= 8 || offset+chunkLen > len(raw) {
			t.Fatalf("invalid chunk %q length=%d at offset=%d", tag, chunkLen, offset)
		}
		payload := raw[offset+8 : offset+chunkLen]
		if !bytes.HasPrefix(payload, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
			t.Fatalf("chunk %q payload is not a PNG", tag)
		}
		seen[tag] = true
		offset += chunkLen
	}
	if offset != len(raw) {
		t.Fatalf("trailing bytes after icns chunks: offset=%d len=%d", offset, len(raw))
	}
	for _, want := range []string{"icp4", "icp5", "ic07", "ic08", "ic09", "ic10"} {
		if !seen[want] {
			t.Errorf("missing expected icns chunk %q", want)
		}
	}
}

func TestAssembleAppBundleAndPlist(t *testing.T) {
	tmp := t.TempDir()
	fakeBin := filepath.Join(tmp, "fake-bin")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	cfg := mygoConfig{
		Name:       appinstall.AppDisplayName,
		Identifier: appinstall.MacBundleID,
		Version:    "0.1.6",
		Copyright:  "© 2026 痕继痕迹 (henjicc)",
	}
	cfg.MacOS.DisplayName = "痕迹 AI - PS 版"
	cfg.MacOS.EnglishDisplayName = "Henji AI - PS"
	cfg.MacOS.TraditionalDisplayName = "痕跡 AI - PS 版"
	cfg.MacOS.BundleName = appinstall.AppBundleName
	cfg.MacOS.ExecutableName = appinstall.MacExeName
	cfg.MacOS.MinimumSystemVersion = "13.0"

	icns, err := buildICNS()
	if err != nil {
		t.Fatal(err)
	}
	outApp := filepath.Join(tmp, appinstall.AppBundleName)
	if err := assembleAppBundle(cfg, fakeBin, outApp, icns); err != nil {
		t.Fatalf("assembleAppBundle failed: %v", err)
	}

	plistBytes, err := os.ReadFile(filepath.Join(outApp, "Contents", "Info.plist"))
	if err != nil {
		t.Fatal(err)
	}
	plist := string(plistBytes)
	for _, want := range []string{
		"<string>com.henjicc.henji-ai-ps.installer</string>",
		"<string>HenjiAI-PS</string>",
		"<key>LSHasLocalizedDisplayName</key>",
		"<string>0.1.6</string>",
		"<string>AppIcon.icns</string>",
		"<string>HJPSDocIcon.icns</string>",
		"<string>com.henjicc.henji-ai-ps.extension</string>",
		"<string>hjps</string>",
		"<string>13.0</string>",
		"<true/>",
	} {
		if !strings.Contains(plist, want) {
			t.Errorf("Info.plist missing %s", want)
		}
	}

	for _, tc := range []struct {
		rel  string
		want string
	}{
		{"Contents/MacOS/HenjiAI-PS", ""},
		{"Contents/PkgInfo", ""},
		{"Contents/Resources/AppIcon.icns", ""},
		{"Contents/Resources/HJPSDocIcon.icns", ""},
		{"Contents/Resources/zh-Hans.lproj/InfoPlist.strings", "痕迹 AI - PS 版"},
		{"Contents/Resources/zh-Hant.lproj/InfoPlist.strings", "痕跡 AI - PS 版"},
		{"Contents/Resources/en.lproj/InfoPlist.strings", "Henji AI - PS"},
	} {
		p := filepath.Join(outApp, tc.rel)
		if !fileExists(p) {
			t.Errorf("expected bundle file missing: %s", tc.rel)
			continue
		}
		if tc.want != "" {
			raw, err := os.ReadFile(p)
			if err != nil || !strings.Contains(string(raw), tc.want) {
				t.Errorf("%s missing %q (err=%v, got=%q)", tc.rel, tc.want, err, string(raw))
			}
		}
	}
}

func TestOtoolDependencyValidationAndArchMapping(t *testing.T) {
	if got := expectedLipoArch("arm64"); got != "arm64" {
		t.Fatalf("arm64 -> %q", got)
	}
	if got := expectedLipoArch("amd64"); got != "x86_64" {
		t.Fatalf("amd64 -> %q", got)
	}

	cleanOtool := `/tmp/HenjiAI-PS:
	/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)
	/System/Library/Frameworks/Cocoa.framework/Versions/A/Cocoa (compatibility version 1.0.0, current version 24.0.0)
`
	deps := parseOtoolDependencies(cleanOtool)
	if len(deps) != 2 {
		t.Fatalf("expected 2 deps, got %v", deps)
	}
	if err := validateOtoolDependencies(deps); err != nil {
		t.Fatalf("system deps should pass: %v", err)
	}

	dirtyOtool := `/tmp/HenjiAI-PS:
	/opt/homebrew/opt/foo/lib/libfoo.dylib (compatibility version 1.0.0, current version 1.0.0)
`
	if err := validateOtoolDependencies(parseOtoolDependencies(dirtyOtool)); err == nil {
		t.Fatal("expected non-system Homebrew dylib to fail validation")
	}
}

func TestResolveExistingFileFindsDmgSettingsAndBackground(t *testing.T) {
	settings := resolveExistingFile("", "../../scripts/dmg-settings.py", "../../../scripts/dmg-settings.py")
	if settings == "" {
		t.Fatal("expected scripts/dmg-settings.py to resolve from cmd/pack-macos")
	}
	bg := resolveExistingFile("", "../../../public/icons/dmg-background.png")
	if bg == "" {
		t.Fatal("expected public/icons/dmg-background.png to resolve from cmd/pack-macos")
	}
}
