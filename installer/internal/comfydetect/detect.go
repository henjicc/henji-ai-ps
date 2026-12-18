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

// ComfyInstance represents a discovered or user-selected ComfyUI installation.
type ComfyInstance struct {
	RootDir          string `json:"rootDir"`
	Kind             string `json:"kind"`
	Version          string `json:"version"`
	CustomNodesDir   string `json:"customNodesDir"`
	ModelsDir        string `json:"modelsDir"`
	ExtraPathsFile   string `json:"extraPathsFile"`
	WorkflowStoreDir string `json:"workflowStoreDir"`
	HenjiccDir       string `json:"henjiccDir"`
	HenjiccInstalled bool   `json:"henjiccInstalled"`
	HenjiccVersion   string `json:"henjiccVersion"`
	HenjiccHasGit    bool   `json:"henjiccHasGit"`
	Endpoint         string `json:"endpoint"`
	Running          bool   `json:"running"`
	BridgeAvailable  bool   `json:"bridgeAvailable"`
}

// ResolveComfyRoot normalizes an arbitrary folder or launcher path into the
// ComfyUI root directory containing `main.py` or `custom_nodes/`.
func ResolveComfyRoot(inputPath string) (string, bool) {
	cleaned := strings.TrimSpace(strings.Trim(inputPath, `"`))
	if cleaned == "" {
		return "", false
	}
	st, err := os.Stat(cleaned)
	if err != nil {
		return "", false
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
// protection included), and probes endpoint connectivity.
func Inspect(rootDir, endpoint string) ComfyInstance {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		absRoot = rootDir
	}
	ep := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if ep == "" {
		ep = DefaultEndpoint
	}

	customNodes := filepath.Join(absRoot, "custom_nodes")
	modelsDir := filepath.Join(absRoot, "models")
	extraPaths := filepath.Join(absRoot, "extra_model_paths.yaml")
	wfStore := filepath.Join(absRoot, "user", "default", "henjicc", "ps_workflows")
	henjiccDir := filepath.Join(customNodes, HenjiccNodeDirName)

	henjiccInstalled := dirExists(henjiccDir)
	henjiccHasGit := pathExists(filepath.Join(henjiccDir, ".git"))
	henjiccVer := ""
	if henjiccInstalled {
		henjiccVer = readPyProjectVersion(filepath.Join(henjiccDir, "pyproject.toml"))
	}

	comfyVer := readComfyVersion(absRoot)
	running, bridgeOK, liveVer := ProbeEndpoint(ep)
	if comfyVer == "" && liveVer != "" {
		comfyVer = liveVer
	}

	return ComfyInstance{
		RootDir:          absRoot,
		Kind:             inferComfyKind(absRoot),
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
		Running:          running,
		BridgeAvailable:  bridgeOK,
	}
}

// DiscoverCommon checks standard desktop/portable/user ComfyUI installation directories.
func DiscoverCommon(endpoint string) []ComfyInstance {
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

	seen := make(map[string]bool)
	var out []ComfyInstance
	for _, p := range rawPaths {
		root, ok := ResolveComfyRoot(p)
		if !ok {
			continue
		}
		key := strings.ToLower(filepath.Clean(root))
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, Inspect(root, endpoint))
	}
	return out
}

// ProbeEndpoint checks whether ComfyUI is reachable and has Henji Bridge v1 loaded.
func ProbeEndpoint(endpoint string) (running bool, bridgeAvailable bool, comfyVersion string) {
	ep := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if ep == "" {
		return false, false, ""
	}
	client := &http.Client{Timeout: 1500 * time.Millisecond}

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
	// Sandbox or minimal custom ComfyUI dir with both custom_nodes and models.
	return dirExists(filepath.Join(dir, "custom_nodes")) && dirExists(filepath.Join(dir, "models"))
}

func inferComfyKind(root string) string {
	low := strings.ToLower(filepath.ToSlash(root))
	switch {
	case strings.Contains(low, "sandbox") || !fileExists(filepath.Join(root, "main.py")):
		return "沙箱测试目录"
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
