//go:build darwin

package comfydetect

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestMacComfyDesktopV2AndShLaunchers(t *testing.T) {
	tmp, _, _, home, _ := isolateDesktopEnv(t)
	t.Setenv("APPDATA", "")
	t.Setenv("LOCALAPPDATA", "")

	// Fake /Applications/Comfy Desktop.app
	fakeApps := filepath.Join(tmp, "Applications")
	appBundle := filepath.Join(fakeApps, "Comfy Desktop.app")
	appExe := filepath.Join(appBundle, "Contents", "MacOS", "Comfy Desktop")
	if err := os.MkdirAll(filepath.Dir(appExe), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(appExe, []byte("macho"), 0o755); err != nil {
		t.Fatal(err)
	}
	macAppSearchDirsFn = func() []string { return []string{fakeApps} }

	// ~/Library/Application Support/Comfy Desktop/{settings.json,installations.json}
	cfgDir := filepath.Join(home, "Library", "Application Support", "Comfy Desktop")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sharedModels := filepath.Join(home, "ComfyUI-Shared", "models")
	if err := os.MkdirAll(filepath.Join(sharedModels, "diffusion_models"), 0o755); err != nil {
		t.Fatal(err)
	}

	instPath := filepath.Join(home, "ComfyUI-Installs", "default")
	rootDir := filepath.Join(instPath, "ComfyUI")
	makeFakeComfyDir(t, rootDir, "0.52.0")
	standalonePy := filepath.Join(instPath, "standalone-env", "bin", "python3")
	if err := os.MkdirAll(filepath.Dir(standalonePy), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(standalonePy, []byte("py3"), 0o755); err != nil {
		t.Fatal(err)
	}

	settingsBytes, _ := json.Marshal(map[string]any{
		"installDir": filepath.Join(home, "ComfyUI-Installs"),
		"modelsDirs": []string{sharedModels},
		"inputDir":   filepath.Join(home, "ComfyUI-Shared", "input"),
		"outputDir":  filepath.Join(home, "ComfyUI-Shared", "output"),
	})
	if err := os.WriteFile(filepath.Join(cfgDir, "settings.json"), settingsBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	installsBytes, _ := json.Marshal([]map[string]any{
		{
			"id":          "inst-mac",
			"name":        "Default Mac",
			"sourceId":    "local",
			"status":      "installed",
			"installPath": instPath,
			"launchArgs":  []string{"--port", "8192"},
		},
	})
	if err := os.WriteFile(filepath.Join(cfgDir, "installations.json"), installsBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	// Resolving `/Applications/Comfy Desktop.app` redirects to the active instance root.
	resolved, ok := ResolveComfyRoot(appBundle)
	if !ok || !samePath(resolved, rootDir) {
		t.Fatalf("ResolveComfyRoot(%q) = (%q, %v), want %q", appBundle, resolved, ok, rootDir)
	}

	inst := Inspect(rootDir, "")
	if inst.Kind != "Comfy Desktop" {
		t.Fatalf("Kind = %q, want Comfy Desktop", inst.Kind)
	}
	if inst.Endpoint != "http://127.0.0.1:8192" {
		t.Fatalf("Endpoint = %q, want http://127.0.0.1:8192", inst.Endpoint)
	}
	if !samePath(inst.DownloadModelsDir, sharedModels) {
		t.Fatalf("DownloadModelsDir = %q, want %q", inst.DownloadModelsDir, sharedModels)
	}
	if len(inst.Launchers) < 2 {
		t.Fatalf("expected Comfy Desktop.app + standalone-env python3, got %+v", inst.Launchers)
	}
	if inst.Launchers[0].Kind != "app" || !samePath(inst.Launchers[0].Path, appBundle) {
		t.Fatalf("expected Comfy Desktop.app ranked first, got %+v", inst.Launchers[0])
	}

	// Standalone manual ComfyUI directory with start_comfy.sh + .venv/bin/python3.
	manualRoot := filepath.Join(tmp, "ManualComfyUI")
	makeFakeComfyDir(t, manualRoot, "0.52.0")
	shLauncher := filepath.Join(manualRoot, "start_comfy.sh")
	if err := os.WriteFile(shLauncher, []byte("#!/bin/sh\npython3 main.py --port 8190\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	venvPy := filepath.Join(manualRoot, ".venv", "bin", "python3")
	if err := os.MkdirAll(filepath.Dir(venvPy), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(venvPy, []byte("py3"), 0o755); err != nil {
		t.Fatal(err)
	}
	manualInst := Inspect(manualRoot, "")
	if len(manualInst.Launchers) < 2 || manualInst.Launchers[0].Kind != "sh" || manualInst.Endpoint != "http://127.0.0.1:8190" {
		t.Fatalf("expected start_comfy.sh launcher & port 8190 for manual macOS ComfyUI, got %+v", manualInst)
	}
}

func TestParseDarwinRuntimeHelpers(t *testing.T) {
	psRaw := "  123 /usr/bin/python3 /opt/ComfyUI/main.py --port 8188\n  456 /bin/zsh\n"
	rows := parseDarwinPSLines(psRaw)
	if len(rows) != 2 || rows[0].PID != 123 || !looksLikeDarwinComfyProcess(rows[0].CmdLine) || looksLikeDarwinComfyProcess(rows[1].CmdLine) {
		t.Fatalf("unexpected PS parse: %+v", rows)
	}

	lsofPorts := parseLsofListeningPorts("p123\nf11\nn127.0.0.1:8188\nn[::1]:8188\np999\nn*:5000\n")
	if len(lsofPorts[123]) != 1 || lsofPorts[123][0] != 8188 || len(lsofPorts[999]) != 1 || lsofPorts[999][0] != 5000 {
		t.Fatalf("unexpected lsof ports: %+v", lsofPorts)
	}

	if cwd := parseLsofCWD("p123\nfcwd\nn/opt/ComfyUI\n"); cwd != "/opt/ComfyUI" {
		t.Fatalf("parseLsofCWD = %q, want /opt/ComfyUI", cwd)
	}
}
