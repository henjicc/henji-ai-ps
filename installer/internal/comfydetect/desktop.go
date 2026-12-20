package comfydetect

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultDesktopPort   = 8000
	DefaultDesktopV2Port = 8188
)

var desktopV2ConfigDirNames = []string{
	"Comfy Desktop",
	"ComfyUI Desktop 2.0",
	"ComfyUI Launcher",
	"comfyui-desktop-2",
	"comfyui-launcher",
}

type desktopUninstallEntry struct {
	DisplayName     string
	Publisher       string
	InstallLocation string
	DisplayIcon     string
	UninstallString string
}

// Package-level hooks allow unit tests to stub OS registry / macOS app bundle queries
// deterministically without reading the host machine's real installation state.
var (
	readComfyProtocolCommand    = readComfyProtocolCommandOS
	readDesktopUninstallEntries = readDesktopUninstallEntriesOS
	macAppSearchDirsFn          = defaultMacAppSearchDirs
)

// DesktopInfo describes an official ComfyUI Desktop (Electron v1) installation,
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

// DesktopV2Install describes a single local ComfyUI instance managed by
// official Comfy Desktop 2.0 (Comfy-Org/Comfy-Desktop).
type DesktopV2Install struct {
	ID                string
	Name              string
	InstallPath       string
	RootDir           string
	CoreDir           string
	Adopted           bool
	AdoptedBaseDir    string
	Host              string
	Port              int
	UseSharedModels   bool
	SharedModelsDirs  []string
	DownloadModelsDir string
	LastLaunchedAt    string
	CreatedAt         string
	FromConfig        bool
}

// DesktopV2Info describes an official Comfy Desktop 2.0 installation and its local instances.
type DesktopV2Info struct {
	ConfigDir  string
	ExePath    string
	AppDir     string
	DataRoot   string
	InstallDir string
	ModelsDirs []string
	InputDir   string
	OutputDir  string
	Installs   []DesktopV2Install
}

type desktopV2Settings struct {
	InstallDir string   `json:"installDir"`
	ModelsDirs []string `json:"modelsDirs"`
	InputDir   string   `json:"inputDir"`
	OutputDir  string   `json:"outputDir"`
}

type desktopV2DataLocation struct {
	Mode string `json:"mode"`
}

type desktopV2InstallRecord struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	SourceID         string   `json:"sourceId"`
	Status           string   `json:"status"`
	InstallPath      string   `json:"installPath"`
	Adopted          bool     `json:"adopted"`
	AdoptedBaseDir   string   `json:"adoptedBaseDir"`
	LaunchArgs       any      `json:"launchArgs"`
	UseSharedModels  *bool    `json:"useSharedModels"`
	ModelDirs        []string `json:"modelDirs"`
	ModelDirsPrimary string   `json:"modelDirsPrimary"`
	LastLaunchedAt   any      `json:"lastLaunchedAt"`
	CreatedAt        any      `json:"createdAt"`
}

