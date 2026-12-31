package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/ui"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

func main() {
	applyOpsPath := flag.String("apply-ps-ops", "", "internal elevated PS deployment plan JSON")
	probePSPath := flag.String("probe-ps", "", "probe a Photoshop path or portable folder and print JSON")
	probeComfyPath := flag.String("probe-comfy", "", "probe a ComfyUI path (or 'auto') and print JSON")

	forceSetup := flag.Bool("setup", false, "open the installation/upgrade wizard")
	forceManage := flag.Bool("manage", false, "open the main manager window directly")
	installExtPath := flag.String("install-ext", "", "open a .hjps extension package for installation")
	showWhatsNew := flag.Bool("whats-new", false, "open the release highlights modal on startup")
	afterInstall := flag.Bool("after-install", false, "launched immediately after installation completes")
	afterUpdate := flag.Bool("after-update", false, "launched immediately after an in-place OTA update")
	updatedFrom := flag.String("updated-from", "", "previous version before OTA update")
	cleanupExe := flag.String("cleanup-exe", "", "cached update installer executable to delete after startup")

	applyOTAUpdate := flag.Bool("apply-ota-update", false, "internal headless in-place OTA binary applier")
	otaPackage := flag.String("ota-package", "", "downloaded OTA package (.dmg) path for macOS --apply-ota-update")
	otaTarget := flag.String("target", "", "target executable path for --apply-ota-update")
	parentPID := flag.Int("parent-pid", 0, "parent PID to wait for during --apply-ota-update")
	fromVersion := flag.String("from-version", "", "previous version passed to --apply-ota-update")

	uninstallApp := flag.Bool("uninstall-app", false, "uninstall the application cleanly")
	quiet := flag.Bool("quiet", false, "run --uninstall-app headlessly without UI")
	flag.Parse()

	// 1. Headless subcommands: never claim single-instance mutex or create GUI windows.
	if *applyOpsPath != "" {
		os.Exit(runElevatedOps(*applyOpsPath))
	}
	if *probePSPath != "" {
		os.Exit(runProbePS(*probePSPath))
	}
	if *probeComfyPath != "" {
		os.Exit(runProbeComfy(*probeComfyPath))
	}
	if *applyOTAUpdate {
		os.Exit(runApplyOTAUpdate(*otaTarget, *otaPackage, *parentPID, *fromVersion))
	}

	// 2. Application uninstaller (--uninstall-app [--quiet]): uses SetupMutex.
	if *uninstallApp {
		runUninstallFlow(*quiet)
		return
	}

	// Support both `--install-ext <path>` and positional `<file>.hjps` (OS double-click / Open With).
	pendingHJPS := strings.TrimSpace(*installExtPath)
	if pendingHJPS == "" {
		for _, arg := range flag.Args() {
			trimmed := strings.TrimSpace(arg)
			if strings.HasSuffix(strings.ToLower(trimmed), ".hjps") {
				pendingHJPS = trimmed
				break
			}
		}
	}

	// 3. Route between Installation/Upgrade Wizard (ModeSetup) and Main Manager (ModeMain).
	devCfg := devsource.Load()
	selfExe, _ := os.Executable()
	rec, _ := appinstall.ReadInstallRecord()
	mode := appinstall.DetectRunMode(appinstall.RunModeInput{
		ForceSetup:        *forceSetup,
		ForceManage:       *forceManage || pendingHJPS != "",
		AfterInstall:      *afterInstall,
		AfterUpdate:       *afterUpdate,
		DevEnabled:        devCfg.Enabled,
		SelfExe:           selfExe,
		DefaultInstallDir: appinstall.DefaultInstallDir(),
		Record:            rec,
	})

	if mode == appinstall.ModeSetup {
		runSetupWizard(rec)
		return
	}

	runMainManager(devCfg, selfExe, *afterInstall, *afterUpdate, *showWhatsNew, *updatedFrom, *cleanupExe, pendingHJPS)
}

