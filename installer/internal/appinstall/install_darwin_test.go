//go:build darwin

package appinstall

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMacInstallRecordRoundTripAndDelete(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)

	rec, err := ReadInstallRecord()
	if err != nil || rec != nil {
		t.Fatalf("expected (nil, nil) when absent, got (%+v, %v)", rec, err)
	}

	installDir := filepath.Join(tmp, "Applications")
	if err := os.MkdirAll(filepath.Join(installDir, AppBundleName, "Contents", "MacOS"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, AppBundleName, "Contents", "MacOS", MacExeName), []byte("bin"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := WriteInstallRecord(installDir, "0.2.0"); err != nil {
		t.Fatalf("WriteInstallRecord failed: %v", err)
	}
	got, err := ReadInstallRecord()
	if err != nil || got == nil {
		t.Fatalf("ReadInstallRecord failed: (%+v, %v)", got, err)
	}
	if got.DisplayVersion != "0.2.0" || !samePathFold(got.InstallLocation, installDir) {
		t.Fatalf("unexpected record: %+v", got)
	}

	if err := DeleteInstallRecord(); err != nil {
		t.Fatalf("DeleteInstallRecord failed: %v", err)
	}
	got2, err := ReadInstallRecord()
	if err != nil || got2 != nil {
		t.Fatalf("expected nil after delete, got (%+v, %v)", got2, err)
	}
}

func TestMacDetectRunModeAndOTATargetValidation(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)

	userApps := filepath.Join(tmp, "Applications")
	bundleExe := filepath.Join(userApps, AppBundleName, "Contents", "MacOS", MacExeName)
	if err := os.MkdirAll(filepath.Dir(bundleExe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bundleExe, []byte("macho"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Running from ~/Applications/HenjiAI-PS.app enters ModeMain directly.
	if mode := DetectRunMode(RunModeInput{
		SelfExe:           bundleExe,
		DefaultInstallDir: "/Applications",
	}); mode != ModeMain {
		t.Fatalf("expected ModeMain for installed macOS .app, got %v", mode)
	}

	// Running from mounted DMG volume enters ModeSetup.
	dmgExe := "/Volumes/HenjiAI-PS/HenjiAI-PS.app/Contents/MacOS/HenjiAI-PS"
	if mode := DetectRunMode(RunModeInput{
		SelfExe:           dmgExe,
		DefaultInstallDir: "/Applications",
	}); mode != ModeSetup {
		t.Fatalf("expected ModeSetup for mounted DMG app, got %v", mode)
	}

	// NormalizeInstallDir keeps ~/Applications as-is without appending /HenjiAI-PS.
	resolved, adjusted, err := NormalizeInstallDir(userApps)
	if err != nil || adjusted || !samePathFold(resolved, userApps) {
		t.Fatalf("NormalizeInstallDir(~/Applications) = (%q, %v, %v), want (%q, false, nil)", resolved, adjusted, err, userApps)
	}

	// ValidateOTATarget accepts macOS installed bundle executable and rejects /System paths.
	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe:         bundleExe,
		RegInstallDir:     userApps,
		DefaultInstallDir: "/Applications",
	}); err != nil {
		t.Fatalf("expected macOS bundle exe allowed, got: %v", err)
	}
	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe: "/System/Library/CoreServices/Finder.app/Contents/MacOS/HenjiAI-PS",
		ParentExe: "/System/Library/CoreServices/Finder.app/Contents/MacOS/HenjiAI-PS",
	}); err == nil {
		t.Fatal("expected /System path to be rejected")
	}
}

func TestParseHdiutilMountPointAndBundleReplace(t *testing.T) {
	sample := `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>system-entities</key>
	<array>
		<dict>
			<key>content-hint</key>
			<string>Apple_HFS</string>
			<key>mount-point</key>
			<string>/Volumes/HenjiAI-PS 0.2.0</string>
		</dict>
	</array>
</dict>
</plist>`
	if got := parseHdiutilMountPoint([]byte(sample)); got != "/Volumes/HenjiAI-PS 0.2.0" {
		t.Fatalf("parseHdiutilMountPoint = %q, want /Volumes/HenjiAI-PS 0.2.0", got)
	}

	tmp := t.TempDir()
	srcApp := filepath.Join(tmp, "src", AppBundleName)
	dstApp := filepath.Join(tmp, "dst", AppBundleName)
	for _, pair := range []struct {
		app string
		ver string
	}{
		{srcApp, "v2"},
		{dstApp, "v1"},
	} {
		binDir := filepath.Join(pair.app, "Contents", "MacOS")
		if err := os.MkdirAll(binDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(binDir, MacExeName), []byte(pair.ver), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pair.app, "Contents", "Info.plist"), []byte(MacBundleID), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	if err := transactionalReplaceAppBundle(srcApp, dstApp); err != nil {
		t.Fatalf("transactionalReplaceAppBundle failed: %v", err)
	}
	gotBin, err := os.ReadFile(filepath.Join(dstApp, "Contents", "MacOS", MacExeName))
	if err != nil || string(gotBin) != "v2" {
		t.Fatalf("expected replaced bundle bin 'v2', got %q (err=%v)", gotBin, err)
	}
}
