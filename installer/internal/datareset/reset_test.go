package datareset

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

type testResetSecrets struct {
	vals map[string][]byte
}

func (m *testResetSecrets) Get(key string) ([]byte, error) {
	v, ok := m.vals[key]
	if !ok {
		return nil, os.ErrNotExist
	}
	return append([]byte(nil), v...), nil
}

func (m *testResetSecrets) Set(key string, val []byte) error {
	m.vals[key] = append([]byte(nil), val...)
	return nil
}

func (m *testResetSecrets) Delete(key string) error {
	delete(m.vals, key)
	return nil
}

func mustWriteFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("MkdirAll(%s): %v", path, err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatalf("WriteFile(%s): %v", path, err)
	}
}

func pathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func makeTestEnv(t *testing.T, fixedNow *int64) (execEnv, string) {
	t.Helper()
	root := t.TempDir()
	env := execEnv{
		prefsDir:           filepath.Join(root, appinstall.PrefsDirName),
		updateCacheDir:     filepath.Join(root, appinstall.UpdateCacheDirName),
		uxpStorageDir:      filepath.Join(root, "Adobe", "UXP", uxpStorageDirName),
		companionConfigDir: filepath.Join(root, "HenjiAI", "companion"),
		companionDataDir:   filepath.Join(root, "HenjiAI", "companion", "data"),
		selfExe:            filepath.Join(root, appinstall.InstallDirName, appinstall.ExeName),
		systemDirs:         appinstall.DefaultSystemDirs(),
		nowMs: func() int64 {
			if fixedNow != nil {
				return *fixedNow
			}
			return 1766245959000
		},
	}
	return env, root
}

func TestExecuteCombinedManagerAndPluginReset(t *testing.T) {
	now := int64(1766245959000)
	env, root := makeTestEnv(t, &now)

	prefsFile := filepath.Join(env.prefsDir, "prefs.json")
	syncFile := filepath.Join(env.prefsDir, "comfyui-sync.json")
	cachedExe := filepath.Join(env.updateCacheDir, "HenjiAI-PS_0.2.0.exe")
	cachedPart := filepath.Join(env.updateCacheDir, "partial.exe.part")
	nestedCache := filepath.Join(env.updateCacheDir, "tmp", "chunk.bin")
	outsideKeep := filepath.Join(root, "KeepDocs", "doc.psd")

	for _, f := range []string{prefsFile, syncFile, cachedExe, cachedPart, nestedCache, outsideKeep, env.selfExe} {
		mustWriteFile(t, f, []byte("payload"))
	}

	res, err := executeWithEnv(Options{
		ResetManager:        true,
		ResetPluginSettings: true,
		ResetPluginAPIKeys:  false,
		PhotoshopRunning:    true,
	}, env)
	if err != nil {
		t.Fatalf("executeWithEnv failed: %v", err)
	}
	if !res.ManagerReset || !res.PluginResetScheduled || res.PluginResetRequest == nil {
		t.Fatalf("unexpected result flags: %+v", res)
	}

	if pathExists(prefsFile) || pathExists(syncFile) {
		t.Fatal("expected prefs.json and comfyui-sync.json to be deleted")
	}
	if pathExists(cachedExe) || pathExists(cachedPart) || pathExists(nestedCache) {
		t.Fatal("expected update cache entries to be deleted")
	}
	if !pathExists(outsideKeep) || !pathExists(env.selfExe) {
		t.Fatal("outside user files and manager executable must never be deleted")
	}

	resetPath := filepath.Join(env.prefsDir, PluginResetFileName)
	raw, err := os.ReadFile(resetPath)
	if err != nil {
		t.Fatalf("expected plugin-reset.json to exist after combined reset: %v", err)
	}
	rawStr := string(raw)
	if !strings.Contains(rawStr, `"settingsAndCache": true`) || !strings.Contains(rawStr, `"apiKeys": false`) {
		t.Fatalf("expected explicit boolean scope fields in JSON, got:\n%s", rawStr)
	}
	var got PluginResetRequest
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal plugin-reset.json: %v", err)
	}
	if got.SchemaVersion != PluginResetSchemaVersion || got.RequestedAt != now || !got.Scopes.SettingsAndCache || got.Scopes.APIKeys {
		t.Fatalf("unexpected plugin-reset.json payload: %+v", got)
	}
}