func runApplyOTAUpdate(targetExe, packagePath string, parentPID int, fromVersion string) int {
	var err error
	if strings.TrimSpace(packagePath) != "" {
		err = appinstall.ApplyOTAUpdateWithPackage(targetExe, packagePath, parentPID, fromVersion, ui.AppVersion)
	} else {
		err = appinstall.ApplyOTAUpdate(targetExe, parentPID, fromVersion, ui.AppVersion)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "apply OTA update failed: %v\n", err)
		return 1
	}
	return 0
}

func hasAnyInstalledPSBridge() bool {
	for _, inst := range psdetect.DiscoverAll() {
		if strings.TrimSpace(inst.BridgeInstalledVersion) != "" {
			return true
		}
	}
	for _, dir := range userprefs.Load().CustomPSDirs {
		if inst, err := psdetect.AddFromPath(dir); err == nil && strings.TrimSpace(inst.BridgeInstalledVersion) != "" {
			return true
		}
	}
	return false
}

func runUninstallFlow(quiet bool) {
	var lockMu sync.Mutex
	releaseSetupLock, ok := acquireSetupSingleInstance(ui.UninstallWindowTitle)
	if !ok {
		os.Exit(0)
	}
	releaseCurrentSetupLock := func() {
		lockMu.Lock()
		defer lockMu.Unlock()
		if releaseSetupLock != nil {
			releaseSetupLock()
			releaseSetupLock = nil
		}
	}
	defer releaseCurrentSetupLock()

	requestCloseMain := func(timeout time.Duration) bool {
		return RequestRunningAppClose(ui.AppTitle, timeout)
	}

	if quiet {
		if err := appinstall.UninstallApp(appinstall.UninstallOptions{
			RemovePrefs:           false,
			RequestCloseApp:       requestCloseMain,
			RequestCloseCompanion: RequestCompanionClose,
			HasInstalledBridge:    hasAnyInstalledPSBridge,
		}); err != nil {
			fmt.Fprintf(os.Stderr, "quiet uninstall failed: %v\n", err)
			os.Exit(1)
		}
		os.Exit(0)
	}

	uninstallUI := ui.NewUninstallApp(ui.UninstallAppOptions{
		AppVersion:            ui.AppVersion,
		RequestCloseApp:       requestCloseMain,
		RequestCloseCompanion: RequestCompanionClose,
		HasInstalledBridge:    hasAnyInstalledPSBridge,
		ReleaseSetupLock:      releaseCurrentSetupLock,
	})

	mygo.App.WhenReady(func() {
		outline := ui.NewWindowOutline()
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           ui.UninstallWindowTitle,
			Width:           460,
			Height:          280,
			DisableResize:   true,
			DisableMaximize: true,
			BackgroundColor: "#0B0B0D",
			TitleBarStyle:   mygo.TitleBarHidden,
			TitleBarHeight:  44,
			Content:         mui.View(outline.Wrap(uninstallUI.View)),
		})
		win.SetWindowButtonsTheme(mygo.ThemeDark)
		if iconPNG := ui.WindowIconPNG(); len(iconPNG) > 0 {
			_ = win.SetIcon(iconPNG)
		}
		outline.Attach(win)
		uninstallUI.Win = win
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func runSetupWizard(existingRecord *appinstall.InstallRecord) {
	var lockMu sync.Mutex
	releaseSetupLock, ok := acquireSetupSingleInstance(ui.SetupWindowTitle)
	if !ok {
		os.Exit(0)
	}
	releaseCurrentSetupLock := func() {
		lockMu.Lock()
		defer lockMu.Unlock()
		if releaseSetupLock != nil {
			releaseSetupLock()
			releaseSetupLock = nil
		}
	}
	defer releaseCurrentSetupLock()

	setupUI := ui.NewSetupApp(ui.SetupAppOptions{
		AppVersion:       ui.AppVersion,
		ExistingRecord:   existingRecord,
		DefaultDir:       appinstall.DefaultInstallDir(),
		RequestCloseApp:  func(timeout time.Duration) bool { return RequestRunningAppClose(ui.AppTitle, timeout) },
		ReleaseSetupLock: releaseCurrentSetupLock,
	})

	mygo.App.WhenReady(func() {
		outline := ui.NewWindowOutline()
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           ui.SetupWindowTitle,
			Width:           520,
			Height:          380,
			DisableResize:   true,
			DisableMaximize: true,
			BackgroundColor: "#0B0B0D",
			TitleBarStyle:   mygo.TitleBarHidden,
			TitleBarHeight:  44,
			Content:         mui.View(outline.Wrap(setupUI.View)),
		})
		win.SetWindowButtonsTheme(mygo.ThemeDark)
		if iconPNG := ui.WindowIconPNG(); len(iconPNG) > 0 {
			_ = win.SetIcon(iconPNG)
		}
		outline.Attach(win)
		setupUI.Win = win
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func runMainManager(devCfg devsource.Config, selfExe string, afterInstall, afterUpdate, showWhatsNew bool, updatedFrom, cleanupExe, pendingHJPS string) {
	var lockMu sync.Mutex
	releaseLock, ok := acquireSingleInstanceWithHandoff(ui.AppTitle, afterUpdate || afterInstall)
	if !ok {
		if pendingHJPS != "" {
			handoffExternalHJPS(pendingHJPS, ui.AppTitle)
		}
		os.Exit(0)
	}
	releaseCurrentLock := func() {
		lockMu.Lock()
		defer lockMu.Unlock()
		if releaseLock != nil {
			releaseLock()
			releaseLock = nil
		}
	}
	reacquireCurrentLock := func() {
		lockMu.Lock()
		defer lockMu.Unlock()
		if releaseLock == nil {
			if rel, acquired := acquireSingleInstanceWithHandoff(ui.AppTitle, false); acquired {
				releaseLock = rel
			}
		}
	}
	defer releaseCurrentLock()

	go appinstall.EnsureInstallRecordIfDefault(selfExe, ui.AppVersion)
	go appinstall.CleanupAfterStartup(cleanupExe)
	if strings.TrimSpace(selfExe) != "" {
		go func(exe string) { _ = appinstall.RegisterHJPSFileAssociation(exe) }(selfExe)
	}

	bridgeBytes, _ := embeddedBridgeBinary()
	companionBytes := embeddedCompanionBinary()
	payload := psdeploy.PayloadSource{
		ZipBytes:              embeddedPluginZip(),
		BridgeBytes:           bridgeBytes,
		CompanionBytes:        companionBytes,
		CompanionVersion:      ui.AppVersion,
		RequestCloseCompanion: RequestCompanionClose,
	}
	if devCfg.Enabled && devCfg.PluginDistDir != "" {
		payload.DistDir = devCfg.PluginDistDir
	}
	if len(payload.BridgeBytes) == 0 {
		if candidate := findLocalBridgeArtifact(selfExe); candidate != "" {
			payload.BridgeFilePath = candidate
		}
	}
	if len(payload.CompanionBytes) == 0 {
		if candidate := findLocalCompanionArtifact(selfExe, psdeploy.CompanionExeName()); candidate != "" {
			payload.CompanionExePath = candidate
		}
	}

	app := ui.NewApp(devCfg, payload, false)
	qjsPath, qjsGzip := "", embeddedQjsDLLGzip()
	if len(qjsGzip) == 0 {
		qjsPath, qjsGzip = findLocalQjsArtifact(selfExe)
	}
	app.InitExtHost(qjsPath, qjsGzip)
	defer app.Close()
	app.ReleaseSingleInstance = releaseCurrentLock
	app.ReacquireSingleInstance = reacquireCurrentLock
	if afterUpdate {
		app.SetPostUpdateState(updatedFrom)
	} else if showWhatsNew {
		app.OpenWhatsNew()
	}
	if pendingHJPS != "" {
		app.QueueExternalHJPS(pendingHJPS)
	}
	stopExtListener := startExternalHJPSListener(func(path string) {
		app.OpenExternalHJPS(path)
	})
	defer stopExtListener()

	mygo.App.WhenReady(func() {
		outline := ui.NewWindowOutline()
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           ui.AppTitle,
			Width:           960,
			Height:          640,
			MinWidth:        840,
			MinHeight:       560,
			BackgroundColor: "#0B0B0D",
			TitleBarStyle:   mygo.TitleBarHidden,
			TitleBarHeight:  ui.TopBarHeight,
			Content:         mui.View(outline.Wrap(app.View)),
		})
		win.SetWindowButtonsTheme(mygo.ThemeDark)
		if iconPNG := ui.WindowIconPNG(); len(iconPNG) > 0 {
			_ = win.SetIcon(iconPNG)
		}
		outline.Attach(win)
		app.Win = win
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

func isElevatedPlanPathAllowed(planPath string) bool {
	absPlan, err := filepath.Abs(strings.TrimSpace(planPath))
	if err != nil {
		return false
	}
	if !strings.EqualFold(filepath.Base(absPlan), "plan.json") {
		return false
	}
	if fi, err := os.Lstat(absPlan); err != nil || fi.Mode()&os.ModeSymlink != 0 || fi.IsDir() {
		return false
	}
	parentDir := filepath.Dir(absPlan)
	parentName := strings.ToLower(filepath.Base(parentDir))
	if !strings.HasPrefix(parentName, "henji-ps-uac-") {
		return false
	}
	if pfi, err := os.Lstat(parentDir); err != nil || pfi.Mode()&os.ModeSymlink != 0 || !pfi.IsDir() {
		return false
	}
	// Accept either the elevated account's TempDir OR a standard (non-admin) Windows user's
	// AppData\Local\Temp\henji-ps-uac-*\plan.json so UAC runas under a separate admin account works.
	grandParent := filepath.Dir(parentDir)
	if absTmp, err := filepath.Abs(os.TempDir()); err == nil {
		if strings.EqualFold(filepath.Clean(grandParent), filepath.Clean(absTmp)) {
			return true
		}
	}
	normGP := strings.ToLower(filepath.ToSlash(filepath.Clean(grandParent)))
	if strings.HasSuffix(normGP, "/appdata/local/temp") || strings.HasSuffix(normGP, "/windows/temp") {
		return true
	}
	// On macOS, elevated root runs with a different $TMPDIR than the invoking user's
	// /var/folders/<2chars>/<hash>/T/ (or /private/var/folders/.../T or /tmp).
	if normGP == "/tmp" || normGP == "/private/tmp" {
		return true
	}
	trimmed := strings.TrimPrefix(normGP, "/private")
	if strings.HasPrefix(trimmed, "/var/folders/") && strings.HasSuffix(trimmed, "/t") {
		parts := strings.Split(strings.Trim(trimmed, "/"), "/")
		return len(parts) == 5 && parts[0] == "var" && parts[1] == "folders" && parts[4] == "t"
	}
	return false
}

func runElevatedOps(planPath string) int {
	if !isElevatedPlanPathAllowed(planPath) {
		fmt.Fprintf(os.Stderr, "refused elevated plan path outside UAC temp dir\n")
		return 1
	}
	raw, err := os.ReadFile(planPath)
	if err != nil {
		writeElevatedResult(planPath, nil, fmt.Errorf("读取安装计划失败：%w", err))
		return 1
	}
	var plan psdeploy.OpPlan
	if err := json.Unmarshal(raw, &plan); err != nil {
		writeElevatedResult(planPath, nil, fmt.Errorf("解析安装计划失败：%w", err))
		return 1
	}
	if err := psdeploy.ValidatePlanActionPaths(plan); err != nil {
		writeElevatedResult(planPath, nil, fmt.Errorf("安装计划校验失败：%w", err))
		return 1
	}

	// Production security hardening: when running an official `-tags embed_payload` build,
	// NEVER trust caller-supplied `DistDir` or `ZipPath` under UAC elevation — always deploy
	// strictly from our own embedded plugin archive.
	devCfg := devsource.Load()
	embedded := embeddedPluginZip()
	if len(embedded) > 0 && !devCfg.Enabled {
		plan.DistDir = ""
		plan.ZipPath = ""
		f, tmpErr := os.CreateTemp("", "henji-elevated-plugin-*.zip")
		if tmpErr != nil {
			writeElevatedResult(planPath, nil, fmt.Errorf("准备内置插件载荷失败：%w", tmpErr))
			return 1
		}
		tmpZipPath := f.Name()
		defer os.Remove(tmpZipPath)
		if _, werr := f.Write(embedded); werr != nil {
			_ = f.Close()
			writeElevatedResult(planPath, nil, fmt.Errorf("写入内置插件载荷失败：%w", werr))
			return 1
		}
		if cerr := f.Close(); cerr != nil {
			writeElevatedResult(planPath, nil, fmt.Errorf("写入内置插件载荷失败：%w", cerr))
			return 1
		}
		plan.ZipPath = tmpZipPath
	}

	if embeddedBridge, berr := embeddedBridgeBinary(); berr == nil && len(embeddedBridge) > 0 && !devCfg.Enabled {
		plan.BridgePath = ""
		plan.SkipBridgeVerify = false
		bridgePattern := "henji-elevated-bridge-*.8li"
		if runtime.GOOS == "darwin" {
			bridgePattern = "henji-elevated-bridge-*.zip"
		}
		bf, tmpErr := os.CreateTemp("", bridgePattern)
		if tmpErr != nil {
			writeElevatedResult(planPath, nil, fmt.Errorf("准备内置桥接插件失败：%w", tmpErr))
			return 1
		}
		tmpBridgePath := bf.Name()
		defer os.Remove(tmpBridgePath)
		if _, werr := bf.Write(embeddedBridge); werr != nil {
			_ = bf.Close()
			writeElevatedResult(planPath, nil, fmt.Errorf("写入内置桥接插件失败：%w", werr))
			return 1
		}
		if cerr := bf.Close(); cerr != nil {
			writeElevatedResult(planPath, nil, fmt.Errorf("写入内置桥接插件失败：%w", cerr))
			return 1
		}
		plan.BridgePath = tmpBridgePath
	}

	results, execErr := psdeploy.ExecutePlan(plan)
	writeElevatedResult(planPath, results, execErr)
	if execErr != nil {
		return 1
	}
	return 0
}

func writeElevatedResult(planPath string, results []psdeploy.OpResult, err error) {
	out := struct {
		Results []psdeploy.OpResult `json:"results"`
		Error   string              `json:"error,omitempty"`
	}{Results: results}
	if err != nil {
		out.Error = err.Error()
	}
	raw, _ := json.Marshal(out)
	_ = os.WriteFile(planPath+".result.json", raw, 0o644)
}

func findLocalBridgeArtifact(selfExe string) string {
	names := []string{"HenjiBridge.8li"}
	if runtime.GOOS == "darwin" {
		names = []string{"HenjiBridge.plugin.zip", "HenjiBridge.plugin", "HenjiBridge.8li"}
	}
	var existing []string
	seen := map[string]bool{}
	add := func(p string, allowDir bool) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		st, err := os.Stat(p)
		if err != nil || (st.IsDir() && !allowDir) {
			return
		}
		if abs, err := filepath.Abs(p); err == nil {
			p = abs
		}
		key := strings.ToLower(filepath.Clean(p))
		if seen[key] {
			return
		}
		seen[key] = true
		existing = append(existing, p)
	}
	if envPath := os.Getenv("HENJI_PS_BRIDGE_PATH"); envPath != "" {
		add(envPath, runtime.GOOS == "darwin" && strings.HasSuffix(strings.ToLower(envPath), ".plugin"))
	}
	if envDir := os.Getenv("HENJI_PS_BRIDGE_BUILD"); envDir != "" {
		for _, name := range names {
			add(filepath.Join(envDir, name), runtime.GOOS == "darwin" && strings.HasSuffix(name, ".plugin"))
		}
	}
	for _, name := range names {
		allowDir := runtime.GOOS == "darwin" && strings.HasSuffix(name, ".plugin")
		for _, p := range candidateLocalPaths(selfExe, name) {
			add(p, allowDir)
		}
	}
	// Pass 1: strictly prefer a local artifact that passes pinned bridge_manifest.json SHA-256 verification
	// so a stale build/HenjiBridge.8li can never shadow a verified payload/HenjiBridge.8li.
	for _, p := range existing {
		if psbridge.VerifyBridgeFile(runtime.GOOS, runtime.GOARCH, p) == nil {
			return p
		}
	}
	// Pass 2: fall back to the first existing candidate so callers still surface the exact hash mismatch error.
	if len(existing) > 0 {
		return existing[0]
	}
	return ""
}

func findLocalCompanionArtifact(selfExe, filename string) string {
	return findLocalCompanionPath(selfExe, filename, false)
}

func findLocalQjsArtifact(selfExe string) (dllPath string, dllGzip []byte) {
	rawName, gzName := "henji_qjs.dll", "henji_qjs.dll.gz"
	if runtime.GOOS == "darwin" {
		rawName, gzName = "libhenji_qjs.dylib", "libhenji_qjs.dylib.gz"
	}
	var candidates []string
	if envPath := strings.TrimSpace(os.Getenv("HENJI_QJS_DLL")); envPath != "" {
		candidates = append(candidates, envPath)
	}
	if strings.TrimSpace(selfExe) != "" {
		dir := filepath.Dir(selfExe)
		candidates = append(candidates,
			filepath.Join(dir, "qjs", rawName),
			filepath.Join(dir, rawName),
			filepath.Join(dir, "..", "build", "qjs", rawName),
			filepath.Join(dir, "cmd", "companion", "payload", gzName),
			filepath.Join(dir, "..", "cmd", "companion", "payload", gzName),
		)
	}
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(wd, "build", "qjs", rawName),
			filepath.Join(wd, "installer", "build", "qjs", rawName),
			filepath.Join(wd, "cmd", "companion", "payload", gzName),
			filepath.Join(wd, "installer", "cmd", "companion", "payload", gzName),
		)
	}
	for _, p := range candidates {
		st, err := os.Stat(p)
		if err != nil || st.IsDir() {
			continue
		}
		if strings.EqualFold(filepath.Ext(p), ".gz") {
			if data, rerr := os.ReadFile(p); rerr == nil && len(data) > 0 {
				return "", data
			}
			continue
		}
		if abs, err := filepath.Abs(p); err == nil {
			return abs, nil
		}
		return p, nil
	}
	return "", nil
}

