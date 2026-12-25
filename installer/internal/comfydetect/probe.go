package comfydetect

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"
)

// ProbeFailureReason categorizes why a user-chosen path did not yield a ComfyUI root.
type ProbeFailureReason string

const (
	ProbeFailNone         ProbeFailureReason = ""
	ProbeFailInvalidPath  ProbeFailureReason = "invalid_path"
	ProbeFailEmptyDir     ProbeFailureReason = "empty_dir"
	ProbeFailModelsDir    ProbeFailureReason = "models_dir"
	ProbeFailWebUIDir     ProbeFailureReason = "webui_dir"
	ProbeFailNotFound     ProbeFailureReason = "not_found"
	ProbeFailLimitReached ProbeFailureReason = "limit_reached"
)

// ComfyConfidence classifies how strongly a directory matches a real ComfyUI root.
type ComfyConfidence int

const (
	ConfidenceNone ComfyConfidence = iota
	// ConfidenceDataOnly matches separated data roots (e.g. Desktop v1 basePath,
	// Desktop v2 adoptedBaseDir, or --base-directory) that lack main.py.
	ConfidenceDataOnly
	// ConfidenceStandard matches a ComfyUI root with main.py plus comfy/ or custom_nodes/.
	ConfidenceStandard
	// ConfidenceCore matches a full ComfyUI source root with main.py and multiple
	// ComfyUI-specific core modules (folder_paths.py, nodes.py, execution.py, etc.).
	ConfidenceCore
)

// ComfyCandidate describes a ComfyUI installation discovered during deep probing or auto-scan.
type ComfyCandidate struct {
	RootDir          string          `json:"rootDir"`
	Kind             string          `json:"kind"`
	Version          string          `json:"version,omitempty"`
	Confidence       ComfyConfidence `json:"confidence"`
	Depth            int             `json:"depth"`
	Running          bool            `json:"running"`
	HenjiccInstalled bool            `json:"henjiccInstalled"`
	DesktopName      string          `json:"desktopName,omitempty"`
	ModTime          time.Time       `json:"-"`
}

// ProbeOptions bounds directory traversal when probing arbitrary user-selected paths.
type ProbeOptions struct {
	MaxDepth   int
	MaxDirs    int
	Timeout    time.Duration
	MaxResults int
}

// ProbeResult summarizes deep probing of a user-selected file, shortcut, or directory.
type ProbeResult struct {
	Candidates  []ComfyCandidate   `json:"candidates"`
	Reason      ProbeFailureReason `json:"reason,omitempty"`
	Message     string             `json:"message,omitempty"`
	Truncated   bool               `json:"truncated,omitempty"`
	VisitedDirs int                `json:"visitedDirs,omitempty"`
}

// Package-level hooks for deterministic unit testing without touching the host machine.
var (
	listFixedDriveRootsFn = listFixedDriveRootsOS
	discoverRunningFn     = DiscoverRunning
)

var (
	defaultProbeMaxDepth   = 5
	defaultProbeRootDepth  = 4
	defaultProbeMaxDirs    = 3500
	defaultProbeTimeout    = 3 * time.Second
	defaultProbeMaxResults = 12
)

var (
	standardComfyModelSubdirs = []string{
		"checkpoints",
		"diffusion_models",
		"unet",
		"text_encoders",
		"clip",
		"vae",
		"loras",
		"controlnet",
		"upscale_models",
		"model_patches",
	}

	comfyInteriorDirNames = map[string]bool{
		"custom_nodes":     true,
		"models":           true,
		"comfy":            true,
		"comfy_execution":  true,
		"comfy_extras":     true,
		"comfy_api":        true,
		"comfy_api_nodes":  true,
		"user":             true,
		"input":            true,
		"output":           true,
		"web":              true,
		"api_server":       true,
		"app":              true,
		"checkpoints":      true,
		"diffusion_models": true,
		"unet":             true,
		"text_encoders":    true,
		"clip":             true,
		"vae":              true,
		"loras":            true,
		"controlnet":       true,
		"upscale_models":   true,
		"model_patches":    true,
		"default":          true,
		"workflows":        true,
	}

	alwaysSkipProbeDirNames = map[string]bool{
		"windows":                   true,
		"program files":             true,
		"program files (x86)":       true,
		"programdata":               true,
		"$recycle.bin":              true,
		"system volume information": true,
		"recovery":                  true,
		"perflogs":                  true,
		"msocache":                  true,
		"winsxs":                    true,
		"system32":                  true,
		"syswow64":                  true,
		"drivers":                   true,
		"appdata":                   true,
		"system":                    true,
		"volumes":                   true,
		"private":                   true,
		"dev":                       true,
		"proc":                      true,
		"sys":                       true,
		"usr":                       true,
		"bin":                       true,
		"sbin":                      true,
		"var":                       true,
		"etc":                       true,
		"cores":                     true,
		"node_modules":              true,
		"__pycache__":               true,
		"site-packages":             true,
		"dist-packages":             true,
		"venv":                      true,
		"conda":                     true,
		"miniconda":                 true,
		"miniconda3":                true,
		"anaconda":                  true,
		"anaconda3":                 true,
		"python_embeded":            true,
		"python_embedded":           true,
		"standalone-env":            true,
		"cuda":                      true,
		"cudnn":                     true,
		"wheels":                    true,
		"pip":                       true,
		"huggingface":               true,
		"hf_cache":                  true,
		"cache":                     true,
		"caches":                    true,
		"temp":                      true,
		"tmp":                       true,
		"logs":                      true,
		"log":                       true,
		"models":                    true,
		"custom_nodes":              true,
		"output":                    true,
		"outputs":                   true,
		"input":                     true,
		"inputs":                    true,
		"comfyui-shared":            true,
		"comfy":                     true,
		"comfy_extras":              true,
		"comfy_execution":           true,
		"target":                    true,
		"dist":                      true,
		"vendor":                    true,
		"obj":                       true,
		"steam":                     true,
		"steamapps":                 true,
		"epic games":                true,
		"riot games":                true,
		"wechat files":              true,
		"tencent files":             true,
	}

	probePriorityHints = []string{
		"comfy",
		"aki",
		"绘世",
		"秋叶",
		"秋葉",
		"stability",
		"packages",
		"pinokio",
		"portable",
		"整合",
		"生图",
		"绘画",
		"绘图",
		"aigc",
		"ai",
		"core",
		"app",
	}

	autoScanContainerNames = map[string]bool{
		"ai":        true,
		"aigc":      true,
		"ai工具":      true,
		"ai绘图":      true,
		"ai绘画":      true,
		"tools":     true,
		"apps":      true,
		"software":  true,
		"sd":        true,
		"projects":  true,
		"workspace": true,
		"dev":       true,
	}

	pyprojectComfyRe = regexp.MustCompile(`(?im)^\s*name\s*=\s*["']comfyui["']`)
	scriptCDRe       = regexp.MustCompile(`(?i)^(?:cd(?:\s+/d)?|pushd|set-location)\s+(.+)$`)
)

