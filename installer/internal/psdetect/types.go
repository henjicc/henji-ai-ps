package psdetect

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

const (
	MinPSMajor       = 27
	PluginID         = "com.henjicc.henji-ai-ps"
	PluginFolderName = "henji-ai-ps"
)

// IsCompatibleMajor reports whether a Photoshop major version meets the minimum supported
// release (27.0 / Photoshop 2026 and newer, including PS 2027 / 28.x and Beta).
func IsCompatibleMajor(major int) bool {
	return major >= MinPSMajor
}

// SplitCompatible partitions discovered instances into compatible and incompatible slices
// while preserving relative order.
func SplitCompatible(list []PSInstance) (supported, unsupported []PSInstance) {
	for _, inst := range list {
		if inst.Compatible {
			supported = append(supported, inst)
		} else {
			unsupported = append(unsupported, inst)
		}
	}
	return supported, unsupported
}

// PSInstance represents one discovered Photoshop installation (genuine, portable, or custom).
type PSInstance struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Version          string `json:"version"`
	Major            int    `json:"major"`
	Minor            int    `json:"minor"`
	Compatible       bool   `json:"compatible"`
	ExePath          string `json:"exePath"`
	InstallDir       string `json:"installDir"`
	PluginsDir       string `json:"pluginsDir"`
	Kind             string `json:"kind"`
	Running          bool   `json:"running"`
	NeedsAdmin       bool   `json:"needsAdmin"`
	InstalledVersion string `json:"installedVersion"`
	Selected         bool   `json:"selected"`
}

// VersionUnknown reports whether the Photoshop major version could not be determined
// (e.g. a stripped portable executable without PE/Info.plist metadata or versioned folder name).
func (inst PSInstance) VersionUnknown() bool {
	return inst.Major <= 0
}

// PreflightEnv summarizes host-level prerequisites for the Photoshop UXP plugin.
type PreflightEnv struct {
	WebView2Available   bool   `json:"webView2Available"`
	WebView2Version     string `json:"webView2Version"`
	CcxConflictDetected bool   `json:"ccxConflictDetected"`
	CcxPluginInfoPath   string `json:"ccxPluginInfoPath"`
}

// ReadInstalledPluginVersion checks `<pluginsDir>/henji-ai-ps/manifest.json`
// and returns the installed plugin version when present and matching PluginID.
func ReadInstalledPluginVersion(pluginsDir string) string {
	manifestPath := filepath.Join(pluginsDir, PluginFolderName, "manifest.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return ""
	}
	var m struct {
		ID      string `json:"id"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	if m.ID != "" && m.ID != PluginID {
		return ""
	}
	return strings.TrimSpace(m.Version)
}

// CheckWritePermission probes whether the current process can write into
// pluginsDir (or its nearest existing ancestor) without admin elevation.
func CheckWritePermission(pluginsDir string) bool {
	target := pluginsDir
	for {
		if st, err := os.Stat(target); err == nil && st.IsDir() {
			break
		}
		parent := filepath.Dir(target)
		if parent == target {
			return false
		}
		target = parent
	}
	f, err := os.CreateTemp(target, ".henji-perm-*.tmp")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

// HasCcxConflictInFile reports whether a UXP `PS.json` registry file registers PluginID.
func HasCcxConflictInFile(psJSONPath string) bool {
	raw, err := os.ReadFile(psJSONPath)
	if err != nil {
		return false
	}
	var doc struct {
		Plugins []struct {
			ID       string `json:"id"`
			PluginID string `json:"pluginId"`
			Status   string `json:"status"`
		} `json:"plugins"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return false
	}
	for _, p := range doc.Plugins {
		if strings.EqualFold(p.Status, "disabled") {
			continue
		}
		if p.PluginID == PluginID || p.ID == PluginID {
			return true
		}
	}
	return false
}
