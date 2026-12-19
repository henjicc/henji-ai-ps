package comfydetect

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const DefaultDesktopPort = 8000

// DesktopInfo describes an official ComfyUI Desktop (Electron) installation,
// which separates the auto-updated program dir (`ComfyUI.exe` + `resources/ComfyUI`)
// from the persistent user data dir (`basePath` in `%APPDATA%/ComfyUI/config.json`).
type DesktopInfo struct {
	ConfigDir       string
	BasePath        string
	ExtraModelsYAML string
	AppDir          string
	CoreDir         string
	ExePath         string
	Host            string
	Port            int
}

// DetectDesktop inspects the OS user-data directory for an official ComfyUI Desktop install.
func DetectDesktop() (DesktopInfo, bool) {
	configDir := desktopConfigDir()
	if configDir == "" {
		return DesktopInfo{}, false
	}

	var info DesktopInfo
	info.ConfigDir = configDir
	info.ExtraModelsYAML = filepath.Join(configDir, "extra_models_config.yaml")

	cfgPath := filepath.Join(configDir, "config.json")
	if raw, err := os.ReadFile(cfgPath); err == nil {
		var cfg map[string]any
		if json.Unmarshal(raw, &cfg) == nil {
			if bp, ok := cfg["basePath"].(string); ok {
				info.BasePath = strings.TrimSpace(bp)
			}
			if sa, ok := cfg["serverArgs"].(map[string]any); ok {
				if p := parseAnyPort(sa["port"]); p > 0 {
					info.Port = p
				}
				if h, ok := sa["listen"].(string); ok && strings.TrimSpace(h) != "" {
					info.Host = normalizeListenHost(h)
				}
			}
		}
	}

	if exe := findComfyDesktopExe(); exe != "" {
		info.ExePath = exe
		info.AppDir = filepath.Dir(exe)
		core := filepath.Join(info.AppDir, "resources", "ComfyUI")
		if dirExists(core) {
			info.CoreDir = core
		}
	}

	if info.BasePath == "" && info.ExePath == "" {
		return DesktopInfo{}, false
	}

	// Read user-configured Comfy.Server.LaunchArgs inside <basePath>/user/default/comfy.settings.json.
	if info.BasePath != "" {
		if h, p := ReadComfySettingsLaunchArgs(info.BasePath); p > 0 || h != "" {
			if p > 0 {
				info.Port = p
			}
			if h != "" {
				info.Host = h
			}
		}
	}

	if info.Port == 0 {
		info.Port = DefaultDesktopPort
	}
	if info.Host == "" {
		info.Host = "127.0.0.1"
	}
	return info, true
}

// ReadComfySettingsLaunchArgs parses `Comfy.Server.LaunchArgs` from
// `<basePath>/user/default/comfy.settings.json`, which ComfyUI Desktop uses for custom
// server port / host overrides.
func ReadComfySettingsLaunchArgs(basePath string) (host string, port int) {
	settingsPath := filepath.Join(basePath, "user", "default", "comfy.settings.json")
	raw, err := os.ReadFile(settingsPath)
	if err != nil {
		return "", 0
	}
	var root map[string]any
	if json.Unmarshal(raw, &root) != nil {
		return "", 0
	}
	argsRaw, ok := root["Comfy.Server.LaunchArgs"].(map[string]any)
	if !ok {
		return "", 0
	}
	for k, v := range argsRaw {
		key := strings.TrimLeft(strings.ToLower(strings.TrimSpace(k)), "-")
		switch key {
		case "port":
			if p := parseAnyPort(v); p > 0 {
				port = p
			}
		case "listen":
			if s, ok := v.(string); ok {
				host = normalizeListenHost(s)
			}
		}
	}
	return host, port
}

func desktopConfigDir() string {
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		return filepath.Join(appData, "ComfyUI")
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && cfgDir != "" {
		return filepath.Join(cfgDir, "ComfyUI")
	}
	return ""
}

func isDesktopProgramPath(p string) bool {
	low := strings.ToLower(filepath.ToSlash(filepath.Clean(p)))
	if strings.HasSuffix(low, "/comfyui.exe") || strings.Contains(low, "comfyorgcomfyui-electron") || strings.Contains(low, "/resources/comfyui") {
		return true
	}
	// Check if this folder directly contains ComfyUI.exe + resources/ComfyUI.
	dir := p
	if st, err := os.Stat(p); err == nil && !st.IsDir() {
		dir = filepath.Dir(p)
	}
	return fileExists(filepath.Join(dir, "ComfyUI.exe")) && dirExists(filepath.Join(dir, "resources", "ComfyUI"))
}

func parseAnyPort(v any) int {
	switch x := v.(type) {
	case float64:
		p := int(x)
		if p > 0 && p <= 65535 {
			return p
		}
	case string:
		if p, err := strconv.Atoi(strings.TrimSpace(x)); err == nil && p > 0 && p <= 65535 {
			return p
		}
	}
	return 0
}

func normalizeListenHost(h string) string {
	trimmed := strings.TrimSpace(h)
	switch trimmed {
	case "", "0.0.0.0", "::", "[::]":
		return "127.0.0.1"
	default:
		return trimmed
	}
}
