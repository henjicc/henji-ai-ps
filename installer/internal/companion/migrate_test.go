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
