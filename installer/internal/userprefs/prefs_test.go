package userprefs

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPrefsRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	root := filepath.Join(tmp, "ComfyUI")
	psDir := filepath.Join(tmp, "Portable", "Adobe Photoshop 2026")
	p := Load()
	p.ComfyRoot = root
	p.SetEndpointFor(root, "http://127.0.0.1:8199")
	p.SetLauncherFor(root, filepath.Join(root, "start.bat"))
	if !p.AddCustomPSDir(psDir) {
		t.Fatalf("expected AddCustomPSDir to return true on first add")
	}

	if err := Save(p); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	got := Load()
	if got.ComfyRoot != root {
		t.Fatalf("ComfyRoot = %q, want %q", got.ComfyRoot, root)
	}
	if got.EndpointFor(root) != "http://127.0.0.1:8199" {
		t.Fatalf("EndpointFor = %q", got.EndpointFor(root))
	}
	if got.LauncherFor(root) != filepath.Join(root, "start.bat") {
		t.Fatalf("LauncherFor = %q", got.LauncherFor(root))
	}
	if len(got.CustomPSDirs) != 1 || got.CustomPSDirs[0] != psDir {
		t.Fatalf("CustomPSDirs = %v, want [%q]", got.CustomPSDirs, psDir)
	}
}

func TestCustomPSDirsDedupeAndIdempotentAddRemove(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	dirA := filepath.Join(tmp, "Portable", "Adobe Photoshop 2026")
	dirB := filepath.Join(tmp, "Portable", "Adobe Photoshop 2025")

	p := Load()
	if p.AddCustomPSDir("   ") {
		t.Fatal("blank path should not be added")
	}
	if !p.AddCustomPSDir(dirA + string(filepath.Separator)) {
		t.Fatal("first add of dirA should return true")
	}
	// Case-insensitive, trailing separator, and redundant segment variants must deduplicate.
	if p.AddCustomPSDir(strings.ToUpper(dirA)) {
		t.Fatal("case-variant duplicate of dirA should return false")
	}
	if p.AddCustomPSDir(filepath.Join(dirA, ".", "..", filepath.Base(dirA))) {
		t.Fatal("unclean duplicate of dirA should return false")
	}
	if !p.AddCustomPSDir(dirB) {
		t.Fatal("first add of dirB should return true")
	}
	if len(p.CustomPSDirs) != 2 {
		t.Fatalf("expected 2 unique CustomPSDirs, got %v", p.CustomPSDirs)
	}

	if err := Save(p); err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	reloaded := Load()
	if len(reloaded.CustomPSDirs) != 2 || reloaded.CustomPSDirs[0] != dirA || reloaded.CustomPSDirs[1] != dirB {
		t.Fatalf("reloaded CustomPSDirs = %v, want [%q %q]", reloaded.CustomPSDirs, dirA, dirB)
	}

	// Idempotent removal with different casing and trailing slash.
	if !reloaded.RemoveCustomPSDir(strings.ToLower(dirA) + string(filepath.Separator)) {
		t.Fatal("expected RemoveCustomPSDir(dirA) to return true")
	}
	if reloaded.RemoveCustomPSDir(dirA) {
		t.Fatal("second RemoveCustomPSDir(dirA) should return false")
	}
	if len(reloaded.CustomPSDirs) != 1 || reloaded.CustomPSDirs[0] != dirB {
		t.Fatalf("remaining CustomPSDirs = %v, want [%q]", reloaded.CustomPSDirs, dirB)
	}

	if !reloaded.RemoveCustomPSDir(dirB) {
		t.Fatal("expected RemoveCustomPSDir(dirB) to return true")
	}
	if err := Save(reloaded); err != nil {
		t.Fatalf("Save after clearing failed: %v", err)
	}
	fp, err := prefsPath()
	if err != nil {
		t.Fatalf("prefsPath failed: %v", err)
	}
	raw, err := os.ReadFile(fp)
	if err != nil {
		t.Fatalf("ReadFile prefs failed: %v", err)
	}
	if strings.Contains(string(raw), "customPsDirs") {
		t.Fatalf("expected empty customPsDirs to be omitted from JSON, got: %s", string(raw))
	}
}
