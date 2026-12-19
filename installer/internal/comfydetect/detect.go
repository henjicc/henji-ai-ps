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
	RootDir          string              `json:"rootDir"`
	Kind             string              `json:"kind"`
	Version          string              `json:"version"`
	CustomNodesDir   string              `json:"customNodesDir"`
	ModelsDir        string              `json:"modelsDir"`
	ExtraPathsFile   string              `json:"extraPathsFile"`
	WorkflowStoreDir string              `json:"workflowStoreDir"`
	HenjiccDir       string              `json:"henjiccDir"`
	HenjiccInstalled bool                `json:"henjiccInstalled"`
	HenjiccVersion   string              `json:"henjiccVersion"`
	HenjiccHasGit    bool                `json:"henjiccHasGit"`
	Endpoint         string              `json:"endpoint"`
	EndpointSource   string              `json:"endpointSource,omitempty"` // "运行进程" | "启动脚本" | "桌面配置" | "手动配置" | "默认"
	Running          bool                `json:"running"`
	BridgeAvailable  bool                `json:"bridgeAvailable"`
	Launchers        []LauncherCandidate `json:"launchers,omitempty"`
	SelectedLauncher string              `json:"selectedLauncher,omitempty"`
}

// ResolveComfyRoot normalizes an arbitrary folder, executable, or `.lnk` shortcut
// into the persistent ComfyUI root directory. For official ComfyUI Desktop, program
// paths (`ComfyUI.exe` / `resources/ComfyUI`) automatically redirect to the user's
// persistent `basePath` from `%APPDATA%/ComfyUI/config.json`.
func ResolveComfyRoot(inputPath string) (string, bool) {
	cleaned := strings.TrimSpace(strings.Trim(inputPath, `"`))
	if cleaned == "" {
		return "", false
	}
	if strings.EqualFold(filepath.Ext(cleaned), ".lnk") {
		if target, err := resolveShortcut(cleaned); err == nil && target != "" {
			cleaned = target
		}
	}
	st, err := os.Stat(cleaned)
	if err != nil {
		return "", false
	}

	// Official ComfyUI Desktop: redirect program dir / ComfyUI.exe to persistent basePath.
	if isDesktopProgramPath(cleaned) {
		if desk, ok := DetectDesktop(); ok && desk.BasePath != "" && dirExists(desk.BasePath) {
			if abs, err := filepath.Abs(desk.BasePath); err == nil {
				return abs, true
			}
			return desk.BasePath, true
		}
	}

	dir := cleaned
	if !st.IsDir() {
		dir = filepath.Dir(cleaned)
	}

	candidates := []string{
		dir,
		filepath.Join(dir, "ComfyUI"),
		filepath.Join(dir, "resources", "ComfyUI"),
	}
	for _, cand := range candidates {
		if isComfyRoot(cand) {
			// If candidate is Desktop's bundled resources/ComfyUI, still prefer persistent basePath.
			if isDesktopProgramPath(cand) {
				if desk, ok := DetectDesktop(); ok && desk.BasePath != "" && dirExists(desk.BasePath) {
					if abs, err := filepath.Abs(desk.BasePath); err == nil {
						return abs, true
					}
					return desk.BasePath, true
				}
			}
			abs, err := filepath.Abs(cand)
			if err == nil {
				return abs, true
			}
			return cand, true
		}
	}
	return "", false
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

// Inspect reads directory layout, ComfyUI version, ComfyUI-Henjicc state (.git
// protection included), discovered launchers, and resolves the live or configured endpoint.
// Pass explicitEndpoint="" to allow automatic detection from live processes & launch scripts.
func Inspect(rootDir, explicitEndpoint string) ComfyInstance {
	return InspectWithPreference(rootDir, explicitEndpoint, "")
}

// InspectWithPreference inspects rootDir while honoring an optional saved launcher path.
func InspectWithPreference(rootDir, explicitEndpoint, preferredLauncher string) ComfyInstance {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		absRoot = rootDir
	}

	customNodes := filepath.Join(absRoot, "custom_nodes")
	modelsDir := filepath.Join(absRoot, "models")
	extraPaths := filepath.Join(absRoot, "extra_model_paths.yaml")
	wfStore := filepath.Join(absRoot, "user", "default", "henjicc", "ps_workflows")
	henjiccDir := filepath.Join(customNodes, HenjiccNodeDirName)

	desk, hasDesk := DetectDesktop()
	isDesktop := hasDesk && ((desk.BasePath != "" && samePath(desk.BasePath, absRoot)) || (desk.CoreDir != "" && samePath(desk.CoreDir, absRoot)))
	if isDesktop && desk.ExtraModelsYAML != "" {
		// Official ComfyUI Desktop passes --extra-model-paths-config "%APPDATA%\ComfyUI\extra_models_config.yaml".
		extraPaths = desk.ExtraModelsYAML
	}

	henjiccInstalled := dirExists(henjiccDir)
	henjiccHasGit := pathExists(filepath.Join(henjiccDir, ".git"))
	henjiccVer := ""
	if henjiccInstalled {
		henjiccVer = readPyProjectVersion(filepath.Join(henjiccDir, "pyproject.toml"))
	}

	comfyVer := readComfyVersion(absRoot)
	if comfyVer == "" && isDesktop && desk.CoreDir != "" {
		comfyVer = readComfyVersion(desk.CoreDir)
	}
	launchers := DiscoverLaunchers(absRoot)

	// Merge saved custom launcher if user chose one outside automatic scan.
	selectedLauncher := ""
	if pref := strings.TrimSpace(preferredLauncher); pref != "" && fileExists(pref) {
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
	// 3. Port parsed from selected / highest-ranked launcher script
	// 4. Desktop config.json port if absRoot matches Desktop basePath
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

	for _, proc := range DiscoverRunning() {
		if samePath(proc.RootDir, absRoot) {
			matchedProcess = true
			if proc.Endpoint != "" {
				ep = proc.Endpoint
				epSource = "运行进程"
				running, bridgeOK, liveVer = ProbeEndpoint(ep)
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
			r, b, v := ProbeEndpoint(trimmedExplicit)
			if r || ep == "" {
				ep = trimmedExplicit
				epSource = "手动配置"
				running, bridgeOK, liveVer = r, b, v
			}
		}
		if !running {
			// Desktop: prefer comfy.settings.json LaunchArgs / Desktop default port (8000).
			if isDesktop {
				deskEP := FormatEndpoint(desk.Host, desk.Port)
				if deskEP != "" {
					r, b, v := ProbeEndpoint(deskEP)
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
					r, b, v := ProbeEndpoint(candEP)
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
			running, bridgeOK, liveVer = ProbeEndpoint(ep)
		}
	}

	if comfyVer == "" && liveVer != "" {
		comfyVer = liveVer
	}

	kind := inferComfyKind(absRoot)
	if isDesktop {
		kind = "ComfyUI Desktop"
	}

	return ComfyInstance{
		RootDir:          absRoot,
		Kind:             kind,
		Version:          comfyVer,
		CustomNodesDir:   customNodes,
		ModelsDir:        modelsDir,
		ExtraPathsFile:   extraPaths,
		WorkflowStoreDir: wfStore,
		HenjiccDir:       henjiccDir,
		HenjiccInstalled: henjiccInstalled,
		HenjiccVersion:   henjiccVer,
		HenjiccHasGit:    henjiccHasGit,
		Endpoint:         ep,
		EndpointSource:   epSource,
		Running:          running,
		BridgeAvailable:  bridgeOK,
		Launchers:        launchers,
		SelectedLauncher: selectedLauncher,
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

// DiscoverCommon checks live running ComfyUI processes first, then Desktop config.json,
// then standard desktop/portable/user ComfyUI installation directories.
func DiscoverCommon(preferredRoot string) []ComfyInstance {
	seen := make(map[string]bool)
	var out []ComfyInstance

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
		out = append(out, Inspect(root, ""))
	}

	// Priority 1: Live running ComfyUI instances on any drive/port.
	for _, proc := range DiscoverRunning() {
		addRoot(proc.RootDir)
	}

	// Priority 2: User's previously selected root (if still valid).
	if strings.TrimSpace(preferredRoot) != "" {
		addRoot(preferredRoot)
	}

	// Priority 3: Official ComfyUI Desktop config.json basePath.
	if desk, ok := DetectDesktop(); ok && desk.BasePath != "" {
		addRoot(desk.BasePath)
	}

	// Priority 4: Common installation directories.
	var rawPaths []string
	if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
		rawPaths = append(rawPaths,
			filepath.Join(localApp, "Programs", "@comfyorgcomfyui-electron", "resources", "ComfyUI"),
			filepath.Join(localApp, "Programs", "ComfyUI", "resources", "ComfyUI"),
		)
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		rawPaths = append(rawPaths,
			filepath.Join(home, "Documents", "ComfyUI"),
			filepath.Join(home, "ComfyUI"),
		)
	}
	rawPaths = append(rawPaths,
		`C:\ComfyUI`,
		`C:\ComfyUI_windows_portable`,
		`D:\ComfyUI`,
		`D:\ComfyUI_windows_portable`,
	)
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

	if resp, err := client.Get(ep + "/henjicc/ps/capabilities"); err == nil {
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			var payload struct {
				BridgeAvailable bool   `json:"bridgeAvailable"`
				ComfyUIVersion  string `json:"comfyuiVersion"`
			}
			if json.NewDecoder(resp.Body).Decode(&payload) == nil {
				return true, payload.BridgeAvailable || true, strings.TrimSpace(payload.ComfyUIVersion)
			}
			return true, true, ""
		}
	}

	if resp, err := client.Get(ep + "/system_stats"); err == nil {
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			var payload struct {
				System struct {
					ComfyUIVersion string `json:"comfyui_version"`
				} `json:"system"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&payload)
			return true, false, strings.TrimSpace(payload.System.ComfyUIVersion)
		}
	}
	return false, false, ""
}

func isComfyRoot(dir string) bool {
	if !dirExists(dir) {
		return false
	}
	if fileExists(filepath.Join(dir, "main.py")) && (dirExists(filepath.Join(dir, "comfy")) || dirExists(filepath.Join(dir, "custom_nodes"))) {
		return true
	}
	return dirExists(filepath.Join(dir, "custom_nodes")) && dirExists(filepath.Join(dir, "models"))
}

func inferComfyKind(root string) string {
	low := strings.ToLower(filepath.ToSlash(root))
	switch {
	case strings.Contains(low, "sandbox") || !fileExists(filepath.Join(root, "main.py")):
		return "模拟测试目录"
	case strings.Contains(low, "comfyorgcomfyui-electron") || strings.Contains(low, "/resources/comfyui"):
		return "ComfyUI Desktop"
	case dirExists(filepath.Join(filepath.Dir(root), "python_embeded")):
		return "官方便携版 (Portable)"
	default:
		return "源码 / Conda 环境"
	}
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
