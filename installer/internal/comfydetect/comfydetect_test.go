package comfydetect

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// isolateDesktopEnv isolates environment variables and OS registry/shortcut hooks
// so unit tests never depend on or get polluted by the host machine's real setup.
func isolateDesktopEnv(t *testing.T) (tmp, appData, localAppData, userProfile, programFiles string) {
	t.Helper()
	tmp = t.TempDir()
	appData = filepath.Join(tmp, "Roaming")
	localAppData = filepath.Join(tmp, "Local")
	userProfile = filepath.Join(tmp, "Home")
	programFiles = filepath.Join(tmp, "ProgramFiles")

	t.Setenv("HOME", userProfile)
	t.Setenv("APPDATA", appData)
	t.Setenv("LOCALAPPDATA", localAppData)
	t.Setenv("USERPROFILE", userProfile)
	t.Setenv("ProgramFiles", programFiles)

	origProto := readComfyProtocolCommand
	origUninst := readDesktopUninstallEntries
	origLnk := resolveShortcutFn
	origMacApps := macAppSearchDirsFn
	origDrives := listFixedDriveRootsFn
	origRunning := discoverRunningFn
	readComfyProtocolCommand = func() string { return "" }
	readDesktopUninstallEntries = func() []desktopUninstallEntry { return nil }
	resolveShortcutFn = func(string) (string, error) { return "", os.ErrNotExist }
	macAppSearchDirsFn = func() []string { return nil }
	listFixedDriveRootsFn = func() []string { return nil }
	discoverRunningFn = func() []RunningComfy { return nil }
	t.Cleanup(func() {
		readComfyProtocolCommand = origProto
		readDesktopUninstallEntries = origUninst
		resolveShortcutFn = origLnk
		macAppSearchDirsFn = origMacApps
		listFixedDriveRootsFn = origDrives
		discoverRunningFn = origRunning
	})
	return tmp, appData, localAppData, userProfile, programFiles
}

func makeFakeComfyDir(t *testing.T, dir, version string) {
	t.Helper()
	for _, sub := range []string{"custom_nodes", "models", "comfy"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", sub, err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "main.py"), []byte("# synthetic comfy\n"), 0o644); err != nil {
		t.Fatalf("write main.py: %v", err)
	}
	if version != "" {
		if err := os.WriteFile(filepath.Join(dir, "comfyui_version.py"), []byte("__version__ = \""+version+"\"\n"), 0o644); err != nil {
			t.Fatalf("write comfyui_version.py: %v", err)
		}
	}
}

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
	tmp, appData, localAppData, _, _ := isolateDesktopEnv(t)
	basePath := filepath.Join(tmp, "Documents", "ComfyUI")
	appDir := filepath.Join(localAppData, "Programs", "@comfyorgcomfyui-electron")
	coreDir := filepath.Join(appDir, "resources", "ComfyUI")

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