// DetectDesktop inspects the OS user-data directory for an official ComfyUI Desktop v1 install.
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
		if appBundle := findEnclosingAppBundle(exe); appBundle != "" {
			info.AppDir = appBundle
			core := filepath.Join(appBundle, "Contents", "Resources", "ComfyUI")
			if dirExists(core) {
				info.CoreDir = core
			}
		} else {
			core := filepath.Join(info.AppDir, "resources", "ComfyUI")
			if dirExists(core) {
				info.CoreDir = core
			}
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

// DetectDesktopV2 inspects official Comfy Desktop 2.0 configuration (`settings.json`,
// `data-location.json`, `installations.json`), registry executable lookup, and fallback
// `ComfyUI-Installs/*` directories.
func DetectDesktopV2() (DesktopV2Info, bool) {
	var info DesktopV2Info
	info.ConfigDir = desktopV2ConfigDir()

	if exe := findComfyDesktopV2Exe(); exe != "" {
		info.ExePath = cleanAbs(exe)
		if appBundle := findEnclosingAppBundle(info.ExePath); appBundle != "" {
			info.AppDir = appBundle
		} else {
			info.AppDir = filepath.Dir(info.ExePath)
		}
	}

	var settings desktopV2Settings
	var dataLoc desktopV2DataLocation
	if info.ConfigDir != "" {
		if readJSONWithBackup(filepath.Join(info.ConfigDir, "settings.json"), &settings) {
			info.InstallDir = strings.TrimSpace(settings.InstallDir)
			info.ModelsDirs = cleanDirList(settings.ModelsDirs)
			info.InputDir = strings.TrimSpace(settings.InputDir)
			info.OutputDir = strings.TrimSpace(settings.OutputDir)
		}
		_ = readJSONWithBackup(filepath.Join(info.ConfigDir, "data-location.json"), &dataLoc)
	}

	info.DataRoot = deriveDesktopV2DataRoot(info.ExePath, dataLoc.Mode)

	knownPaths := make(map[string]bool)
	markKnown := func(p string) {
		if strings.TrimSpace(p) == "" {
			return
		}
		knownPaths[normPathKey(p)] = true
	}

	if info.ConfigDir != "" {
		var records []desktopV2InstallRecord
		if readJSONWithBackup(filepath.Join(info.ConfigDir, "installations.json"), &records) {
			for _, rec := range records {
				installPath := strings.TrimSpace(rec.InstallPath)
				adoptedBase := strings.TrimSpace(rec.AdoptedBaseDir)
				if installPath != "" {
					markKnown(installPath)
					markKnown(filepath.Join(installPath, "ComfyUI"))
				}
				if adoptedBase != "" {
					markKnown(adoptedBase)
				}

				src := strings.ToLower(strings.TrimSpace(rec.SourceID))
				if src == "cloud" || src == "remote" {
					continue
				}
				status := strings.ToLower(strings.TrimSpace(rec.Status))
				if status != "" && status != "installed" {
					continue
				}

				var rootDir, coreDir string
				if rec.Adopted && adoptedBase != "" {
					if !dirExists(adoptedBase) {
						continue
					}
					rootDir = cleanAbs(adoptedBase)
					coreDir = resolveDesktopV2AdoptedCoreDir(installPath, rootDir)
				} else {
					if installPath == "" {
						continue
					}
					resolvedRoot, ok := resolveDesktopV2RegularRoot(installPath)
					if !ok {
						continue
					}
					rootDir = resolvedRoot
					coreDir = resolvedRoot
				}

				host, port := parseDesktopV2LaunchArgs(rec.LaunchArgs)
				if ch, cp := ReadComfySettingsLaunchArgs(rootDir); cp > 0 || ch != "" {
					if port == 0 && cp > 0 {
						port = cp
					}
					if host == "" && ch != "" {
						host = ch
					}
				}
				if port == 0 {
					port = DefaultDesktopV2Port
				}
				if host == "" {
					host = "127.0.0.1"
				}

				useShared := rec.UseSharedModels == nil || *rec.UseSharedModels
				sharedDirs, downloadDir := resolveLauncherModelDirs(
					rootDir,
					installPath,
					info.DataRoot,
					info.ModelsDirs,
					rec.UseSharedModels,
					rec.ModelDirs,
					rec.ModelDirsPrimary,
				)

				name := strings.TrimSpace(rec.Name)
				if name == "" && installPath != "" {
					name = filepath.Base(filepath.Clean(installPath))
				}

				markKnown(rootDir)
				markKnown(coreDir)

				info.Installs = append(info.Installs, DesktopV2Install{
					ID:                strings.TrimSpace(rec.ID),
					Name:              name,
					InstallPath:       cleanAbsIfNonEmpty(installPath),
					RootDir:           rootDir,
					CoreDir:           coreDir,
					Adopted:           rec.Adopted && adoptedBase != "",
					AdoptedBaseDir:    cleanAbsIfNonEmpty(adoptedBase),
					Host:              host,
					Port:              port,
					UseSharedModels:   useShared,
					SharedModelsDirs:  sharedDirs,
					DownloadModelsDir: downloadDir,
					LastLaunchedAt:    formatTimestampAny(rec.LastLaunchedAt),
					CreatedAt:         formatTimestampAny(rec.CreatedAt),
					FromConfig:        true,
				})
			}
		}
	}

	// Fallback scan of `<dataRoot>\ComfyUI-Installs\*` so instances remain discoverable
	// even if `installations.json` is missing or damaged.
	for _, container := range desktopV2InstallsContainers(info) {
		entries, err := os.ReadDir(container)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			if !ent.IsDir() {
				continue
			}
			instContainer := cleanAbs(filepath.Join(container, ent.Name()))
			if knownPaths[normPathKey(instContainer)] {
				continue
			}
			comfySub := filepath.Join(instContainer, "ComfyUI")
			hasMainPy := fileExists(filepath.Join(comfySub, "main.py"))
			hasMarker := dirExists(filepath.Join(instContainer, "standalone-env")) ||
				pathExists(filepath.Join(instContainer, ".comfyui-desktop-2"))
			if !hasMainPy && !hasMarker {
				continue
			}

			var rootDir string
			switch {
			case hasMainPy || isComfyRoot(comfySub):
				rootDir = cleanAbs(comfySub)
			case isComfyRoot(instContainer):
				rootDir = instContainer
			default:
				continue
			}
			if knownPaths[normPathKey(rootDir)] {
				continue
			}
			markKnown(instContainer)
			markKnown(rootDir)

			host, port := ReadComfySettingsLaunchArgs(rootDir)
			if port == 0 {
				port = DefaultDesktopV2Port
			}
			if host == "" {
				host = "127.0.0.1"
			}

			sharedDirs, downloadDir := resolveLauncherModelDirs(
				rootDir,
				instContainer,
				info.DataRoot,
				info.ModelsDirs,
				nil,
				nil,
				"",
			)

			info.Installs = append(info.Installs, DesktopV2Install{
				Name:              ent.Name(),
				InstallPath:       instContainer,
				RootDir:           rootDir,
				CoreDir:           rootDir,
				Host:              host,
				Port:              port,
				UseSharedModels:   true,
				SharedModelsDirs:  sharedDirs,
				DownloadModelsDir: downloadDir,
				FromConfig:        false,
			})
		}
	}

	sortDesktopV2Installs(info.Installs)

	hasAny := info.ExePath != "" || len(info.Installs) > 0 || (info.ConfigDir != "" && (len(info.ModelsDirs) > 0 || info.InstallDir != ""))
	if !hasAny {
		return DesktopV2Info{}, false
	}
	return info, true
}