func candidateLocalPaths(selfExe, filename string) []string {
	candidates := []string{
		filepath.Join("payload", filename),
		filepath.Join("build", filename),
	}
	if strings.TrimSpace(selfExe) != "" {
		dir := filepath.Dir(selfExe)
		candidates = append(candidates,
			filepath.Join(dir, "payload", filename),
			filepath.Join(dir, filename),
			filepath.Join(dir, "build", filename),
		)
	}
	return candidates
}

func findLocalCompanionPath(selfExe, filename string, allowDir bool) string {
	for _, p := range candidateLocalPaths(selfExe, filename) {
		st, err := os.Stat(p)
		if err != nil {
			continue
		}
		if st.IsDir() && !allowDir {
			continue
		}
		if abs, err := filepath.Abs(p); err == nil {
			return abs
		}
		return p
	}
	return ""
}

func runProbePS(target string) int {
	inst, err := psdetect.AddFromPath(target)
	if err != nil {
		fmt.Fprintf(os.Stderr, "probe failed: %v\n", err)
		return 1
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(inst)
	return 0
}

func runProbeComfy(target string) int {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if target == "auto" {
		_ = enc.Encode(comfydetect.DiscoverCommon(""))
		return 0
	}
	res := comfydetect.ProbeComfyRoots(context.Background(), target, comfydetect.DefaultProbeOptions())
	if len(res.Candidates) == 0 {
		fmt.Fprintf(os.Stderr, "probe comfy failed (%s): %s\n", res.Reason, res.Message)
		return 1
	}
	if len(res.Candidates) == 1 {
		_ = enc.Encode(comfydetect.Inspect(res.Candidates[0].RootDir, ""))
		return 0
	}
	_ = enc.Encode(res)
	return 0
}