func TestFindComfyDesktopV2ExePriorityAndExclusions(t *testing.T) {
	tmp, _, localAppData, _, programFiles := isolateDesktopEnv(t)

	// Prepare synthetic executables for all 3 priority levels plus a v1 trap.
	protoDir := filepath.Join(tmp, "Proto Comfy")
	protoExe := filepath.Join(protoDir, "Comfy Desktop.exe")
	_ = os.MkdirAll(protoDir, 0o755)
	_ = os.WriteFile(protoExe, []byte("exe"), 0o644)

	v1TrapDir := filepath.Join(tmp, "OldV1")
	_ = os.MkdirAll(filepath.Join(v1TrapDir, "resources", "ComfyUI"), 0o755)
	v1TrapExe := filepath.Join(v1TrapDir, "ComfyUI.exe")
	_ = os.WriteFile(v1TrapExe, []byte("exe"), 0o644)

	uninstDir := filepath.Join(tmp, "RegInstall")
	_ = os.MkdirAll(uninstDir, 0o755)
	_ = os.WriteFile(filepath.Join(uninstDir, "Uninstall Comfy Desktop.exe"), []byte("uninst"), 0o644)
	_ = os.WriteFile(filepath.Join(uninstDir, "Update.exe"), []byte("upd"), 0o644)
	uninstComfyExe := filepath.Join(uninstDir, "Comfy.exe")
	_ = os.WriteFile(uninstComfyExe, []byte("exe"), 0o644)

	fallbackLocalExe := filepath.Join(localAppData, "Programs", "Comfy Desktop", "Comfy Desktop.exe")
	_ = os.MkdirAll(filepath.Dir(fallbackLocalExe), 0o755)
	_ = os.WriteFile(fallbackLocalExe, []byte("exe"), 0o644)

	fallbackPFExe := filepath.Join(programFiles, "Comfy Desktop", "Comfy Desktop.exe")
	_ = os.MkdirAll(filepath.Dir(fallbackPFExe), 0o755)
	_ = os.WriteFile(fallbackPFExe, []byte("exe"), 0o644)

	// Priority 1: comfy:// protocol command wins over Uninstall & fallback paths.
	readComfyProtocolCommand = func() string {
		return `"` + protoExe + `" "%1"`
	}
	readDesktopUninstallEntries = func() []desktopUninstallEntry {
		return []desktopUninstallEntry{
			{Publisher: "Comfy Org", DisplayName: "Comfy 2.0", InstallLocation: uninstDir},
		}
	}
	if got := findComfyDesktopV2Exe(); !samePath(got, protoExe) {
		t.Fatalf("Priority 1 protocol exe = %q, want %q", got, protoExe)
	}

	// Protocol pointing to v1 (resources/ComfyUI) or Update.exe must be rejected -> falls to Priority 2.
	readComfyProtocolCommand = func() string { return `"` + v1TrapExe + `" "%1"` }
	readDesktopUninstallEntries = func() []desktopUninstallEntry {
		return []desktopUninstallEntry{
			{Publisher: "Other Corp", DisplayName: "Comfy Helper", InstallLocation: protoDir},
			{Publisher: "Comfy Org", DisplayName: "ComfyUI Desktop", InstallLocation: v1TrapDir},
			{
				Publisher:       "Comfy-Org",
				DisplayName:     "Comfy 2.1.0",
				DisplayIcon:     `"` + uninstComfyExe + `",0`,
				UninstallString: `"` + filepath.Join(uninstDir, "Uninstall Comfy Desktop.exe") + `" /S`,
			},
		}
	}
	if got := findComfyDesktopV2Exe(); !samePath(got, uninstComfyExe) {
		t.Fatalf("Priority 2 uninstall exe = %q, want %q", got, uninstComfyExe)
	}

	// UninstallString-only entry (without InstallLocation/DisplayIcon) still locates Comfy.exe.
	readDesktopUninstallEntries = func() []desktopUninstallEntry {
		return []desktopUninstallEntry{
			{
				Publisher:       "Comfy Org",
				DisplayName:     "Comfy Desktop",
				UninstallString: `"` + filepath.Join(uninstDir, "Uninstall Comfy Desktop.exe") + `" /allusers`,
			},
		}
	}
	if got := findComfyDesktopV2Exe(); !samePath(got, uninstComfyExe) {
		t.Fatalf("Priority 2 UninstallString dir exe = %q, want %q", got, uninstComfyExe)
	}

	// Priority 3: default fallback paths (%LocalAppData% then %ProgramFiles%).
	readComfyProtocolCommand = func() string { return "" }
	readDesktopUninstallEntries = func() []desktopUninstallEntry { return nil }
	if got := findComfyDesktopV2Exe(); !samePath(got, fallbackLocalExe) {
		t.Fatalf("Priority 3 LocalAppData fallback = %q, want %q", got, fallbackLocalExe)
	}

	_ = os.Remove(fallbackLocalExe)
	if got := findComfyDesktopV2Exe(); !samePath(got, fallbackPFExe) {
		t.Fatalf("Priority 3 ProgramFiles fallback = %q, want %q", got, fallbackPFExe)
	}
}