func TestExecuteManagerOnlyPreservesExistingPluginReset(t *testing.T) {
	now := int64(1766245959000)
	env, _ := makeTestEnv(t, &now)

	prefsFile := filepath.Join(env.prefsDir, "prefs.json")
	syncFile := filepath.Join(env.prefsDir, "comfyui-sync.json")
	existingReset := filepath.Join(env.prefsDir, PluginResetFileName)
	origContent := []byte(`{"schemaVersion":1,"requestedAt":1766245959000,"scopes":{"settingsAndCache":true,"apiKeys":false}}`)

	mustWriteFile(t, prefsFile, []byte(`{"comfyRoot":"X"}`))
	mustWriteFile(t, syncFile, []byte(`{"schemaVersion":1,"endpoint":"http://127.0.0.1:8188"}`))
	mustWriteFile(t, existingReset, origContent)

	res, err := executeWithEnv(Options{ResetManager: true}, env)
	if err != nil {
		t.Fatalf("manager-only reset failed: %v", err)
	}
	if !res.ManagerReset || res.PluginResetScheduled {
		t.Fatalf("unexpected result: %+v", res)
	}
	if pathExists(prefsFile) || pathExists(syncFile) {
		t.Fatal("expected manager prefs files to be deleted")
	}
	got, err := os.ReadFile(existingReset)
	if err != nil {
		t.Fatalf("manager-only reset must not delete existing plugin-reset.json: %v", err)
	}
	if !bytes.Equal(got, origContent) {
		t.Fatalf("existing plugin-reset.json was altered: got %q", got)
	}
}