// matchDesktopV2 checks whether absRoot belongs to an official Comfy Desktop 2.0 instance
// (either configured in installations.json, discovered via ComfyUI-Installs fallback,
// or structurally identifiable via standalone-env / .comfyui-desktop-2 / ComfyUI-Installs).
func matchDesktopV2(absRoot string) (DesktopV2Info, DesktopV2Install, bool) {
	v2, ok := DetectDesktopV2()
	if ok {
		for _, inst := range v2.Installs {
			if samePath(inst.RootDir, absRoot) ||
				(inst.CoreDir != "" && samePath(inst.CoreDir, absRoot)) ||
				(inst.InstallPath != "" && samePath(inst.InstallPath, absRoot)) {
				return v2, inst, true
			}
		}
	}

	if !hasDesktopV2Structure(absRoot) {
		return DesktopV2Info{}, DesktopV2Install{}, false
	}

	cleanRoot := cleanAbs(absRoot)
	parent := filepath.Dir(cleanRoot)
	instPath := cleanRoot
	name := filepath.Base(cleanRoot)
	if strings.EqualFold(filepath.Base(cleanRoot), "ComfyUI") && parent != "" && parent != cleanRoot {
		instPath = parent
		name = filepath.Base(parent)
	}

	host, port := ReadComfySettingsLaunchArgs(cleanRoot)
	if port == 0 {
		port = DefaultDesktopV2Port
	}
	if host == "" {
		host = "127.0.0.1"
	}

	sharedDirs, downloadDir := resolveLauncherModelDirs(
		cleanRoot,
		instPath,
		v2.DataRoot,
		v2.ModelsDirs,
		nil,
		nil,
		"",
	)

	synthetic := DesktopV2Install{
		Name:              name,
		InstallPath:       instPath,
		RootDir:           cleanRoot,
		CoreDir:           cleanRoot,
		Host:              host,
		Port:              port,
		UseSharedModels:   true,
		SharedModelsDirs:  sharedDirs,
		DownloadModelsDir: downloadDir,
		FromConfig:        false,
	}
	return v2, synthetic, true
}