func TestDesktopV2FullLayoutDropResolutionPortAndLaunchers(t *testing.T) {
	_, appData, localAppData, _, _ := isolateDesktopEnv(t)

	// 1. Desktop 2.0 executable in %LocalAppData%\Programs\Comfy Desktop
	appDir := filepath.Join(localAppData, "Programs", "Comfy Desktop")
	exePath := filepath.Join(appDir, "Comfy Desktop.exe")
	_ = os.MkdirAll(appDir, 0o755)
	_ = os.WriteFile(exePath, []byte("exe"), 0o644)

	// 2. Data root with shared models and two local instances
	dataRoot := filepath.Join(localAppData, "Comfy-Desktop")
	sharedModels := filepath.Join(dataRoot, "ComfyUI-Shared", "models")
	_ = os.MkdirAll(filepath.Join(sharedModels, "diffusion_models"), 0o755)

	alphaInstall := filepath.Join(dataRoot, "ComfyUI-Installs", "alpha")
	alphaRoot := filepath.Join(alphaInstall, "ComfyUI")
	makeFakeComfyDir(t, alphaRoot, "0.50.0")
	_ = os.MkdirAll(filepath.Join(alphaInstall, ".venv", "Scripts"), 0o755)
	_ = os.WriteFile(filepath.Join(alphaInstall, ".venv", "Scripts", "python.exe"), []byte("py"), 0o644)

	betaInstall := filepath.Join(dataRoot, "ComfyUI-Installs", "beta")
	betaRoot := filepath.Join(betaInstall, "ComfyUI")
	makeFakeComfyDir(t, betaRoot, "0.51.0")
	betaVenvPy := filepath.Join(betaRoot, ".venv", "Scripts", "python.exe")
	_ = os.MkdirAll(filepath.Dir(betaVenvPy), 0o755)
	_ = os.WriteFile(betaVenvPy, []byte("py"), 0o644)

	// 3. %APPDATA%\Comfy Desktop config files
	cfgDir := filepath.Join(appData, "Comfy Desktop")
	_ = os.MkdirAll(cfgDir, 0o755)
	_ = os.WriteFile(filepath.Join(cfgDir, "data-location.json"), []byte(`{"mode":"local-appdata"}`), 0o644)
	settingsBytes, _ := json.Marshal(map[string]any{
		"modelsDirs": []string{sharedModels},
		"inputDir":   filepath.Join(dataRoot, "ComfyUI-Shared", "input"),
		"outputDir":  filepath.Join(dataRoot, "ComfyUI-Shared", "output"),
	})
	_ = os.WriteFile(filepath.Join(cfgDir, "settings.json"), settingsBytes, 0o644)

	installsBytes, _ := json.Marshal([]map[string]any{
		{
			"id":             "inst-alpha",
			"name":           "Alpha Custom Port",
			"sourceId":       "local",
			"status":         "installed",
			"installPath":    alphaInstall,
			"launchArgs":     []string{"--port", "8199", "--listen", "0.0.0.0"},
			"lastLaunchedAt": "2026-03-01T10:00:00Z",
			"createdAt":      "2026-02-01T10:00:00Z",
		},
		{
			"id":             "inst-beta",
			"name":           "Beta Recent",
			"sourceId":       "local",
			"status":         "installed",
			"installPath":    betaInstall,
			"lastLaunchedAt": "2026-03-10T10:00:00Z",
			"createdAt":      "2026-02-05T10:00:00Z",
		},
	})
	_ = os.WriteFile(filepath.Join(cfgDir, "installations.json"), installsBytes, 0o644)

	// Shortcuts pointing to Comfy Desktop.exe
	comfyLnk := filepath.Join(localAppData, "Comfy.lnk")
	desktopLnk := filepath.Join(localAppData, "Comfy Desktop.lnk")
	_ = os.WriteFile(comfyLnk, []byte("lnk"), 0o644)
	_ = os.WriteFile(desktopLnk, []byte("lnk"), 0o644)
	resolveShortcutFn = func(p string) (string, error) {
		if samePath(p, comfyLnk) || samePath(p, desktopLnk) {
			return exePath, nil
		}
		return "", os.ErrNotExist
	}

	// Dropping exe, program dir, shortcuts, dataRoot, or ComfyUI-Installs resolves to most recently launched (beta).
	for _, input := range []string{
		exePath,
		appDir,
		comfyLnk,
		desktopLnk,
		dataRoot,
		filepath.Join(dataRoot, "ComfyUI-Installs"),
	} {
		resolved, ok := ResolveComfyRoot(input)
		if !ok || !samePath(resolved, betaRoot) {
			t.Fatalf("ResolveComfyRoot(%q) = (%q, %v), want %q", input, resolved, ok, betaRoot)
		}
	}

	// Dropping specific instance container or ComfyUI subdir resolves to that exact instance.
	for _, input := range []string{alphaInstall, alphaRoot} {
		resolved, ok := ResolveComfyRoot(input)
		if !ok || !samePath(resolved, alphaRoot) {
			t.Fatalf("ResolveComfyRoot(%q) = (%q, %v), want %q", input, resolved, ok, alphaRoot)
		}
	}

	// Inspect Beta (default port must be 8188, NOT 8000; primary launcher Comfy Desktop score 80 + venv fallback).
	betaInst := Inspect(betaRoot, "")
	if betaInst.Kind != "Comfy Desktop" {
		t.Fatalf("beta Kind = %q, want Comfy Desktop", betaInst.Kind)
	}
	if betaInst.DesktopInstallName != "Beta Recent" {
		t.Fatalf("beta DesktopInstallName = %q, want Beta Recent", betaInst.DesktopInstallName)
	}
	if betaInst.Endpoint != "http://127.0.0.1:8188" || betaInst.EndpointSource != "桌面配置" {
		t.Fatalf("beta Endpoint = %q (%q), want http://127.0.0.1:8188 (桌面配置)", betaInst.Endpoint, betaInst.EndpointSource)
	}
	wantBetaExtra := filepath.Join(betaRoot, "extra_model_paths.yaml")
	if !samePath(betaInst.ExtraPathsFile, wantBetaExtra) {
		t.Fatalf("beta ExtraPathsFile = %q, want %q", betaInst.ExtraPathsFile, wantBetaExtra)
	}
	if !samePath(betaInst.DownloadModelsDir, sharedModels) {
		t.Fatalf("beta DownloadModelsDir = %q, want %q", betaInst.DownloadModelsDir, sharedModels)
	}
	if len(betaInst.SharedModelsDirs) != 1 || !samePath(betaInst.SharedModelsDirs[0], sharedModels) {
		t.Fatalf("beta SharedModelsDirs = %v, want [%s]", betaInst.SharedModelsDirs, sharedModels)
	}
	if len(betaInst.Launchers) < 2 {
		t.Fatalf("expected Comfy Desktop + .venv python fallback launchers, got %+v", betaInst.Launchers)
	}
	if betaInst.Launchers[0].Label != "Comfy Desktop" || !samePath(betaInst.Launchers[0].Path, exePath) || betaInst.Launchers[0].Score != 80 || betaInst.Launchers[0].Port != 8188 {
		t.Fatalf("unexpected primary launcher: %+v", betaInst.Launchers[0])
	}
	foundVenv := false
	for _, l := range betaInst.Launchers[1:] {
		if samePath(l.Path, betaVenvPy) && l.Kind == "python" {
			foundVenv = true
		}
	}
	if !foundVenv {
		t.Fatalf("expected .venv python fallback in launchers, got %+v", betaInst.Launchers)
	}

	// Inspect Alpha (custom launchArgs port 8199).
	alphaInst := Inspect(alphaRoot, "")
	if alphaInst.Endpoint != "http://127.0.0.1:8199" || alphaInst.EndpointSource != "桌面配置" {
		t.Fatalf("alpha Endpoint = %q (%q), want http://127.0.0.1:8199 (桌面配置)", alphaInst.Endpoint, alphaInst.EndpointSource)
	}
	if len(alphaInst.Launchers) == 0 || alphaInst.Launchers[0].Port != 8199 {
		t.Fatalf("expected alpha primary launcher port 8199, got %+v", alphaInst.Launchers)
	}
}

