package psdeploy

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

func buildTestPluginZip(t *testing.T, prefix, version string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	files := map[string]string{
		prefix + "manifest.json": `{"id":"com.henjicc.henji-ai-ps","version":"` + version + `"}`,
		prefix + "index.html":    `<html><body>henji</body></html>`,
	}
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestInstallUpgradeUninstallAndCleanCcx(t *testing.T) {
	tmp := t.TempDir()
	pluginsDir := filepath.Join(tmp, "Plug-ins")

	// Install v1.0.0 from wrapped zip (e.g. dist/manifest.json inside zip)
	zipV1 := buildTestPluginZip(t, "henji-ai-ps/", "1.0.0")
	if err := InstallFromPayload(pluginsDir, PayloadSource{ZipBytes: zipV1}); err != nil {
		t.Fatalf("install v1 failed: %v", err)
	}
	if got := psdetect.ReadInstalledPluginVersion(pluginsDir); got != "1.0.0" {
		t.Fatalf("got version %q, want 1.0.0", got)
	}

	// Upgrade to v1.0.1 cleans stale files cleanly
	staleFile := filepath.Join(pluginsDir, psdetect.PluginFolderName, "stale.js")
	_ = os.WriteFile(staleFile, []byte("old"), 0o644)

	zipV2 := buildTestPluginZip(t, "", "1.0.1")
	if err := InstallFromPayload(pluginsDir, PayloadSource{ZipBytes: zipV2}); err != nil {
		t.Fatalf("upgrade v2 failed: %v", err)
	}
	if got := psdetect.ReadInstalledPluginVersion(pluginsDir); got != "1.0.1" {
		t.Fatalf("got version %q, want 1.0.1", got)
	}
	if _, err := os.Stat(staleFile); !os.IsNotExist(err) {
		t.Fatalf("expected stale file to be removed on clean upgrade")
	}

	// Uninstall removes plugin dir cleanly
	if err := Uninstall(pluginsDir); err != nil {
		t.Fatalf("uninstall failed: %v", err)
	}
	if got := psdetect.ReadInstalledPluginVersion(pluginsDir); got != "" {
		t.Fatalf("expected empty version after uninstall, got %q", got)
	}

	// Clean CCX conflict preserves other plugins
	psJSON := filepath.Join(tmp, "PS.json")
	raw := `{"plugins":[{"pluginId":"com.henjicc.henji-ai-ps","status":"enabled"},{"pluginId":"com.other.plugin","status":"enabled"}]}`
	if err := os.WriteFile(psJSON, []byte(raw), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := CleanCcxConflict(psJSON); err != nil {
		t.Fatalf("CleanCcxConflict failed: %v", err)
	}
	if psdetect.HasCcxConflictInFile(psJSON) {
		t.Fatal("expected conflict removed")
	}
	after, _ := os.ReadFile(psJSON)
	if !bytes.Contains(after, []byte("com.other.plugin")) {
		t.Fatal("expected unrelated plugin preserved")
	}
}