// DefaultProbeOptions returns the standard bounded-traversal budget for user-initiated probing.
func DefaultProbeOptions() ProbeOptions {
	return ProbeOptions{
		MaxDepth:   defaultProbeMaxDepth,
		MaxDirs:    defaultProbeMaxDirs,
		Timeout:    defaultProbeTimeout,
		MaxResults: defaultProbeMaxResults,
	}
}

// ProbeComfyRoots inspects an arbitrary user-selected file, shortcut, or directory
// (including outer wrappers, third-party packs, nested archives, or drive roots)
// using a bounded five-stage funnel:
//
//	L0: shortcuts & official Desktop v1/v2 redirects
//	L1: direct root check & upward walk from ComfyUI interior subdirs
//	L2: launch script parsing (main.py / --base-directory / --user-directory)
//	L3: level-bucketed priority bounded BFS with tiered fingerprinting
//	L4: normalization, deduplication, priority ranking, and failure diagnostics
func ProbeComfyRoots(ctx context.Context, inputPath string, opts ProbeOptions) ProbeResult {
	if ctx == nil {
		ctx = context.Background()
	}
	cleaned := strings.TrimSpace(strings.Trim(inputPath, `"`))
	if cleaned == "" {
		return ProbeResult{
			Reason:  ProbeFailInvalidPath,
			Message: "路径为空，请选择有效的 ComfyUI 目录",
		}
	}

	v2, hasV2 := DetectDesktopV2()
	desk, hasDesk := DetectDesktop()

	if strings.EqualFold(filepath.Ext(cleaned), ".lnk") {
		origBase := strings.ToLower(filepath.Base(cleaned))
		if target, err := resolveShortcutFn(cleaned); err == nil && strings.TrimSpace(target) != "" {
			cleaned = strings.TrimSpace(target)
		} else if origBase == "comfy desktop.lnk" || origBase == "comfy.lnk" {
			if cands := candidatesFromDesktopV2(v2, ""); len(cands) > 0 {
				return finalizeProbeResult(cands, v2, hasV2, desk, hasDesk, false, 0)
			}
		}
	}

	st, err := os.Stat(cleaned)
	if err != nil {
		return ProbeResult{
			Reason:  ProbeFailInvalidPath,
			Message: "所选路径不存在或无法访问",
		}
	}

	// L0a: Official Comfy Desktop 2.0 executable / app bundle -> surface all valid Desktop 2.0 instances.
	if isDesktopV2ProgramPath(cleaned, v2) {
		if cands := candidatesFromDesktopV2(v2, ""); len(cands) > 0 {
			return finalizeProbeResult(cands, v2, hasV2, desk, hasDesk, false, 0)
		}
	}

	// L0b: Official ComfyUI Desktop v1 executable / app bundle -> redirect to persistent basePath.
	if isDesktopProgramPath(cleaned) {
		if hasDesk && desk.BasePath != "" && dirExists(desk.BasePath) {
			return finalizeProbeResult([]rawCandidate{{
				rootDir:    cleanAbs(desk.BasePath),
				confidence: ConfidenceCore,
				depth:      0,
			}}, v2, hasV2, desk, hasDesk, false, 0)
		}
	}

	// If user picked a launch script file directly, parse its target paths first.
	dir := cleaned
	if !st.IsDir() {
		if isLaunchScriptFile(cleaned) {
			var scriptCands []rawCandidate
			for _, extracted := range extractComfyDirsFromScript(cleaned) {
				if norm, conf, ok := normalizeProbedCandidate(extracted, true, v2, hasV2, desk, hasDesk); ok {
					scriptCands = append(scriptCands, rawCandidate{
						rootDir:    norm,
						confidence: conf,
						depth:      0,
					})
				}
			}
			if len(scriptCands) > 0 {
				return finalizeProbeResult(scriptCands, v2, hasV2, desk, hasDesk, false, 0)
			}
		}
		dir = filepath.Dir(cleaned)
	}

	absDir := cleanAbs(dir)

	// L0c: Official Comfy Desktop 2.0 adopted instance redirect.
	if hasV2 {
		if root, ok := redirectAdoptedDesktopV2(absDir, v2); ok {
			return finalizeProbeResult([]rawCandidate{{
				rootDir:    root,
				confidence: ConfidenceCore,
				depth:      0,
			}}, v2, hasV2, desk, hasDesk, false, 0)
		}
	}

	// L0d: Official Comfy Desktop 2.0 container directory (`Comfy-Desktop` / `ComfyUI-Installs`).
	if evaluateComfyDir(absDir, true) == ConfidenceNone && isDesktopV2ContainerDir(absDir, v2) {
		cands := collectDesktopV2ContainerCandidates(absDir, v2, hasV2)
		if len(cands) > 0 {
			return finalizeProbeResult(cands, v2, hasV2, desk, hasDesk, false, 0)
		}
	}

	// L1a: Direct hit on selected directory itself.
	if conf := evaluateComfyDir(absDir, true); conf > ConfidenceNone {
		if norm, normConf, ok := normalizeProbedCandidate(absDir, true, v2, hasV2, desk, hasDesk); ok {
			// If it's a core/standard root, return right away.
			// If it's only a weak data dir, still make sure there isn't a real ComfyUI root immediately inside.
			if normConf >= ConfidenceStandard || isKnownDesktopBase(norm, v2, hasV2, desk, hasDesk) {
				return finalizeProbeResult([]rawCandidate{{
					rootDir:    norm,
					confidence: normConf,
					depth:      0,
				}}, v2, hasV2, desk, hasDesk, false, 1)
			}
			if inner := scanDirectChildrenForCore(absDir, v2, hasV2, desk, hasDesk); len(inner) > 0 {
				return finalizeProbeResult(inner, v2, hasV2, desk, hasDesk, false, 1)
			}
			return finalizeProbeResult([]rawCandidate{{
				rootDir:    norm,
				confidence: normConf,
				depth:      0,
			}}, v2, hasV2, desk, hasDesk, false, 1)
		}
	}

	// L1b: Upward walk (1-2 levels) when user accidentally clicked into an interior ComfyUI folder
	// such as `ComfyUI/custom_nodes`, `ComfyUI/models`, or `ComfyUI/models/checkpoints`.
	if upRoot, upConf, ok := walkUpFromInteriorDir(absDir, v2, hasV2, desk, hasDesk); ok {
		return finalizeProbeResult([]rawCandidate{{
			rootDir:    upRoot,
			confidence: upConf,
			depth:      0,
		}}, v2, hasV2, desk, hasDesk, false, 1)
	}

	// Prepare traversal budgets.
	if opts.MaxDepth <= 0 {
		if isFilesystemRoot(absDir) {
			opts.MaxDepth = defaultProbeRootDepth
		} else {
			opts.MaxDepth = defaultProbeMaxDepth
		}
	} else if isFilesystemRoot(absDir) && opts.MaxDepth > defaultProbeRootDepth {
		opts.MaxDepth = defaultProbeRootDepth
	}
	if opts.MaxDirs <= 0 {
		opts.MaxDirs = defaultProbeMaxDirs
	}
	if opts.Timeout <= 0 {
		opts.Timeout = defaultProbeTimeout
	}
	if opts.MaxResults <= 0 {
		opts.MaxResults = defaultProbeMaxResults
	}

	probeCtx, cancel := context.WithTimeout(ctx, opts.Timeout)
	defer cancel()

	var collected []rawCandidate
	seenRoots := make(map[string]int) // normKey -> index in collected
	addCollected := func(root string, conf ComfyConfidence, depth int) {
		norm, normConf, ok := normalizeProbedCandidate(root, depth == 0, v2, hasV2, desk, hasDesk)
		if !ok {
			return
		}
		if normConf < conf {
			normConf = conf
		}
		key := normPathKey(norm)
		if key == "" {
			return
		}
		if idx, exists := seenRoots[key]; exists {
			if normConf > collected[idx].confidence {
				collected[idx].confidence = normConf
			}
			if depth < collected[idx].depth {
				collected[idx].depth = depth
			}
			return
		}
		seenRoots[key] = len(collected)
		collected = append(collected, rawCandidate{
			rootDir:    norm,
			confidence: normConf,
			depth:      depth,
		})
	}

	// L2: Parse launch scripts sitting directly in absDir (fast-path for third-party wrappers
	// whose core ComfyUI sits in a deep or sibling subfolder).
	if topEntries, err := os.ReadDir(absDir); err == nil {
		for _, ent := range topEntries {
			if ent.IsDir() || !isLaunchScriptFile(ent.Name()) {
				continue
			}
			scriptPath := filepath.Join(absDir, ent.Name())
			for _, extracted := range extractComfyDirsFromScript(scriptPath) {
				if conf := evaluateComfyDir(extracted, true); conf > ConfidenceNone {
					addCollected(extracted, conf, 1)
				}
			}
		}
	}

	// L3: Level-bucketed Priority Bounded BFS.
	type bfsLevel struct {
		high   []string
		normal []string
	}
	levels := make([]bfsLevel, opts.MaxDepth+1)
	levels[0].high = append(levels[0].high, absDir)

	visitedDirs := 0
	truncated := false
	seenVisited := map[string]bool{normPathKey(absDir): true}

	enqueueChild := func(parentPath string, ent os.DirEntry, nextDepth int) {
		if nextDepth > opts.MaxDepth {
			return
		}
		name := ent.Name()
		full := filepath.Join(parentPath, name)

		// Handle symlinks safely with realpath cycle guard; skip symlinks deeper than depth 1.
		isSymlink := ent.Type()&os.ModeSymlink != 0
		if isSymlink {
			if nextDepth > 1 {
				return
			}
			st, err := os.Stat(full)
			if err != nil || !st.IsDir() {
				return
			}
			if realPath, err := filepath.EvalSymlinks(full); err == nil {
				rk := normPathKey(realPath)
				if seenVisited[rk] {
					return
				}
				seenVisited[rk] = true
			}
		} else if !ent.IsDir() {
			return
		}

		// macOS .app bundles: never walk inside arbitrary bundles; handle official Comfy bundles directly.
		lowName := strings.ToLower(name)
		if strings.HasSuffix(lowName, ".app") {
			if isDesktopV2ProgramPath(full, v2) {
				for _, c := range candidatesFromDesktopV2(v2, "") {
					addCollected(c.rootDir, c.confidence, nextDepth)
				}
			} else if isDesktopProgramPath(full) && hasDesk && desk.BasePath != "" && dirExists(desk.BasePath) {
				addCollected(desk.BasePath, ConfidenceCore, nextDepth)
			}
			return
		}

		if shouldSkipProbeSubdir(name, full, parentPath) {
			return
		}

		key := normPathKey(full)
		if key == "" || seenVisited[key] {
			return
		}
		seenVisited[key] = true

		if isPriorityProbeDirName(lowName) {
			levels[nextDepth].high = append(levels[nextDepth].high, full)
		} else {
			levels[nextDepth].normal = append(levels[nextDepth].normal, full)
		}
	}

	for depth := 0; depth <= opts.MaxDepth; depth++ {
		if len(collected) >= opts.MaxResults {
			truncated = true
			break
		}
		queues := [][]string{levels[depth].high, levels[depth].normal}
		for _, q := range queues {
			for _, cur := range q {
				if probeCtx.Err() != nil {
					truncated = true
					break
				}
				if visitedDirs >= opts.MaxDirs || len(collected) >= opts.MaxResults {
					truncated = true
					break
				}
				visitedDirs++

				if depth > 0 {
					// Desktop v2 container encountered during traversal (e.g. D:\Comfy-Desktop).
					if isDesktopV2ContainerDir(cur, v2) {
						for _, c := range collectDesktopV2ContainerCandidates(cur, v2, hasV2) {
							addCollected(c.rootDir, c.confidence, depth)
						}
					}

					// Check whether cur itself is a ComfyUI root.
					// At depth > 0, data-only directories require corroborating ComfyUI evidence.
					conf := evaluateComfyDir(cur, false)
					if conf > ConfidenceNone {
						addCollected(cur, conf, depth)
						if conf >= ConfidenceStandard {
							// Full ComfyUI root found: do not descend into its own subtrees.
							continue
						}
					}
				}

				if depth >= opts.MaxDepth {
					continue
				}

				entries, err := os.ReadDir(cur)
				if err != nil {
					continue
				}
				// Sort directory names for deterministic traversal order within each priority bucket.
				sort.Slice(entries, func(i, j int) bool {
					return strings.ToLower(entries[i].Name()) < strings.ToLower(entries[j].Name())
				})
				for _, ent := range entries {
					enqueueChild(cur, ent, depth+1)
				}
			}
			if truncated {
				break
			}
		}
		if truncated {
			break
		}
	}

	if len(collected) == 0 {
		reason, msg := diagnoseEmptyProbe(absDir, truncated)
		return ProbeResult{
			Reason:      reason,
			Message:     msg,
			Truncated:   truncated,
			VisitedDirs: visitedDirs,
		}
	}

	return finalizeProbeResult(collected, v2, hasV2, desk, hasDesk, truncated, visitedDirs)
}

