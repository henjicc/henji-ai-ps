package comfydetect

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParseEndpointFromCommand(t *testing.T) {
	cases := []struct {
		in       string
		wantHost string
		wantPort int
	}{
		{`python.exe main.py --auto-launch --port 9188 --reserve-vram 4`, "", 9188},
		{`python main.py --listen 0.0.0.0 --port=8001`, "127.0.0.1", 8001},
		{`set COMFYUI_PORT=8200 && python main.py`, "", 8200},
		{`python main.py --listen 127.0.0.1 --port "8199"`, "127.0.0.1", 8199},
	}
	for _, tc := range cases {
		h, p := ParseEndpointFromCommand(tc.in)
		if h != tc.wantHost || p != tc.wantPort {
			t.Fatalf("ParseEndpointFromCommand(%q) = (%q, %d), want (%q, %d)", tc.in, h, p, tc.wantHost, tc.wantPort)
		}
	}
}

func TestDiscoverLaunchersAndScriptPortResolution(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "custom_nodes"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "models"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "main.py"), []byte("# comfy\n"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "comfyui_version.py"), []byte("__version__ = \"0.49.0\"\n"), 0o644)

	// Utility script (should be ignored because it doesn't invoke main.py)
	_ = os.WriteFile(filepath.Join(root, "clean_cache.bat"), []byte("@echo off\ndel /q temp\\*\n"), 0o644)
	// Low VRAM fallback script
	_ = os.WriteFile(filepath.Join(root, "run_low_vram.bat"), []byte("@echo off\npython main.py --lowvram --port 8189\n"), 0o644)
	// Primary daily launch script
	_ = os.WriteFile(filepath.Join(root, "start_comfy_gpu.bat"), []byte("@echo off\npython main.py --auto-launch --port 8321\n"), 0o644)

	launchers := DiscoverLaunchers(root)
	if len(launchers) != 2 {
		t.Fatalf("expected 2 launchers, got %d: %+v", len(launchers), launchers)
	}
	if launchers[0].Label != "start_comfy_gpu.bat" || launchers[0].Port != 8321 {
		t.Fatalf("expected start_comfy_gpu.bat (port 8321) ranked first, got %+v", launchers[0])
	}

	inst := Inspect(root, "")
	if inst.Endpoint != "http://127.0.0.1:8321" {
		t.Fatalf("expected script-derived endpoint http://127.0.0.1:8321, got %s (source=%s)", inst.Endpoint, inst.EndpointSource)
	}
	if inst.EndpointSource != "启动脚本" {
		t.Fatalf("expected EndpointSource 启动脚本, got %q", inst.EndpointSource)
	}
}

func TestOfficialComfyDesktopDetectionAndRedirect(t *testing.T) {
	tmp := t.TempDir()
	appData := filepath.Join(tmp, "Roaming")
	localAppData := filepath.Join(tmp, "Local")
	basePath := filepath.Join(tmp, "Documents", "ComfyUI")
	appDir := filepath.Join(localAppData, "Programs", "@comfyorgcomfyui-electron")
	coreDir := filepath.Join(appDir, "resources", "ComfyUI")

	t.Setenv("APPDATA", appData)
	t.Setenv("LOCALAPPDATA", localAppData)

	// Simulate official ComfyUI Desktop split layout:
	// 1. Program dir with ComfyUI.exe + resources/ComfyUI/comfyui_version.py
	_ = os.MkdirAll(coreDir, 0o755)
	exePath := filepath.Join(appDir, "ComfyUI.exe")
	_ = os.WriteFile(exePath, []byte("exe"), 0o644)
	_ = os.WriteFile(filepath.Join(coreDir, "main.py"), []byte("# core\n"), 0o644)
	_ = os.WriteFile(filepath.Join(coreDir, "comfyui_version.py"), []byte("__version__ = \"0.49.0\"\n"), 0o644)

	// 2. Persistent basePath with custom_nodes, models, and comfy.settings.json (LaunchArgs port)
	_ = os.MkdirAll(filepath.Join(basePath, "custom_nodes"), 0o755)
	_ = os.MkdirAll(filepath.Join(basePath, "models"), 0o755)
	_ = os.MkdirAll(filepath.Join(basePath, "user", "default"), 0o755)
	_ = os.WriteFile(
		filepath.Join(basePath, "user", "default", "comfy.settings.json"),
		[]byte(`{"Comfy.Server.LaunchArgs":{"port":"8012","listen":"0.0.0.0"}}`),
		0o644,
	)

	// 3. %APPDATA%/ComfyUI/config.json pointing to basePath
	desktopCfgDir := filepath.Join(appData, "ComfyUI")
	_ = os.MkdirAll(desktopCfgDir, 0o755)
	cfgJSON := `{"basePath":"` + filepath.ToSlash(basePath) + `"}`
	_ = os.WriteFile(filepath.Join(desktopCfgDir, "config.json"), []byte(cfgJSON), 0o644)

	// Dropping ComfyUI.exe, resources/ComfyUI, or basePath must ALL resolve to persistent basePath.
	for _, input := range []string{exePath, appDir, coreDir, basePath} {
		resolved, ok := ResolveComfyRoot(input)
		if !ok || !samePath(resolved, basePath) {
			t.Fatalf("ResolveComfyRoot(%q) = (%q, %v), want %q", input, resolved, ok, basePath)
		}
	}

	inst := Inspect(basePath, "")
	if inst.Kind != "ComfyUI Desktop" {
		t.Fatalf("Kind = %q, want ComfyUI Desktop", inst.Kind)
	}
	if inst.Version != "0.49.0" {
		t.Fatalf("Version = %q, want 0.49.0 (from resources/ComfyUI)", inst.Version)
	}
	if inst.Endpoint != "http://127.0.0.1:8012" || inst.EndpointSource != "桌面配置" {
		t.Fatalf("Endpoint = %q (%q), want http://127.0.0.1:8012 (桌面配置)", inst.Endpoint, inst.EndpointSource)
	}
	wantExtraYAML := filepath.Join(desktopCfgDir, "extra_models_config.yaml")
	if !samePath(inst.ExtraPathsFile, wantExtraYAML) {
		t.Fatalf("ExtraPathsFile = %q, want %q", inst.ExtraPathsFile, wantExtraYAML)
	}
	if len(inst.Launchers) == 0 || !samePath(inst.Launchers[0].Path, exePath) {
		t.Fatalf("expected ComfyUI.exe as primary launcher, got %+v", inst.Launchers)
	}
}
