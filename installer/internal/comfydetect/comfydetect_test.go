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
