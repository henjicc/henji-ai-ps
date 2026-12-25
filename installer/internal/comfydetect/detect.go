package comfydetect

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	HenjiccNodeDirName = "ComfyUI-Henjicc"
	DefaultEndpoint    = "http://127.0.0.1:8188"
)

// Package-level shortcut resolver hook so unit tests can stub `.lnk` resolution
// without invoking PowerShell.
var resolveShortcutFn = resolveShortcut

// RunningComfy describes a live ComfyUI process discovered from the OS process table.
type RunningComfy struct {
	PID             uint32 `json:"pid"`
	RootDir         string `json:"rootDir"`
	Endpoint        string `json:"endpoint"`
	Port            int    `json:"port"`
	CommandLine     string `json:"commandLine"`
	BridgeAvailable bool   `json:"bridgeAvailable"`
	LiveVersion     string `json:"liveVersion,omitempty"`
}

// ComfyInstance represents a discovered or user-selected ComfyUI installation.
type ComfyInstance struct {
	RootDir            string              `json:"rootDir"`
	Kind               string              `json:"kind"`
	Version            string              `json:"version"`
	CustomNodesDir     string              `json:"customNodesDir"`
	ModelsDir          string              `json:"modelsDir"`
	DownloadModelsDir  string              `json:"downloadModelsDir,omitempty"`
	SharedModelsDirs   []string            `json:"sharedModelsDirs,omitempty"`
	DesktopInstallName string              `json:"desktopInstallName,omitempty"`
	ExtraPathsFile     string              `json:"extraPathsFile"`
	WorkflowStoreDir   string              `json:"workflowStoreDir"`
	HenjiccDir         string              `json:"henjiccDir"`
	HenjiccInstalled   bool                `json:"henjiccInstalled"`
	HenjiccVersion     string              `json:"henjiccVersion"`
	HenjiccHasGit      bool                `json:"henjiccHasGit"`
	Endpoint           string              `json:"endpoint"`
	EndpointSource     string              `json:"endpointSource,omitempty"` // "运行进程" | "启动脚本" | "桌面配置" | "手动配置" | "默认"
	Running            bool                `json:"running"`
	BridgeAvailable    bool                `json:"bridgeAvailable"`
	Launchers          []LauncherCandidate `json:"launchers,omitempty"`
	SelectedLauncher   string              `json:"selectedLauncher,omitempty"`
}