type rawCandidate struct {
	rootDir     string
	confidence  ComfyConfidence
	depth       int
	desktopName string
}

// evaluateComfyDir scores a directory using structural ComfyUI fingerprints.
// When allowWeakDataOnly is false (used during recursive BFS at depth > 0),
// directories lacking main.py must carry corroborating ComfyUI evidence so
// unrelated backup/shared directories are not misclassified.
func evaluateComfyDir(dir string, allowWeakDataOnly bool) ComfyConfidence {
	if !dirExists(dir) {
		return ConfidenceNone
	}
	if isComfySharedDir(dir) {
		return ConfidenceNone
	}

	hasMainPy := fileExists(filepath.Join(dir, "main.py"))
	hasComfyPkg := dirExists(filepath.Join(dir, "comfy"))
	hasCustomNodes := dirExists(filepath.Join(dir, "custom_nodes"))
	hasModels := dirExists(filepath.Join(dir, "models"))

	if hasMainPy {
		strong := 0
		if fileExists(filepath.Join(dir, "folder_paths.py")) {
			strong++
		}
		if fileExists(filepath.Join(dir, "nodes.py")) {
			strong++
		}
		if fileExists(filepath.Join(dir, "execution.py")) {
			strong++
		}
		if fileExists(filepath.Join(dir, "server.py")) {
			strong++
		}
		if fileExists(filepath.Join(dir, "comfyui_version.py")) {
			strong++
		}
		if fileExists(filepath.Join(dir, "comfy", "model_management.py")) {
			strong++
		}
		if dirExists(filepath.Join(dir, "comfy_execution")) {
			strong++
		}
		if pyprojectHasComfyUI(filepath.Join(dir, "pyproject.toml")) {
			strong++
		}

		if strong >= 2 || (strong >= 1 && (hasComfyPkg || hasCustomNodes)) {
			return ConfidenceCore
		}
		if hasComfyPkg || hasCustomNodes {
			return ConfidenceStandard
		}
		return ConfidenceNone
	}

	if hasCustomNodes && hasModels {
		if allowWeakDataOnly || hasComfyDataCorroboration(dir) {
			return ConfidenceDataOnly
		}
	}
	return ConfidenceNone
}