func hasDesktopV2Structure(root string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	parent := filepath.Dir(root)
	if dirExists(filepath.Join(parent, "standalone-env")) ||
		pathExists(filepath.Join(parent, ".comfyui-desktop-2")) ||
		pathExists(filepath.Join(root, ".comfyui-desktop-2")) {
		return true
	}
	low := strings.ToLower(strings.ReplaceAll(filepath.ToSlash(filepath.Clean(root)), `\`, "/"))
	return strings.Contains(low, "/comfyui-installs/")
}

// resolveLauncherModelDirs implements Comfy Desktop 2.0's shared-model and primary
// download directory resolution rules.
func resolveLauncherModelDirs(
	rootDir string,
	installPath string,
	dataRoot string,
	settingsModelsDirs []string,
	useSharedPtr *bool,
	recordModelDirs []string,
	modelDirsPrimary string,
) (sharedDirs []string, downloadDir string) {
	ownModelsDir := cleanAbs(filepath.Join(rootDir, "models"))
	useShared := useSharedPtr == nil || *useSharedPtr

	if useShared {
		var rawDirs []string
		if len(settingsModelsDirs) > 0 {
			rawDirs = append(rawDirs, settingsModelsDirs...)
		} else {
			for _, sib := range siblingSharedModelsCandidates(installPath, rootDir) {
				if dirExists(sib) {
					rawDirs = append(rawDirs, sib)
				}
			}
			if dataRoot != "" {
				cand := filepath.Join(dataRoot, "ComfyUI-Shared", "models")
				if dirExists(cand) {
					rawDirs = append(rawDirs, cand)
				}
			}
		}
		rawDirs = append(rawDirs, recordModelDirs...)

		seen := make(map[string]bool)
		ownKey := normPathKey(ownModelsDir)
		for _, d := range rawDirs {
			trimmed := strings.TrimSpace(d)
			if trimmed == "" {
				continue
			}
			abs := cleanAbs(trimmed)
			key := normPathKey(abs)
			if key == "" || key == ownKey || seen[key] {
				continue
			}
			seen[key] = true
			sharedDirs = append(sharedDirs, abs)
		}
	}

	primary := strings.TrimSpace(modelDirsPrimary)
	if primary != "" {
		primaryAbs := cleanAbs(primary)
		if samePath(primaryAbs, ownModelsDir) {
			return sharedDirs, ownModelsDir
		}
		if containsPath(sharedDirs, primaryAbs) {
			return sharedDirs, primaryAbs
		}
	}

	if useShared && len(sharedDirs) > 0 {
		return sharedDirs, sharedDirs[0]
	}
	return sharedDirs, ownModelsDir
}

func siblingSharedModelsCandidates(installPath, rootDir string) []string {
	var out []string
	seen := make(map[string]bool)
	add := func(p string) {
		if strings.TrimSpace(p) == "" {
			return
		}
		abs := cleanAbs(p)
		k := normPathKey(abs)
		if k != "" && !seen[k] {
			seen[k] = true
			out = append(out, abs)
		}
	}

	if strings.TrimSpace(installPath) != "" {
		ip := filepath.Clean(installPath)
		add(filepath.Join(ip, "..", "..", "ComfyUI-Shared", "models"))
		if strings.EqualFold(filepath.Base(ip), "ComfyUI") {
			add(filepath.Join(ip, "..", "..", "..", "ComfyUI-Shared", "models"))
		}
	}
	if strings.TrimSpace(rootDir) != "" {
		r := filepath.Clean(rootDir)
		if strings.EqualFold(filepath.Base(r), "ComfyUI") {
			add(filepath.Join(r, "..", "..", "..", "ComfyUI-Shared", "models"))
		}
		add(filepath.Join(r, "..", "..", "ComfyUI-Shared", "models"))
	}
	return out
}

func resolveDesktopV2RegularRoot(installPath string) (string, bool) {
	cleanInstall := filepath.Clean(installPath)
	comfySub := filepath.Join(cleanInstall, "ComfyUI")
	if isComfyRoot(comfySub) || fileExists(filepath.Join(comfySub, "main.py")) || dirExists(comfySub) {
		return cleanAbs(comfySub), true
	}
	if isComfyRoot(cleanInstall) || fileExists(filepath.Join(cleanInstall, "main.py")) || dirExists(cleanInstall) {
		return cleanAbs(cleanInstall), true
	}
	return "", false
}

func resolveDesktopV2AdoptedCoreDir(installPath, adoptedBase string) string {
	if strings.TrimSpace(installPath) == "" {
		return adoptedBase
	}
	cleanInstall := filepath.Clean(installPath)
	comfySub := filepath.Join(cleanInstall, "ComfyUI")
	if dirExists(comfySub) {
		return cleanAbs(comfySub)
	}
	if fileExists(filepath.Join(cleanInstall, "main.py")) {
		return cleanAbs(cleanInstall)
	}
	return cleanAbs(comfySub)
}

func desktopV2ConfigDir() string {
	appData := strings.TrimSpace(os.Getenv("APPDATA"))
	if appData == "" {
		if cfgDir, err := os.UserConfigDir(); err == nil {
			appData = strings.TrimSpace(cfgDir)
		}
	}
	if appData == "" {
		return ""
	}

	// Pass 1: prefer directories with primary settings.json or installations.json.
	for _, name := range desktopV2ConfigDirNames {
		dir := filepath.Join(appData, name)
		if fileExists(filepath.Join(dir, "installations.json")) || fileExists(filepath.Join(dir, "settings.json")) {
			return dir
		}
	}
	// Pass 2: backup files or data-location.json.
	for _, name := range desktopV2ConfigDirNames {
		dir := filepath.Join(appData, name)
		if fileExists(filepath.Join(dir, "installations.json.bak")) ||
			fileExists(filepath.Join(dir, "settings.json.bak")) ||
			fileExists(filepath.Join(dir, "data-location.json")) {
			return dir
		}
	}
	// Pass 3: existing config folder.
	for _, name := range desktopV2ConfigDirNames {
		dir := filepath.Join(appData, name)
		if dirExists(dir) {
			return dir
		}
	}
	return ""
}

func deriveDesktopV2DataRoot(exePath, mode string) string {
	localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
	if exeVol := extractDrivePrefix(exePath); exeVol != "" {
		inLocalApp := localApp != "" && isPathUnder(exePath, localApp)
		if !inLocalApp {
			if sysVol := systemDrivePrefix(); sysVol != "" && !strings.EqualFold(exeVol, sysVol) {
				return filepath.Join(exeVol+string(os.PathSeparator), "Comfy-Desktop")
			}
		}
	}

	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "legacy-home":
		if home := userProfileDir(); home != "" {
			return home
		}
	}

	if localApp != "" {
		return filepath.Join(localApp, "Comfy-Desktop")
	}
	if home := userProfileDir(); home != "" {
		return home
	}
	return ""
}

func desktopV2InstallsContainers(info DesktopV2Info) []string {
	var out []string
	seen := make(map[string]bool)
	add := func(dir string) {
		trimmed := strings.TrimSpace(dir)
		if trimmed == "" || !dirExists(trimmed) {
			return
		}
		abs := cleanAbs(trimmed)
		key := normPathKey(abs)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, abs)
	}

	if info.InstallDir != "" {
		add(info.InstallDir)
	}
	if info.DataRoot != "" {
		add(filepath.Join(info.DataRoot, "ComfyUI-Installs"))
	}
	if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
		add(filepath.Join(localApp, "Comfy-Desktop", "ComfyUI-Installs"))
	}
	if exeVol := extractDrivePrefix(info.ExePath); exeVol != "" {
		if sysVol := systemDrivePrefix(); sysVol != "" && !strings.EqualFold(exeVol, sysVol) {
			add(filepath.Join(exeVol+string(os.PathSeparator), "Comfy-Desktop", "ComfyUI-Installs"))
		}
	}
	if home := userProfileDir(); home != "" {
		add(filepath.Join(home, "ComfyUI-Installs"))
	}
	return out
}

// findComfyDesktopV2Exe locates the official Comfy Desktop 2.0 executable in priority order:
// 1. HKCU\Software\Classes\comfy\shell\open\command
// 2. Uninstall registry entries matching Publisher/DisplayName containing "comfy" (excluding v1)
// 3. Common default installation paths under %LocalAppData%\Programs and %ProgramFiles%.
func findComfyDesktopV2Exe() string {
	// Priority 1: comfy:// URL protocol handler command.
	if cmd := strings.TrimSpace(readComfyProtocolCommand()); cmd != "" {
		if exe := extractExeFromCommandLine(cmd); exe != "" {
			if isValidDesktopV2Exe(exe) {
				return exe
			}
		}
	}

	// Priority 2: Windows Uninstall entries (no hardcoded GUIDs).
	for _, entry := range readDesktopUninstallEntries() {
		if !isMatchingDesktopV2Uninstall(entry) {
			continue
		}
		for _, dir := range candidateDirsFromUninstall(entry) {
			if isDesktopV1ProgramDir(dir) {
				continue
			}
			if exe := findDesktopV2ExeInDir(dir); exe != "" {
				return exe
			}
		}
	}

	// Priority 3: Standard default installation folders (Windows & macOS .app bundles).
	var fallbacks []string
	if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
		fallbacks = append(fallbacks, filepath.Join(localApp, "Programs", "Comfy Desktop", "Comfy Desktop.exe"))
	}
	if progFiles := strings.TrimSpace(os.Getenv("ProgramFiles")); progFiles != "" {
		fallbacks = append(fallbacks, filepath.Join(progFiles, "Comfy Desktop", "Comfy Desktop.exe"))
	}
	for _, appsDir := range macAppSearchDirsFn() {
		fallbacks = append(fallbacks,
			filepath.Join(appsDir, "Comfy Desktop.app", "Contents", "MacOS", "Comfy Desktop"),
			filepath.Join(appsDir, "Comfy.app", "Contents", "MacOS", "Comfy"),
		)
	}
	for _, p := range fallbacks {
		if isValidDesktopV2Exe(p) {
			return p
		}
	}
	return ""
}

func isMatchingDesktopV2Uninstall(entry desktopUninstallEntry) bool {
	pub := strings.ToLower(strings.TrimSpace(entry.Publisher))
	name := strings.ToLower(strings.TrimSpace(entry.DisplayName))
	return strings.Contains(pub, "comfy") && strings.Contains(name, "comfy")
}

func candidateDirsFromUninstall(entry desktopUninstallEntry) []string {
	var out []string
	seen := make(map[string]bool)
	addDir := func(d string) {
		trimmed := strings.TrimSpace(strings.Trim(d, `"`))
		if trimmed == "" || !dirExists(trimmed) {
			return
		}
		clean := filepath.Clean(trimmed)
		k := strings.ToLower(clean)
		if seen[k] {
			return
		}
		seen[k] = true
		out = append(out, clean)
	}

	// 1. InstallLocation
	if loc := strings.TrimSpace(strings.Trim(entry.InstallLocation, `"`)); loc != "" {
		addDir(loc)
	}
	// 2. DisplayIcon (may carry trailing `,0` icon index)
	if icon := stripIconIndex(entry.DisplayIcon); icon != "" {
		if dirExists(icon) {
			addDir(icon)
		} else if isAbsAnyPath(icon) {
			addDir(filepath.Dir(icon))
		}
	}
	// 3. UninstallString
	if uninst := extractExeFromCommandLine(entry.UninstallString); uninst != "" {
		base := strings.ToLower(filepath.Base(uninst))
		if base != "msiexec.exe" && isAbsAnyPath(uninst) {
			addDir(filepath.Dir(uninst))
		}
	}
	return out
}

func findDesktopV2ExeInDir(dir string) string {
	for _, name := range []string{"Comfy Desktop.exe", "Comfy.exe", "ComfyUI.exe"} {
		cand := filepath.Join(dir, name)
		if isValidDesktopV2Exe(cand) {
			return cand
		}
	}
	return ""
}

func isValidDesktopV2Exe(exePath string) bool {
	if strings.TrimSpace(exePath) == "" {
		return false
	}
	if isIgnoredDesktopExe(filepath.Base(exePath)) {
		return false
	}
	if !fileExists(exePath) {
		return false
	}
	return !isDesktopV1ProgramDir(filepath.Dir(exePath))
}

func isIgnoredDesktopExe(baseName string) bool {
	low := strings.ToLower(strings.TrimSpace(baseName))
	return strings.HasPrefix(low, "uninstall") || strings.HasPrefix(low, "update")
}

func isDesktopV1ProgramDir(dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	low := strings.ToLower(strings.ReplaceAll(filepath.ToSlash(filepath.Clean(dir)), `\`, "/"))
	if strings.Contains(low, "comfyorgcomfyui-electron") || strings.Contains(low, "/resources/comfyui") {
		return true
	}
	if appBundle := findEnclosingAppBundle(dir); appBundle != "" {
		if dirExists(filepath.Join(appBundle, "Contents", "Resources", "ComfyUI")) {
			return true
		}
	}
	return dirExists(filepath.Join(dir, "resources", "ComfyUI")) ||
		dirExists(filepath.Join(dir, "Contents", "Resources", "ComfyUI"))
}

func isDesktopV2ProgramPath(p string, v2 DesktopV2Info) bool {
	cleaned := filepath.Clean(strings.TrimSpace(p))
	if cleaned == "" {
		return false
	}
	dir := cleaned
	if st, err := os.Stat(cleaned); err == nil && !st.IsDir() {
		dir = filepath.Dir(cleaned)
	}
	if isDesktopV1ProgramDir(dir) {
		return false
	}
	if appBundle := findEnclosingAppBundle(cleaned); appBundle != "" {
		lowBundle := strings.ToLower(filepath.Base(appBundle))
		if lowBundle == "comfy desktop.app" || lowBundle == "comfy.app" {
			return true
		}
		if v2.AppDir != "" && samePath(appBundle, v2.AppDir) {
			return true
		}
	}
	if v2.ExePath != "" && (samePath(cleaned, v2.ExePath) || samePath(cleaned, filepath.Dir(v2.ExePath))) {
		return true
	}
	lowBase := strings.ToLower(filepath.Base(cleaned))
	if lowBase == "comfy desktop.exe" || lowBase == "comfy.exe" || lowBase == "comfy desktop" {
		return true
	}
	if dirExists(cleaned) && (fileExists(filepath.Join(cleaned, "Comfy Desktop.exe")) || fileExists(filepath.Join(cleaned, "Comfy.exe"))) {
		return true
	}
	return false
}

func extractExeFromCommandLine(cmd string) string {
	s := strings.TrimSpace(cmd)
	if s == "" {
		return ""
	}
	if s[0] == '"' {
		if end := strings.IndexByte(s[1:], '"'); end >= 0 {
			return strings.TrimSpace(s[1 : 1+end])
		}
		return strings.TrimSpace(strings.Trim(s, `"`))
	}
	if s[0] == '\'' {
		if end := strings.IndexByte(s[1:], '\''); end >= 0 {
			return strings.TrimSpace(s[1 : 1+end])
		}
		return strings.TrimSpace(strings.Trim(s, `'`))
	}

	low := strings.ToLower(s)
	searchFrom := 0
	for {
		rel := strings.Index(low[searchFrom:], ".exe")
		if rel < 0 {
			break
		}
		end := searchFrom + rel + 4
		if end == len(s) || s[end] == ' ' || s[end] == '\t' || s[end] == ',' || s[end] == '"' || s[end] == ';' {
			return strings.TrimSpace(s[:end])
		}
		searchFrom = end
	}

	fields := strings.Fields(s)
	if len(fields) > 0 {
		return fields[0]
	}
	return ""
}

func stripIconIndex(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if idx := strings.LastIndexByte(s, ','); idx > 0 {
		suffix := strings.TrimSpace(s[idx+1:])
		if _, err := strconv.Atoi(suffix); err == nil {
			s = strings.TrimSpace(s[:idx])
		}
	}
	return strings.TrimSpace(strings.Trim(s, `"`))
}

func parseDesktopV2LaunchArgs(raw any) (host string, port int) {
	switch v := raw.(type) {
	case string:
		return ParseEndpointFromCommand(v)
	case []any:
		var tokens []string
		for _, item := range v {
			if s, ok := item.(string); ok {
				trimmed := strings.TrimSpace(s)
				if trimmed != "" {
					tokens = append(tokens, trimmed)
				}
			}
		}
		return parseLaunchArgTokens(tokens)
	case []string:
		return parseLaunchArgTokens(v)
	case map[string]any:
		for k, val := range v {
			key := strings.TrimLeft(strings.ToLower(strings.TrimSpace(k)), "-")
			switch key {
			case "port":
				if p := parseAnyPort(val); p > 0 {
					port = p
				}
			case "listen":
				if s, ok := val.(string); ok && strings.TrimSpace(s) != "" {
					host = normalizeListenHost(s)
				}
			}
		}
		return host, port
	}
	return "", 0
}

func parseLaunchArgTokens(tokens []string) (host string, port int) {
	for i := 0; i < len(tokens); i++ {
		tok := strings.Trim(strings.TrimSpace(tokens[i]), `"'`)
		low := strings.ToLower(tok)
		switch {
		case low == "--port" && i+1 < len(tokens):
			if p := parseAnyPort(strings.Trim(tokens[i+1], `"'`)); p > 0 {
				port = p
			}
			i++
		case strings.HasPrefix(low, "--port="):
			if p := parseAnyPort(strings.Trim(tok[len("--port="):], `"'`)); p > 0 {
				port = p
			}
		case low == "--listen" && i+1 < len(tokens):
			val := strings.Trim(tokens[i+1], `"'`)
			if val != "" && !strings.HasPrefix(val, "-") {
				host = normalizeListenHost(val)
				i++
			}
		case strings.HasPrefix(low, "--listen="):
			val := strings.Trim(tok[len("--listen="):], `"'`)
			if val != "" {
				host = normalizeListenHost(val)
			}
		}
	}
	return host, port
}

func sortDesktopV2Installs(list []DesktopV2Install) {
	sort.SliceStable(list, func(i, j int) bool {
		if cmp := compareTimestampDesc(list[i].LastLaunchedAt, list[j].LastLaunchedAt); cmp != 0 {
			return cmp < 0
		}
		if cmp := compareTimestampDesc(list[i].CreatedAt, list[j].CreatedAt); cmp != 0 {
			return cmp < 0
		}
		ni := strings.ToLower(list[i].Name)
		nj := strings.ToLower(list[j].Name)
		if ni != nj {
			return ni < nj
		}
		return strings.ToLower(list[i].RootDir) < strings.ToLower(list[j].RootDir)
	})
}

func compareTimestampDesc(a, b string) int {
	ta, okA := parseTimestampString(a)
	tb, okB := parseTimestampString(b)
	switch {
	case okA && okB:
		if ta.After(tb) {
			return -1
		}
		if ta.Before(tb) {
			return 1
		}
		return 0
	case okA && !okB:
		return -1
	case !okA && okB:
		return 1
	}
	sa := strings.TrimSpace(a)
	sb := strings.TrimSpace(b)
	if sa == sb {
		return 0
	}
	if sa != "" && sb == "" {
		return -1
	}
	if sa == "" && sb != "" {
		return 1
	}
	if sa > sb {
		return -1
	}
	return 1
}

func parseTimestampString(s string) (time.Time, bool) {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, trimmed); err == nil {
			return t, true
		}
	}
	if num, err := strconv.ParseInt(trimmed, 10, 64); err == nil && num > 0 {
		if num > 1_000_000_000_000 {
			return time.UnixMilli(num), true
		}
		return time.Unix(num, 0), true
	}
	return time.Time{}, false
}

