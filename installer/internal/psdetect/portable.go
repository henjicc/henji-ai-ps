package psdetect

import (
	"bufio"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// ResolveCandidatePath resolves an arbitrary user-supplied path (outer portable
// folder, PortableApps launcher `.exe`, `.lnk` shortcut, `Photoshop.exe`, macOS
// `Adobe Photoshop *.app` bundle, or PS installation directory) into the real
// Photoshop executable path and edition kind.
func ResolveCandidatePath(inputPath string) (exePath string, kind string, err error) {
	cleaned := strings.TrimSpace(strings.Trim(inputPath, `"`))
	if cleaned == "" {
		return "", "", errors.New("路径为空")
	}

	if strings.EqualFold(filepath.Ext(cleaned), ".lnk") {
		target, lerr := resolveWindowsShortcut(cleaned)
		if lerr != nil {
			return "", "", fmt.Errorf("无法解析快捷方式：%w", lerr)
		}
		cleaned = target
	}

	info, err := os.Stat(cleaned)
	if err != nil {
		return "", "", fmt.Errorf("路径不存在：%w", err)
	}

	// Direct macOS `.app` bundle or a file inside a `.app` bundle.
	if appBundle := findEnclosingAppBundle(cleaned); appBundle != "" {
		if exe, ok := resolveMacAppExecutable(appBundle); ok {
			return exe, inferKindFromPath(exe), nil
		}
	}

	// Direct Photoshop.exe
	if !info.IsDir() {
		base := filepath.Base(cleaned)
		if strings.EqualFold(base, "Photoshop.exe") {
			return cleaned, inferKindFromPath(cleaned), nil
		}
		// PortableApps launcher (e.g. PhotoshopPortable.exe): inspect sibling App/AppInfo/Launcher/*.ini
		if strings.HasSuffix(strings.ToLower(base), "portable.exe") {
			if resolved, ok := resolvePortableAppsDir(filepath.Dir(cleaned)); ok {
				return resolved, "便携版 (PortableApps)", nil
			}
		}
		// Otherwise inspect parent directory
		cleaned = filepath.Dir(cleaned)
	}

	// 1. Check PortableApps layout at root or 1 level nested (e.g. <Archive>\Photoshop\App\AppInfo\Launcher\*.ini)
	if resolved, ok := resolvePortableAppsDir(cleaned); ok {
		return resolved, "便携版 (PortableApps)", nil
	}
	if entries, err := os.ReadDir(cleaned); err == nil {
		for _, ent := range entries {
			if !ent.IsDir() {
				continue
			}
			subPath := filepath.Join(cleaned, ent.Name())
			if strings.HasSuffix(strings.ToLower(ent.Name()), ".app") {
				if exe, ok := resolveMacAppExecutable(subPath); ok {
					return exe, inferKindFromPath(exe), nil
				}
				continue
			}
			if resolved, ok := resolvePortableAppsDir(subPath); ok {
				return resolved, "便携版 (PortableApps)", nil
			}
		}
	}

	// 2. Direct Photoshop.exe in folder
	directExe := filepath.Join(cleaned, "Photoshop.exe")
	if st, err := os.Stat(directExe); err == nil && !st.IsDir() {
		return directExe, inferKindFromPath(directExe), nil
	}

	// 3. Bounded BFS (depth <= 4) for exact Photoshop.exe or macOS Photoshop .app bundle
	if found := findPhotoshopExeBounded(cleaned, 4); found != "" {
		return found, inferKindFromPath(found), nil
	}

	return "", "", errors.New("未在该目录中找到有效的 Photoshop 程序")
}

// resolvePortableAppsDir checks for `<dir>/App/AppInfo/Launcher/*Portable.ini`
// and extracts `[Launch] ProgramExecutable=...` relative to `<dir>/App/`.
func resolvePortableAppsDir(dir string) (string, bool) {
	launcherDir := filepath.Join(dir, "App", "AppInfo", "Launcher")
	entries, err := os.ReadDir(launcherDir)
	if err != nil {
		return "", false
	}
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(strings.ToLower(ent.Name()), ".ini") {
			continue
		}
		exeRel := parsePortableLauncherExe(filepath.Join(launcherDir, ent.Name()))
		if exeRel == "" {
			continue
		}
		candidate := filepath.Join(dir, "App", filepath.FromSlash(strings.ReplaceAll(exeRel, `\`, "/")))
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() && strings.EqualFold(filepath.Base(candidate), "Photoshop.exe") {
			return candidate, true
		}
	}
	return "", false
}

func parsePortableLauncherExe(iniPath string) string {
	f, err := os.Open(iniPath)
	if err != nil {
		return ""
	}
	defer f.Close()

	inLaunch := false
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section := strings.TrimSpace(line[1 : len(line)-1])
			inLaunch = strings.EqualFold(section, "Launch")
			continue
		}
		if !inLaunch {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if ok && strings.EqualFold(strings.TrimSpace(k), "ProgramExecutable") {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func findPhotoshopExeBounded(root string, maxDepth int) string {
	type node struct {
		path  string
		depth int
	}
	skipNames := map[string]bool{
		"data":         true,
		"cache":        true,
		"temp":         true,
		"required":     true,
		"illustrator":  true,
		"node_modules": true,
		".git":         true,
		"locales":      true,
		"presets":      true,
	}

	queue := []node{{path: root, depth: 0}}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]

		entries, err := os.ReadDir(cur.path)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			name := ent.Name()
			if !ent.IsDir() {
				if strings.EqualFold(name, "Photoshop.exe") {
					return filepath.Join(cur.path, name)
				}
				continue
			}
			full := filepath.Join(cur.path, name)
			if strings.HasSuffix(strings.ToLower(name), ".app") {
				if exe, ok := resolveMacAppExecutable(full); ok {
					return exe
				}
				// Never descend inside unrelated .app bundles.
				continue
			}
			if cur.depth >= maxDepth {
				continue
			}
			if skipNames[strings.ToLower(name)] {
				continue
			}
			queue = append(queue, node{
				path:  full,
				depth: cur.depth + 1,
			})
		}
	}
	return ""
}

func inferKindFromPath(exePath string) string {
	low := strings.ToLower(filepath.ToSlash(exePath))
	if strings.Contains(low, "/app/program files/adobe/") || strings.Contains(low, "portable") {
		return "便携版 (PortableApps)"
	}
	if strings.HasPrefix(low, "c:/program files/adobe/") ||
		strings.HasPrefix(low, "/applications/") {
		return "系统安装"
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		userApps := strings.ToLower(filepath.ToSlash(filepath.Join(home, "Applications"))) + "/"
		if strings.HasPrefix(low, userApps) {
			return "系统安装"
		}
	}
	return "绿色 / 自定义版"
}

// BuildInstance inspects a resolved Photoshop executable path (Windows `Photoshop.exe`
// or macOS `*.app/Contents/MacOS/...`) and builds a complete PSInstance.
func BuildInstance(exePath, kind string, runningExePaths map[string]bool) (PSInstance, error) {
	absExe, err := filepath.Abs(exePath)
	if err != nil {
		absExe = exePath
	}

	var (
		installDir  string
		pluginsDir  string
		verStr      string
		major       int
		minor       int
		displayName string
	)

	if appBundle := findEnclosingAppBundle(absExe); appBundle != "" {
		parent := filepath.Dir(appBundle)
		if isMacApplicationsRoot(parent) {
			// Standalone .app placed directly inside /Applications or ~/Applications.
			installDir = appBundle
			pluginsDir = filepath.Join(appBundle, "Contents", "Plug-ins")
		} else {
			// Standard Adobe macOS layout: /Applications/Adobe Photoshop <Year>/Adobe Photoshop <Year>.app + Plug-ins.
			installDir = parent
			pluginsDir = filepath.Join(parent, "Plug-ins")
		}
		displayName = strings.TrimSuffix(filepath.Base(appBundle), filepath.Ext(appBundle))

		if plist, perr := readMacAppPlist(appBundle); perr == nil {
			if plist.BundleDisplayName != "" && strings.Contains(strings.ToLower(plist.BundleDisplayName), "photoshop") {
				displayName = plist.BundleDisplayName
			} else if plist.BundleName != "" && strings.Contains(strings.ToLower(plist.BundleName), "photoshop") {
				displayName = plist.BundleName
			}
			if maj, min, full, ok := parseVersionString(plist.ShortVersionString); ok {
				major, minor, verStr = maj, min, full
			} else if maj, min, full, ok := parseVersionString(plist.BundleVersion); ok {
				major, minor, verStr = maj, min, full
			}
		}
		if major == 0 {
			if y, ok := inferMajorFromPath(appBundle, installDir); ok {
				major = y
				verStr = fmt.Sprintf("%d.0", major)
			}
		}
	} else {
		installDir = filepath.Dir(absExe)
		pluginsDir = filepath.Join(installDir, "Plug-ins")
		displayName = filepath.Base(installDir)

		ver, verr := ReadPEVersion(absExe)
		if verr == nil && ver.Major > 0 {
			major = ver.Major
			minor = ver.Minor
			verStr = ver.String()
			if ver.ProductName != "" && strings.Contains(strings.ToLower(ver.ProductName), "photoshop") {
				displayName = ver.ProductName
			}
		} else {
			// Fallback to directory name heuristic if PE version block is unavailable (e.g. stripped synthetic test).
			if y, ok := inferMajorFromPath(installDir); ok {
				major = y
				verStr = fmt.Sprintf("%d.0", major)
			}
		}
	}

	if displayName == "" || !strings.Contains(strings.ToLower(displayName), "photoshop") {
		if major >= 21 {
			displayName = fmt.Sprintf("Adobe Photoshop %d", 2000+major-1)
		} else {
			displayName = "Adobe Photoshop"
		}
	}

	compatible := IsCompatibleMajor(major)
	supportsUXP := SupportsUXPMajor(major)
	installedVer := ReadInstalledPluginVersion(pluginsDir)
	bridgeVer := ReadInstalledBridgeVersion(pluginsDir)
	installedEdition := ""
	switch {
	case installedVer != "" && bridgeVer != "":
		installedEdition = EditionBoth
	case installedVer != "":
		installedEdition = EditionUXP
	case bridgeVer != "":
		installedEdition = EditionCompanion
	}
	selectedEdition := EditionCompanion
	if supportsUXP && !(bridgeVer != "" && installedVer == "") {
		selectedEdition = EditionUXP
	}
	needsAdmin := !CheckWritePermission(pluginsDir)
	running := runningExePaths[strings.ToLower(filepath.Clean(absExe))]

	return PSInstance{
		ID:                     strings.ToLower(filepath.Clean(absExe)),
		Name:                   displayName,
		Version:                verStr,
		Major:                  major,
		Minor:                  minor,
		Compatible:             compatible,
		SupportsUXP:            supportsUXP,
		ExePath:                absExe,
		InstallDir:             installDir,
		PluginsDir:             pluginsDir,
		Kind:                   kind,
		Running:                running,
		NeedsAdmin:             needsAdmin,
		InstalledVersion:       installedVer,
		BridgeInstalledVersion: bridgeVer,
		InstalledEdition:       installedEdition,
		SelectedEdition:        selectedEdition,
		Selected:               compatible,
	}, nil
}

// inferMajorFromPath extracts a Photoshop major version from path metadata when
// binary version blocks (PE / Info.plist) are absent. It prioritizes each path's
// own basename and PortableApps outer folder before falling back to ancestor
// segments (innermost first) and the full path, preventing older years in parent
// backup folders from overriding the actual Photoshop directory name.
func inferMajorFromPath(paths ...string) (int, bool) {
	matchHint := func(hint string) (int, bool) {
		matches := folderYearOrVersionRe.FindAllStringSubmatch(hint, -1)
		for i := len(matches) - 1; i >= 0; i-- {
			if len(matches[i]) >= 2 {
				if y, ok := parseFolderMajor(matches[i][1]); ok {
					return y, true
				}
			}
		}
		return 0, false
	}

	// 1. Prefer the exact folder/bundle basename first.
	for _, p := range paths {
		cleaned := filepath.Clean(strings.TrimSpace(p))
		if cleaned == "" || cleaned == "." {
			continue
		}
		if y, ok := matchHint(filepath.Base(cleaned)); ok {
			return y, true
		}
	}

	// 2. Next check PortableApps outer directory name (parent of "App").
	for _, p := range paths {
		if outer := portableAppsOuterName(p); outer != "" {
			if y, ok := matchHint(outer); ok {
				return y, true
			}
		}
	}

	// 3. Walk remaining ancestor segments from innermost to outermost.
	for _, p := range paths {
		cur := filepath.Clean(strings.TrimSpace(p))
		if cur == "" || cur == "." {
			continue
		}
		for {
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
			if y, ok := matchHint(filepath.Base(cur)); ok {
				return y, true
			}
		}
	}

	// 4. Final fallback across the full path (handles adjacent segments like "Photoshop/2026").
	for _, p := range paths {
		if y, ok := matchHint(p); ok {
			return y, true
		}
	}
	return 0, false
}

func portableAppsOuterName(p string) string {
	cur := filepath.Clean(strings.TrimSpace(p))
	for cur != "" && cur != "." {
		if strings.EqualFold(filepath.Base(cur), "App") {
			outer := filepath.Dir(cur)
			if outer != cur {
				return filepath.Base(outer)
			}
			return ""
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ""
}

func parseFolderMajor(num string) (int, bool) {
	if len(num) == 4 && strings.HasPrefix(num, "20") {
		// Photoshop 2025 = 26.x, Photoshop 2026 = 27.x, Photoshop 2027 = 28.x
		var yr int
		if _, err := fmt.Sscanf(num, "%d", &yr); err == nil && yr >= 2020 {
			return yr - 2000 + 1, true
		}
	}
	var v int
	if _, err := fmt.Sscanf(num, "%d", &v); err == nil && v >= 20 && v < 100 {
		return v, true
	}
	return 0, false
}

// Keep unused fs import clean if needed later.
var _ fs.FileMode
