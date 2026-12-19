package comfydetect

import (
	"encoding/json"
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
	Kind    string `json:"kind"` // "script" | "ps1" | "exe" | "lnk" | "python"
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

	// Scan rootDir first (higher priority), then immediate parentDir (e.g. portable wrapper).
	scanDirs := []struct {
		dir      string
		baseBias int
	}{
		{dir: absRoot, baseBias: 20},
	}
	if parentDir != absRoot && parentDir != "" {
		scanDirs = append(scanDirs, struct {
			dir      string
			baseBias int
		}{dir: parentDir, baseBias: 0})
	}

	for _, sd := range scanDirs {
		entries, err := os.ReadDir(sd.dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			name := e.Name()
			lowName := strings.ToLower(name)
			ext := strings.ToLower(filepath.Ext(name))
			fullPath := filepath.Join(sd.dir, name)

			switch ext {
			case ".bat", ".cmd", ".ps1":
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
				if ext == ".ps1" {
					kind = "ps1"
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

	// Check standard ComfyUI Desktop executable if rootDir is a Desktop basePath.
	if desktopExe := findComfyDesktopExe(); desktopExe != "" {
		if cfgBase, cfgPort := ReadComfyDesktopConfig(); cfgBase != "" && samePath(cfgBase, absRoot) {
			if cfgPort == 0 {
				cfgPort = 8000
			}
			add(LauncherCandidate{
				Label:   "ComfyUI Desktop",
				Path:    desktopExe,
				WorkDir: filepath.Dir(desktopExe),
				Kind:    "exe",
				Port:    cfgPort,
				Score:   65,
			})
		}
	}

	// Fallback direct Python launch (embedded portable or local venv) if main.py exists.
	if fileExists(filepath.Join(absRoot, "main.py")) {
		pyCandidates := []struct {
			label string
			path  string
			score int
		}{
			{label: "便携内置 Python (main.py)", path: filepath.Join(parentDir, "python_embeded", "python.exe"), score: 25},
			{label: "本地 .venv Python (main.py)", path: filepath.Join(absRoot, ".venv", "Scripts", "python.exe"), score: 22},
			{label: "本地 venv Python (main.py)", path: filepath.Join(absRoot, "venv", "Scripts", "python.exe"), score: 20},
		}
		for _, pc := range pyCandidates {
			if fileExists(pc.path) {
				add(LauncherCandidate{
					Label:   pc.label,
					Path:    pc.path,
					WorkDir: absRoot,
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

// BuildCustomLauncher wraps a user-picked .bat/.cmd/.ps1/.exe/.lnk path as a LauncherCandidate.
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
		if strings.Contains(low, "main.py") {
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
	if lowName == "comfyui.exe" {
		return true
	}
	if strings.Contains(lowName, "uninstall") || strings.Contains(lowName, "update") || strings.Contains(lowName, "setup") {
		return false
	}
	return strings.Contains(lowName, "launcher") || strings.Contains(lowName, "启动器") || strings.Contains(lowName, "绘世")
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

// ReadComfyDesktopConfig reads the official ComfyUI Desktop config.json if present.
func ReadComfyDesktopConfig() (basePath string, port int) {
	appData := os.Getenv("APPDATA")
	if appData == "" {
		return "", 0
	}
	raw, err := os.ReadFile(filepath.Join(appData, "ComfyUI", "config.json"))
	if err != nil {
		return "", 0
	}
	var cfg map[string]any
	if json.Unmarshal(raw, &cfg) != nil {
		return "", 0
	}
	if bp, ok := cfg["basePath"].(string); ok {
		basePath = strings.TrimSpace(bp)
	}
	if sa, ok := cfg["serverArgs"].(map[string]any); ok {
		if p, ok := sa["port"].(float64); ok && int(p) > 0 {
			port = int(p)
		}
	}
	if port == 0 {
		if m := jsonPortRe.FindStringSubmatch(string(raw)); len(m) >= 2 {
			if p, err := strconv.Atoi(m[1]); err == nil && p >= 1024 && p <= 65535 {
				port = p
			}
		}
	}
	return basePath, port
}

func findComfyDesktopExe() string {
	localApp := os.Getenv("LOCALAPPDATA")
	if localApp == "" {
		return ""
	}
	candidates := []string{
		filepath.Join(localApp, "Programs", "@comfyorgcomfyui-electron", "ComfyUI.exe"),
		filepath.Join(localApp, "Programs", "ComfyUI", "ComfyUI.exe"),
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
