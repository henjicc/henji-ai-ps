//go:build embed_payload

package devsource

import "testing"

func TestProdBuildIgnoresDevOverrides(t *testing.T) {
	t.Setenv(EnvDevPluginDir, t.TempDir())
	t.Setenv(EnvDevNodeDir, t.TempDir())
	cfg := Load()
	if cfg.Enabled || cfg.PluginDistDir != "" || cfg.ComfyNodeDir != "" {
		t.Fatalf("expected empty Config in embed_payload build, got %+v", cfg)
	}
}
