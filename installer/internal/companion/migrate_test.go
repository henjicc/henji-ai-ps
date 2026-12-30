package companion

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

func TestMigrateFromUXPNonDestructiveAndReportsKeyReentry(t *testing.T) {
	root := t.TempDir()
	compData := filepath.Join(root, "companion", "data")
	sharedDir := filepath.Join(root, "HenjiAI-PS-Installer")
	uxpRoot := filepath.Join(root, "UXP", "PluginsStorage")

	_ = os.MkdirAll(sharedDir, 0o755)
	_ = os.WriteFile(filepath.Join(sharedDir, "comfyui-sync.json"), []byte(`{"endpoint":"http://127.0.0.1:8188"}`), 0o644)

	uxpPluginDir := filepath.Join(uxpRoot, "PHSP", "27", "External", psdetect.PluginID)
	uxpWfDir := filepath.Join(uxpPluginDir, "PluginData", "comfyui-workflows-v1")
	uxpSecDir := filepath.Join(uxpPluginDir, "SecureStorage")
	_ = os.MkdirAll(uxpWfDir, 0o755)
	_ = os.MkdirAll(uxpSecDir, 0o755)
	_ = os.WriteFile(filepath.Join(uxpWfDir, "wf-a.json"), []byte(`{"name":"A"}`), 0o644)
	_ = os.WriteFile(filepath.Join(uxpWfDir, "wf-b.json"), []byte(`{"name":"B-old"}`), 0o644)
	_ = os.WriteFile(filepath.Join(uxpSecDir, "vault.dat"), []byte("encrypted"), 0o600)

	// Pre-populate wf-b.json in companion to verify migration never overwrites newer companion files.
	compWfDir := filepath.Join(compData, "comfyui-workflows-v1")
	_ = os.MkdirAll(compWfDir, 0o755)
	_ = os.WriteFile(filepath.Join(compWfDir, "wf-b.json"), []byte(`{"name":"B-new"}`), 0o644)

	sum, err := MigrateFromUXP(compData, sharedDir, uxpRoot)
	if err != nil {
		t.Fatalf("MigrateFromUXP failed: %v", err)
	}
	if !sum.FoundUXPData || !sum.HasSharedComfySync || !sum.RequiresAPIKeyReentry {
		t.Fatalf("unexpected migration flags: %+v", sum)
	}
	if sum.CopiedComfyWorkflows != 1 {
		t.Fatalf("CopiedComfyWorkflows = %d, want 1", sum.CopiedComfyWorkflows)
	}
	if got, _ := os.ReadFile(filepath.Join(compWfDir, "wf-a.json")); string(got) != `{"name":"A"}` {
		t.Fatalf("wf-a.json = %q, want copied", string(got))
	}
	if got, _ := os.ReadFile(filepath.Join(compWfDir, "wf-b.json")); string(got) != `{"name":"B-new"}` {
		t.Fatalf("wf-b.json overwritten: %q", string(got))
	}
	notice := sum.Notice()
	if !strings.Contains(notice, "1 个 ComfyUI 工作流") || !strings.Contains(notice, "API 密钥") {
		t.Fatalf("unexpected migration notice: %q", notice)
	}
}

func TestLocalCredentialVaultAndMacUXPCredentialMigration(t *testing.T) {
	root := t.TempDir()
	srcVaultPath := filepath.Join(root, "PluginData", uxpMacCredentialFileName)
	srcVault := newLocalCredentialVault(srcVaultPath)
	if err := srcVault.Set("api_key_kie", []byte("sk-kie-123")); err != nil {
		t.Fatalf("srcVault.Set: %v", err)
	}
	if err := srcVault.Set("api_key_fal", []byte("sk-fal-中文-456")); err != nil {
		t.Fatalf("srcVault.Set utf8: %v", err)
	}
	rawSrc, err := os.ReadFile(srcVaultPath)
	if err != nil {
		t.Fatalf("read srcVault: %v", err)
	}
	if strings.Contains(string(rawSrc), "sk-kie-123") {
		t.Fatal("vault file must not persist raw plaintext secret")
	}

	compCfgDir := filepath.Join(root, "companion")
	dstVault := newLocalCredentialVault(filepath.Join(compCfgDir, localVaultFileName))
	// Pre-populate api_key_kie in companion to ensure migration never overwrites newer user keys.
	if err := dstVault.Set("api_key_kie", []byte("sk-kie-newer")); err != nil {
		t.Fatalf("dstVault.Set: %v", err)
	}

	found, copied, err := migrateMacUXPCredentials(srcVaultPath, compCfgDir)
	if err != nil {
		t.Fatalf("migrateMacUXPCredentials: %v", err)
	}
	if found != 2 || copied != 1 {
		t.Fatalf("found=%d copied=%d, want found=2 copied=1", found, copied)
	}

	if got, err := dstVault.Get("api_key_kie"); err != nil || string(got) != "sk-kie-newer" {
		t.Fatalf("existing key overwritten: got=%q err=%v", string(got), err)
	}
	if got, err := dstVault.Get("api_key_fal"); err != nil || string(got) != "sk-fal-中文-456" {
		t.Fatalf("migrated key mismatch: got=%q err=%v", string(got), err)
	}
	if err := dstVault.Delete("api_key_fal"); err != nil {
		t.Fatalf("dstVault.Delete: %v", err)
	}
	if _, err := dstVault.Get("api_key_fal"); err == nil {
		t.Fatal("expected ErrSecretNotFound after Delete")
	}
}

func TestMigrateFromUXPSkipsKeyWarningWhenCompanionAlreadyConfigured(t *testing.T) {
	root := t.TempDir()
	compCfg := filepath.Join(root, "companion")
	compData := filepath.Join(compCfg, "data")
	sharedDir := filepath.Join(root, "HenjiAI-PS-Installer")
	uxpRoot := filepath.Join(root, "UXP", "PluginsStorage")

	_ = os.MkdirAll(compData, 0o755)
	_ = os.MkdirAll(sharedDir, 0o755)
	_ = os.WriteFile(filepath.Join(sharedDir, "comfyui-sync.json"), []byte(`{"endpoint":"http://127.0.0.1:8188"}`), 0o644)
	// Companion already has a saved API key in secret-keys.json.
	_ = os.WriteFile(filepath.Join(compCfg, "secret-keys.json"), []byte(`["api_key_apimart"]`), 0o600)

	// Legacy UXP SecureStorage folder still lingers on disk from an older Photoshop UXP install.
	uxpSecDir := filepath.Join(uxpRoot, "PHSP", "27", "External", psdetect.PluginID, "SecureStorage")
	_ = os.MkdirAll(uxpSecDir, 0o755)
	_ = os.WriteFile(filepath.Join(uxpSecDir, "vault.dat"), []byte("encrypted"), 0o600)

	sum, err := MigrateFromUXP(compData, sharedDir, uxpRoot)
	if err != nil {
		t.Fatalf("MigrateFromUXP failed: %v", err)
	}
	if sum.RequiresAPIKeyReentry {
		t.Fatalf("must not ask user to re-enter API keys when companion already has saved keys: %+v", sum)
	}
	if got := sum.Notice(); got != "" {
		t.Fatalf("routine native upgrade should produce empty migration notice, got %q", got)
	}
}