func formatTimestampAny(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case float64:
		if x > 0 {
			return strconv.FormatInt(int64(x), 10)
		}
	}
	return ""
}

func readJSONWithBackup(path string, dst any) bool {
	for _, cand := range []string{path, path + ".bak"} {
		raw, err := os.ReadFile(cand)
		if err != nil {
			continue
		}
		if json.Unmarshal(raw, dst) == nil {
			return true
		}
	}
	return false
}

func cleanDirList(dirs []string) []string {
	var out []string
	seen := make(map[string]bool)
	for _, d := range dirs {
		trimmed := strings.TrimSpace(d)
		if trimmed == "" {
			continue
		}
		abs := cleanAbs(trimmed)
		k := normPathKey(abs)
		if !seen[k] {
			seen[k] = true
			out = append(out, abs)
		}
	}
	return out
}

func cleanAbs(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	if abs, err := filepath.Abs(trimmed); err == nil {
		return filepath.Clean(abs)
	}
	return filepath.Clean(trimmed)
}

func cleanAbsIfNonEmpty(p string) string {
	if strings.TrimSpace(p) == "" {
		return ""
	}
	return cleanAbs(p)
}

func normPathKey(p string) string {
	if strings.TrimSpace(p) == "" {
		return ""
	}
	return strings.ToLower(cleanAbs(p))
}