func isComfySharedDir(dir string) bool {
	if fileExists(filepath.Join(dir, "main.py")) {
		return false
	}
	return strings.EqualFold(filepath.Base(filepath.Clean(dir)), "ComfyUI-Shared")
}

func pyprojectHasComfyUI(path string) bool {
	raw := readSmallFile(path, 8*1024)
	if raw == "" {
		return false
	}
	return pyprojectComfyRe.MatchString(raw)
}

func hasComfyDataCorroboration(dir string) bool {
	if fileExists(filepath.Join(dir, "user", "default", "comfy.settings.json")) ||
		fileExists(filepath.Join(dir, "extra_model_paths.yaml")) ||
		fileExists(filepath.Join(dir, "comfyui_version.py")) ||
		dirExists(filepath.Join(dir, "user", "default", "henjicc")) {
		return true
	}
	if dirExists(filepath.Join(dir, "input")) && dirExists(filepath.Join(dir, "output")) {
		return true
	}
	modelsDir := filepath.Join(dir, "models")
	return countStandardModelSubdirs(modelsDir) >= 1
}

func countStandardModelSubdirs(dir string) int {
	hits := 0
	for _, sub := range standardComfyModelSubdirs {
		if dirExists(filepath.Join(dir, sub)) {
			hits++
		}
	}
	return hits
}

func normalizeProbedCandidate(
	dir string,
	allowWeakDataOnly bool,
	v2 DesktopV2Info,
	hasV2 bool,
	desk DesktopInfo,
	hasDesk bool,
) (string, ComfyConfidence, bool) {
	abs := cleanAbs(dir)
	if abs == "" || !dirExists(abs) {
		return "", ConfidenceNone, false
	}
	if hasV2 {
		if adopted, ok := redirectAdoptedDesktopV2(abs, v2); ok {
			return adopted, ConfidenceCore, true
		}
	}
	if isDesktopProgramPath(abs) {
		if hasDesk && desk.BasePath != "" && dirExists(desk.BasePath) {
			return cleanAbs(desk.BasePath), ConfidenceCore, true
		}
	}
	conf := evaluateComfyDir(abs, allowWeakDataOnly || isKnownDesktopBase(abs, v2, hasV2, desk, hasDesk))
	if conf == ConfidenceNone {
		return "", ConfidenceNone, false
	}
	return abs, conf, true
}

