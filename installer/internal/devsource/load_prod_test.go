//go:build embed_payload || embed_companion || embed_bridge

package devsource

import "testing"

func TestProdBuildIgnoresDevOverrides(t *testing.T) {
	t.Setenv(EnvDevPluginDir, t.TempDir())
	t.Setenv(EnvDevNodeDir, t.TempDir())
	cfg := Load()
	if cfg.Enabled || cfg.PluginDistDir != "" || cfg.ComfyNodeDir != "" {
		t.Fatalf("expected empty Config in production release build, got %+v", cfg)
	}
}
