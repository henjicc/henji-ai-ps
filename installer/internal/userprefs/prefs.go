package userprefs

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

const appConfigDirName = "HenjiAI-PS-Installer"

// Prefs stores lightweight local user preferences in the OS user config directory
// (e.g. %APPDATA%\HenjiAI-PS-Installer\prefs.json) so chosen ComfyUI paths, ports,
// and preferred launch scripts persist across runs.
type Prefs struct {
	ComfyRoot      string            `json:"comfyRoot,omitempty"`
	ComfyEndpoints map[string]string `json:"comfyEndpoints,omitempty"`
	ComfyLaunchers map[string]string `json:"comfyLaunchers,omitempty"`
}

func prefsPath() (string, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, appConfigDirName, "prefs.json"), nil
}

func normalizeKey(root string) string {
	abs, err := filepath.Abs(strings.TrimSpace(root))
	if err != nil {
		abs = filepath.Clean(strings.TrimSpace(root))
	}
	return strings.ToLower(abs)
}

// Load reads saved preferences or returns an empty initialized Prefs struct.
func Load() Prefs {
	p := Prefs{
		ComfyEndpoints: map[string]string{},
		ComfyLaunchers: map[string]string{},
	}
	fp, err := prefsPath()
	if err != nil {
		return p
	}
	raw, err := os.ReadFile(fp)
	if err != nil {
		return p
	}
	_ = json.Unmarshal(raw, &p)
	if p.ComfyEndpoints == nil {
		p.ComfyEndpoints = map[string]string{}
	}
	if p.ComfyLaunchers == nil {
		p.ComfyLaunchers = map[string]string{}
	}
	return p
}

// Save atomically persists prefs to the user config directory.
func Save(p Prefs) error {
	fp, err := prefsPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(fp), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(fp, raw, 0o600)
}

func (p *Prefs) EndpointFor(root string) string {
	if p == nil || root == "" {
		return ""
	}
	return p.ComfyEndpoints[normalizeKey(root)]
}

func (p *Prefs) SetEndpointFor(root, ep string) {
	if p == nil || root == "" {
		return
	}
	if p.ComfyEndpoints == nil {
		p.ComfyEndpoints = map[string]string{}
	}
	p.ComfyEndpoints[normalizeKey(root)] = strings.TrimSpace(ep)
}

func (p *Prefs) LauncherFor(root string) string {
	if p == nil || root == "" {
		return ""
	}
	return p.ComfyLaunchers[normalizeKey(root)]
}

func (p *Prefs) SetLauncherFor(root, launcherPath string) {
	if p == nil || root == "" {
		return
	}
	if p.ComfyLaunchers == nil {
		p.ComfyLaunchers = map[string]string{}
	}
	p.ComfyLaunchers[normalizeKey(root)] = strings.TrimSpace(launcherPath)
}
