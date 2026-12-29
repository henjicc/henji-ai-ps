package psdetect

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolvePortableAppsNestedStructure(t *testing.T) {
	root := t.TempDir()
	psOuter := filepath.Join(root, "Photoshop")
	launcherDir := filepath.Join(psOuter, "App", "AppInfo", "Launcher")
	realPsDir := filepath.Join(psOuter, "App", "Program Files", "Adobe", "Adobe Photoshop 2026")
	realPlugins := filepath.Join(realPsDir, "Plug-ins")
	decoyRequired := filepath.Join(realPsDir, "Required", "Plug-ins")
	decoyIllustrator := filepath.Join(realPsDir, "Illustrator", "Additional", "Plug-ins")

	for _, dir := range []string{launcherDir, realPlugins, decoyRequired, decoyIllustrator} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	portableExe := filepath.Join(psOuter, "PhotoshopPortable.exe")
	realExe := filepath.Join(realPsDir, "Photoshop.exe")
	iniPath := filepath.Join(launcherDir, "PhotoshopPortable.ini")

	if err := os.WriteFile(portableExe, []byte("fake-launcher"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(realExe, []byte("fake-ps"), 0o644); err != nil {
		t.Fatal(err)
	}
	iniBody := "[Launch]\nProgramExecutable=Program Files\\Adobe\\Adobe Photoshop 2026\\Photoshop.exe\nRunAsAdmin=compile-force\n"
	if err := os.WriteFile(iniPath, []byte(iniBody), 0o644); err != nil {
		t.Fatal(err)
	}

	// All 4 ways a user might drop or browse the portable package must resolve to the same real Photoshop.exe.
	inputs := []string{root, psOuter, portableExe, realPsDir, realExe}
	for _, in := range inputs {
		exe, kind, err := ResolveCandidatePath(in)
		if err != nil {
			t.Fatalf("ResolveCandidatePath(%q) failed: %v", in, err)
		}
		if filepath.Clean(exe) != filepath.Clean(realExe) {
			t.Fatalf("input %q resolved to %q, want %q", in, exe, realExe)
		}
		if kind != "便携版 (PortableApps)" {
			t.Fatalf("input %q kind=%q, want 便携版 (PortableApps)", in, kind)
		}

		inst, err := BuildInstance(exe, kind, map[string]bool{})
		if err != nil {
			t.Fatalf("BuildInstance failed: %v", err)
		}
		if filepath.Clean(inst.PluginsDir) != filepath.Clean(realPlugins) {
			t.Fatalf("PluginsDir=%q, want %q (must ignore decoy Plug-ins)", inst.PluginsDir, realPlugins)
		}
		if !inst.Compatible || inst.Major != 27 {
			t.Fatalf("expected compatible PS 27 from folder fallback, got major=%d compat=%v", inst.Major, inst.Compatible)
		}
	}
}

func TestCcxConflictAndInstalledManifestDetection(t *testing.T) {
	tmp := t.TempDir()
	psJSON := filepath.Join(tmp, "PS.json")
	content := `{"plugins":[{"pluginId":"com.henjicc.henji-ai-ps","status":"enabled"}]}`
	if err := os.WriteFile(psJSON, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	if !HasCcxConflictInFile(psJSON) {
		t.Fatal("expected conflict detected in PS.json")
	}

	pluginsDir := filepath.Join(tmp, "Plug-ins")
	manifestDir := filepath.Join(pluginsDir, PluginFolderName)
	if err := os.MkdirAll(manifestDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(manifestDir, "manifest.json"), []byte(`{"id":"com.henjicc.henji-ai-ps","version":"1.0.1"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := ReadInstalledPluginVersion(pluginsDir); got != "1.0.1" {
		t.Fatalf("got version %q, want 1.0.1", got)
	}
	if got := ReadInstalledBridgeVersion(pluginsDir); got != "" {
		t.Fatalf("expected empty bridge version when absent, got %q", got)
	}
	fakeBridge := filepath.Join(pluginsDir, BridgeFileName)
	if err := os.WriteFile(fakeBridge, []byte("legacy-prototype"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := ReadInstalledBridgeVersion(pluginsDir); got != "0.1.0" {
		t.Fatalf("expected unversioned prototype bridge fallback 0.1.0, got %q", got)
	}
	_ = os.Remove(fakeBridge)

	macBridgeContents := filepath.Join(pluginsDir, MacBridgeBundleName, "Contents")
	if err := os.MkdirAll(macBridgeContents, 0o755); err != nil {
		t.Fatal(err)
	}
	macBridgePlist := `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
	<key>CFBundleIdentifier</key><string>com.henjicc.ps-bridge</string>
	<key>CFBundleShortVersionString</key><string>0.5.0</string>
</dict></plist>`
	if err := os.WriteFile(filepath.Join(macBridgeContents, "Info.plist"), []byte(macBridgePlist), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := ReadInstalledBridgeVersion(pluginsDir); got != "0.5.0" {
		t.Fatalf("expected macOS 0.x bridge version 0.5.0, got %q", got)
	}
}

func TestResolveMacPhotoshopAppBundle(t *testing.T) {
	root := t.TempDir()
	psOuter := filepath.Join(root, "Adobe Photoshop 2026")
	appBundle := filepath.Join(psOuter, "Adobe Photoshop 2026.app")
	macOSDir := filepath.Join(appBundle, "Contents", "MacOS")
	pluginsDir := filepath.Join(psOuter, "Plug-ins")
	uninstBundle := filepath.Join(psOuter, "Uninstall Adobe Photoshop 2026.app", "Contents", "MacOS")

	for _, d := range []string{macOSDir, pluginsDir, uninstBundle} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	plistXML := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>com.adobe.Photoshop</string>
	<key>CFBundleDisplayName</key>
	<string>Adobe Photoshop 2026</string>
	<key>CFBundleExecutable</key>
	<string>Adobe Photoshop 2026</string>
	<key>CFBundleShortVersionString</key>
	<string>27.1.0</string>
	<key>CFBundleVersion</key>
	<string>27.1.0.42</string>
</dict>
</plist>`
	if err := os.WriteFile(filepath.Join(appBundle, "Contents", "Info.plist"), []byte(plistXML), 0o644); err != nil {
		t.Fatal(err)
	}
	realExe := filepath.Join(macOSDir, "Adobe Photoshop 2026")
	if err := os.WriteFile(realExe, []byte("fake-mach-o"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uninstBundle, "Uninstall"), []byte("uninst"), 0o755); err != nil {
		t.Fatal(err)
	}

	for _, in := range []string{root, psOuter, appBundle, realExe} {
		exe, kind, err := ResolveCandidatePath(in)
		if err != nil {
			t.Fatalf("ResolveCandidatePath(%q) failed: %v", in, err)
		}
		if filepath.Clean(exe) != filepath.Clean(realExe) {
			t.Fatalf("input %q resolved to %q, want %q", in, exe, realExe)
		}
		inst, err := BuildInstance(exe, kind, map[string]bool{})
		if err != nil {
			t.Fatalf("BuildInstance(%q) failed: %v", exe, err)
		}
		if !inst.Compatible || inst.Major != 27 || inst.Minor != 1 || inst.Version != "27.1.0" {
			t.Fatalf("unexpected PS version metadata: %+v", inst)
		}
		if inst.Name != "Adobe Photoshop 2026" {
			t.Fatalf("Name = %q, want Adobe Photoshop 2026", inst.Name)
		}
		if filepath.Clean(inst.InstallDir) != filepath.Clean(psOuter) {
			t.Fatalf("InstallDir = %q, want %q", inst.InstallDir, psOuter)
		}
		if filepath.Clean(inst.PluginsDir) != filepath.Clean(pluginsDir) {
			t.Fatalf("PluginsDir = %q, want %q", inst.PluginsDir, pluginsDir)
		}
	}
}

func TestVersionCompatibilitySplitAndFolderBasenamePrecedence(t *testing.T) {
	// 1. Version threshold: < 22 unsupported; 22–26 compatible (Companion only); 27+ supports both UXP & Companion.
	for _, tc := range []struct {
		major      int
		wantCompat bool
		wantUXP    bool
	}{
		{0, false, false},
		{20, false, false},
		{21, false, false},
		{22, true, false},
		{26, true, false},
		{27, true, true},
		{28, true, true},
	} {
		if got := IsCompatibleMajor(tc.major); got != tc.wantCompat {
			t.Fatalf("IsCompatibleMajor(%d) = %v, want %v", tc.major, got, tc.wantCompat)
		}
		if got := SupportsUXPMajor(tc.major); got != tc.wantUXP {
			t.Fatalf("SupportsUXPMajor(%d) = %v, want %v", tc.major, got, tc.wantUXP)
		}
	}

	unknownInst := PSInstance{ID: "unknown", Major: 0, Compatible: false}
	oldInst := PSInstance{ID: "ps-2020", Name: "Adobe Photoshop 2020", Version: "21.2.0", Major: 21, Compatible: false}
	compInst := PSInstance{ID: "ps-2021", Name: "Adobe Photoshop 2021", Version: "22.5.9", Major: 22, Compatible: true, SupportsUXP: false}
	betaInst := PSInstance{ID: "ps-beta", Name: "Adobe Photoshop (Beta)", Version: "27.4.0", Major: 27, Compatible: true, SupportsUXP: true}
	nextInst := PSInstance{ID: "ps-2027", Name: "Adobe Photoshop 2027", Version: "28.0.0", Major: 28, Compatible: true, SupportsUXP: true}

	if !unknownInst.VersionUnknown() || oldInst.VersionUnknown() || betaInst.VersionUnknown() {
		t.Fatalf("unexpected VersionUnknown results: unknown=%v old=%v beta=%v",
			unknownInst.VersionUnknown(), oldInst.VersionUnknown(), betaInst.VersionUnknown())
	}
	if compInst.EffectiveEdition() != EditionCompanion || betaInst.EffectiveEdition() != EditionCompanion {
		t.Fatalf("unexpected default editions: 2021=%q beta=%q", compInst.EffectiveEdition(), betaInst.EffectiveEdition())
	}

	sup, unsup := SplitCompatible([]PSInstance{oldInst, compInst, betaInst, unknownInst, nextInst})
	if len(sup) != 3 || sup[0].ID != "ps-2021" || sup[1].ID != "ps-beta" || sup[2].ID != "ps-2027" {
		t.Fatalf("unexpected supported slice: %+v", sup)
	}
	if len(unsup) != 2 || unsup[0].ID != "ps-2020" || unsup[1].ID != "unknown" {
		t.Fatalf("unexpected unsupported slice: %+v", unsup)
	}

	// 2. Basename & PortableApps outer folder take precedence over older year in ancestor directory.
	tmp := t.TempDir()
	ancestor := filepath.Join(tmp, "Backup Adobe Photoshop 2024")

	// Direct folder whose parent mentions 2024 but basename is Photoshop 2026.
	dir2026 := filepath.Join(ancestor, "Adobe Photoshop 2026")
	if err := os.MkdirAll(dir2026, 0o755); err != nil {
		t.Fatal(err)
	}
	exe2026 := filepath.Join(dir2026, "Photoshop.exe")
	if err := os.WriteFile(exe2026, []byte("fake-ps"), 0o644); err != nil {
		t.Fatal(err)
	}
	inst2026, err := BuildInstance(exe2026, "绿色 / 自定义版", map[string]bool{})
	if err != nil {
		t.Fatalf("BuildInstance(2026) failed: %v", err)
	}
	if !inst2026.Compatible || inst2026.Major != 27 {
		t.Fatalf("expected basename 2026 (major 27) to beat ancestor 2024, got major=%d compat=%v", inst2026.Major, inst2026.Compatible)
	}

	// PortableApps nested layout where inner folder is generic "Photoshop" and outer folder is 2027.
	portableInner := filepath.Join(ancestor, "AdobePhotoshop2027Portable", "App", "Program Files", "Adobe", "Photoshop")
	if err := os.MkdirAll(portableInner, 0o755); err != nil {
		t.Fatal(err)
	}
	exePortable := filepath.Join(portableInner, "Photoshop.exe")
	if err := os.WriteFile(exePortable, []byte("fake-ps"), 0o644); err != nil {
		t.Fatal(err)
	}
	instPortable, err := BuildInstance(exePortable, "便携版 (PortableApps)", map[string]bool{})
	if err != nil {
		t.Fatalf("BuildInstance(portable 2027) failed: %v", err)
	}
	if !instPortable.Compatible || instPortable.Major != 28 {
		t.Fatalf("expected PortableApps outer 2027 (major 28) to beat ancestor 2024, got major=%d compat=%v", instPortable.Major, instPortable.Compatible)
	}

	// Stripped portable directory with no version anywhere -> VersionUnknown() == true & incompatible.
	unknownDir := filepath.Join(tmp, "GreenTool")
	if err := os.MkdirAll(unknownDir, 0o755); err != nil {
		t.Fatal(err)
	}
	exeUnknown := filepath.Join(unknownDir, "Photoshop.exe")
	if err := os.WriteFile(exeUnknown, []byte("fake-ps"), 0o644); err != nil {
		t.Fatal(err)
	}
	instUnknown, err := BuildInstance(exeUnknown, "绿色 / 自定义版", map[string]bool{})
	if err != nil {
		t.Fatalf("BuildInstance(unknown) failed: %v", err)
	}
	if !instUnknown.VersionUnknown() || instUnknown.Compatible {
		t.Fatalf("expected unknown version to be incompatible, got major=%d compat=%v", instUnknown.Major, instUnknown.Compatible)
	}
}