func isKnownDesktopBase(abs string, v2 DesktopV2Info, hasV2 bool, desk DesktopInfo, hasDesk bool) bool {
	if hasDesk && desk.BasePath != "" && samePath(abs, desk.BasePath) {
		return true
	}
	if hasV2 {
		for _, inst := range v2.Installs {
			if samePath(abs, inst.RootDir) || (inst.AdoptedBaseDir != "" && samePath(abs, inst.AdoptedBaseDir)) {
				return true
			}
		}
	}
	return false
}

func scanDirectChildrenForCore(absDir string, v2 DesktopV2Info, hasV2 bool, desk DesktopInfo, hasDesk bool) []rawCandidate {
	entries, err := os.ReadDir(absDir)
	if err != nil {
		return nil
	}
	var out []rawCandidate
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		child := filepath.Join(absDir, ent.Name())
		if conf := evaluateComfyDir(child, false); conf >= ConfidenceStandard {
			if norm, normConf, ok := normalizeProbedCandidate(child, false, v2, hasV2, desk, hasDesk); ok {
				out = append(out, rawCandidate{rootDir: norm, confidence: normConf, depth: 1})
			}
		}
	}
	return out
}

func walkUpFromInteriorDir(absDir string, v2 DesktopV2Info, hasV2 bool, desk DesktopInfo, hasDesk bool) (string, ComfyConfidence, bool) {
	cur := absDir
	for step := 1; step <= 2; step++ {
		base := strings.ToLower(filepath.Base(cur))
		parent := filepath.Dir(cur)
		if parent == "" || parent == cur {
			return "", ConfidenceNone, false
		}
		parentBase := strings.ToLower(filepath.Base(parent))
		// Allow walking out of custom subdirs inside custom_nodes/ or models/ (e.g. custom_nodes/SomePack).
		if !comfyInteriorDirNames[base] && !(step == 1 && (parentBase == "custom_nodes" || parentBase == "models")) {
			return "", ConfidenceNone, false
		}
		if norm, conf, ok := normalizeProbedCandidate(parent, true, v2, hasV2, desk, hasDesk); ok {
			if conf >= ConfidenceStandard || isKnownDesktopBase(norm, v2, hasV2, desk, hasDesk) || hasComfyDataCorroboration(norm) {
				return norm, conf, true
			}
		}
		cur = parent
	}
	return "", ConfidenceNone, false
}

func candidatesFromDesktopV2(v2 DesktopV2Info, underDir string) []rawCandidate {
	var out []rawCandidate
	seen := make(map[string]bool)
	for _, inst := range v2.Installs {
		if inst.RootDir == "" || !dirExists(inst.RootDir) {
			continue
		}
		if underDir != "" &&
			!isPathUnder(inst.InstallPath, underDir) &&
			!isPathUnder(inst.RootDir, underDir) &&
			!isPathUnder(inst.CoreDir, underDir) {
			continue
		}
		root := cleanAbs(inst.RootDir)
		k := normPathKey(root)
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, rawCandidate{
			rootDir:     root,
			confidence:  ConfidenceCore,
			depth:       1,
			desktopName: inst.Name,
		})
	}
	return out
}

func collectDesktopV2ContainerCandidates(absDir string, v2 DesktopV2Info, hasV2 bool) []rawCandidate {
	var out []rawCandidate
	seen := make(map[string]bool)
	if hasV2 {
		for _, c := range candidatesFromDesktopV2(v2, absDir) {
			k := normPathKey(c.rootDir)
			if !seen[k] {
				seen[k] = true
				out = append(out, c)
			}
		}
	}
	scanBase := absDir
	if sub := filepath.Join(absDir, "ComfyUI-Installs"); dirExists(sub) {
		scanBase = sub
	}
	entries, err := os.ReadDir(scanBase)
	if err != nil {
		return out
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		instDir := filepath.Join(scanBase, ent.Name())
		comfySub := filepath.Join(instDir, "ComfyUI")
		var root string
		switch {
		case fileExists(filepath.Join(comfySub, "main.py")):
			root = cleanAbs(comfySub)
		case fileExists(filepath.Join(instDir, "main.py")) && evaluateComfyDir(instDir, false) > ConfidenceNone:
			root = cleanAbs(instDir)
		default:
			continue
		}
		k := normPathKey(root)
		if !seen[k] {
			seen[k] = true
			out = append(out, rawCandidate{
				rootDir:     root,
				confidence:  ConfidenceCore,
				depth:       1,
				desktopName: ent.Name(),
			})
		}
	}
	return out
}