func TestPluginResetRequestedAtStrictlyMonotonic(t *testing.T) {
	now := int64(1766245959000)
	env, _ := makeTestEnv(t, &now)

	res1, err := executeWithEnv(Options{ResetPluginSettings: true, PhotoshopRunning: true}, env)
	if err != nil {
		t.Fatalf("write #1: %v", err)
	}
	if res1.PluginResetRequest.RequestedAt != 1766245959000 {
		t.Fatalf("write #1 requestedAt = %d, want 1766245959000", res1.PluginResetRequest.RequestedAt)
	}

	// Same millisecond must increment to prev + 1.
	res2, err := executeWithEnv(Options{ResetPluginAPIKeys: true, PhotoshopRunning: true}, env)
	if err != nil {
		t.Fatalf("write #2: %v", err)
	}
	if res2.PluginResetRequest.RequestedAt != 1766245959001 {
		t.Fatalf("write #2 requestedAt = %d, want 1766245959001", res2.PluginResetRequest.RequestedAt)
	}
	if res2.PluginResetRequest.Scopes.SettingsAndCache || !res2.PluginResetRequest.Scopes.APIKeys {
		t.Fatalf("write #2 scopes mismatch: %+v", res2.PluginResetRequest.Scopes)
	}

	// Clock moving backwards must still increment to prev + 1.
	now = 1766245000000
	res3, err := executeWithEnv(Options{ResetPluginSettings: true, ResetPluginAPIKeys: true, PhotoshopRunning: true}, env)
	if err != nil {
		t.Fatalf("write #3: %v", err)
	}
	if res3.PluginResetRequest.RequestedAt != 1766245959002 {
		t.Fatalf("write #3 requestedAt = %d, want 1766245959002", res3.PluginResetRequest.RequestedAt)
	}

	// Ensure no leftover atomic temp files remain.
	entries, err := os.ReadDir(env.prefsDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != PluginResetFileName {
		t.Fatalf("expected only %s in prefsDir, got %d entries", PluginResetFileName, len(entries))
	}
}

func TestUXPTaskHistoryCleanupWhitelistAndPSRunningGuard(t *testing.T) {
	now := int64(1766245959000)
	env, _ := makeTestEnv(t, &now)

	pluginRoot := filepath.Join(env.uxpStorageDir, "PHSP", "26", "Internal", psdetect.PluginID)
	betaPluginRoot := filepath.Join(env.uxpStorageDir, "PHSPBETA", "27", "Developer", psdetect.PluginID)
	otherPluginData := filepath.Join(env.uxpStorageDir, "PHSP", "26", "Internal", "com.other.plugin", "PluginData")
	otherHostData := filepath.Join(env.uxpStorageDir, "ILST", "26", "Internal", psdetect.PluginID, "PluginData")

	v3Dir := filepath.Join(pluginRoot, "PluginData", "task-history-v3")
	v2Dir := filepath.Join(pluginRoot, "PluginData", "task-history-v2")
	v1Dir := filepath.Join(betaPluginRoot, "PluginData", "task-history-v1")
	workflowsFile := filepath.Join(pluginRoot, "PluginData", "comfyui-workflows-v1", "custom.json")
	localStorageFile := filepath.Join(pluginRoot, "LocalStorage", "prefs.db")
	secureStorageFile := filepath.Join(pluginRoot, "SecureStorage", "secrets.bin")
	otherPluginCache := filepath.Join(otherPluginData, "task-history-v3", "keep.png")
	otherHostCache := filepath.Join(otherHostData, "task-history-v3", "keep.png")

	mustWriteFile(t, filepath.Join(v3Dir, "latest.png"), []byte("img-v3"))
	mustWriteFile(t, filepath.Join(v2Dir, "thumb.png"), []byte("img"))
	mustWriteFile(t, filepath.Join(v1Dir, "legacy.json"), []byte("{}"))
	mustWriteFile(t, workflowsFile, []byte(`{"name":"user-wf"}`))
	mustWriteFile(t, localStorageFile, []byte("ls"))
	mustWriteFile(t, secureStorageFile, []byte("ss"))
	mustWriteFile(t, otherPluginCache, []byte("other-plugin"))
	mustWriteFile(t, otherHostCache, []byte("other-host"))

	// 1. Photoshop running -> UXP directories must NOT be touched.
	resRunning, err := executeWithEnv(Options{
		ResetPluginSettings: true,
		PhotoshopRunning:    true,
	}, env)
	if err != nil {
		t.Fatalf("running reset failed: %v", err)
	}
	if len(resRunning.ClearedTaskCacheDirs) != 0 || !pathExists(v3Dir) || !pathExists(v2Dir) || !pathExists(v1Dir) {
		t.Fatalf("UXP task-history caches must not be deleted while PS is running, cleared=%v", resRunning.ClearedTaskCacheDirs)
	}

	// 2. API-keys-only reset with PS offline -> task-history caches must NOT be deleted.
	resKeysOnly, err := executeWithEnv(Options{
		ResetPluginAPIKeys: true,
		PhotoshopRunning:   false,
	}, env)
	if err != nil {
		t.Fatalf("api-keys-only reset failed: %v", err)
	}
	if len(resKeysOnly.ClearedTaskCacheDirs) != 0 || !pathExists(v3Dir) || !pathExists(v2Dir) || !pathExists(v1Dir) {
		t.Fatalf("api-keys-only reset must not delete task-history caches, cleared=%v", resKeysOnly.ClearedTaskCacheDirs)
	}

	// 3. Settings reset with PS offline -> removes ONLY whitelisted task-history-{v3,v2,v1}.
	resOffline, err := executeWithEnv(Options{
		ResetPluginSettings: true,
		PhotoshopRunning:    false,
	}, env)
	if err != nil {
		t.Fatalf("offline settings reset failed: %v", err)
	}
	if len(resOffline.ClearedTaskCacheDirs) != 3 {
		t.Fatalf("expected 3 cleared task-history dirs, got %v", resOffline.ClearedTaskCacheDirs)
	}
	if pathExists(v3Dir) || pathExists(v2Dir) || pathExists(v1Dir) {
		t.Fatal("expected whitelisted task-history-v3, task-history-v2, and task-history-v1 to be deleted")
	}

	// Protected sibling directories and unrelated plugins/hosts MUST stay completely intact.
	for _, keep := range []string{workflowsFile, localStorageFile, secureStorageFile, otherPluginCache, otherHostCache} {
		if !pathExists(keep) {
			t.Fatalf("protected path must never be deleted externally: %s", keep)
		}
	}
}

func TestSecurityGuardsRejectUnsafePathsAndSymlinks(t *testing.T) {
	now := int64(1766245959000)
	env, root := makeTestEnv(t, &now)

	// Reject empty selection.
	if _, err := executeWithEnv(Options{}, env); err == nil {
		t.Fatal("expected error when no reset option is selected")
	}

	// Reject drive root or unexpected basename for update cache / prefs dir.
	badCacheEnv := env
	badCacheEnv.updateCacheDir = `C:\`
	if _, err := executeWithEnv(Options{ResetManager: true}, badCacheEnv); err == nil {
		t.Fatal("expected drive root updateCacheDir to be rejected")
	}
	badNameEnv := env
	badNameEnv.prefsDir = filepath.Join(root, "WrongFolderName")
	if _, err := executeWithEnv(Options{ResetManager: true}, badNameEnv); err == nil {
		t.Fatal("expected mismatched prefsDir basename to be rejected")
	}

	// Never delete selfExe even if it lives inside updateCacheDir.
	selfInCache := filepath.Join(env.updateCacheDir, "running.exe")
	mustWriteFile(t, selfInCache, []byte("self"))
	selfEnv := env
	selfEnv.selfExe = selfInCache
	if _, err := executeWithEnv(Options{ResetManager: true}, selfEnv); err != nil {
		t.Fatalf("reset with selfExe in cache failed: %v", err)
	}
	if !pathExists(selfInCache) {
		t.Fatal("running selfExe inside cache dir must never be deleted")
	}

	// Symlink escape guard for both UXP task-history and update cache (when OS permits symlinks).
	outsideVictimDir := filepath.Join(root, "VictimDir")
	victimFile := filepath.Join(outsideVictimDir, "precious.psd")
	mustWriteFile(t, victimFile, []byte("precious"))

	uxpPluginData := filepath.Join(env.uxpStorageDir, "PHSP", "26", "Internal", psdetect.PluginID, "PluginData")
	if err := os.MkdirAll(uxpPluginData, 0o755); err != nil {
		t.Fatal(err)
	}
	symlinkTaskDir := filepath.Join(uxpPluginData, "task-history-v2")
	if err := os.Symlink(outsideVictimDir, symlinkTaskDir); err == nil {
		if _, err := executeWithEnv(Options{ResetPluginSettings: true, PhotoshopRunning: false}, env); err != nil {
			t.Fatalf("reset with symlinked task-history failed: %v", err)
		}
		if !pathExists(victimFile) {
			t.Fatal("symlinked task-history-v2 must NEVER follow symlink to delete outside directory")
		}
	}

	symlinkCacheFile := filepath.Join(env.updateCacheDir, "escape.exe")
	if err := os.Symlink(victimFile, symlinkCacheFile); err == nil {
		if _, err := executeWithEnv(Options{ResetManager: true}, env); err != nil {
			t.Fatalf("reset with symlinked cache file failed: %v", err)
		}
		if !pathExists(victimFile) {
			t.Fatal("symlink inside updateCacheDir must NEVER delete external target")
		}
	}
}

func TestDataResetClearsBothRunningHubAPIKeys(t *testing.T) {
	now := int64(1766245959000)
	env, _ := makeTestEnv(t, &now)

	sec := &testResetSecrets{vals: map[string][]byte{
		"api_key_runninghub":      []byte("cn-key"),
		"api_key_runninghub-intl": []byte("intl-key"),
	}}
	env.openCompanionSecrets = func(_ string) companion.SecretBackend { return sec }
	mustWriteFile(t, filepath.Join(env.companionConfigDir, "secret-keys.json"), []byte(`["api_key_runninghub","api_key_runninghub-intl"]`))

	// Settings-only reset must preserve both RunningHub keys.
	if _, err := executeWithEnv(Options{
		ResetPluginSettings: true,
		ResetPluginAPIKeys:  false,
		CompanionRunning:    false,
	}, env); err != nil {
		t.Fatalf("settings-only reset failed: %v", err)
	}
	if _, err := sec.Get("api_key_runninghub"); err != nil {
		t.Fatal("settings-only reset must not delete api_key_runninghub")
	}
	if _, err := sec.Get("api_key_runninghub-intl"); err != nil {
		t.Fatal("settings-only reset must not delete api_key_runninghub-intl")
	}

	// API-keys reset clears both RunningHub keys immediately when Companion is offline.
	if _, err := executeWithEnv(Options{
		ResetPluginAPIKeys: true,
		CompanionRunning:   false,
	}, env); err != nil {
		t.Fatalf("api-keys reset failed: %v", err)
	}
	if _, err := sec.Get("api_key_runninghub"); err == nil {
		t.Fatal("expected api_key_runninghub cleared on API-keys reset")
	}
	if _, err := sec.Get("api_key_runninghub-intl"); err == nil {
		t.Fatal("expected api_key_runninghub-intl cleared on API-keys reset")
	}
}