func TestDesktopV2SortingFilteringBackupAndFallbackScan(t *testing.T) {
	_, appData, localAppData, userProfile, _ := isolateDesktopEnv(t)

	dataRoot := filepath.Join(localAppData, "Comfy-Desktop")
	sharedModels := filepath.Join(dataRoot, "ComfyUI-Shared", "models")
	_ = os.MkdirAll(sharedModels, 0o755)

	mkInst := func(folder string) (string, string) {
		instDir := filepath.Join(dataRoot, "ComfyUI-Installs", folder)
		rootDir := filepath.Join(instDir, "ComfyUI")
		makeFakeComfyDir(t, rootDir, "0.51.0")
		return instDir, rootDir
	}

	instAlpha, rootAlpha := mkInst("alpha")
	instBeta, rootBeta := mkInst("beta")
	instZeta, rootZeta := mkInst("zeta")
	instAard, rootAard := mkInst("aard")
	instInstalling, _ := mkInst("installing-wip")

	cfgDir := filepath.Join(appData, "ComfyUI Launcher")
	_ = os.MkdirAll(cfgDir, 0o755)

	// Corrupt primary settings.json & installations.json to test `.bak` recovery.
	_ = os.WriteFile(filepath.Join(cfgDir, "settings.json"), []byte("{corrupt"), 0o644)
	settingsBak, _ := json.Marshal(map[string]any{"modelsDirs": []string{sharedModels}})
	_ = os.WriteFile(filepath.Join(cfgDir, "settings.json.bak"), settingsBak, 0o644)

	_ = os.WriteFile(filepath.Join(cfgDir, "installations.json"), []byte("[broken"), 0o644)
	installsBak, _ := json.Marshal([]map[string]any{
		{"id": "cloud-1", "name": "Cloud", "sourceId": "cloud", "status": "installed", "installPath": instAlpha},
		{"id": "remote-1", "name": "Remote", "sourceId": "remote", "status": "installed", "installPath": instBeta},
		{"id": "wip-1", "name": "WIP", "sourceId": "local", "status": "installing", "installPath": instInstalling},
		{"id": "z", "name": "Zeta", "sourceId": "local", "status": "installed", "installPath": instZeta, "createdAt": "2026-02-01T00:00:00Z"},
		{"id": "b", "name": "Beta", "sourceId": "local", "status": "installed", "installPath": instBeta, "lastLaunchedAt": "2026-03-01T10:00:00Z", "createdAt": "2026-01-01T00:00:00Z"},
		{"id": "a", "name": "Alpha", "sourceId": "local", "status": "installed", "installPath": instAlpha, "lastLaunchedAt": "2026-03-05T10:00:00Z", "createdAt": "2026-01-01T00:00:00Z"},
		{"id": "aa", "name": "Aardvark", "sourceId": "local", "status": "installed", "installPath": instAard, "createdAt": "2026-02-01T00:00:00Z"},
	})
	_ = os.WriteFile(filepath.Join(cfgDir, "installations.json.bak"), installsBak, 0o644)

	v2, ok := DetectDesktopV2()
	if !ok {
		t.Fatal("expected DetectDesktopV2 to recover from .bak files")
	}
	wantRoots := []string{rootAlpha, rootBeta, rootAard, rootZeta}
	if len(v2.Installs) != len(wantRoots) {
		t.Fatalf("expected %d filtered installs (cloud/remote/installing excluded), got %d: %+v", len(wantRoots), len(v2.Installs), v2.Installs)
	}
	for i, want := range wantRoots {
		if !samePath(v2.Installs[i].RootDir, want) {
			t.Fatalf("install[%d].RootDir = %q, want %q", i, v2.Installs[i].RootDir, want)
		}
	}

	// Test configless fallback scan (delete config dir completely; leave ComfyUI-Installs/* + sibling ComfyUI-Shared/models).
	_ = os.RemoveAll(cfgDir)
	homeInstall := filepath.Join(userProfile, "ComfyUI-Installs", "home-standalone")
	homeRoot := filepath.Join(homeInstall, "ComfyUI")
	makeFakeComfyDir(t, homeRoot, "0.52.0")
	_ = os.MkdirAll(filepath.Join(homeInstall, "standalone-env"), 0o755)
	homeShared := filepath.Join(userProfile, "ComfyUI-Shared", "models")
	_ = os.MkdirAll(homeShared, 0o755)

	v2Fallback, ok := DetectDesktopV2()
	if !ok {
		t.Fatal("expected fallback scan to discover ComfyUI-Installs without installations.json")
	}
	foundAlpha, foundHome := false, false
	for _, inst := range v2Fallback.Installs {
		if samePath(inst.RootDir, rootAlpha) {
			foundAlpha = true
			if !samePath(inst.DownloadModelsDir, sharedModels) || len(inst.SharedModelsDirs) == 0 || !samePath(inst.SharedModelsDirs[0], sharedModels) {
				t.Fatalf("fallback scan alpha must link sibling ComfyUI-Shared/models, got shared=%v dl=%q", inst.SharedModelsDirs, inst.DownloadModelsDir)
			}
		}
		if samePath(inst.RootDir, homeRoot) {
			foundHome = true
			if !samePath(inst.DownloadModelsDir, homeShared) {
				t.Fatalf("fallback scan home-standalone DownloadModelsDir = %q, want %q", inst.DownloadModelsDir, homeShared)
			}
		}
	}
	if !foundAlpha || !foundHome {
		t.Fatalf("expected fallback scan to find both LocalAppData and USERPROFILE installs, foundAlpha=%v foundHome=%v", foundAlpha, foundHome)
	}

	// Verify data-location.json `legacy-home` and non-system-drive exe DataRoot derivation.
	if got := deriveDesktopV2DataRoot("", "legacy-home"); !samePath(got, userProfile) {
		t.Fatalf("deriveDesktopV2DataRoot(legacy-home) = %q, want %q", got, userProfile)
	}
	t.Setenv("SystemDrive", "C:")
	wantNonSys := filepath.Join("D:"+string(os.PathSeparator), "Comfy-Desktop")
	if got := deriveDesktopV2DataRoot(`D:\Apps\Comfy Desktop\Comfy Desktop.exe`, "local-appdata"); got != wantNonSys {
		t.Fatalf("deriveDesktopV2DataRoot(non-system drive) = %q, want %q", got, wantNonSys)
	}

	// Verify DiscoverCommon prioritizes Desktop 2.0 ahead of legacy v1 Desktop.
	v1Base := filepath.Join(userProfile, "LegacyV1Base")
	makeFakeComfyDir(t, v1Base, "0.49.0")
	v1CfgDir := filepath.Join(appData, "ComfyUI")
	_ = os.MkdirAll(v1CfgDir, 0o755)
	_ = os.WriteFile(filepath.Join(v1CfgDir, "config.json"), []byte(`{"basePath":"`+filepath.ToSlash(v1Base)+`"}`), 0o644)

	discovered := DiscoverCommon("")
	v2Idx, v1Idx := -1, -1
	for idx, d := range discovered {
		if samePath(d.RootDir, rootAlpha) {
			v2Idx = idx
		}
		if samePath(d.RootDir, v1Base) {
			v1Idx = idx
		}
	}
	if v2Idx < 0 || v1Idx < 0 || v2Idx >= v1Idx {
		t.Fatalf("expected Desktop 2.0 (idx=%d) ranked ahead of legacy v1 Desktop (idx=%d)", v2Idx, v1Idx)
	}
}