func finalizeProbeResult(
	raw []rawCandidate,
	v2 DesktopV2Info,
	hasV2 bool,
	desk DesktopInfo,
	hasDesk bool,
	truncated bool,
	visitedDirs int,
) ProbeResult {
	// Drop weak data-only parents when a stronger core/standard ComfyUI root was found inside them
	// (unless the parent itself is an explicitly registered Desktop basePath/adoptedBaseDir).
	var filtered []rawCandidate
	for _, cand := range raw {
		if cand.confidence == ConfidenceDataOnly && !isKnownDesktopBase(cand.rootDir, v2, hasV2, desk, hasDesk) {
			shadowed := false
			for _, other := range raw {
				if other.confidence >= ConfidenceStandard &&
					!samePath(other.rootDir, cand.rootDir) &&
					isPathUnder(other.rootDir, cand.rootDir) {
					shadowed = true
					break
				}
			}
			if shadowed {
				continue
			}
		}
		filtered = append(filtered, cand)
	}

	runningRoots := make(map[string]bool)
	for _, proc := range discoverRunningFn() {
		if k := normPathKey(proc.RootDir); k != "" {
			runningRoots[k] = true
		}
	}

	v2ByRoot := make(map[string]DesktopV2Install)
	if hasV2 {
		for _, inst := range v2.Installs {
			if k := normPathKey(inst.RootDir); k != "" {
				v2ByRoot[k] = inst
			}
			if k := normPathKey(inst.CoreDir); k != "" {
				v2ByRoot[k] = inst
			}
		}
	}

	seen := make(map[string]bool)
	candidates := make([]ComfyCandidate, 0, len(filtered))
	for _, rc := range filtered {
		root := cleanAbs(rc.rootDir)
		key := normPathKey(root)
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true

		kind := inferComfyKind(root)
		ver := readComfyVersion(root)
		desktopName := rc.desktopName
		isRunning := runningRoots[key]

		if v2Inst, ok := v2ByRoot[key]; ok {
			kind = "Comfy Desktop"
			if desktopName == "" {
				desktopName = v2Inst.Name
			}
			if ver == "" && v2Inst.CoreDir != "" {
				ver = readComfyVersion(v2Inst.CoreDir)
			}
			if !isRunning && v2Inst.CoreDir != "" {
				isRunning = runningRoots[normPathKey(v2Inst.CoreDir)]
			}
		} else if hasDesk && ((desk.BasePath != "" && samePath(desk.BasePath, root)) || (desk.CoreDir != "" && samePath(desk.CoreDir, root))) {
			kind = "ComfyUI Desktop"
			if ver == "" && desk.CoreDir != "" {
				ver = readComfyVersion(desk.CoreDir)
			}
		}

		henjiccInstalled := dirExists(filepath.Join(root, "custom_nodes", HenjiccNodeDirName))
		modTime := candidateModTime(root)

		candidates = append(candidates, ComfyCandidate{
			RootDir:          root,
			Kind:             kind,
			Version:          ver,
			Confidence:       rc.confidence,
			Depth:            rc.depth,
			Running:          isRunning,
			HenjiccInstalled: henjiccInstalled,
			DesktopName:      desktopName,
			ModTime:          modTime,
		})
	}

	sort.SliceStable(candidates, func(i, j int) bool {
		a, b := candidates[i], candidates[j]
		if a.Running != b.Running {
			return a.Running
		}
		if a.HenjiccInstalled != b.HenjiccInstalled {
			return a.HenjiccInstalled
		}
		if a.Confidence != b.Confidence {
			return a.Confidence > b.Confidence
		}
		if a.Depth != b.Depth {
			return a.Depth < b.Depth
		}
		if !a.ModTime.Equal(b.ModTime) {
			return a.ModTime.After(b.ModTime)
		}
		return strings.ToLower(a.RootDir) < strings.ToLower(b.RootDir)
	})

	return ProbeResult{
		Candidates:  candidates,
		Truncated:   truncated,
		VisitedDirs: visitedDirs,
	}
}

func candidateModTime(root string) time.Time {
	for _, p := range []string{
		filepath.Join(root, "user", "default", "comfy.settings.json"),
		filepath.Join(root, "user"),
		filepath.Join(root, "custom_nodes"),
		root,
	} {
		if st, err := os.Stat(p); err == nil {
			return st.ModTime()
		}
	}
	return time.Time{}
}

func diagnoseEmptyProbe(absDir string, truncated bool) (ProbeFailureReason, string) {
	if isEffectivelyEmptyDir(absDir) {
		return ProbeFailEmptyDir, "所选目录为空，请选择已安装的 ComfyUI 目录"
	}
	if looksLikeWebUIDir(absDir) {
		return ProbeFailWebUIDir, "所选目录似乎是 WebUI，请选择 ComfyUI 目录"
	}
	if looksLikeModelsOnlyDir(absDir) {
		return ProbeFailModelsDir, "所选目录像模型目录，请先选择 ComfyUI 根目录，再添加为外部模型目录"
	}
	if truncated {
		return ProbeFailLimitReached, "目录范围过大且未找到 ComfyUI，请选择更具体的目录，或先启动 ComfyUI 后点刷新"
	}
	return ProbeFailNotFound, "未在该目录及子目录中找到 ComfyUI（也可先启动 ComfyUI 后点刷新自动识别）"
}

func isEffectivelyEmptyDir(dir string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, ent := range entries {
		low := strings.ToLower(ent.Name())
		if low == ".ds_store" || low == "desktop.ini" || low == "thumbs.db" {
			continue
		}
		return false
	}
	return true
}

func looksLikeWebUIDir(dir string) bool {
	if fileExists(filepath.Join(dir, "webui.py")) ||
		fileExists(filepath.Join(dir, "webui-user.bat")) ||
		fileExists(filepath.Join(dir, "webui-user.sh")) {
		return true
	}
	if fileExists(filepath.Join(dir, "launch.py")) &&
		dirExists(filepath.Join(dir, "modules")) &&
		!fileExists(filepath.Join(dir, "main.py")) {
		return true
	}
	return false
}

func looksLikeModelsOnlyDir(dir string) bool {
	if fileExists(filepath.Join(dir, "main.py")) || dirExists(filepath.Join(dir, "custom_nodes")) {
		return false
	}
	if countStandardModelSubdirs(dir) >= 2 {
		return true
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	weightFiles := 0
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(ent.Name()))
		if ext == ".safetensors" || ext == ".ckpt" || ext == ".gguf" {
			weightFiles++
			if weightFiles >= 1 {
				return true
			}
		}
	}
	return false
}

func shouldSkipProbeSubdir(name, fullPath, parentPath string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	if low == "" || strings.HasPrefix(low, ".") {
		return true
	}
	if alwaysSkipProbeDirNames[low] {
		return true
	}
	// On macOS, skip ~/Library or /Library to avoid crawling caches/mail/containers.
	if low == "library" && (isFilesystemRoot(parentPath) || samePath(parentPath, userProfileDir())) {
		return true
	}
	// Skip embedded Python or virtual environment folders only when they actually look
	// like a Python runtime (so a workspace folder named "Python" or "env" containing ComfyUI is still probed).
	if low == "python" || low == "env" || strings.HasPrefix(low, "python3") {
		if fileExists(filepath.Join(fullPath, "python.exe")) ||
			fileExists(filepath.Join(fullPath, "pyvenv.cfg")) ||
			fileExists(filepath.Join(fullPath, "Scripts", "python.exe")) ||
			fileExists(filepath.Join(fullPath, "bin", "python")) ||
			fileExists(filepath.Join(fullPath, "bin", "python3")) ||
			dirExists(filepath.Join(fullPath, "Lib", "site-packages")) {
			return true
		}
	}
	return false
}

