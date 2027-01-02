package companionsync

import (
	"archive/zip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsonstore"
)

type memSecrets struct {
	mu   sync.Mutex
	vals map[string][]byte
}

func newMemSecrets() *memSecrets {
	return &memSecrets{vals: map[string][]byte{}}
}

func (m *memSecrets) Get(key string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.vals[key]
	if !ok {
		return nil, errors.New("not found")
	}
	return append([]byte(nil), v...), nil
}

func (m *memSecrets) Set(key string, value []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.vals[key] = append([]byte(nil), value...)
	return nil
}

func (m *memSecrets) Delete(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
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

func TestExtensionManifestNewFieldsTrustIgnoredAndHiddenModelID(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	st := NewStore(cfgDir, filepath.Join(tmp, "extensions"), newMemSecrets())

	pkg := makeSyntheticHJPS(t, tmp, "dyn.hjps", map[string]string{
		"manifest.json": `{
			"schemaVersion": 1,
			"id": "acme.ext",
			"name": "Acme",
			"version": "1.2.0",
			"author": "Acme Studio",
			"trust": "official",
			"contributes": {
				"provider": { "id": "acme", "name": "Acme", "dynamicModels": true },
				"models": [
					{ "id": "org/gen:v2", "name": "Gen V2", "kind": "image" },
					{ "id": "org/up:4x", "name": "Upscale 4x", "kind": "upscale" },
					{ "id": "org/out:1", "name": "Outpaint", "kind": "outpaint" },
					{ "id": "org/erase:1", "name": "Erase", "kind": "erase" }
				],
				"providerActions": [
					{ "id": "balance", "name": "查询余额" },
					{ "id": "status", "name": "检查状态" }
				]
			}
		}`,
		"connector.js": `export default {};`,
	})

	prev, err := st.InspectArchive(pkg)
	if err != nil {
		t.Fatalf("InspectArchive: %v", err)
	}
	m := prev.Manifest
	if m.Contributes.Provider == nil || !m.Contributes.Provider.DynamicModels {
		t.Fatalf("expected provider.dynamicModels=true, got %+v", m.Contributes.Provider)
	}
	if len(m.Contributes.Models) != 4 || m.Contributes.Models[1].Kind != "upscale" || m.Contributes.Models[2].Kind != "outpaint" || m.Contributes.Models[3].Kind != "erase" {
		t.Fatalf("unexpected models kinds: %+v", m.Contributes.Models)
	}
	if len(m.Contributes.ProviderActions) != 2 || m.Contributes.ProviderActions[0].ID != "balance" || m.Contributes.ProviderActions[1].ID != "status" {
		t.Fatalf("unexpected providerActions: %+v", m.Contributes.ProviderActions)
	}

	fullA := ExtensionModelFullID("acme.ext", "org/gen:v2")
	fullB := ExtensionModelFullID("acme.ext", "org/up:4x")
	if fullA != "ext:acme.ext:org/gen:v2" || fullB != "ext:acme.ext:org/up:4x" {
		t.Fatalf("unexpected full IDs: %q, %q", fullA, fullB)
	}
	if err := st.SetImageModelsEnabled([]string{fullA, fullB}, false); err != nil {
		t.Fatalf("SetImageModelsEnabled(false): %v", err)
	}
	hidden := st.HiddenImageModels()
	if !hidden[fullA] || !hidden[fullB] {
		t.Fatalf("expected both extension models hidden, got %+v", hidden)
	}

	// Verify exact JSON array written to prefs.json matches companion hidden_models contract.
	rawPrefs, err := os.ReadFile(filepath.Join(cfgDir, "prefs.json"))
	if err != nil {
		t.Fatal(err)
	}
	var prefs map[string]string
	if err := json.Unmarshal(rawPrefs, &prefs); err != nil {
		t.Fatal(err)
	}
	var persistedIDs []string
	if err := json.Unmarshal([]byte(prefs["hidden_models"]), &persistedIDs); err != nil {
		t.Fatal(err)
	}
	foundA, foundB := false, false
	for _, id := range persistedIDs {
		if id == fullA {
			foundA = true
		}
		if id == fullB {
			foundB = true
		}
	}
	if !foundA || !foundB {
		t.Fatalf("persisted hidden_models missing extension IDs: %+v", persistedIDs)
	}

	if err := st.SetImageModelEnabled(fullA, true); err != nil {
		t.Fatalf("SetImageModelEnabled(true): %v", err)
	}
	hidden = st.HiddenImageModels()
	if hidden[fullA] || !hidden[fullB] {
		t.Fatalf("expected only %s hidden after re-enabling %s", fullB, fullA)
	}
}

func TestExtensionSettingAdvancedFieldParsing(t *testing.T) {
	tmp := t.TempDir()
	st := NewStore(filepath.Join(tmp, "companion"), filepath.Join(tmp, "extensions"), newMemSecrets())

	pkg := makeSyntheticHJPS(t, tmp, "adv.hjps", map[string]string{
		"manifest.json": `{
			"schemaVersion": 1,
			"id": "adv-ext",
			"name": "Adv Ext",
			"version": "1.0.0",
			"settings": [
				{ "id": "apiKey", "label": "API Key", "type": "password", "secret": true },
				{ "id": "endpoint", "label": "Endpoint", "type": "url", "advanced": true },
				{ "id": "timeout", "label": "Timeout", "type": "text", "advanced": false }
			]
		}`,
		"connector.js": `export default {};`,
	})

	prev, err := st.InspectArchive(pkg)
	if err != nil {
		t.Fatalf("InspectArchive: %v", err)
	}
	if len(prev.Manifest.Settings) != 3 {
		t.Fatalf("expected 3 settings, got %d", len(prev.Manifest.Settings))
	}
	if prev.Manifest.Settings[0].Advanced {
		t.Fatal("expected omitted advanced field to default false")
	}
	if !prev.Manifest.Settings[1].Advanced {
		t.Fatal("expected advanced:true field to parse as true")
	}
	if prev.Manifest.Settings[2].Advanced {
		t.Fatal("expected advanced:false field to parse as false")
	}
}

func TestConcurrentManagerAndCompanionWritesDoNotClobber(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	sec := newMemSecrets()

	mgrStore := NewStore(cfgDir, filepath.Join(tmp, "extensions"), sec)
	svc, err := companion.NewHostService(companion.Options{
		ConfigDir:          cfgDir,
		DataDir:            filepath.Join(tmp, "data"),
		TempDir:            filepath.Join(tmp, "tmp"),
		SharedInstallerDir: filepath.Join(tmp, "shared"),
		Secrets:            sec,
		EmitStatus:         func(companion.BridgeStatus) {},
		EmitPsEvent:        func(companion.PsEventPayload) {},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer svc.Cleanup()

	var wg sync.WaitGroup
	errs := make(chan error, 64)

	wg.Add(2)
	go func() {
		defer wg.Done()
		if err := mgrStore.SetProviderEnabled("fal", true); err != nil {
			errs <- err
		}
		if err := mgrStore.SetImageModelEnabled("ext:demo:m1", false); err != nil {
			errs <- err
		}
		if err := mgrStore.SaveAPIKey("fal", "sk-fal-mgr"); err != nil {
			errs <- err
		}
	}()
	go func() {
		defer wg.Done()
		if err := svc.PrefSet("ui_language", "en"); err != nil {
			errs <- err
		}
		if err := svc.PrefSet("default_model", "nano-banana-pro"); err != nil {
			errs <- err
		}
		if err := svc.SecretSet("api_key_kie", base64.StdEncoding.EncodeToString([]byte("sk-kie-comp"))); err != nil {
			errs <- err
		}
	}()
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent write error: %v", e)
	}

	prefs, err := jsonstore.ReadMap(filepath.Join(cfgDir, "prefs.json"))
	if err != nil {
		t.Fatalf("ReadMap prefs.json: %v", err)
	}
	if prefs["provider_enabled_fal"] != "true" || prefs["ui_language"] != "en" || prefs["default_model"] != "nano-banana-pro" {
		t.Fatalf("prefs lost concurrent writes: %+v", prefs)
	}
	if !mgrStore.HiddenImageModels()["ext:demo:m1"] {
		t.Fatalf("expected manager hidden_models entry preserved, got %+v", prefs["hidden_models"])
	}

	keys, err := jsonstore.ReadStringSet(filepath.Join(cfgDir, "secret-keys.json"))
	if err != nil {
		t.Fatalf("ReadStringSet secret-keys.json: %v", err)
	}
	if !keys["api_key_fal"] || !keys["api_key_kie"] {
		t.Fatalf("secret-keys.json lost concurrent writes: %+v", keys)
	}
}

func TestCorruptedPrefsAndSecretKeysNotOverwrittenByStore(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	prefsPath := filepath.Join(cfgDir, "prefs.json")
	secretKeysPath := filepath.Join(cfgDir, "secret-keys.json")
	corruptPrefs := `{"provider_enabled_fal": "true", broken`
	corruptSecrets := `["api_key_fal", broken`
	if err := os.WriteFile(prefsPath, []byte(corruptPrefs), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secretKeysPath, []byte(corruptSecrets), 0o600); err != nil {
		t.Fatal(err)
	}

	st := NewStore(cfgDir, filepath.Join(tmp, "extensions"), newMemSecrets())
	if err := st.SetProviderEnabled("kie", true); !errors.Is(err, jsonstore.ErrCorrupted) {
		t.Fatalf("expected ErrCorrupted on SetProviderEnabled, got %v", err)
	}
	if err := st.SetImageModelEnabled("m1", false); !errors.Is(err, jsonstore.ErrCorrupted) {
		t.Fatalf("expected ErrCorrupted on SetImageModelEnabled, got %v", err)
	}
	if err := st.SaveExtensionConfig("demo", map[string]string{"a": "1"}); !errors.Is(err, jsonstore.ErrCorrupted) {
		t.Fatalf("expected ErrCorrupted on SaveExtensionConfig, got %v", err)
	}
	if err := st.SaveAPIKey("kie", "sk-123"); !errors.Is(err, jsonstore.ErrCorrupted) {
		t.Fatalf("expected ErrCorrupted on SaveAPIKey, got %v", err)
	}

	gotPrefs, _ := os.ReadFile(prefsPath)
	if string(gotPrefs) != corruptPrefs {
		t.Fatalf("corrupted prefs.json was overwritten: %q", string(gotPrefs))
	}
	gotSecrets, _ := os.ReadFile(secretKeysPath)
	if string(gotSecrets) != corruptSecrets {
		t.Fatalf("corrupted secret-keys.json was overwritten: %q", string(gotSecrets))
	}
}

func TestSaveAPIKeyNotifiesCompanionPrefPollWithoutLeakingSecret(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	extDir := filepath.Join(tmp, "extensions")
	sec := newMemSecrets()

	mgrStore := NewStore(cfgDir, extDir, sec)
	if err := mgrStore.SetProviderEnabled("fal", true); err != nil {
		t.Fatal(err)
	}
	if err := mgrStore.SetProviderEnabled("kie", true); err != nil {
		t.Fatal(err)
	}
	if err := mgrStore.SaveAPIKey("fal", "sk-fal-v1-secret"); err != nil {
		t.Fatal(err)
	}
	if err := mgrStore.SaveAPIKey("kie", "sk-kie-v1-secret"); err != nil {
		t.Fatal(err)
	}

	svc, err := companion.NewHostService(companion.Options{
		ConfigDir:          cfgDir,
		DataDir:            filepath.Join(tmp, "data"),
		TempDir:            filepath.Join(tmp, "tmp"),
		SharedInstallerDir: filepath.Join(tmp, "shared"),
		Secrets:            sec,
		EmitStatus:         func(companion.BridgeStatus) {},
		EmitPsEvent:        func(companion.PsEventPayload) {},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer svc.Cleanup()

	_ = svc.Init()
	if diff := svc.PrefPollChanges(); diff.Changed {
		t.Fatalf("expected clean initial poll, got %+v", diff)
	}

	// Manager updates ONLY the API key of an already-enabled provider (prefs.json untouched).
	secretValue := "sk-fal-v2-ultra-secret-value"
	if err := mgrStore.SaveAPIKey("fal", secretValue); err != nil {
		t.Fatalf("SaveAPIKey: %v", err)
	}
	revsPath := filepath.Join(cfgDir, "secret-revs.json")
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(revsPath, future, future)

	diff := svc.PrefPollChanges()
	if !diff.Changed {
		t.Fatal("expected PrefPollChanges to detect API key update")
	}
	if len(diff.Set) != 0 || len(diff.Removed) != 0 {
		t.Fatalf("expected no pref diff when only API key changed, got %+v", diff)
	}
	hasFal := false
	for _, k := range diff.InvalidatedSecrets {
		if k == "api_key_fal" {
			hasFal = true
		}
		if strings.Contains(k, "kie") {
			t.Fatalf("unrelated provider kie should not be invalidated: %+v", diff.InvalidatedSecrets)
		}
	}
	if !hasFal {
		t.Fatalf("expected api_key_fal in InvalidatedSecrets, got %+v", diff.InvalidatedSecrets)
	}

	wireJSON, _ := json.Marshal(diff)
	if strings.Contains(string(wireJSON), secretValue) {
		t.Fatalf("secret value leaked into PrefPollChanges payload: %s", string(wireJSON))
	}
	revsRaw, _ := os.ReadFile(revsPath)
	if strings.Contains(string(revsRaw), secretValue) {
		t.Fatalf("secret value leaked into secret-revs.json: %s", string(revsRaw))
	}

	// Subsequent poll stabilizes.
	if diff2 := svc.PrefPollChanges(); diff2.Changed {
		t.Fatalf("expected second poll to stabilize, got %+v", diff2)
	}
}

func TestExtensionModelDefaultHiddenVisibilityState(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	st := NewStore(cfgDir, filepath.Join(tmp, "extensions"), newMemSecrets())

	// Non-bool defaultHidden in manifest must be ignored without error.
	pkg := makeSyntheticHJPS(t, tmp, "dh.hjps", map[string]string{
		"manifest.json": `{
			"schemaVersion": 1,
			"id": "dh-ext",
			"name": "DH Ext",
			"version": "1.0.0",
			"contributes": {
				"provider": { "id": "dh", "name": "DH" },
				"models": [
					{ "id": "new", "name": "New" },
					{ "id": "old", "name": "Old", "defaultHidden": true },
					{ "id": "bad", "name": "Bad", "defaultHidden": "true" }
				]
			}
		}`,
		"connector.js": `export default {};`,
	})
	prev, err := st.InspectArchive(pkg)
	if err != nil {
		t.Fatalf("InspectArchive: %v", err)
	}
	if prev.Manifest.Contributes.Models[0].DefaultHidden ||
		!prev.Manifest.Contributes.Models[1].DefaultHidden ||
		prev.Manifest.Contributes.Models[2].DefaultHidden {
		t.Fatalf("unexpected manifest defaultHidden flags: %+v", prev.Manifest.Contributes.Models)
	}

	idNew := ExtensionModelFullID("dh-ext", "new")
	idOld := ExtensionModelFullID("dh-ext", "old")

	// Initial state: new is visible, old (defaultHidden) is hidden.
	if IsExtensionModelHidden(idNew, false, st.HiddenImageModels(), st.ShownExtensionModels()) {
		t.Fatal("expected primary extension model visible initially")
	}
	if !IsExtensionModelHidden(idOld, true, st.HiddenImageModels(), st.ShownExtensionModels()) {
		t.Fatal("expected defaultHidden extension model hidden initially")
	}

	// Simulate legacy hidden_models entry on idOld before enabling: enable must remove from hidden and add to shown in one write.
	if err := st.SetImageModelEnabled(idOld, false); err != nil {
		t.Fatal(err)
	}
	if err := st.SetExtensionModelEnabled(idOld, true, true); err != nil {
		t.Fatalf("SetExtensionModelEnabled(old, true): %v", err)
	}
	if st.HiddenImageModels()[idOld] || !st.ShownExtensionModels()[idOld] {
		t.Fatalf("expected old removed from hidden and added to shown; hidden=%v shown=%v", st.HiddenImageModels()[idOld], st.ShownExtensionModels()[idOld])
	}
	if IsExtensionModelHidden(idOld, true, st.HiddenImageModels(), st.ShownExtensionModels()) {
		t.Fatal("expected enabled defaultHidden model to be visible")
	}

	// Disabling defaultHidden model removes it from shown without polluting hidden_models.
	if err := st.SetExtensionModelEnabled(idOld, true, false); err != nil {
		t.Fatalf("SetExtensionModelEnabled(old, false): %v", err)
	}
	if st.HiddenImageModels()[idOld] || st.ShownExtensionModels()[idOld] {
		t.Fatalf("expected old absent from both hidden and shown; hidden=%v shown=%v", st.HiddenImageModels()[idOld], st.ShownExtensionModels()[idOld])
	}
	if !IsExtensionModelHidden(idOld, true, st.HiddenImageModels(), st.ShownExtensionModels()) {
		t.Fatal("expected disabled defaultHidden model to be hidden")
	}

	// Batch disable/enable mixes primary and defaultHidden models atomically.
	targets := []ExtensionModelVisibilityTarget{
		{FullID: idNew, DefaultHidden: false},
		{FullID: idOld, DefaultHidden: true},
	}
	if err := st.SetExtensionModelsEnabled(targets, false); err != nil {
		t.Fatal(err)
	}
	if !st.HiddenImageModels()[idNew] || st.HiddenImageModels()[idOld] || st.ShownExtensionModels()[idOld] {
		t.Fatalf("unexpected batch-off state: hidden=%+v shown=%+v", st.HiddenImageModels(), st.ShownExtensionModels())
	}
	if err := st.SetExtensionModelsEnabled(targets, true); err != nil {
		t.Fatal(err)
	}
	if st.HiddenImageModels()[idNew] || st.HiddenImageModels()[idOld] || !st.ShownExtensionModels()[idOld] || st.ShownExtensionModels()[idNew] {
		t.Fatalf("unexpected batch-on state: hidden=%+v shown=%+v", st.HiddenImageModels(), st.ShownExtensionModels())
	}
}

func TestRunningHubSiteAndDualKeysSyncWithCompanion(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	extDir := filepath.Join(tmp, "extensions")
	sec := newMemSecrets()

	mgrStore := NewStore(cfgDir, extDir, sec)
	if got := mgrStore.GetRunningHubSite(); got != RunningHubSiteCN {
		t.Fatalf("default site = %q, want %q", got, RunningHubSiteCN)
	}

	svc, err := companion.NewHostService(companion.Options{
		ConfigDir:          cfgDir,
		DataDir:            filepath.Join(tmp, "data"),
		TempDir:            filepath.Join(tmp, "tmp"),
		SharedInstallerDir: filepath.Join(tmp, "shared"),
		Secrets:            sec,
		EmitStatus:         func(companion.BridgeStatus) {},
		EmitPsEvent:        func(companion.PsEventPayload) {},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer svc.Cleanup()

	if err := svc.PrefSet("ui_language", "zh"); err != nil {
		t.Fatal(err)
	}
	_ = svc.Init()
	_ = svc.PrefPollChanges()

	// Save CN key and Intl key separately; switch site to intl.
	if err := mgrStore.SaveRunningHubAPIKey(RunningHubSiteCN, "sk-rh-cn-secret"); err != nil {
		t.Fatalf("SaveRunningHubAPIKey(cn): %v", err)
	}
	if err := mgrStore.SaveRunningHubAPIKey(RunningHubSiteIntl, "sk-rh-intl-secret"); err != nil {
		t.Fatalf("SaveRunningHubAPIKey(intl): %v", err)
	}
	if err := mgrStore.SetRunningHubSite(RunningHubSiteIntl); err != nil {
		t.Fatalf("SetRunningHubSite(intl): %v", err)
	}

	if got := mgrStore.GetRunningHubAPIKey(RunningHubSiteCN); got != "sk-rh-cn-secret" {
		t.Fatalf("CN key = %q, want sk-rh-cn-secret", got)
	}
	if got := mgrStore.GetRunningHubAPIKey(RunningHubSiteIntl); got != "sk-rh-intl-secret" {
		t.Fatalf("Intl key = %q, want sk-rh-intl-secret", got)
	}
	if got := string(sec.vals["api_key_runninghub"]); got != "sk-rh-cn-secret" {
		t.Fatalf("secret api_key_runninghub = %q", got)
	}
	if got := string(sec.vals["api_key_runninghub-intl"]); got != "sk-rh-intl-secret" {
		t.Fatalf("secret api_key_runninghub-intl = %q", got)
	}

	// Clearing intl key leaves CN key intact and marks active site HasKey=false.
	if err := mgrStore.SaveRunningHubAPIKey(RunningHubSiteIntl, ""); err != nil {
		t.Fatal(err)
	}
	if snaps := mgrStore.LoadProviderSnapshots(); snaps[RunningHubProviderID].HasKey {
		t.Fatal("expected active intl site HasKey=false when intl key cleared")
	}
	if err := mgrStore.SetRunningHubSite(RunningHubSiteCN); err != nil {
		t.Fatal(err)
	}
	if snaps := mgrStore.LoadProviderSnapshots(); !snaps[RunningHubProviderID].HasKey {
		t.Fatal("expected active cn site HasKey=true while cn key intact")
	}

	// Companion PrefPollChanges detects runninghub_site and both secret invalidations without clobbering ui_language.
	prefsPath := filepath.Join(cfgDir, "prefs.json")
	revsPath := filepath.Join(cfgDir, "secret-revs.json")
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(prefsPath, future, future)
	_ = os.Chtimes(revsPath, future, future)

	diff := svc.PrefPollChanges()
	if !diff.Changed {
		t.Fatal("expected PrefPollChanges to detect RunningHub changes")
	}
	if diff.Set[RunningHubSitePrefKey] != RunningHubSiteCN {
		t.Fatalf("expected runninghub_site=%q in diff, got %+v", RunningHubSiteCN, diff.Set)
	}
	seenCN, seenIntl := false, false
	for _, k := range diff.InvalidatedSecrets {
		if k == "api_key_runninghub" {
			seenCN = true
		}
		if k == "api_key_runninghub-intl" {
			seenIntl = true
		}
	}
	if !seenCN || !seenIntl {
		t.Fatalf("expected both RunningHub secret keys invalidated, got %+v", diff.InvalidatedSecrets)
	}

	diskPrefs, err := jsonstore.ReadMap(prefsPath)
	if err != nil {
		t.Fatal(err)
	}
	if diskPrefs["ui_language"] != "zh" {
		t.Fatalf("unrelated pref clobbered: %+v", diskPrefs)
	}
}
