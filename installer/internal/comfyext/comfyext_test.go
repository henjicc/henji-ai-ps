package comfyext

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
)

func TestDefaultReleaseArchiveURLsExcludeThirdPartyProxies(t *testing.T) {
	if len(DefaultReleaseArchiveURLs) == 0 {
		t.Fatal("expected non-empty fallback release URLs")
	}
	for _, u := range DefaultReleaseArchiveURLs {
		if strings.Contains(u, "ghfast") || strings.Contains(u, "ghproxy") {
			t.Fatalf("third-party proxy URL must not be hardcoded: %s", u)
		}
		if !strings.HasPrefix(u, "https://github.com/henjicc/ComfyUI-Henjicc/") {
			t.Fatalf("unexpected fallback archive URL: %s", u)
		}
	}
}

func TestGitProtectionAndLocalNodeInstall(t *testing.T) {
	sandbox := t.TempDir()
	root, err := comfydetect.InitSandboxRoot(sandbox)
	if err != nil {
		t.Fatal(err)
	}

	// Fake local ComfyUI-Henjicc dev source
	devNode := t.TempDir()
	_ = os.WriteFile(filepath.Join(devNode, "pyproject.toml"), []byte("[project]\nversion = \"0.2.0\"\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(devNode, ".git"), 0o755)
	_ = os.WriteFile(filepath.Join(devNode, ".git", "HEAD"), []byte("ref: refs/heads/main\n"), 0o644)

	// First install succeeds and skips .git from source
	if err := InstallOrUpdateNode(context.Background(), InstallNodeOptions{
		ComfyRoot:      root,
		LocalSourceDir: devNode,
	}); err != nil {
		t.Fatalf("first install failed: %v", err)
	}
	installedDir := filepath.Join(root, "custom_nodes", comfydetect.HenjiccNodeDirName)
	if _, err := os.Stat(filepath.Join(installedDir, ".git")); !os.IsNotExist(err) {
		t.Fatal("source .git should not be copied into deployed custom_nodes")
	}

	// Simulate existing .git repo inside target -> must refuse overwrite by default!
	if err := os.MkdirAll(filepath.Join(installedDir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	err = InstallOrUpdateNode(context.Background(), InstallNodeOptions{
		ComfyRoot:         root,
		LocalSourceDir:    devNode,
		AllowOverwriteGit: false,
	})
	if err == nil || !strings.Contains(err.Error(), ".git") {
		t.Fatalf("expected .git protection error, got: %v", err)
	}
}

func TestExtraModelPathsRoundTripPreservesUserSections(t *testing.T) {
	tmp := t.TempDir()
	yamlPath := filepath.Join(tmp, "extra_model_paths.yaml")
	initial := "my_custom_disk:\n  base_path: /existing/models\n  vae: vae\n"
	if err := os.WriteFile(yamlPath, []byte(initial), 0o644); err != nil {
		t.Fatal(err)
	}

	extModels := filepath.Join(tmp, "external_models")
	_ = os.MkdirAll(filepath.Join(extModels, "diffusion_models"), 0o755)
	_ = os.WriteFile(filepath.Join(extModels, "diffusion_models", "krea2_turbo_fp8.safetensors"), []byte("x"), 0o644)

	key, err := MountModelDir(yamlPath, extModels)
	if err != nil {
		t.Fatalf("MountModelDir failed: %v", err)
	}
	dirs, err := ListMountedModelDirs(yamlPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(dirs) != 2 {
		t.Fatalf("expected 2 sections (user + henji), got %d", len(dirs))
	}

	roots := ResolveAllModelRoots(filepath.Join(tmp, "models"), yamlPath)
	found := false
	for _, r := range roots["diffusion_models"] {
		if filepath.Clean(r) == filepath.Clean(filepath.Join(extModels, "diffusion_models")) {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected mounted diffusion_models root in %+v", roots["diffusion_models"])
	}

	if err := UnmountModelDir(yamlPath, key); err != nil {
		t.Fatal(err)
	}
	after, _ := ListMountedModelDirs(yamlPath)
	if len(after) != 1 || after[0].Key != "my_custom_disk" {
		t.Fatalf("expected user section preserved after unmount, got %+v", after)
	}
}
