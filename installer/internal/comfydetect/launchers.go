package comfydetect

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// LauncherCandidate represents a discovered way to launch a ComfyUI installation.
type LauncherCandidate struct {
	Label   string `json:"label"`
	Path    string `json:"path"`
	WorkDir string `json:"workDir"`
	Kind    string `json:"kind"` // "script" | "ps1" | "sh" | "app" | "exe" | "lnk" | "python"
	Port    int    `json:"port,omitempty"`
	Host    string `json:"host,omitempty"`
	Score   int    `json:"-"`
}

var (
	flagPortRe   = regexp.MustCompile(`(?i)(?:--port(?:\s+|=)|COMFYUI_PORT\s*=\s*)["']?(\d{2,5})["']?`)
	flagListenRe = regexp.MustCompile(`(?i)--listen(?:\s+|=)["']?([A-Za-z0-9.:_-]+)["']?`)
	jsonPortRe   = regexp.MustCompile(`(?i)"port"\s*:\s*(\d{2,5})`)
)

// ParseEndpointFromCommand extracts host and port from a ComfyUI command line or script text.
func ParseEndpointFromCommand(text string) (host string, port int) {
	if m := flagPortRe.FindStringSubmatch(text); len(m) >= 2 {
		if p, err := strconv.Atoi(m[1]); err == nil && p > 0 && p <= 65535 {
			port = p
		}
	}
	if m := flagListenRe.FindStringSubmatch(text); len(m) >= 2 {
		h := strings.TrimSpace(m[1])
		switch h {
		case "", "0.0.0.0", "::", "[::]":
			host = "127.0.0.1"
		default:
			host = h
		}
	}
	return host, port
}