func TestDesktopV2SharedModelsToggleAndPrimaryDirPriority(t *testing.T) {
	tmp, appData, localAppData, _, _ := isolateDesktopEnv(t)

	dataRoot := filepath.Join(localAppData, "Comfy-Desktop")
	sharedGlobal := filepath.Join(dataRoot, "ComfyUI-Shared", "models")
	extraDir := filepath.Join(tmp, "ExtraWeights")
	_ = os.MkdirAll(sharedGlobal, 0o755)
	_ = os.MkdirAll(extraDir, 0o755)

	instNoShared := filepath.Join(dataRoot, "ComfyUI-Installs", "no-shared")
	rootNoShared := filepath.Join(instNoShared, "ComfyUI")
	makeFakeComfyDir(t, rootNoShared, "0.51.0")

	instCustomPrimary := filepath.Join(dataRoot, "ComfyUI-Installs", "custom-primary")
	rootCustomPrimary := filepath.Join(instCustomPrimary, "ComfyUI")
	makeFakeComfyDir(t, rootCustomPrimary, "0.51.0")

	instOwnPrimary := filepath.Join(dataRoot, "ComfyUI-Installs", "own-primary")
	rootOwnPrimary := filepath.Join(instOwnPrimary, "ComfyUI")
	makeFakeComfyDir(t, rootOwnPrimary, "0.51.0")

	instInvalidPrimary := filepath.Join(dataRoot, "ComfyUI-Installs", "invalid-primary")
	rootInvalidPrimary := filepath.Join(instInvalidPrimary, "ComfyUI")
	makeFakeComfyDir(t, rootInvalidPrimary, "0.51.0")

	cfgDir := filepath.Join(appData, "Comfy Desktop")
	_ = os.MkdirAll(cfgDir, 0o755)
	settingsBytes, _ := json.Marshal(map[string]any{"modelsDirs": []string{sharedGlobal}})
	_ = os.WriteFile(filepath.Join(cfgDir, "settings.json"), settingsBytes, 0o644)

	installsBytes, _ := json.Marshal([]map[string]any{
		{
			"id":               "no-shared",
			"name":             "NoShared",
			"status":           "installed",
			"installPath":      instNoShared,
			"useSharedModels":  false,
			"modelDirsPrimary": sharedGlobal,
		},
		{
			"id":               "custom-primary",
			"name":             "CustomPrimary",
			"status":           "installed",
			"installPath":      instCustomPrimary,
			"useSharedModels":  true,
			"modelDirs":        []string{extraDir, filepath.Join(rootCustomPrimary, "models"), sharedGlobal},
			"modelDirsPrimary": extraDir,
		},
		{
			"id":               "own-primary",
			"name":             "OwnPrimary",
			"status":           "installed",
			"installPath":      instOwnPrimary,
			"useSharedModels":  true,
			"modelDirsPrimary": filepath.Join(rootOwnPrimary, "models"),
		},
		{
			"id":               "invalid-primary",
			"name":             "InvalidPrimary",
			"status":           "installed",
			"installPath":      instInvalidPrimary,
			"modelDirsPrimary": filepath.Join(tmp, "NotInList"),
		},
	})
	_ = os.WriteFile(filepath.Join(cfgDir, "installations.json"), installsBytes, 0o644)

	// Case 1: useSharedModels=false -> empty SharedModelsDirs, DownloadModelsDir falls back to own models.
	c1 := Inspect(rootNoShared, "")
	if len(c1.SharedModelsDirs) != 0 {
		t.Fatalf("useSharedModels=false must produce empty SharedModelsDirs, got %v", c1.SharedModelsDirs)
	}
	if !samePath(c1.DownloadModelsDir, c1.ModelsDir) {
		t.Fatalf("useSharedModels=false DownloadModelsDir = %q, want own %q", c1.DownloadModelsDir, c1.ModelsDir)
	}

	// Case 2: modelDirsPrimary in effective shared list -> wins; own models excluded & deduped from SharedModelsDirs.
	c2 := Inspect(rootCustomPrimary, "")
	if len(c2.SharedModelsDirs) != 2 || !samePath(c2.SharedModelsDirs[0], sharedGlobal) || !samePath(c2.SharedModelsDirs[1], extraDir) {
		t.Fatalf("custom-primary SharedModelsDirs = %v, want [%s, %s]", c2.SharedModelsDirs, sharedGlobal, extraDir)
	}
	if !samePath(c2.DownloadModelsDir, extraDir) {
		t.Fatalf("custom-primary DownloadModelsDir = %q, want %q", c2.DownloadModelsDir, extraDir)
	}

	// Case 3: modelDirsPrimary == own models -> downloads to own models while keeping shared dirs for scanning.
	c3 := Inspect(rootOwnPrimary, "")
	if !samePath(c3.DownloadModelsDir, c3.ModelsDir) {
		t.Fatalf("own-primary DownloadModelsDir = %q, want own %q", c3.DownloadModelsDir, c3.ModelsDir)
	}
	if len(c3.SharedModelsDirs) != 1 || !samePath(c3.SharedModelsDirs[0], sharedGlobal) {
		t.Fatalf("own-primary SharedModelsDirs = %v, want [%s]", c3.SharedModelsDirs, sharedGlobal)
	}

	// Case 4: modelDirsPrimary not in valid set -> falls back to SharedModelsDirs[0].
	c4 := Inspect(rootInvalidPrimary, "")
	if !samePath(c4.DownloadModelsDir, sharedGlobal) {
		t.Fatalf("invalid-primary DownloadModelsDir = %q, want shared %q", c4.DownloadModelsDir, sharedGlobal)
	}
}

