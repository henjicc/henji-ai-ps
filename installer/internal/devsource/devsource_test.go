//go:build !embed_payload && !embed_companion && !embed_bridge

package devsource

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadFromEnvConfigFileAndOverrides(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "installer-dev.json")
	content := `{
		"enabled": true,
		"pluginDistDir": "./dist",
		"comfyNodeDir": "./node-repo"
	}`
	if err := os.WriteFile(cfgPath, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv(EnvDevConfig, cfgPath)
	t.Setenv(EnvDevManifestPath, filepath.Join(tmp, "manifest.json"))

	cfg := Load()
	if !cfg.Enabled {
		t.Fatalf("expected Enabled=true")
	}
	if cfg.PluginDistDir != filepath.Join(tmp, "dist") {
		t.Fatalf("unexpected PluginDistDir: %s", cfg.PluginDistDir)
	}
	if cfg.ComfyNodeDir != filepath.Join(tmp, "node-repo") {
		t.Fatalf("unexpected ComfyNodeDir: %s", cfg.ComfyNodeDir)
	}
	if cfg.ManifestPath != filepath.Join(tmp, "manifest.json") {
		t.Fatalf("unexpected ManifestPath: %s", cfg.ManifestPath)
	}
}

func TestLoadRespectsExplicitDisabledFlag(t *testing.T) {
	tmp := t.TempDir()
	cfgPath := filepath.Join(tmp, "installer-dev.json")
	content := `{
		"enabled": false,
		"pluginDistDir": "./dist",
		"comfyNodeDir": "./node-repo"
	}`
	if err := os.WriteFile(cfgPath, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv(EnvDevConfig, cfgPath)
	cfg := Load()
	if cfg.Enabled {
		t.Fatalf("expected Enabled=false when config explicitly sets enabled=false")
	}
}