// ResolveComfyRoot normalizes an arbitrary folder, executable, or `.lnk` shortcut
// into the persistent ComfyUI root directory. For official Comfy Desktop 2.0 and
// ComfyUI Desktop v1, program paths, shortcuts, container directories, and adopted
// instance directories automatically redirect to the active persistent root.
func ResolveComfyRoot(inputPath string) (string, bool) {
	cleaned := strings.TrimSpace(strings.Trim(inputPath, `"`))
	if cleaned == "" {
		return "", false
	}

	v2, hasV2 := DetectDesktopV2()

	if strings.EqualFold(filepath.Ext(cleaned), ".lnk") {
		origBase := strings.ToLower(filepath.Base(cleaned))
		if target, err := resolveShortcutFn(cleaned); err == nil && strings.TrimSpace(target) != "" {
			cleaned = strings.TrimSpace(target)
		} else if origBase == "comfy desktop.lnk" || origBase == "comfy.lnk" {
			if root, ok := firstValidDesktopV2Root(v2); ok {
				return root, true
			}
		}
	}

	st, err := os.Stat(cleaned)
	if err != nil {
		return "", false
	}

	// Official Comfy Desktop 2.0: redirect program dir / Comfy Desktop.exe to most recent local instance.
	if isDesktopV2ProgramPath(cleaned, v2) {
		if root, ok := firstValidDesktopV2Root(v2); ok {
			return root, true
		}
	}

	// Official ComfyUI Desktop v1: redirect program dir / ComfyUI.exe to persistent basePath.
	if isDesktopProgramPath(cleaned) {
		if desk, ok := DetectDesktop(); ok && desk.BasePath != "" && dirExists(desk.BasePath) {
			return cleanAbs(desk.BasePath), true
		}
	}

	dir := cleaned
	if !st.IsDir() {
		dir = filepath.Dir(cleaned)
	}
	absDir := cleanAbs(dir)

	// Official Comfy Desktop 2.0 adopted instances: redirect installPath / CoreDir to adoptedBaseDir.
	if hasV2 {
		if root, ok := redirectAdoptedDesktopV2(absDir, v2); ok {
			return root, true
		}
	}

	// Official Comfy Desktop 2.0 container directories (`Comfy-Desktop` / `ComfyUI-Installs`):
	// prefer most recent matching instance from installations.json, else first subdir with ComfyUI/main.py.
	if !isComfyRoot(absDir) && isDesktopV2ContainerDir(absDir, v2) {
		if hasV2 {
			for _, inst := range v2.Installs {
				if !dirExists(inst.RootDir) {
					continue
				}
				if isPathUnder(inst.InstallPath, absDir) || isPathUnder(inst.RootDir, absDir) || isPathUnder(inst.CoreDir, absDir) {
					return cleanAbs(inst.RootDir), true
				}
			}
		}
		if root, ok := scanFirstInstallInContainer(absDir); ok {
			return root, true
		}
	}

	candidates := []string{
		dir,
		filepath.Join(dir, "ComfyUI"),
		filepath.Join(dir, "resources", "ComfyUI"),
		filepath.Join(dir, "Contents", "Resources", "ComfyUI"),
	}
	for _, cand := range candidates {
		if isComfyRoot(cand) {
			if hasV2 {
				if root, ok := redirectAdoptedDesktopV2(cleanAbs(cand), v2); ok {
					return root, true
				}
			}
			// If candidate is Desktop v1's bundled resources/ComfyUI, still prefer persistent basePath.
			if isDesktopProgramPath(cand) {
				if desk, ok := DetectDesktop(); ok && desk.BasePath != "" && dirExists(desk.BasePath) {
					return cleanAbs(desk.BasePath), true
				}
			}
			return cleanAbs(cand), true
		}
	}
	return "", false
}

func firstValidDesktopV2Root(v2 DesktopV2Info) (string, bool) {
	for _, inst := range v2.Installs {
		if inst.RootDir != "" && dirExists(inst.RootDir) {
			return cleanAbs(inst.RootDir), true
		}
	}
	return "", false
}

func redirectAdoptedDesktopV2(absDir string, v2 DesktopV2Info) (string, bool) {
	for _, inst := range v2.Installs {
		if !inst.Adopted || inst.AdoptedBaseDir == "" || !dirExists(inst.AdoptedBaseDir) {
			continue
		}
		if (inst.InstallPath != "" && samePath(absDir, inst.InstallPath)) ||
			(inst.CoreDir != "" && samePath(absDir, inst.CoreDir)) ||
			samePath(absDir, inst.RootDir) {
			return cleanAbs(inst.AdoptedBaseDir), true
		}
	}
	return "", false
}

func isDesktopV2ContainerDir(absDir string, v2 DesktopV2Info) bool {
	if strings.EqualFold(filepath.Base(absDir), "ComfyUI-Installs") {
		return true
	}
	if dirExists(filepath.Join(absDir, "ComfyUI-Installs")) {
		return true
	}
	if v2.DataRoot != "" && samePath(absDir, v2.DataRoot) {
		return true
	}
	if v2.InstallDir != "" && samePath(absDir, v2.InstallDir) {
		return true
	}
	return false
}

func scanFirstInstallInContainer(containerDir string) (string, bool) {
	scanBase := containerDir
	if sub := filepath.Join(containerDir, "ComfyUI-Installs"); dirExists(sub) {
		scanBase = sub
	}
	entries, err := os.ReadDir(scanBase)
	if err != nil {
		return "", false
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		instDir := filepath.Join(scanBase, ent.Name())
		comfySub := filepath.Join(instDir, "ComfyUI")
		if fileExists(filepath.Join(comfySub, "main.py")) {
			return cleanAbs(comfySub), true
		}
		if fileExists(filepath.Join(instDir, "main.py")) && isComfyRoot(instDir) {
			return cleanAbs(instDir), true
		}
	}
	return "", false
}