// DiscoverLaunchers scans rootDir and its parent directory for ComfyUI launch scripts,
// desktop/pack launcher executables, and embedded/venv Python fallbacks.
func DiscoverLaunchers(rootDir string) []LauncherCandidate {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		absRoot = rootDir
	}
	parentDir := filepath.Dir(absRoot)

	var found []LauncherCandidate
	seen := make(map[string]bool)
	add := func(c LauncherCandidate) {
		key := strings.ToLower(filepath.Clean(c.Path))
		if key == "" || seen[key] {
			return
		}
		seen[key] = true
		found = append(found, c)
	}

	// Scan rootDir first (higher priority), then immediate parentDir (e.g. portable/pack wrapper),
	// and non-root grandparentDir (e.g. Stability Matrix Data/Packages/ComfyUI or double-nested packs).
	scanDirs := []struct {
		dir      string
		baseBias int
	}{
		{dir: absRoot, baseBias: 20},
	}
	if parentDir != absRoot && parentDir != "" && !isFilesystemRoot(parentDir) {
		scanDirs = append(scanDirs, struct {
			dir      string
			baseBias int
		}{dir: parentDir, baseBias: 0})
		grandParentDir := filepath.Dir(parentDir)
		tempDir := cleanAbs(os.TempDir())
		homeDir := cleanAbs(userProfileDir())
		if grandParentDir != parentDir && grandParentDir != "" &&
			!isFilesystemRoot(grandParentDir) &&
			!samePath(parentDir, tempDir) && !samePath(grandParentDir, tempDir) &&
			!samePath(grandParentDir, homeDir) {
			scanDirs = append(scanDirs, struct {
				dir      string
				baseBias int
			}{dir: grandParentDir, baseBias: -12})
		}
	}

	for _, sd := range scanDirs {
		entries, err := os.ReadDir(sd.dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			name := e.Name()
			lowName := strings.ToLower(name)
			ext := strings.ToLower(filepath.Ext(name))
			fullPath := filepath.Join(sd.dir, name)

			if e.IsDir() {
				if ext == ".app" && (lowName == "comfy desktop.app" || lowName == "comfyui.app") {
					score := 50 + sd.baseBias
					port := detectLauncherConfigPort(sd.dir)
					if port == 0 && lowName == "comfyui.app" {
						port = DefaultDesktopPort
					}
					add(LauncherCandidate{
						Label:   strings.TrimSuffix(name, ".app"),
						Path:    fullPath,
						WorkDir: sd.dir,
						Kind:    "app",
						Port:    port,
						Score:   score,
					})
				}
				continue
			}

			switch ext {
			case ".bat", ".cmd", ".ps1", ".sh", ".command":
				raw := readSmallFile(fullPath, 32*1024)
				if !scriptLaunchesComfy(raw) {
					continue
				}
				host, port := ParseEndpointFromCommand(raw)
				score := 50 + sd.baseBias + scoreScriptName(lowName)
				if port > 0 {
					score += 5
				}
				kind := "script"
				switch ext {
				case ".ps1":
					kind = "ps1"
				case ".sh", ".command":
					kind = "sh"
				}
				add(LauncherCandidate{
					Label:   name,
					Path:    fullPath,
					WorkDir: sd.dir,
					Kind:    kind,
					Port:    port,
					Host:    host,
					Score:   score,
				})

			case ".exe":
				if isComfyLauncherExe(lowName) {
					score := 45 + sd.baseBias
					if lowName == "comfyui.exe" {
						score += 15
					}
					port := detectLauncherConfigPort(sd.dir)
					if port == 0 && lowName == "comfyui.exe" {
						port = 8000
					}
					add(LauncherCandidate{
						Label:   name,
						Path:    fullPath,
						WorkDir: sd.dir,
						Kind:    "exe",
						Port:    port,
						Score:   score,
					})
				}
			}
		}
	}

	// Check official Comfy Desktop 2.0 executable first (highest priority, score 80).
	v2Info, v2Inst, isDesktopV2 := matchDesktopV2(absRoot)
	if isDesktopV2 && v2Info.ExePath != "" && fileExists(v2Info.ExePath) {
		kind := "exe"
		launchPath := v2Info.ExePath
		workDir := filepath.Dir(v2Info.ExePath)
		if appBundle := findEnclosingAppBundle(v2Info.ExePath); appBundle != "" {
			kind = "app"
			launchPath = appBundle
			workDir = filepath.Dir(appBundle)
		}
		add(LauncherCandidate{
			Label:   "Comfy Desktop",
			Path:    launchPath,
			WorkDir: workDir,
			Kind:    kind,
			Port:    v2Inst.Port,
			Host:    v2Inst.Host,
			Score:   80,
		})
	} else if !isDesktopV2 {
		// Check legacy ComfyUI Desktop v1 executable if rootDir is a Desktop v1 basePath.
		if desk, ok := DetectDesktop(); ok && desk.ExePath != "" {
			if (desk.BasePath != "" && samePath(desk.BasePath, absRoot)) || (desk.CoreDir != "" && samePath(desk.CoreDir, absRoot)) {
				kind := "exe"
				launchPath := desk.ExePath
				workDir := filepath.Dir(desk.ExePath)
				if appBundle := findEnclosingAppBundle(desk.ExePath); appBundle != "" {
					kind = "app"
					launchPath = appBundle
					workDir = filepath.Dir(appBundle)
				}
				add(LauncherCandidate{
					Label:   "ComfyUI Desktop",
					Path:    launchPath,
					WorkDir: workDir,
					Kind:    kind,
					Port:    desk.Port,
					Host:    desk.Host,
					Score:   75,
				})
			}
		}
	}

	// Fallback direct Python launch (embedded portable, standalone-env, or local venv) if main.py exists.
	mainDir := absRoot
	if !fileExists(filepath.Join(mainDir, "main.py")) && isDesktopV2 && v2Inst.CoreDir != "" && fileExists(filepath.Join(v2Inst.CoreDir, "main.py")) {
		mainDir = v2Inst.CoreDir
	}
	if fileExists(filepath.Join(mainDir, "main.py")) {
		type pyCand struct {
			label string
			path  string
			score int
		}
		pyCandidates := []pyCand{
			{label: "便携内置 Python (main.py)", path: filepath.Join(absRoot, "python_embeded", "python.exe"), score: 25},
			{label: "便携内置 Python (main.py)", path: filepath.Join(parentDir, "python_embeded", "python.exe"), score: 25},
			{label: "整合包内置 Python (main.py)", path: filepath.Join(absRoot, "python", "python.exe"), score: 24},
			{label: "整合包内置 Python (main.py)", path: filepath.Join(parentDir, "python", "python.exe"), score: 24},
			{label: "独立环境 Python (main.py)", path: filepath.Join(parentDir, "standalone-env", "bin", "python3"), score: 24},
			{label: "独立环境 Python (main.py)", path: filepath.Join(parentDir, "standalone-env", "bin", "python"), score: 23},
			{label: "整合包内置 Python (main.py)", path: filepath.Join(absRoot, "python312", "python.exe"), score: 23},
			{label: "整合包内置 Python (main.py)", path: filepath.Join(absRoot, "python311", "python.exe"), score: 23},
			{label: "整合包内置 Python (main.py)", path: filepath.Join(absRoot, "python310", "python.exe"), score: 23},
			{label: "整合包内置 Python (main.py)", path: filepath.Join(parentDir, "python312", "python.exe"), score: 23},
			{label: "整合包内置 Python (main.py)", path: filepath.Join(parentDir, "python311", "python.exe"), score: 23},
			{label: "整合包内置 Python (main.py)", path: filepath.Join(parentDir, "python310", "python.exe"), score: 23},
			{label: "本地 .venv Python (main.py)", path: filepath.Join(absRoot, ".venv", "Scripts", "python.exe"), score: 22},
			{label: "本地 .venv Python (main.py)", path: filepath.Join(absRoot, ".venv", "bin", "python3"), score: 22},
			{label: "本地 .venv Python (main.py)", path: filepath.Join(absRoot, ".venv", "bin", "python"), score: 21},
			{label: "本地 .venv Python (main.py)", path: filepath.Join(parentDir, ".venv", "Scripts", "python.exe"), score: 21},
			{label: "本地 .venv Python (main.py)", path: filepath.Join(parentDir, ".venv", "bin", "python3"), score: 21},
			{label: "本地 .venv Python (main.py)", path: filepath.Join(parentDir, ".venv", "bin", "python"), score: 20},
			{label: "本地 venv Python (main.py)", path: filepath.Join(absRoot, "venv", "Scripts", "python.exe"), score: 20},
			{label: "本地 venv Python (main.py)", path: filepath.Join(absRoot, "venv", "bin", "python3"), score: 20},
			{label: "本地 venv Python (main.py)", path: filepath.Join(parentDir, "venv", "bin", "python3"), score: 19},
			{label: "本地 env Python (main.py)", path: filepath.Join(absRoot, "env", "Scripts", "python.exe"), score: 19},
			{label: "本地 env Python (main.py)", path: filepath.Join(absRoot, "env", "bin", "python3"), score: 19},
			{label: "本地 env Python (main.py)", path: filepath.Join(parentDir, "env", "Scripts", "python.exe"), score: 18},
			{label: "本地 env Python (main.py)", path: filepath.Join(parentDir, "env", "bin", "python3"), score: 18},
		}
		if isDesktopV2 {
			if v2Inst.CoreDir != "" && !samePath(v2Inst.CoreDir, absRoot) {
				pyCandidates = append(pyCandidates,
					pyCand{label: "本地 .venv Python (main.py)", path: filepath.Join(v2Inst.CoreDir, ".venv", "Scripts", "python.exe"), score: 22},
					pyCand{label: "本地 .venv Python (main.py)", path: filepath.Join(v2Inst.CoreDir, ".venv", "bin", "python3"), score: 22},
				)
			}
			if v2Inst.InstallPath != "" && !samePath(v2Inst.InstallPath, parentDir) && !samePath(v2Inst.InstallPath, absRoot) {
				pyCandidates = append(pyCandidates,
					pyCand{label: "独立环境 Python (main.py)", path: filepath.Join(v2Inst.InstallPath, "standalone-env", "bin", "python3"), score: 24},
					pyCand{label: "本地 .venv Python (main.py)", path: filepath.Join(v2Inst.InstallPath, ".venv", "Scripts", "python.exe"), score: 21},
					pyCand{label: "本地 .venv Python (main.py)", path: filepath.Join(v2Inst.InstallPath, ".venv", "bin", "python3"), score: 21},
				)
			}
		}
		for _, pc := range pyCandidates {
			if fileExists(pc.path) {
				add(LauncherCandidate{
					Label:   pc.label,
					Path:    pc.path,
					WorkDir: mainDir,
					Kind:    "python",
					Score:   pc.score,
				})
			}
		}
	}

	sort.SliceStable(found, func(i, j int) bool {
		if found[i].Score != found[j].Score {
			return found[i].Score > found[j].Score
		}
		return strings.ToLower(found[i].Label) < strings.ToLower(found[j].Label)
	})
	return found
}

