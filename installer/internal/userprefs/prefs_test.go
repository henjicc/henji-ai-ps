package userprefs

import (
	"path/filepath"
	"testing"
)

func TestPrefsRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("APPDATA", tmp)
	t.Setenv("XDG_CONFIG_HOME", tmp)

	root := filepath.Join(tmp, "ComfyUI")
	p := Load()
	p.ComfyRoot = root
	p.SetEndpointFor(root, "http://127.0.0.1:8199")
	p.SetLauncherFor(root, filepath.Join(root, "start.bat"))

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
}