// inferComfyRootFromProcess extracts the ComfyUI root directory from a process
// command line and working directory in strict priority order:
// Pass 1: --base-directory (highest) and --user-directory (supports `=value` and space forms).
//
//	Never treats --input-directory / --output-directory as ComfyUI root because
//	Comfy Desktop 2.0 points them to ComfyUI-Shared/input|output.
//
// Pass 2: main.py script argument (resolving relative paths like `ComfyUI\main.py` against cwd).
// Pass 3: process cwd fallback.
func inferComfyRootFromProcess(cmdLine, cwd string) string {
	tokens := splitCommandTokens(cmdLine)
	resolveAgainstCWD := func(p string) string {
		cleaned := strings.TrimSpace(strings.Trim(p, `"'`))
		if cleaned == "" {
			return ""
		}
		if !isAbsAnyPath(cleaned) && strings.TrimSpace(cwd) != "" {
			slash := strings.ReplaceAll(filepath.ToSlash(cleaned), `\`, "/")
			return filepath.Join(cwd, filepath.FromSlash(slash))
		}
		return cleaned
	}

	// Pass 1a: --base-directory directly names the persistent ComfyUI base directory.
	for i := 0; i < len(tokens); i++ {
		tok := strings.Trim(tokens[i], `"'`)
		lowTok := strings.ToLower(tok)
		if lowTok == "--base-directory" && i+1 < len(tokens) {
			val := resolveAgainstCWD(tokens[i+1])
			if root, ok := ResolveComfyRoot(val); ok {
				return root
			}
			i++
		} else if strings.HasPrefix(lowTok, "--base-directory=") {
			val := resolveAgainstCWD(tok[len("--base-directory="):])
			if root, ok := ResolveComfyRoot(val); ok {
				return root
			}
		}
	}

	// Pass 1b: --user-directory points to `<basePath>/user`.
	for i := 0; i < len(tokens); i++ {
		tok := strings.Trim(tokens[i], `"'`)
		lowTok := strings.ToLower(tok)
		if lowTok == "--user-directory" && i+1 < len(tokens) {
			val := resolveAgainstCWD(tokens[i+1])
			parent := filepath.Dir(filepath.Clean(val))
			if root, ok := ResolveComfyRoot(parent); ok {
				return root
			}
			i++
		} else if strings.HasPrefix(lowTok, "--user-directory=") {
			val := resolveAgainstCWD(tok[len("--user-directory="):])
			parent := filepath.Dir(filepath.Clean(val))
			if root, ok := ResolveComfyRoot(parent); ok {
				return root
			}
		}
	}

	// Pass 2: main.py argument (relative paths joined with cwd).
	for _, tok := range tokens {
		clean := strings.Trim(tok, `"'`)
		slash := strings.ReplaceAll(filepath.ToSlash(clean), `\`, "/")
		low := strings.ToLower(slash)
		if low == "main.py" || strings.HasSuffix(low, "/main.py") {
			candidate := clean
			if !isAbsAnyPath(candidate) && strings.TrimSpace(cwd) != "" {
				candidate = filepath.Join(cwd, filepath.FromSlash(slash))
			}
			dir := filepath.Dir(candidate)
			if root, ok := ResolveComfyRoot(dir); ok {
				return root
			}
		}
	}

	// Pass 3: cwd fallback.
	if strings.TrimSpace(cwd) != "" {
		if root, ok := ResolveComfyRoot(cwd); ok {
			return root
		}
	}
	return ""
}

// InitSandboxRoot initializes a minimal isolated ComfyUI test directory so
// developers can safely exercise installer operations without touching main ComfyUI.
func InitSandboxRoot(dir string) (string, error) {
	abs, err := filepath.Abs(strings.TrimSpace(dir))
	if err != nil {
		return "", err
	}
	for _, sub := range []string{
		"custom_nodes",
		filepath.Join("models", "diffusion_models"),
		filepath.Join("models", "text_encoders"),
		filepath.Join("models", "vae"),
		filepath.Join("models", "loras"),
		filepath.Join("models", "model_patches"),
		filepath.Join("user", "default", "henjicc", "ps_workflows"),
	} {
		if err := os.MkdirAll(filepath.Join(abs, sub), 0o755); err != nil {
			return "", err
		}
	}
	verFile := filepath.Join(abs, "comfyui_version.py")
	if _, err := os.Stat(verFile); os.IsNotExist(err) {
		_ = os.WriteFile(verFile, []byte("__version__ = \"0.49.0\"\n"), 0o644)
	}
	return abs, nil
}

// CandidateFromInstance builds a lightweight picker candidate summary from an inspected instance.
func CandidateFromInstance(inst ComfyInstance) ComfyCandidate {
	conf := evaluateComfyDir(inst.RootDir, true)
	if conf == ConfidenceNone {
		conf = ConfidenceDataOnly
	}
	return ComfyCandidate{
		RootDir:          inst.RootDir,
		Kind:             inst.Kind,
		Version:          inst.Version,
		Confidence:       conf,
		Running:          inst.Running,
		HenjiccInstalled: inst.HenjiccInstalled,
		DesktopName:      inst.DesktopInstallName,
		ModTime:          candidateModTime(inst.RootDir),
	}
}

type endpointProbeResult struct {
	running  bool
	bridgeOK bool
	liveVer  string
}

// Inspect reads directory layout, ComfyUI version, ComfyUI-Henjicc state (.git
// protection included), discovered launchers, and resolves the live or configured endpoint.
// Pass explicitEndpoint="" to allow automatic detection from live processes & launch scripts.
func Inspect(rootDir, explicitEndpoint string) ComfyInstance {
	return InspectWithPreference(rootDir, explicitEndpoint, "")
}

// InspectWithPreference inspects rootDir while honoring an optional saved launcher path.
func InspectWithPreference(rootDir, explicitEndpoint, preferredLauncher string) ComfyInstance {
	return inspectWithContext(rootDir, explicitEndpoint, preferredLauncher, nil, false, nil)
}

func inspectWithContext(
	rootDir, explicitEndpoint, preferredLauncher string,
	runningProcs []RunningComfy,
	hasRunningSnapshot bool,
	probeCache map[string]endpointProbeResult,
) ComfyInstance {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		absRoot = rootDir
	}

	probeEndpointCached := func(ep string) (bool, bool, string) {
		norm := strings.TrimRight(strings.TrimSpace(ep), "/")
		if norm == "" {
			return false, false, ""
		}
		if probeCache != nil {
			if cached, ok := probeCache[norm]; ok {
				return cached.running, cached.bridgeOK, cached.liveVer
			}
		}
		r, b, v := ProbeEndpoint(norm)
		if probeCache != nil {
			probeCache[norm] = endpointProbeResult{running: r, bridgeOK: b, liveVer: v}
		}
		return r, b, v
	}

	customNodes := filepath.Join(absRoot, "custom_nodes")
	modelsDir := filepath.Join(absRoot, "models")
	downloadModelsDir := modelsDir
	var sharedModelsDirs []string
	desktopInstallName := ""
	extraPaths := filepath.Join(absRoot, "extra_model_paths.yaml")
	wfStore := filepath.Join(absRoot, "user", "default", "henjicc", "ps_workflows")
	henjiccDir := filepath.Join(customNodes, HenjiccNodeDirName)

	_, v2Inst, isDesktopV2 := matchDesktopV2(absRoot)
	var desk DesktopInfo
	var isDesktopV1 bool

	if isDesktopV2 {
		// Never touch Comfy Desktop's auto-overwritten `instance-model-paths/*.yaml`
		// or `shared_model_paths.yaml`; user mounts always go to `<CoreDir>/extra_model_paths.yaml`.
		coreDir := v2Inst.CoreDir
		if coreDir == "" {
			coreDir = absRoot
		}
		extraPaths = filepath.Join(coreDir, "extra_model_paths.yaml")
		if v2Inst.DownloadModelsDir != "" {
			downloadModelsDir = v2Inst.DownloadModelsDir
		}
		if len(v2Inst.SharedModelsDirs) > 0 {
			sharedModelsDirs = append([]string(nil), v2Inst.SharedModelsDirs...)
		}
		desktopInstallName = v2Inst.Name
	} else {
		var hasDesk bool
		desk, hasDesk = DetectDesktop()
		isDesktopV1 = hasDesk && ((desk.BasePath != "" && samePath(desk.BasePath, absRoot)) || (desk.CoreDir != "" && samePath(desk.CoreDir, absRoot)))
		if isDesktopV1 && desk.ExtraModelsYAML != "" {
			// Official ComfyUI Desktop v1 passes --extra-model-paths-config "%APPDATA%\ComfyUI\extra_models_config.yaml".
			extraPaths = desk.ExtraModelsYAML
		}
	}

	henjiccInstalled := dirExists(henjiccDir)
	henjiccHasGit := pathExists(filepath.Join(henjiccDir, ".git"))
	henjiccVer := ""
	if henjiccInstalled {
		henjiccVer = readPyProjectVersion(filepath.Join(henjiccDir, "pyproject.toml"))
	}

	comfyVer := readComfyVersion(absRoot)
	if comfyVer == "" && isDesktopV2 && v2Inst.CoreDir != "" {
		comfyVer = readComfyVersion(v2Inst.CoreDir)
	}
	if comfyVer == "" && isDesktopV1 && desk.CoreDir != "" {
		comfyVer = readComfyVersion(desk.CoreDir)
	}
	launchers := DiscoverLaunchers(absRoot)

	// Merge saved custom launcher if user chose one outside automatic scan.
	selectedLauncher := ""
	if pref := strings.TrimSpace(preferredLauncher); pref != "" && launcherPathExists(pref) {
		foundInList := false
		for _, l := range launchers {
			if samePath(l.Path, pref) {
				selectedLauncher = l.Path
				foundInList = true
				break
			}
		}
		if !foundInList {
			custom := BuildCustomLauncher(pref)
			launchers = append([]LauncherCandidate{custom}, launchers...)
			selectedLauncher = custom.Path
		}
	}
	if selectedLauncher == "" && len(launchers) > 0 {
		selectedLauncher = launchers[0].Path
	}

	// Resolve endpoint in priority order:
	// 1. Live running ComfyUI process whose root matches absRoot
	// 2. Explicit user-supplied endpoint (when testing or saved manually)
	// 3. Desktop config (v2 launchArgs / comfy.settings.json / default 8188; v1 default 8000)
	// 4. Port parsed from selected / highest-ranked launcher script
	// 5. Fallback default http://127.0.0.1:8188
	var (
		ep             string
		epSource       string
		running        bool
		bridgeOK       bool
		liveVer        string
		matchedProcess bool
	)

	trimmedExplicit := strings.TrimRight(strings.TrimSpace(explicitEndpoint), "/")

	if !hasRunningSnapshot {
		runningProcs = discoverRunningFn()
	}

	for _, proc := range runningProcs {
		if samePath(proc.RootDir, absRoot) || (isDesktopV2 && v2Inst.CoreDir != "" && samePath(proc.RootDir, v2Inst.CoreDir)) {
			matchedProcess = true
			if proc.Endpoint != "" {
				ep = proc.Endpoint
				epSource = "运行进程"
				running, bridgeOK, liveVer = probeEndpointCached(ep)
				if !running && proc.BridgeAvailable {
					running = true
					bridgeOK = true
					liveVer = proc.LiveVersion
				}
			}
			break
		}
	}

	if !matchedProcess || !running {
		if trimmedExplicit != "" {
			r, b, v := probeEndpointCached(trimmedExplicit)
			if r || ep == "" {
				ep = trimmedExplicit
				epSource = "手动配置"
				running, bridgeOK, liveVer = r, b, v
			}
		}
		if !running {
			if isDesktopV2 {
				v2EP := FormatEndpoint(v2Inst.Host, v2Inst.Port)
				if v2EP != "" {
					r, b, v := probeEndpointCached(v2EP)
					if r || trimmedExplicit == "" {
						ep = v2EP
						epSource = "桌面配置"
						running, bridgeOK, liveVer = r, b, v
					}
				}
			} else if isDesktopV1 {
				// Desktop v1: prefer comfy.settings.json LaunchArgs / Desktop v1 default port (8000).
				deskEP := FormatEndpoint(desk.Host, desk.Port)
				if deskEP != "" {
					r, b, v := probeEndpointCached(deskEP)
					if r || trimmedExplicit == "" {
						ep = deskEP
						epSource = "桌面配置"
						running, bridgeOK, liveVer = r, b, v
					}
				}
			}
			// Non-desktop or fallback: try selected launcher's parsed port first, then other launchers.
			if !running && ep == "" {
				if candEP := endpointFromLaunchers(launchers, selectedLauncher); candEP != "" {
					r, b, v := probeEndpointCached(candEP)
					if r || trimmedExplicit == "" {
						ep = candEP
						epSource = "启动脚本"
						running, bridgeOK, liveVer = r, b, v
					}
				}
			}
		}
		if ep == "" {
			ep = DefaultEndpoint
			epSource = "默认"
			running, bridgeOK, liveVer = probeEndpointCached(ep)
		}
	}

	if comfyVer == "" && liveVer != "" {
		comfyVer = liveVer
	}

	kind := inferComfyKind(absRoot)
	if isDesktopV2 {
		kind = "Comfy Desktop"
	} else if isDesktopV1 {
		kind = "ComfyUI Desktop"
	}

	return ComfyInstance{
		RootDir:            absRoot,
		Kind:               kind,
		Version:            comfyVer,
		CustomNodesDir:     customNodes,
		ModelsDir:          modelsDir,
		DownloadModelsDir:  downloadModelsDir,
		SharedModelsDirs:   sharedModelsDirs,
		DesktopInstallName: desktopInstallName,
		ExtraPathsFile:     extraPaths,
		WorkflowStoreDir:   wfStore,
		HenjiccDir:         henjiccDir,
		HenjiccInstalled:   henjiccInstalled,
		HenjiccVersion:     henjiccVer,
		HenjiccHasGit:      henjiccHasGit,
		Endpoint:           ep,
		EndpointSource:     epSource,
		Running:            running,
		BridgeAvailable:    bridgeOK,
		Launchers:          launchers,
		SelectedLauncher:   selectedLauncher,
	}
}

func endpointFromLaunchers(launchers []LauncherCandidate, selectedPath string) string {
	for _, l := range launchers {
		if selectedPath != "" && samePath(l.Path, selectedPath) && l.Port > 0 {
			return FormatEndpoint(l.Host, l.Port)
		}
	}
	for _, l := range launchers {
		if l.Port > 0 {
			return FormatEndpoint(l.Host, l.Port)
		}
	}
	return ""
}

// DiscoverCommon checks live running ComfyUI processes first, then preferredRoot,
// then Comfy Desktop 2.0 instances, then ComfyUI Desktop v1, then common installation
// folders and fast shallow scans across third-party managers & local fixed drives.
func DiscoverCommon(preferredRoot string) []ComfyInstance {
	seen := make(map[string]bool)
	var out []ComfyInstance
	runningProcs := discoverRunningFn()
	probeCache := make(map[string]endpointProbeResult)

	addRoot := func(raw string) {
		root, ok := ResolveComfyRoot(raw)
		if !ok {
			return
		}
		key := strings.ToLower(filepath.Clean(root))
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, inspectWithContext(root, "", "", runningProcs, true, probeCache))
	}

	// Priority 1: Live running ComfyUI instances on any drive/port.
	for _, proc := range runningProcs {
		addRoot(proc.RootDir)
	}

	// Priority 2: User's previously selected root (if still valid).
	if strings.TrimSpace(preferredRoot) != "" {
		addRoot(preferredRoot)
	}

	// Priority 3: Official Comfy Desktop 2.0 instances (installations.json sorted + ComfyUI-Installs fallback).
	if v2, ok := DetectDesktopV2(); ok {
		for _, inst := range v2.Installs {
			if inst.RootDir != "" {
				addRoot(inst.RootDir)
			}
		}
	}

	// Priority 4: Official ComfyUI Desktop v1 config.json basePath.
	if desk, ok := DetectDesktop(); ok && desk.BasePath != "" {
		addRoot(desk.BasePath)
	}

	// Priority 5: Common installation directories, third-party managers (Stability Matrix / Pinokio),
	// and fast 1-2 level keyword scan across local fixed drives.
	var rawPaths []string
	if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
		rawPaths = append(rawPaths,
			filepath.Join(localApp, "Programs", "@comfyorgcomfyui-electron", "resources", "ComfyUI"),
			filepath.Join(localApp, "Programs", "ComfyUI", "resources", "ComfyUI"),
		)
	}
	if home := userProfileDir(); home != "" {
		rawPaths = append(rawPaths,
			filepath.Join(home, "ComfyUI-Installs"),
			filepath.Join(home, "Documents", "ComfyUI"),
			filepath.Join(home, "ComfyUI"),
		)
	}
	rawPaths = append(rawPaths, discoverAutoScanExtraPaths()...)
	for _, p := range rawPaths {
		addRoot(p)
	}
	return out
}

// ProbeEndpoint checks whether ComfyUI is reachable and has Henji Bridge v1 loaded.
func ProbeEndpoint(endpoint string) (running bool, bridgeAvailable bool, comfyVersion string) {
	ep := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if ep == "" {
		return false, false, ""
	}
	client := &http.Client{Timeout: 1200 * time.Millisecond}

	resp, err := client.Get(ep + "/henjicc/ps/capabilities")
	if err != nil {
		// Transport/connection error means the endpoint is not listening; avoid a second slow dial.
		return false, false, ""
	}
	func() {
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			var payload struct {
				BridgeAvailable bool   `json:"bridgeAvailable"`
				ComfyUIVersion  string `json:"comfyuiVersion"`
			}
			if json.NewDecoder(resp.Body).Decode(&payload) == nil {
				running = true
				bridgeAvailable = payload.BridgeAvailable || true
				comfyVersion = strings.TrimSpace(payload.ComfyUIVersion)
				return
			}
			running = true
			bridgeAvailable = true
		}
	}()
	if running {
		return running, bridgeAvailable, comfyVersion
	}

	if resp2, err := client.Get(ep + "/system_stats"); err == nil {
		defer resp2.Body.Close()
		if resp2.StatusCode == http.StatusOK {
			var payload struct {
				System struct {
					ComfyUIVersion string `json:"comfyui_version"`
				} `json:"system"`
			}
			_ = json.NewDecoder(resp2.Body).Decode(&payload)
			return true, false, strings.TrimSpace(payload.System.ComfyUIVersion)
		}
	}
	return false, false, ""
}

func isComfyRoot(dir string) bool {
	return evaluateComfyDir(dir, true) > ConfidenceNone
}

func inferComfyKind(root string) string {
	low := strings.ToLower(strings.ReplaceAll(filepath.ToSlash(root), `\`, "/"))
	parent := filepath.Dir(root)
	switch {
	case hasDesktopV2Structure(root):
		return "Comfy Desktop"
	case strings.Contains(low, "comfyorgcomfyui-electron") || strings.Contains(low, "/resources/comfyui"):
		return "ComfyUI Desktop"
	case strings.Contains(low, "sandbox"):
		return "模拟测试目录"
	case !fileExists(filepath.Join(root, "main.py")):
		if fileExists(filepath.Join(root, "user", "default", "comfy.settings.json")) ||
			fileExists(filepath.Join(root, "extra_model_paths.yaml")) ||
			dirExists(filepath.Join(root, "input")) {
			return "ComfyUI 数据目录"
		}
		return "模拟测试目录"
	case dirExists(filepath.Join(parent, "python_embeded")) || dirExists(filepath.Join(root, "python_embeded")):
		return "官方便携版 (Portable)"
	case isStabilityMatrixPath(root):
		return "Stability Matrix"
	case isPinokioPath(root):
		return "Pinokio 整合环境"
	case hasIntegratedPackMarkers(root):
		return "整合包环境"
	default:
		return "源码 / Conda 环境"
	}
}

func isStabilityMatrixPath(root string) bool {
	low := strings.ToLower(strings.ReplaceAll(filepath.ToSlash(filepath.Clean(root)), `\`, "/"))
	if !strings.Contains(low, "/packages/") {
		return false
	}
	cur := filepath.Clean(root)
	for i := 0; i < 4; i++ {
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
		if fileExists(filepath.Join(cur, "StabilityMatrix.exe")) ||
			dirExists(filepath.Join(cur, "StabilityMatrix.app")) ||
			strings.Contains(strings.ToLower(filepath.Base(cur)), "stabilitymatrix") {
			return true
		}
	}
	return false
}

func isPinokioPath(root string) bool {
	low := strings.ToLower(strings.ReplaceAll(filepath.ToSlash(filepath.Clean(root)), `\`, "/"))
	return strings.Contains(low, "/pinokio/api/")
}

func hasIntegratedPackMarkers(root string) bool {
	parent := filepath.Dir(root)
	checkDirs := []string{root}
	if parent != "" && parent != root && !isFilesystemRoot(parent) {
		checkDirs = append(checkDirs, parent)
	}
	for _, d := range checkDirs {
		lowBase := strings.ToLower(filepath.Base(d))
		if strings.Contains(lowBase, "aki") || strings.Contains(lowBase, "绘世") || strings.Contains(lowBase, "秋叶") || strings.Contains(lowBase, "秋葉") || strings.Contains(lowBase, "整合") {
			return true
		}
		if fileExists(filepath.Join(d, "launcher_config.json")) ||
			fileExists(filepath.Join(d, "python", "python.exe")) ||
			fileExists(filepath.Join(d, "python310", "python.exe")) ||
			fileExists(filepath.Join(d, "python311", "python.exe")) ||
			fileExists(filepath.Join(d, "python312", "python.exe")) {
			return true
		}
		if entries, err := os.ReadDir(d); err == nil {
			for _, ent := range entries {
				if ent.IsDir() {
					continue
				}
				lowName := strings.ToLower(ent.Name())
				if filepath.Ext(lowName) == ".exe" && isComfyLauncherExe(lowName) {
					return true
				}
			}
		}
	}
	return false
}

var (
	comfyVersionRe = regexp.MustCompile(`__version__\s*=\s*["']([^"']+)["']`)
	tomlVersionRe  = regexp.MustCompile(`(?m)^\s*version\s*=\s*["']([^"']+)["']`)
)

func readComfyVersion(root string) string {
	if raw, err := os.ReadFile(filepath.Join(root, "comfyui_version.py")); err == nil {
		if m := comfyVersionRe.FindSubmatch(raw); len(m) >= 2 {
			return strings.TrimSpace(string(m[1]))
		}
	}
	return readPyProjectVersion(filepath.Join(root, "pyproject.toml"))
}

func readPyProjectVersion(tomlPath string) string {
	raw, err := os.ReadFile(tomlPath)
	if err != nil {
		return ""
	}
	if m := tomlVersionRe.FindSubmatch(raw); len(m) >= 2 {
		return strings.TrimSpace(string(m[1]))
	}
	return ""
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func pathExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func launcherPathExists(p string) bool {
	if fileExists(p) {
		return true
	}
	return strings.HasSuffix(strings.ToLower(strings.TrimSpace(p)), ".app") && dirExists(p)
}
