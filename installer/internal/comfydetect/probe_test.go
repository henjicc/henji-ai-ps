package comfydetect

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func makeCoreComfyDir(t *testing.T, dir, version string) {
	t.Helper()
	makeFakeComfyDir(t, dir, version)
	for _, f := range []string{"folder_paths.py", "nodes.py", "execution.py", "server.py"} {
		if err := os.WriteFile(filepath.Join(dir, f), []byte("# synthetic "+f+"\n"), 0o644); err != nil {
			t.Fatalf("write %s: %v", f, err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "comfy", "model_management.py"), []byte("# synthetic\n"), 0o644); err != nil {
		t.Fatalf("write model_management.py: %v", err)
	}
}

func TestProbeComfyRootsDeepPacksAndRanking(t *testing.T) {
	tmp, _, _, _, _ := isolateDesktopEnv(t)
	outer := filepath.Join(tmp, "AIWorkspace")

	// 1. Double-nested third-party pack (e.g. 秋叶/绘世) with custom embedded python/ + exe launcher.
	akiRoot := filepath.Join(outer, "秋叶整合包", "ComfyUI-aki-v1.6")
	makeCoreComfyDir(t, akiRoot, "0.52.0")
	_ = os.MkdirAll(filepath.Join(akiRoot, "python"), 0o755)
	_ = os.WriteFile(filepath.Join(akiRoot, "python", "python.exe"), []byte("py"), 0o644)
	_ = os.WriteFile(filepath.Join(akiRoot, "A绘世启动器.exe"), []byte("exe"), 0o644)

	// 2. Stability Matrix layout (depth 4 from outer) with ComfyUI-Henjicc installed.
	smBase := filepath.Join(outer, "StabilityMatrix")
	_ = os.MkdirAll(smBase, 0o755)
	_ = os.WriteFile(filepath.Join(smBase, "StabilityMatrix.exe"), []byte("exe"), 0o644)
	smRoot := filepath.Join(smBase, "Data", "Packages", "ComfyUI")
	makeCoreComfyDir(t, smRoot, "0.51.0")
	_ = os.MkdirAll(filepath.Join(smRoot, "custom_nodes", HenjiccNodeDirName), 0o755)

	// 3. Pinokio layout (core directory named "app", not "ComfyUI").
	pinokioRoot := filepath.Join(outer, "pinokio", "api", "comfy.git", "app")
	makeCoreComfyDir(t, pinokioRoot, "0.50.0")

	// 4. False-positive traps that must be rejected or pruned.
	_ = os.MkdirAll(filepath.Join(outer, "ComfyUI-Shared", "models"), 0o755)
	_ = os.MkdirAll(filepath.Join(outer, "ComfyUI-Shared", "custom_nodes"), 0o755)
	_ = os.MkdirAll(filepath.Join(outer, "UnrelatedBackup", "models"), 0o755)
	_ = os.MkdirAll(filepath.Join(outer, "UnrelatedBackup", "custom_nodes"), 0o755)
	makeCoreComfyDir(t, filepath.Join(outer, "node_modules", "fake-comfy"), "0.1.0")

	// Mark Pinokio instance as running so it must rank #1, followed by Henjicc-installed Stability Matrix #2.
	discoverRunningFn = func() []RunningComfy {
		return []RunningComfy{{PID: 42, RootDir: pinokioRoot, Endpoint: "http://127.0.0.1:8188", Port: 8188}}
	}

	res := ProbeComfyRoots(context.Background(), outer, DefaultProbeOptions())
	if len(res.Candidates) != 3 {
		t.Fatalf("expected exactly 3 real ComfyUI candidates (traps excluded), got %d: %+v", len(res.Candidates), res.Candidates)
	}
	if !samePath(res.Candidates[0].RootDir, pinokioRoot) || !res.Candidates[0].Running || res.Candidates[0].Kind != "Pinokio 整合环境" {
		t.Fatalf("expected running Pinokio ranked #1, got %+v", res.Candidates[0])
	}
	if !samePath(res.Candidates[1].RootDir, smRoot) || !res.Candidates[1].HenjiccInstalled || res.Candidates[1].Kind != "Stability Matrix" {
		t.Fatalf("expected Henjicc-installed Stability Matrix ranked #2, got %+v", res.Candidates[1])
	}
	if !samePath(res.Candidates[2].RootDir, akiRoot) || res.Candidates[2].Kind != "整合包环境" {
		t.Fatalf("expected integrated pack ranked #3, got %+v", res.Candidates[2])
	}

	// Integrated pack launchers must include both the exe launcher and python/python.exe fallback.
	launchers := DiscoverLaunchers(akiRoot)
	var hasExe, hasPackPy bool
	for _, l := range launchers {
		if l.Kind == "exe" && filepath.Base(l.Path) == "A绘世启动器.exe" {
			hasExe = true
		}
		if l.Kind == "python" && samePath(l.Path, filepath.Join(akiRoot, "python", "python.exe")) {
			hasPackPy = true
		}
	}
	if !hasExe || !hasPackPy {
		t.Fatalf("expected integrated pack exe & python/python.exe launchers, got %+v", launchers)
	}
}

func TestProbeComfyRootsUpwardWalkAndLaunchScript(t *testing.T) {
	tmp, _, _, _, _ := isolateDesktopEnv(t)

	// 1. Upward walk from interior folders (custom_nodes, custom_nodes/<pack>, models/checkpoints).
	comfyRoot := filepath.Join(tmp, "MyClone")
	makeCoreComfyDir(t, comfyRoot, "0.52.0")
	nodeSub := filepath.Join(comfyRoot, "custom_nodes", "SomeCustomPack")
	ckptSub := filepath.Join(comfyRoot, "models", "checkpoints")
	_ = os.MkdirAll(nodeSub, 0o755)
	_ = os.MkdirAll(ckptSub, 0o755)

	for _, picked := range []string{
		filepath.Join(comfyRoot, "custom_nodes"),
		nodeSub,
		filepath.Join(comfyRoot, "models"),
		ckptSub,
	} {
		res := ProbeComfyRoots(context.Background(), picked, DefaultProbeOptions())
		if len(res.Candidates) != 1 || !samePath(res.Candidates[0].RootDir, comfyRoot) {
			t.Fatalf("ProbeComfyRoots(%q) = %+v, want single root %q", picked, res.Candidates, comfyRoot)
		}
	}

	// 2. Launch script parsing resolves a deeply nested core directory even beyond BFS depth.
	wrapper := filepath.Join(tmp, "DeepPack")
	deepCore := filepath.Join(wrapper, "l1", "l2", "l3", "l4", "l5", "l6", "core")
	makeCoreComfyDir(t, deepCore, "0.52.0")
	batPath := filepath.Join(wrapper, "start_pack.bat")
	batBody := "@echo off\r\ncd /d \"%~dp0l1\\l2\\l3\\l4\\l5\\l6\\core\"\r\npython main.py --port 8195\r\n"
	if err := os.WriteFile(batPath, []byte(batBody), 0o644); err != nil {
		t.Fatalf("write bat: %v", err)
	}

	// Works both when picking the wrapper folder and when picking the .bat script directly.
	for _, input := range []string{wrapper, batPath} {
		res := ProbeComfyRoots(context.Background(), input, ProbeOptions{MaxDepth: 2})
		if len(res.Candidates) != 1 || !samePath(res.Candidates[0].RootDir, deepCore) {
			t.Fatalf("ProbeComfyRoots(%q) = %+v, want deep core %q", input, res.Candidates, deepCore)
		}
	}
}

func TestProbeComfyRootsFailureDiagnosticsAndDataDirKind(t *testing.T) {
	tmp, _, _, _, _ := isolateDesktopEnv(t)

	// 1. Empty directory.
	emptyDir := filepath.Join(tmp, "EmptyFolder")
	_ = os.MkdirAll(emptyDir, 0o755)
	if res := ProbeComfyRoots(context.Background(), emptyDir, DefaultProbeOptions()); res.Reason != ProbeFailEmptyDir || len(res.Candidates) != 0 {
		t.Fatalf("empty dir probe = %+v, want ProbeFailEmptyDir", res)
	}

	// 2. Models-only directory.
	modelsOnly := filepath.Join(tmp, "SharedWeights")
	_ = os.MkdirAll(filepath.Join(modelsOnly, "checkpoints"), 0o755)
	_ = os.MkdirAll(filepath.Join(modelsOnly, "loras"), 0o755)
	if res := ProbeComfyRoots(context.Background(), modelsOnly, DefaultProbeOptions()); res.Reason != ProbeFailModelsDir || len(res.Candidates) != 0 {
		t.Fatalf("models-only dir probe = %+v, want ProbeFailModelsDir", res)
	}

	// 3. SD WebUI / Forge directory.
	webuiDir := filepath.Join(tmp, "stable-diffusion-webui")
	_ = os.MkdirAll(filepath.Join(webuiDir, "modules"), 0o755)
	_ = os.WriteFile(filepath.Join(webuiDir, "webui.py"), []byte("# webui\n"), 0o644)
	if res := ProbeComfyRoots(context.Background(), webuiDir, DefaultProbeOptions()); res.Reason != ProbeFailWebUIDir || len(res.Candidates) != 0 {
		t.Fatalf("webui dir probe = %+v, want ProbeFailWebUIDir", res)
	}

	// 4. Budget truncation reports ProbeFailLimitReached.
	wideDir := filepath.Join(tmp, "WideFolder")
	for _, sub := range []string{"a", "b", "c", "d", "e"} {
		_ = os.MkdirAll(filepath.Join(wideDir, sub, "nested"), 0o755)
	}
	if res := ProbeComfyRoots(context.Background(), wideDir, ProbeOptions{MaxDepth: 3, MaxDirs: 2}); !res.Truncated || res.Reason != ProbeFailLimitReached {
		t.Fatalf("truncated probe = %+v, want Truncated + ProbeFailLimitReached", res)
	}

	// 5. Separated ComfyUI data root (no main.py, has comfy.settings.json) must NOT be mislabeled as 模拟测试目录.
	dataRoot := filepath.Join(tmp, "SeparatedComfyData")
	_ = os.MkdirAll(filepath.Join(dataRoot, "custom_nodes"), 0o755)
	_ = os.MkdirAll(filepath.Join(dataRoot, "models", "checkpoints"), 0o755)
	_ = os.MkdirAll(filepath.Join(dataRoot, "user", "default"), 0o755)
	_ = os.WriteFile(filepath.Join(dataRoot, "user", "default", "comfy.settings.json"), []byte(`{}`), 0o644)

	res := ProbeComfyRoots(context.Background(), tmp, ProbeOptions{MaxDepth: 2})
	var foundData *ComfyCandidate
	for i := range res.Candidates {
		if samePath(res.Candidates[i].RootDir, dataRoot) {
			foundData = &res.Candidates[i]
			break
		}
	}
	if foundData == nil {
		t.Fatalf("expected separated ComfyUI data dir to be discovered, got %+v", res.Candidates)
	}
	if foundData.Kind != "ComfyUI 数据目录" {
		t.Fatalf("separated data dir Kind = %q, want ComfyUI 数据目录", foundData.Kind)
	}
}

func TestDiscoverCommonAutoScanDrivesAndThirdPartyManagers(t *testing.T) {
	tmp, appData, _, userProfile, _ := isolateDesktopEnv(t)

	// 1. Stability Matrix settings.json pointing to custom LibraryDir.
	smLib := filepath.Join(tmp, "CustomSMLib")
	smComfy := filepath.Join(smLib, "Packages", "ComfyUI")
	makeCoreComfyDir(t, smComfy, "0.52.0")
	smCfgDir := filepath.Join(appData, "StabilityMatrix")
	_ = os.MkdirAll(smCfgDir, 0o755)
	smCfgBytes, _ := json.Marshal(map[string]any{"LibraryDir": smLib})
	_ = os.WriteFile(filepath.Join(smCfgDir, "settings.json"), smCfgBytes, 0o644)

	// 2. Pinokio API ComfyUI app under user home.
	pinokioComfy := filepath.Join(userProfile, "pinokio", "api", "comfyui.git", "app")
	makeCoreComfyDir(t, pinokioComfy, "0.51.0")

	// 3. Synthetic fixed drive containing a double-nested pack and an AI-container clone.
	fakeDrive := filepath.Join(tmp, "FakeDriveE")
	nestedAki := filepath.Join(fakeDrive, "ComfyUI-aki-v1.6", "ComfyUI-aki-v1.6")
	makeCoreComfyDir(t, nestedAki, "0.52.0")
	aiClone := filepath.Join(fakeDrive, "AI", "ComfyUI-dev")
	makeCoreComfyDir(t, aiClone, "0.52.0")
	listFixedDriveRootsFn = func() []string { return []string{fakeDrive} }

	discovered := DiscoverCommon("")
	hasRoot := func(target string) bool {
		for _, inst := range discovered {
			if samePath(inst.RootDir, target) {
				return true
			}
		}
		return false
	}

	if !hasRoot(smComfy) {
		t.Fatalf("DiscoverCommon missed Stability Matrix ComfyUI %q; got %+v", smComfy, discovered)
	}
	if !hasRoot(pinokioComfy) {
		t.Fatalf("DiscoverCommon missed Pinokio ComfyUI %q; got %+v", pinokioComfy, discovered)
	}
	if runtime.GOOS == "windows" {
		if !hasRoot(nestedAki) {
			t.Fatalf("DiscoverCommon missed double-nested drive pack %q; got %+v", nestedAki, discovered)
		}
		if !hasRoot(aiClone) {
			t.Fatalf("DiscoverCommon missed AI container clone %q; got %+v", aiClone, discovered)
		}
	}
}
