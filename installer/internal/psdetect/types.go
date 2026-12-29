package psdetect

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	// MinPSMajor is the minimum Photoshop version supported via Companion Edition (PS 2021 / 22.0).
	MinPSMajor = 22
	// MinUXPMajor is the minimum Photoshop version supported via the in-app UXP WebView plugin (PS 2026 / 27.0).
	MinUXPMajor = 27

	PluginID            = "com.henjicc.henji-ai-ps"
	PluginFolderName    = "henji-ai-ps"
	BridgeFileName      = "HenjiBridge.8li"
	MacBridgeBundleName = "HenjiBridge.plugin"

	EditionUXP       = "uxp"
	EditionCompanion = "companion"
	EditionBoth      = "both"
)

// IsCompatibleMajor reports whether a Photoshop major version is supported by at least one
// edition (22.0 / Photoshop 2021+ via Companion Edition; 27.0 / Photoshop 2026+ also supports UXP).
func IsCompatibleMajor(major int) bool {
	return major >= MinPSMajor
}

// SupportsUXPMajor reports whether a Photoshop major version supports the in-app UXP plugin (27.0+).
func SupportsUXPMajor(major int) bool {
	return major >= MinUXPMajor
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
	ID                     string `json:"id"`
	Name                   string `json:"name"`
	Version                string `json:"version"`
	Major                  int    `json:"major"`
	Minor                  int    `json:"minor"`
	Compatible             bool   `json:"compatible"`
	SupportsUXP            bool   `json:"supportsUxp"`
	ExePath                string `json:"exePath"`
	InstallDir             string `json:"installDir"`
	PluginsDir             string `json:"pluginsDir"`
	Kind                   string `json:"kind"`
	Running                bool   `json:"running"`
	NeedsAdmin             bool   `json:"needsAdmin"`
	InstalledVersion       string `json:"installedVersion"`
	BridgeInstalledVersion string `json:"bridgeInstalledVersion,omitempty"`
	InstalledEdition       string `json:"installedEdition,omitempty"`
	SelectedEdition        string `json:"selectedEdition,omitempty"`
	Selected               bool   `json:"selected"`
}

// EffectiveEdition returns the edition that will be deployed for inst ("companion" or "uxp").
// Companion Edition is the unified default across all supported Photoshop versions (2021–2026+).
func (inst PSInstance) EffectiveEdition() string {
	if inst.SupportsUXP && inst.SelectedEdition == EditionUXP {
		return EditionUXP
	}
	return EditionCompanion
}

// VersionUnknown reports whether the Photoshop major version could not be determined
// (e.g. a stripped portable executable without PE/Info.plist metadata or versioned folder name).
func (inst PSInstance) VersionUnknown() bool {
	return inst.Major <= 0
}

// PreflightEnv summarizes host-level prerequisites for the Photoshop plugin & companion window.
type PreflightEnv struct {
	WebView2Available   bool   `json:"webView2Available"`
	WebView2Version     string `json:"webView2Version"`
	CcxConflictDetected bool   `json:"ccxConflictDetected"`
	CcxPluginInfoPath   string `json:"ccxPluginInfoPath"`
}

// ReadInstalledPluginVersion checks `<pluginsDir>/henji-ai-ps/manifest.json`
// and returns the installed UXP plugin version when present and matching PluginID.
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

// ReadInstalledBridgeVersion checks for `HenjiBridge.8li` (Windows) or `HenjiBridge.plugin` (macOS)
// inside pluginsDir and returns its version string (falling back to "0.1.0" if an unversioned
// legacy prototype binary is present so upgrade detection always flags it).
func ReadInstalledBridgeVersion(pluginsDir string) string {
	if strings.TrimSpace(pluginsDir) == "" {
		return ""
	}
	winBridge := filepath.Join(pluginsDir, BridgeFileName)
	if st, err := os.Stat(winBridge); err == nil && !st.IsDir() {
		if ver, verr := ReadPEVersion(winBridge); verr == nil && (ver.Major > 0 || ver.Minor > 0 || ver.Build > 0) {
			return fmt.Sprintf("%d.%d.%d", ver.Major, ver.Minor, ver.Build)
		}
		return "0.1.0"
	}
	macBundle := filepath.Join(pluginsDir, MacBridgeBundleName)
	if st, err := os.Stat(macBundle); err == nil && st.IsDir() {
		// Flag early macOS 0.5.0 build whose .rsrc encoded ZStringName as raw UTF-8 instead of MacChineseSimp.
		if rsrcRaw, rerr := os.ReadFile(filepath.Join(macBundle, "Contents", "Resources", "HenjiBridge.rsrc")); rerr == nil {
			if bytes.Contains(rsrcRaw, []byte("Menu/Name=\xe7\x97\x95\xe8\xbf\xb9")) {
				return "0.4.9"
			}
		}
		if plist, perr := readMacAppPlist(macBundle); perr == nil {
			if full, ok := parsePluginVersionString(plist.ShortVersionString); ok {
				return full
			}
			if full, ok := parsePluginVersionString(plist.BundleVersion); ok {
				return full
			}
		}
		return "0.1.0"
	}
	if runtime.GOOS == "darwin" {
		return ""
	}
	return ""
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