// BuildCustomLauncher wraps a user-picked .bat/.cmd/.ps1/.sh/.command/.app/.exe/.lnk path as a LauncherCandidate.
func BuildCustomLauncher(path string) LauncherCandidate {
	clean := filepath.Clean(strings.TrimSpace(path))
	ext := strings.ToLower(filepath.Ext(clean))
	kind := "exe"
	var host string
	var port int
	switch ext {
	case ".bat", ".cmd":
		kind = "script"
		host, port = ParseEndpointFromCommand(readSmallFile(clean, 32*1024))
	case ".ps1":
		kind = "ps1"
		host, port = ParseEndpointFromCommand(readSmallFile(clean, 32*1024))
	case ".sh", ".command":
		kind = "sh"
		host, port = ParseEndpointFromCommand(readSmallFile(clean, 32*1024))
	case ".app":
		kind = "app"
	case ".lnk":
		kind = "lnk"
	}
	return LauncherCandidate{
		Label:   filepath.Base(clean),
		Path:    clean,
		WorkDir: filepath.Dir(clean),
		Kind:    kind,
		Port:    port,
		Host:    host,
		Score:   100,
	}
}

// FormatEndpoint builds an http://host:port URL from parsed host/port.
func FormatEndpoint(host string, port int) string {
	if port <= 0 {
		return ""
	}
	if host == "" {
		host = "127.0.0.1"
	}
	return fmt.Sprintf("http://%s:%d", host, port)
}

