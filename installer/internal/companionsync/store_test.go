package companionsync

import (
	"archive/zip"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type memSecrets struct {
	vals map[string][]byte
}

func newMemSecrets() *memSecrets {
	return &memSecrets{vals: map[string][]byte{}}
}

func (m *memSecrets) Get(key string) ([]byte, error) {
	v, ok := m.vals[key]
	if !ok {
		return nil, errors.New("not found")
	}
	return append([]byte(nil), v...), nil
}

func (m *memSecrets) Set(key string, value []byte) error {
	m.vals[key] = append([]byte(nil), value...)
	return nil
}

func (m *memSecrets) Delete(key string) error {
	delete(m.vals, key)
	return nil
}

func TestStoreSyncsPrefsAndSecretsWithoutClobberingCompanionKeys(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	extDir := filepath.Join(tmp, "extensions")
	sec := newMemSecrets()
	sec.vals["llm_api_key_kie"] = []byte("legacy-kie-llm-key")

	// Seed an existing companion prefs.json with unrelated keys.
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	seed := map[string]string{
		"ui_language":        "zh",
		"default_model":      "kie-gpt-image-2-6",
		"show_price_estimate": "true",
	}
	rawSeed, _ := json.Marshal(seed)
	if err := os.WriteFile(filepath.Join(cfgDir, "prefs.json"), rawSeed, 0o600); err != nil {
		t.Fatal(err)
	}

	st := NewStore(cfgDir, extDir, sec)

	// Legacy LLM key should be visible before migration.
	if got := st.GetAPIKey("kie"); got != "legacy-kie-llm-key" {
		t.Fatalf("GetAPIKey(kie) = %q, want legacy-kie-llm-key", got)
	}

	// Saving unified API key migrates to api_key_kie, deletes legacy llm_api_key_kie, and updates secret-keys.json.
	if err := st.SaveAPIKey("kie", "  sk-kie-live-123  "); err != nil {
		t.Fatalf("SaveAPIKey: %v", err)
	}
	if got := st.GetAPIKey("kie"); got != "sk-kie-live-123" {
		t.Fatalf("GetAPIKey(kie) = %q, want sk-kie-live-123", got)
	}
	if _, exists := sec.vals["llm_api_key_kie"]; exists {
		t.Fatal("expected legacy llm_api_key_kie to be cleared")
	}

	// Toggle provider, image model, and LLM model.
	if err := st.SetProviderEnabled("modelscope", true); err != nil {
		t.Fatal(err)
	}
	if !st.IsProviderEnabled("modelscope") {
		t.Fatal("expected modelscope enabled")
	}
	if err := st.SetImageModelEnabled("kie-gpt-image-2-6", false); err != nil {
		t.Fatal(err)
	}
	if !st.HiddenImageModels()["kie-gpt-image-2-6"] {
		t.Fatal("expected kie-gpt-image-2-6 hidden")
	}
	if err := st.SetLLMModelEnabled("kie", "deepseek-v4-1-flash", false); err != nil {
		t.Fatal(err)
	}
	if !st.DisabledLLMModels()["kie::deepseek-v4-1-flash"] {
		t.Fatal("expected kie::deepseek-v4-1-flash disabled")
	}

	// Verify unrelated companion keys are untouched on disk.
	rawPrefs, err := os.ReadFile(filepath.Join(cfgDir, "prefs.json"))
	if err != nil {
		t.Fatal(err)
	}
	var persisted map[string]string
	if err := json.Unmarshal(rawPrefs, &persisted); err != nil {
		t.Fatal(err)
	}
	if persisted["ui_language"] != "zh" || persisted["default_model"] != "kie-gpt-image-2-6" {
		t.Fatalf("unrelated companion prefs clobbered: %+v", persisted)
	}
}

func makeSyntheticHJPS(t *testing.T, dir, filename string, files map[string]string) string {
	t.Helper()
	p := filepath.Join(dir, filename)
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestExtensionInspectInstallToggleUninstallAndZipSlip(t *testing.T) {
	tmp := t.TempDir()
	st := NewStore(filepath.Join(tmp, "companion"), filepath.Join(tmp, "extensions"), newMemSecrets())

	// 1. Zip Slip archive must be rejected.
	badZip := makeSyntheticHJPS(t, tmp, "evil.hjps", map[string]string{
		"manifest.json": `{"id":"evil-ext","name":"Evil","version":"1.0.0"}`,
		"connector.js":  `export default {};`,
		"../escape.txt": `boom`,
	})
	if _, err := st.InspectArchive(badZip); err == nil {
		t.Fatal("expected Zip Slip archive to be rejected")
	}

	// 2. Valid .hjps archive installs cleanly, toggles, upgrades, and uninstalls.
	goodZip := makeSyntheticHJPS(t, tmp, "demo.hjps", map[string]string{
		"manifest.json": `{
			"schemaVersion": 1,
			"id": "tapnow-mcp",
			"name": "TapNow MCP",
			"version": "1.0.0",
			"author": "Community",
			"description": "Connect TapNow via MCP",
			"permissions": { "mcp": true, "network": ["api.tapnow.plus"] },
			"contributes": {
				"provider": { "id": "tapnow", "name": "TapNow" },
				"models": [{ "id": "tapnow-image", "name": "TapNow Image" }]
			}
		}`,
		"connector.js": `export default { generate() {} };`,
	})
	preview, err := st.InspectArchive(goodZip)
	if err != nil {
		t.Fatalf("InspectArchive: %v", err)
	}
	if preview.Manifest.ID != "tapnow-mcp" || preview.IsUpgrade {
		t.Fatalf("unexpected preview: %+v", preview)
	}

	inst, err := st.InstallArchive(goodZip)
	if err != nil {
		t.Fatalf("InstallArchive: %v", err)
	}
	if !inst.Enabled || inst.Manifest.ID != "tapnow-mcp" {
		t.Fatalf("unexpected installed extension: %+v", inst)
	}
	if _, err := os.Stat(filepath.Join(inst.InstallDir, "connector.js")); err != nil {
		t.Fatalf("expected connector.js unpacked: %v", err)
	}

	if err := st.SetExtensionEnabled("tapnow-mcp", false); err != nil {
		t.Fatal(err)
	}
	if exts := st.ListExtensions(); len(exts) != 1 || exts[0].Enabled {
		t.Fatalf("expected disabled extension, got %+v", exts)
	}

	if err := st.UninstallExtension("tapnow-mcp"); err != nil {
		t.Fatal(err)
	}
	if exts := st.ListExtensions(); len(exts) != 0 {
		t.Fatalf("expected empty extension list after uninstall, got %+v", exts)
	}
}