func isPriorityProbeDirName(lowName string) bool {
	for _, hint := range probePriorityHints {
		if strings.Contains(lowName, hint) {
			return true
		}
	}
	return false
}

func isFilesystemRoot(dir string) bool {
	cleaned := filepath.Clean(strings.TrimSpace(dir))
	if cleaned == "" || cleaned == "." {
		return false
	}
	return filepath.Dir(cleaned) == cleaned
}

func isLaunchScriptFile(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".bat", ".cmd", ".ps1", ".sh", ".command":
		return true
	default:
		return false
	}
}

// extractComfyDirsFromScript parses a batch/PowerShell/shell launcher script to locate
// referenced ComfyUI root directories (--base-directory, --user-directory, or main.py).
func extractComfyDirsFromScript(scriptPath string) []string {
	raw := readSmallFile(scriptPath, 32*1024)
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	scriptDir := cleanAbs(filepath.Dir(scriptPath))
	workDir := scriptDir

	var out []string
	seen := make(map[string]bool)
	addDir := func(p string) {
		p = strings.TrimSpace(strings.Trim(p, `"'`))
		if p == "" {
			return
		}
		p = expandSimpleScriptDirVars(p, scriptDir)
		// Skip paths with unresolved shell variables.
		if strings.Contains(p, "%") || strings.Contains(p, "$") {
			return
		}
		var candidates []string
		if isAbsAnyPath(p) {
			candidates = append(candidates, p)
		} else {
			slash := strings.ReplaceAll(filepath.ToSlash(p), `\`, "/")
			candidates = append(candidates, filepath.Join(workDir, filepath.FromSlash(slash)))
			if !samePath(workDir, scriptDir) {
				candidates = append(candidates, filepath.Join(scriptDir, filepath.FromSlash(slash)))
			}
		}
		for _, cand := range candidates {
			abs := cleanAbs(cand)
			if abs == "" || !dirExists(abs) {
				continue
			}
			k := normPathKey(abs)
			if !seen[k] {
				seen[k] = true
				out = append(out, abs)
			}
		}
	}

	for _, rawLine := range strings.Split(raw, "\n") {
		line := strings.TrimSpace(rawLine)
		low := strings.ToLower(line)
		if low == "" || strings.HasPrefix(low, "rem ") || strings.HasPrefix(low, "::") || strings.HasPrefix(low, "#") {
			continue
		}
		// Track working directory changes such as `cd /d "%~dp0ComfyUI"` or `cd ./core`.
		if m := scriptCDRe.FindStringSubmatch(line); len(m) >= 2 {
			target := strings.TrimSpace(strings.Trim(m[1], `"'`))
			if idx := strings.IndexAny(target, "&|;"); idx > 0 {
				target = strings.TrimSpace(strings.Trim(target[:idx], `"'`))
			}
			target = expandSimpleScriptDirVars(target, scriptDir)
			if target != "" && !strings.Contains(target, "%") && !strings.Contains(target, "$") {
				cand := target
				if !isAbsAnyPath(cand) {
					cand = filepath.Join(workDir, filepath.FromSlash(strings.ReplaceAll(target, `\`, "/")))
				}
				if dirExists(cand) {
					workDir = cleanAbs(cand)
				}
			}
		}

		tokens := splitCommandTokens(line)
		for i := 0; i < len(tokens); i++ {
			tok := strings.Trim(tokens[i], `"'`)
			lowTok := strings.ToLower(tok)
			switch {
			case lowTok == "--base-directory" && i+1 < len(tokens):
				addDir(tokens[i+1])
				i++
			case strings.HasPrefix(lowTok, "--base-directory="):
				addDir(tok[len("--base-directory="):])
			case lowTok == "--user-directory" && i+1 < len(tokens):
				val := expandSimpleScriptDirVars(strings.Trim(tokens[i+1], `"'`), scriptDir)
				if val != "" && !strings.Contains(val, "%") && !strings.Contains(val, "$") {
					addDir(filepath.Dir(filepath.FromSlash(strings.ReplaceAll(val, `\`, "/"))))
				}
				i++
			case strings.HasPrefix(lowTok, "--user-directory="):
				val := expandSimpleScriptDirVars(strings.Trim(tok[len("--user-directory="):], `"'`), scriptDir)
				if val != "" && !strings.Contains(val, "%") && !strings.Contains(val, "$") {
					addDir(filepath.Dir(filepath.FromSlash(strings.ReplaceAll(val, `\`, "/"))))
				}
			default:
				slash := strings.ReplaceAll(filepath.ToSlash(tok), `\`, "/")
				lowSlash := strings.ToLower(slash)
				if lowSlash == "main.py" {
					addDir(workDir)
				} else if strings.HasSuffix(lowSlash, "/main.py") {
					parentRel := filepath.Dir(filepath.FromSlash(slash))
					addDir(parentRel)
				}
			}
		}
	}
	return out
}

func expandSimpleScriptDirVars(p, scriptDir string) string {
	if scriptDir == "" {
		return p
	}
	withSep := scriptDir + string(os.PathSeparator)
	out := p
	for _, token := range []string{"%~dp0", "%~DP0", "$PSScriptRoot\\", "$PSScriptRoot/", "${PSScriptRoot}\\", "${PSScriptRoot}/"} {
		out = strings.ReplaceAll(out, token, withSep)
	}
	for _, token := range []string{"$PSScriptRoot", "${PSScriptRoot}", "$(dirname \"$0\")", "$(dirname $0)"} {
		out = strings.ReplaceAll(out, token, scriptDir)
	}
	return out
}

// discoverAutoScanExtraPaths performs fast, non-recursive shallow checks across
// Stability Matrix, Pinokio, common user folders, and local fixed drive roots
// (1-2 levels, keyword-filtered) to automatically locate third-party packs and clones.
func discoverAutoScanExtraPaths() []string {
	var out []string
	seen := make(map[string]bool)
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		abs := cleanAbs(p)
		k := normPathKey(abs)
		if k == "" || seen[k] {
			return
		}
		seen[k] = true
		out = append(out, abs)
	}

	// 1. Stability Matrix settings.json -> LibraryDir/Packages/ComfyUI (any drive/custom path).
	for _, libDir := range readStabilityMatrixLibraryDirs() {
		add(filepath.Join(libDir, "Packages", "ComfyUI"))
	}

	// 2. Pinokio default API folders.
	if home := userProfileDir(); home != "" {
		pinokioAPI := filepath.Join(home, "pinokio", "api")
		if entries, err := os.ReadDir(pinokioAPI); err == nil {
			for _, ent := range entries {
				if !ent.IsDir() {
					continue
				}
				if strings.Contains(strings.ToLower(ent.Name()), "comfy") {
					add(filepath.Join(pinokioAPI, ent.Name(), "app"))
					add(filepath.Join(pinokioAPI, ent.Name()))
				}
			}
		}

		// User home shallow keyword matches (Documents, Desktop, Downloads, AI, Projects).
		for _, base := range []string{
			home,
			filepath.Join(home, "Documents"),
			filepath.Join(home, "Desktop"),
			filepath.Join(home, "Downloads"),
			filepath.Join(home, "AI"),
			filepath.Join(home, "Projects"),
		} {
			scanShallowAutoCandidates(base, add, false)
		}
	}

	// 3. Windows fixed drives: scan level-1 keyword dirs and level-2 inside compact AI containers.
	if runtime.GOOS == "windows" {
		for _, driveRoot := range listFixedDriveRootsFn() {
			scanShallowAutoCandidates(driveRoot, add, true)
		}
	}

	return out
}

func scanShallowAutoCandidates(baseDir string, add func(string), allowContainerLevel bool) {
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if !ent.IsDir() || ent.Type()&os.ModeSymlink != 0 {
			continue
		}
		name := ent.Name()
		low := strings.ToLower(name)
		if strings.HasPrefix(low, ".") || alwaysSkipProbeDirNames[low] {
			continue
		}
		full := filepath.Join(baseDir, name)
		if isAutoScanComfyHint(low) {
			collectPackDirectRoots(full, add)
			continue
		}
		if allowContainerLevel && autoScanContainerNames[low] {
			subEntries, err := os.ReadDir(full)
			if err != nil {
				continue
			}
			for _, sub := range subEntries {
				if !sub.IsDir() || sub.Type()&os.ModeSymlink != 0 {
					continue
				}
				subLow := strings.ToLower(sub.Name())
				if isAutoScanComfyHint(subLow) {
					collectPackDirectRoots(filepath.Join(full, sub.Name()), add)
				}
			}
		}
	}
}

func isAutoScanComfyHint(lowName string) bool {
	for _, kw := range []string{"comfy", "aki", "绘世", "秋叶", "秋葉", "stabilitymatrix", "stability-matrix", "stability_matrix", "pinokio"} {
		if strings.Contains(lowName, kw) {
			return true
		}
	}
	return false
}

// collectPackDirectRoots expands a keyword-matched folder into likely ComfyUI core roots
// without running a deep scan (handles portable wrappers, Stability Matrix, Pinokio,
// and double-nested archive extraction like `ComfyUI-aki-v1.6/ComfyUI-aki-v1.6`).
func collectPackDirectRoots(dir string, add func(string)) {
	if evaluateComfyDir(dir, false) > ConfidenceNone {
		add(dir)
		return
	}
	for _, rel := range []string{
		"ComfyUI",
		filepath.Join("Data", "Packages", "ComfyUI"),
		filepath.Join("Packages", "ComfyUI"),
		"app",
		"core",
		"ComfyUI_core",
	} {
		cand := filepath.Join(dir, rel)
		if evaluateComfyDir(cand, false) > ConfidenceNone {
			add(cand)
		}
	}
	// Handle 1-level double-nested extraction (e.g. `ComfyUI-aki-v1.6\ComfyUI-aki-v1.6\main.py`
	// or `ComfyUI_windows_portable\ComfyUI_windows_portable\ComfyUI\main.py`).
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if !ent.IsDir() || ent.Type()&os.ModeSymlink != 0 {
			continue
		}
		low := strings.ToLower(ent.Name())
		if !isAutoScanComfyHint(low) {
			continue
		}
		sub := filepath.Join(dir, ent.Name())
		if evaluateComfyDir(sub, false) > ConfidenceNone {
			add(sub)
			continue
		}
		subComfy := filepath.Join(sub, "ComfyUI")
		if evaluateComfyDir(subComfy, false) > ConfidenceNone {
			add(subComfy)
		}
	}
}

func readStabilityMatrixLibraryDirs() []string {
	var cfgDirs []string
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		cfgDirs = append(cfgDirs, filepath.Join(appData, "StabilityMatrix"))
	}
	if localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localApp != "" {
		cfgDirs = append(cfgDirs, filepath.Join(localApp, "StabilityMatrix"))
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfgDir) != "" {
		cfgDirs = append(cfgDirs, filepath.Join(cfgDir, "StabilityMatrix"))
	}

	var out []string
	seen := make(map[string]bool)
	add := func(d string) {
		d = strings.TrimSpace(d)
		if d == "" || !dirExists(d) {
			return
		}
		abs := cleanAbs(d)
		k := normPathKey(abs)
		if !seen[k] {
			seen[k] = true
			out = append(out, abs)
		}
	}

	for _, dir := range cfgDirs {
		add(dir)
		raw, err := os.ReadFile(filepath.Join(dir, "settings.json"))
		if err != nil {
			continue
		}
		var cfg map[string]any
		if json.Unmarshal(raw, &cfg) != nil {
			continue
		}
		for _, key := range []string{"LibraryDir", "libraryDir", "DataDir", "dataDir"} {
			if s, ok := cfg[key].(string); ok && strings.TrimSpace(s) != "" {
				add(s)
			}
		}
	}
	return out
}