func TestDesktopV2AdoptedInstance(t *testing.T) {
	tmp, appData, localAppData, _, _ := isolateDesktopEnv(t)

	appDir := filepath.Join(localAppData, "Programs", "Comfy Desktop")
	exePath := filepath.Join(appDir, "Comfy Desktop.exe")
	_ = os.MkdirAll(appDir, 0o755)
	_ = os.WriteFile(exePath, []byte("exe"), 0o644)

	dataRoot := filepath.Join(localAppData, "Comfy-Desktop")
	sharedModels := filepath.Join(dataRoot, "ComfyUI-Shared", "models")
	_ = os.MkdirAll(sharedModels, 0o755)

	// Adopted legacy basePath has custom_nodes + models (no main.py), while CoreDir has main.py + version.
	adoptedBase := filepath.Join(tmp, "LegacyDesktopData")
	_ = os.MkdirAll(filepath.Join(adoptedBase, "custom_nodes"), 0o755)
	_ = os.MkdirAll(filepath.Join(adoptedBase, "models"), 0o755)

	installPath := filepath.Join(dataRoot, "ComfyUI-Installs", "adopted-legacy")
	coreDir := filepath.Join(installPath, "ComfyUI")
	makeFakeComfyDir(t, coreDir, "0.52.1")

	// Also leave legacy v1 config.json pointing to adoptedBase to verify v2 takes precedence.
	v1CfgDir := filepath.Join(appData, "ComfyUI")
	_ = os.MkdirAll(v1CfgDir, 0o755)
	_ = os.WriteFile(filepath.Join(v1CfgDir, "config.json"), []byte(`{"basePath":"`+filepath.ToSlash(adoptedBase)+`"}`), 0o644)

	cfgDir := filepath.Join(appData, "Comfy Desktop")
	_ = os.MkdirAll(cfgDir, 0o755)
	installsBytes, _ := json.Marshal([]map[string]any{
		{
			"id":             "adopted-1",
			"name":           "Adopted Legacy",
			"sourceId":       "local",
			"status":         "installed",
			"installPath":    installPath,
			"adopted":        true,
			"adoptedBaseDir": adoptedBase,
		},
	})
	_ = os.WriteFile(filepath.Join(cfgDir, "installations.json"), installsBytes, 0o644)

	// Dropping installPath, CoreDir, or adoptedBase must ALL resolve to adoptedBase.
	for _, input := range []string{installPath, coreDir, adoptedBase} {
		resolved, ok := ResolveComfyRoot(input)
		if !ok || !samePath(resolved, adoptedBase) {
			t.Fatalf("ResolveComfyRoot(%q) = (%q, %v), want %q", input, resolved, ok, adoptedBase)
		}
	}

	inst := Inspect(adoptedBase, "")
	if inst.Kind != "Comfy Desktop" {
		t.Fatalf("adopted Kind = %q, want Comfy Desktop", inst.Kind)
	}
	if inst.Version != "0.52.1" {
		t.Fatalf("adopted Version = %q, want 0.52.1 (read from CoreDir)", inst.Version)
	}
	wantExtraYAML := filepath.Join(coreDir, "extra_model_paths.yaml")
	if !samePath(inst.ExtraPathsFile, wantExtraYAML) {
		t.Fatalf("adopted ExtraPathsFile = %q, want %q", inst.ExtraPathsFile, wantExtraYAML)
	}
	if !samePath(inst.DownloadModelsDir, sharedModels) || len(inst.SharedModelsDirs) != 1 || !samePath(inst.SharedModelsDirs[0], sharedModels) {
		t.Fatalf("adopted shared/download models unexpected: shared=%v dl=%q", inst.SharedModelsDirs, inst.DownloadModelsDir)
	}
	if len(inst.Launchers) == 0 || inst.Launchers[0].Label != "Comfy Desktop" || !samePath(inst.Launchers[0].Path, exePath) {
		t.Fatalf("expected Comfy Desktop primary launcher for adopted instance, got %+v", inst.Launchers)
	}
}