func containsPath(list []string, target string) bool {
	for _, item := range list {
		if samePath(item, target) {
			return true
		}
	}
	return false
}

func isPathUnder(child, parent string) bool {
	if strings.TrimSpace(child) == "" || strings.TrimSpace(parent) == "" {
		return false
	}
	cSlash := strings.ToLower(strings.TrimRight(filepath.ToSlash(cleanAbs(child)), "/"))
	pSlash := strings.ToLower(strings.TrimRight(filepath.ToSlash(cleanAbs(parent)), "/"))
	if cSlash == pSlash {
		return true
	}
	return strings.HasPrefix(cSlash, pSlash+"/")
}

func extractDrivePrefix(p string) string {
	s := strings.TrimSpace(p)
	if len(s) >= 2 && s[1] == ':' && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z')) {
		return strings.ToUpper(s[:2])
	}
	return ""
}

func systemDrivePrefix() string {
	if sd := extractDrivePrefix(os.Getenv("SystemDrive")); sd != "" {
		return sd
	}
	if wd := extractDrivePrefix(os.Getenv("WINDIR")); wd != "" {
		return wd
	}
	if la := extractDrivePrefix(os.Getenv("LOCALAPPDATA")); la != "" {
		return la
	}
	return ""
}

func userProfileDir() string {
	if up := strings.TrimSpace(os.Getenv("USERPROFILE")); up != "" {
		return up
	}
	if home, err := os.UserHomeDir(); err == nil {
		return strings.TrimSpace(home)
	}
	return ""
}

