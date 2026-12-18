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
}