func TestInferComfyRootFromProcessCommandLine(t *testing.T) {
	tmp, _, localAppData, _, _ := isolateDesktopEnv(t)

	dataRoot := filepath.Join(localAppData, "Comfy-Desktop")
	sharedDir := filepath.Join(dataRoot, "ComfyUI-Shared")
	// Even if ComfyUI-Shared happens to look directory-rich (models + custom_nodes trap),
	// --input-directory / --output-directory must NEVER be treated as ComfyUI root.
	_ = os.MkdirAll(filepath.Join(sharedDir, "input"), 0o755)
	_ = os.MkdirAll(filepath.Join(sharedDir, "output"), 0o755)
	_ = os.MkdirAll(filepath.Join(sharedDir, "models"), 0o755)
	_ = os.MkdirAll(filepath.Join(sharedDir, "custom_nodes"), 0o755)

	instDir := filepath.Join(dataRoot, "ComfyUI-Installs", "main-inst")
	comfyRoot := filepath.Join(instDir, "ComfyUI")
	makeFakeComfyDir(t, comfyRoot, "0.51.0")

	// 1. Desktop 2.0 typical launch: relative `ComfyUI\main.py` + shared --input-directory / --output-directory.
	cmdV2 := `python.exe ComfyUI\main.py --input-directory "` + filepath.Join(sharedDir, "input") + `" --output-directory "` + filepath.Join(sharedDir, "output") + `" --port 8188`
	if got := inferComfyRootFromProcess(cmdV2, instDir); !samePath(got, comfyRoot) {
		t.Fatalf("inferComfyRootFromProcess(v2 shared input/output) = %q, want %q", got, comfyRoot)
	}

	// 2. --base-directory (both space and `=` forms) takes highest priority over main.py.
	adoptedBase := filepath.Join(tmp, "Adopted Base Dir")
	_ = os.MkdirAll(filepath.Join(adoptedBase, "custom_nodes"), 0o755)
	_ = os.MkdirAll(filepath.Join(adoptedBase, "models"), 0o755)

	cmdBaseSpace := `python.exe "` + filepath.Join(comfyRoot, "main.py") + `" --input-directory "` + filepath.Join(sharedDir, "input") + `" --base-directory "` + adoptedBase + `"`
	if got := inferComfyRootFromProcess(cmdBaseSpace, instDir); !samePath(got, adoptedBase) {
		t.Fatalf("inferComfyRootFromProcess(--base-directory space) = %q, want %q", got, adoptedBase)
	}

	cmdBaseEq := `python.exe "` + filepath.Join(comfyRoot, "main.py") + `" --base-directory="` + adoptedBase + `"`
	if got := inferComfyRootFromProcess(cmdBaseEq, instDir); !samePath(got, adoptedBase) {
		t.Fatalf("inferComfyRootFromProcess(--base-directory=) = %q, want %q", got, adoptedBase)
	}

	// 3. --user-directory still takes priority over main.py (v1 Desktop behavior).
	v1Base := filepath.Join(tmp, "V1UserBase")
	_ = os.MkdirAll(filepath.Join(v1Base, "custom_nodes"), 0o755)
	_ = os.MkdirAll(filepath.Join(v1Base, "models"), 0o755)
	cmdUserDir := `python.exe "` + filepath.Join(comfyRoot, "main.py") + `" --user-directory="` + filepath.Join(v1Base, "user") + `"`
	if got := inferComfyRootFromProcess(cmdUserDir, instDir); !samePath(got, v1Base) {
		t.Fatalf("inferComfyRootFromProcess(--user-directory=) = %q, want %q", got, v1Base)
	}

	// 4. Pass 3: cwd fallback when no flags or main.py path resolves.
	if got := inferComfyRootFromProcess(`python.exe -m comfy_runner`, comfyRoot); !samePath(got, comfyRoot) {
		t.Fatalf("inferComfyRootFromProcess(cwd fallback) = %q, want %q", got, comfyRoot)
	}
}
