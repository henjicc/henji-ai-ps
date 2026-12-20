//go:build darwin

package psdetect

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// DiscoverAll scans running Photoshop processes, `/Applications`, `~/Applications`,
// and Spotlight bundle records on macOS, returning deduplicated instances sorted
// by compatibility and version descending.
func DiscoverAll() []PSInstance {
	runningPaths := findRunningPhotoshopExes()
	seen := make(map[string]PSInstance)

	addCandidate := func(exePath, kind string) {
		key := strings.ToLower(filepath.Clean(exePath))
		if _, exists := seen[key]; exists {
			return
		}
		inst, err := BuildInstance(exePath, kind, runningPaths)
		if err != nil {
			return
		}
		seen[key] = inst
	}

	// 1. Running Photoshop processes (captures custom/external disk locations too).
	for exePath := range runningPaths {
		addCandidate(exePath, inferKindFromPath(exePath))
	}

	// 2. Standard macOS application directories: /Applications and ~/Applications.
	var roots []string
	roots = append(roots, "/Applications")
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		roots = append(roots, filepath.Join(home, "Applications"))
	}
	for _, root := range roots {
		scanMacApplicationsDir(root, func(exe string) {
			addCandidate(exe, "系统安装")
		})
	}

	// 3. Spotlight lookup for com.adobe.Photoshop bundles on non-standard volumes/paths.
	for _, appBundle := range findPhotoshopBundlesViaSpotlight() {
		if exe, ok := resolveMacAppExecutable(appBundle); ok {
			addCandidate(exe, inferKindFromPath(exe))
		}
	}

	out := make([]PSInstance, 0, len(seen))
	for _, inst := range seen {
		out = append(out, inst)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Compatible != out[j].Compatible {
			return out[i].Compatible
		}
		if out[i].Major != out[j].Major {
			return out[i].Major > out[j].Major
		}
		if out[i].Minor != out[j].Minor {
			return out[i].Minor > out[j].Minor
		}
		return out[i].ExePath < out[j].ExePath
	})
	return out
}

func scanMacApplicationsDir(root string, onFound func(exePath string)) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, ent := range entries {
		name := ent.Name()
		low := strings.ToLower(name)
		full := filepath.Join(root, name)
		if strings.HasSuffix(low, ".app") {
			if exe, ok := resolveMacAppExecutable(full); ok {
				onFound(exe)
			}
			continue
		}
		if !ent.IsDir() {
			continue
		}
		if !strings.Contains(low, "photoshop") && !strings.Contains(low, "adobe") {
			continue
		}
		subEntries, err := os.ReadDir(full)
		if err != nil {
			continue
		}
		for _, sub := range subEntries {
			subName := sub.Name()
			if !strings.HasSuffix(strings.ToLower(subName), ".app") {
				continue
			}
			if exe, ok := resolveMacAppExecutable(filepath.Join(full, subName)); ok {
				onFound(exe)
			}
		}
	}
}

// InspectPreflight checks Creative Cloud (.ccx) UXP plugin registration conflicts
// on macOS. WebView2 is Windows-only; macOS uses system WKWebView natively.
func InspectPreflight() PreflightEnv {
	var candidates []string
	if cfgDir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfgDir) != "" {
		candidates = append(candidates, filepath.Join(cfgDir, "Adobe", "UXP", "PluginsInfo", "v1", "PS.json"))
	}
	candidates = append(candidates, "/Library/Application Support/Adobe/UXP/PluginsInfo/v1/PS.json")

	psJSON := ""
	if len(candidates) > 0 {
		psJSON = candidates[0]
	}
	ccxConflict := false
	for _, cand := range candidates {
		if HasCcxConflictInFile(cand) {
			ccxConflict = true
			psJSON = cand
			break
		}
	}
	return PreflightEnv{
		WebView2Available:   true,
		WebView2Version:     "WKWebView",
		CcxConflictDetected: ccxConflict,
		CcxPluginInfoPath:   psJSON,
	}
}

// AddFromPath resolves a user-dropped or browsed macOS path into a PSInstance.
func AddFromPath(inputPath string) (PSInstance, error) {
	exe, kind, err := ResolveCandidatePath(inputPath)
	if err != nil {
		return PSInstance{}, err
	}
	running := findRunningPhotoshopExes()
	return BuildInstance(exe, kind, running)
}

func findRunningPhotoshopExes() map[string]bool {
	result := make(map[string]bool)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-axo", "comm=").Output()
	if err != nil {
		return result
	}
	for _, line := range strings.Split(string(out), "\n") {
		p := strings.TrimSpace(line)
		if p == "" {
			continue
		}
		if !looksLikeMacPhotoshopExePath(p) {
			continue
		}
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			result[strings.ToLower(filepath.Clean(p))] = true
		}
	}
	return result
}

func looksLikeMacPhotoshopExePath(p string) bool {
	low := strings.ToLower(filepath.ToSlash(p))
	if !strings.Contains(low, ".app/contents/macos/") || !strings.Contains(low, "photoshop") {
		return false
	}
	base := strings.ToLower(filepath.Base(p))
	for _, skip := range []string{"helper", "crash", "uninstall", "updater", "sniffer", "spaces", "cephe", "dynamiclink", "node"} {
		if strings.Contains(base, skip) {
			return false
		}
	}
	return strings.Contains(base, "photoshop")
}

func findPhotoshopBundlesViaSpotlight() []string {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(
		ctx,
		"/usr/bin/mdfind",
		`kMDItemCFBundleIdentifier == 'com.adobe.Photoshop' || kMDItemCFBundleIdentifier == 'com.adobe.PhotoshopBeta'`,
	).Output()
	if err != nil {
		return nil
	}
	var bundles []string
	for _, line := range strings.Split(string(out), "\n") {
		p := strings.TrimSpace(line)
		if strings.HasSuffix(strings.ToLower(p), ".app") {
			bundles = append(bundles, p)
		}
	}
	return bundles
}

func resolveWindowsShortcut(_ string) (string, error) {
	return "", errors.New("macOS 不支持解析 Windows .lnk 快捷方式")
}
