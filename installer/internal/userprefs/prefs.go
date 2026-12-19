package userprefs

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const appConfigDirName = "HenjiAI-PS-Installer"

// Prefs stores lightweight local user preferences in the OS user config directory
// (e.g. %APPDATA%\HenjiAI-PS-Installer\prefs.json) so chosen ComfyUI paths, ports,
// preferred launch scripts, confirmed model bindings, and onboarding state persist across runs.
type Prefs struct {
	ComfyRoot           string                       `json:"comfyRoot,omitempty"`
	ComfyEndpoints      map[string]string            `json:"comfyEndpoints,omitempty"`
	ComfyLaunchers      map[string]string            `json:"comfyLaunchers,omitempty"`
	ConfirmedModels     map[string]map[string]string `json:"confirmedModels,omitempty"`
	OnboardingDismissed bool                         `json:"onboardingDismissed,omitempty"`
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
		ComfyEndpoints:  map[string]string{},
		ComfyLaunchers:  map[string]string{},
		ConfirmedModels: map[string]map[string]string{},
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
	if p.ConfirmedModels == nil {
		p.ConfirmedModels = map[string]map[string]string{}
	}
	return p
}

// Save atomically persists prefs to the user config directory via temp-file + rename.
func Save(p Prefs) error {
	fp, err := prefsPath()
	if err != nil {
		return err
	}
	dir := filepath.Dir(fp)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, fmt.Sprintf(".prefs.%d.tmp", time.Now().UnixNano()))
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, fp); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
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

func (p *Prefs) ConfirmedModelsCopy() map[string]map[string]string {
	out := map[string]map[string]string{}
	if p == nil || len(p.ConfirmedModels) == 0 {
		return out
	}
	for wfID, slots := range p.ConfirmedModels {
		if len(slots) == 0 {
			continue
		}
		cp := make(map[string]string, len(slots))
		for k, v := range slots {
			if strings.TrimSpace(v) != "" {
				cp[k] = v
			}
		}
		if len(cp) > 0 {
			out[wfID] = cp
		}
	}
	return out
}

func (p *Prefs) SetConfirmedModel(workflowID, slotKey, boundPath string) {
	if p == nil || workflowID == "" || slotKey == "" {
		return
	}
	if p.ConfirmedModels == nil {
		p.ConfirmedModels = map[string]map[string]string{}
	}
	trimmed := strings.TrimSpace(boundPath)
	if trimmed == "" {
		if m := p.ConfirmedModels[workflowID]; m != nil {
			delete(m, slotKey)
			if len(m) == 0 {
				delete(p.ConfirmedModels, workflowID)
			}
		}
		return
	}
	if p.ConfirmedModels[workflowID] == nil {
		p.ConfirmedModels[workflowID] = map[string]string{}
	}
	p.ConfirmedModels[workflowID][slotKey] = trimmed
}