func scriptLaunchesComfy(content string) bool {
	if strings.TrimSpace(content) == "" {
		return false
	}
	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(rawLine)
		low := strings.ToLower(line)
		if low == "" || strings.HasPrefix(low, "rem ") || strings.HasPrefix(low, "::") || strings.HasPrefix(low, "#") {
			continue
		}
		if strings.Contains(low, "main.py") || strings.Contains(low, "-m comfy") || strings.Contains(low, "绘世启动器") {
			return true
		}
	}
	return false
}

func scoreScriptName(lowName string) int {
	score := 0
	for _, good := range []string{"nvidia", "gpu", "start", "launch", "run", "comfy", "启动"} {
		if strings.Contains(lowName, good) {
			score += 12
		}
	}
	for _, deprioritize := range []string{"cpu", "low", "debug", "test", "fp32", "novram", "lowvram", "low-vram"} {
		if strings.Contains(lowName, deprioritize) {
			score -= 15
		}
	}
	for _, utility := range []string{"update", "install", "clean", "uninstall", "backup", "更新", "安装", "清理", "卸载"} {
		if strings.Contains(lowName, utility) {
			score -= 40
		}
	}
	return score
}

func isComfyLauncherExe(lowName string) bool {
	if lowName == "comfyui.exe" || lowName == "stabilitymatrix.exe" {
		return true
	}
	if strings.Contains(lowName, "uninstall") || strings.Contains(lowName, "update") || strings.Contains(lowName, "setup") || strings.Contains(lowName, "crash") || strings.Contains(lowName, "helper") {
		return false
	}
	return strings.Contains(lowName, "launcher") || strings.Contains(lowName, "启动器") || strings.Contains(lowName, "绘世") || strings.Contains(lowName, "一键启动")
}

func detectLauncherConfigPort(dir string) int {
	for _, name := range []string{"launcher_config.json", "config.json"} {
		raw := readSmallFile(filepath.Join(dir, name), 64*1024)
		if raw == "" {
			continue
		}
		if _, p := ParseEndpointFromCommand(raw); p > 0 {
			return p
		}
		if m := jsonPortRe.FindStringSubmatch(raw); len(m) >= 2 {
			if p, err := strconv.Atoi(m[1]); err == nil && p >= 1024 && p <= 65535 {
				return p
			}
		}
	}
	return 0
}

func findComfyDesktopExe() string {
	var candidates []string
	if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
		candidates = append(candidates,
			filepath.Join(localApp, "Programs", "@comfyorgcomfyui-electron", "ComfyUI.exe"),
			filepath.Join(localApp, "Programs", "ComfyUI", "ComfyUI.exe"),
		)
	}
	for _, appsDir := range macAppSearchDirsFn() {
		candidates = append(candidates,
			filepath.Join(appsDir, "ComfyUI.app", "Contents", "MacOS", "ComfyUI"),
		)
	}
	for _, p := range candidates {
		if fileExists(p) {
			return p
		}
	}
	return ""
}

func readSmallFile(path string, maxBytes int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf := make([]byte, maxBytes)
	n, _ := f.Read(buf)
	return string(buf[:n])
}

func splitCommandTokens(cmd string) []string {
	var out []string
	var cur strings.Builder
	inQuote := false
	for _, r := range cmd {
		switch {
		case r == '"':
			inQuote = !inQuote
		case (r == ' ' || r == '\t') && !inQuote:
			if cur.Len() > 0 {
				out = append(out, cur.String())
				cur.Reset()
			}
		default:
			cur.WriteRune(r)
		}
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	return out
}

func samePath(a, b string) bool {
	ca, err1 := filepath.Abs(a)
	cb, err2 := filepath.Abs(b)
	if err1 != nil {
		ca = filepath.Clean(a)
	}
	if err2 != nil {
		cb = filepath.Clean(b)
	}
	return strings.EqualFold(filepath.Clean(ca), filepath.Clean(cb))
}