func isAbsAnyPath(p string) bool {
	return filepath.IsAbs(p) || extractDrivePrefix(p) != ""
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
	low := strings.ToLower(strings.ReplaceAll(filepath.ToSlash(filepath.Clean(p)), `\`, "/"))
	if strings.HasSuffix(low, "/comfyui.exe") ||
		strings.HasSuffix(low, "/comfyui.app") ||
		strings.Contains(low, "/comfyui.app/") ||
		strings.Contains(low, "comfyorgcomfyui-electron") ||
		strings.Contains(low, "/resources/comfyui") {
		return true
	}
	// Check if this folder directly contains ComfyUI.exe + resources/ComfyUI or macOS bundle structure.
	dir := p
	if st, err := os.Stat(p); err == nil && !st.IsDir() {
		dir = filepath.Dir(p)
	}
	if fileExists(filepath.Join(dir, "ComfyUI.exe")) && dirExists(filepath.Join(dir, "resources", "ComfyUI")) {
		return true
	}
	if appBundle := findEnclosingAppBundle(p); appBundle != "" {
		return dirExists(filepath.Join(appBundle, "Contents", "Resources", "ComfyUI"))
	}
	return false
}

func findEnclosingAppBundle(p string) string {
	cur := filepath.Clean(strings.TrimSpace(p))
	for cur != "" {
		if strings.HasSuffix(strings.ToLower(cur), ".app") {
			if dirExists(cur) {
				return cur
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ""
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
