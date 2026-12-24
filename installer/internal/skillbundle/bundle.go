package skillbundle

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	installerAssets "github.com/henjicc/henji-ai-ps/installer/assets"
	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
)

const (
	// SkillName is the canonical directory and skill identifier for the bundled ComfyUI control skill.
	SkillName = "comfyui-control"

	embeddedSkillRoot   = "skills/" + SkillName
	skillsParentDirName = "skills"
	digestFileName      = "." + SkillName + ".sha256"
)

var materializeMu sync.Mutex

type bundledFile struct {
	relSlash string
	data     []byte
}

// PromptContext holds the materialized skill path and optional ComfyUI context
// detected by the installer so an AI Agent can configure and initialize the skill in one pass.
type PromptContext struct {
	SkillDir         string
	ComfyRoot        string
	ComfyEndpoint    string
	ModelsDir        string
	HenjiccInstalled bool
}

// DefaultSkillDir returns the stable per-user directory where the bundled skill is materialized
// (%APPDATA%\HenjiAI-PS-Installer\skills\comfyui-control on Windows,
// ~/Library/Application Support/HenjiAI-PS-Installer/skills/comfyui-control on macOS).
func DefaultSkillDir() (string, error) {
	prefsDir := strings.TrimSpace(appinstall.UserPrefsDir())
	if prefsDir == "" {
		return "", errors.New("无法定位用户应用数据目录")
	}
	return filepath.Join(prefsDir, skillsParentDirName, SkillName), nil
}

// EnsureDefault materializes or updates the bundled comfyui-control skill inside DefaultSkillDir
// and returns the verified absolute path on disk.
func EnsureDefault() (string, error) {
	targetDir, err := DefaultSkillDir()
	if err != nil {
		return "", err
	}
	return MaterializeTo(installerAssets.FS, targetDir)
}

// BundledVersion parses the semantic version from the embedded SKILL.md frontmatter.
func BundledVersion() string {
	raw, err := fs.ReadFile(installerAssets.FS, path.Join(embeddedSkillRoot, "SKILL.md"))
	if err != nil {
		return ""
	}
	return parseFrontmatterVersion(string(raw))
}

func parseFrontmatterVersion(content string) string {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[0]) != "---" {
		return ""
	}
	for _, line := range lines[1:] {
		trimmed := strings.TrimSpace(line)
		if trimmed == "---" {
			break
		}
		if strings.HasPrefix(trimmed, "version:") {
			val := strings.TrimSpace(strings.TrimPrefix(trimmed, "version:"))
			val = strings.Trim(val, `"'`)
			if val != "" {
				return val
			}
		}
	}
	return ""
}

// MaterializeTo atomically extracts or syncs the bundled comfyui-control skill from src into targetDir.
// targetDir must end in `<...>/skills/comfyui-control` and must not point to a symlink or system path.
// The digest marker is stored alongside targetDir inside `<...>/skills/` so targetDir stays clean for copying.
func MaterializeTo(src fs.FS, targetDir string) (string, error) {
	if src == nil {
		return "", errors.New("内置 Skill 资源不可用")
	}

	materializeMu.Lock()
	defer materializeMu.Unlock()

	files, wantDigest, err := collectEmbeddedFiles(src, embeddedSkillRoot)
	if err != nil {
		return "", err
	}

	cleanTarget, err := validateTargetSkillDir(targetDir, appinstall.DefaultSystemDirs())
	if err != nil {
		return "", err
	}

	parentDir := filepath.Dir(cleanTarget)
	if err := ensureRealDir(parentDir); err != nil {
		return "", err
	}
	if err := rejectSymlinkPath(cleanTarget); err != nil {
		return "", err
	}

	digestPath := filepath.Join(parentDir, digestFileName)
	if isUpToDate(cleanTarget, digestPath, wantDigest, files) {
		return cleanTarget, nil
	}

	stagingDir, err := os.MkdirTemp(parentDir, "."+SkillName+".staging-*")
	if err != nil {
		return "", fmt.Errorf("创建临时 Skill 目录失败：%w", err)
	}
	cleanupStaging := true
	defer func() {
		if cleanupStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	for _, f := range files {
		dest := filepath.Join(stagingDir, filepath.FromSlash(f.relSlash))
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return "", fmt.Errorf("创建 Skill 子目录失败：%w", err)
		}
		if err := os.WriteFile(dest, f.data, 0o644); err != nil {
			return "", fmt.Errorf("写入 Skill 文件 %s 失败：%w", f.relSlash, err)
		}
	}

	backupDir := filepath.Join(parentDir, fmt.Sprintf(".%s.old-%d", SkillName, time.Now().UnixNano()))
	hadExisting := false
	if fi, statErr := os.Lstat(cleanTarget); statErr == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("拒绝覆盖符号链接目录")
		}
		if err := retryRename(cleanTarget, backupDir, 6, 80*time.Millisecond); err != nil {
			return "", fmt.Errorf("无法更新本地 Skill 目录（可能有程序正在占用文件）：%w", err)
		}
		hadExisting = true
	} else if !os.IsNotExist(statErr) {
		return "", fmt.Errorf("检查本地 Skill 目录失败：%w", statErr)
	}

	if err := retryRename(stagingDir, cleanTarget, 6, 80*time.Millisecond); err != nil {
		if hadExisting {
			_ = retryRename(backupDir, cleanTarget, 6, 80*time.Millisecond)
		}
		return "", fmt.Errorf("写入本地 Skill 目录失败：%w", err)
	}
	cleanupStaging = false

	if err := writeDigestAtomic(digestPath, wantDigest); err != nil {
		// Skill directory itself is already swapped cleanly; remove stale digest so next check stays safe.
		_ = os.Remove(digestPath)
	}
	if hadExisting {
		_ = os.RemoveAll(backupDir)
	}

	return cleanTarget, nil
}

// BuildInstallPrompt formats a self-contained prompt that users can paste directly into any AI Agent
// so the Agent copies the skill into its own skills directory and optionally initializes local ComfyUI info.
func BuildInstallPrompt(ctx PromptContext) string {
	skillDir := cleanAbsOrTrim(ctx.SkillDir)
	comfyRoot := cleanAbsOrTrim(ctx.ComfyRoot)
	modelsDir := cleanAbsOrTrim(ctx.ModelsDir)
	endpoint := sanitizeEndpoint(ctx.ComfyEndpoint)

	var b strings.Builder
	b.WriteString("请帮我安装或更新 `comfyui-control`（ComfyUI 控制 Skill），本地源文件目录如下：\n\n")
	b.WriteString(formatCodeBlock(skillDir))
	b.WriteString("\n\n请按以下要求完成配置：\n")
	b.WriteString("1. 根据你当前 Agent 环境的用户级技能目录规范（例如 `~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/` 或当前工具对应的 skills 目录），将上述源目录**完整复制**为独立的 `comfyui-control` 技能目录（不要使用软链接指向源目录，避免后续受安装器更新或卸载影响；若目标目录已有旧版本，请直接覆盖更新并清理已移除的旧文件）。\n")
	b.WriteString("2. 确认安装后的目录包含 `SKILL.md`、`references/` 与 `scripts/comfy_ctl.py`，并运行 `python \"<安装后的目录>/scripts/comfy_ctl.py\" --version` 验证可用（macOS/Linux 使用 `python3`）。\n")
	b.WriteString("3. 阅读 `SKILL.md` 了解触发条件与用法；如当前环境需要刷新或登记技能，请一并完成，最后告诉我实际安装路径和版本号。")

	if comfyRoot != "" || endpoint != "" {
		b.WriteString("\n\n本机 ComfyUI 参考信息（来自痕迹 AI 安装器，装好 Skill 后可顺手初始化本机档案）：\n")
		if comfyRoot != "" {
			b.WriteString("- ComfyUI 目录：")
			b.WriteString(formatInlineCode(comfyRoot))
			b.WriteString("\n")
		}
		if endpoint != "" {
			b.WriteString("- 服务地址：")
			b.WriteString(formatInlineCode(endpoint))
			b.WriteString("\n")
		}
		if modelsDir != "" {
			b.WriteString("- 模型目录：")
			b.WriteString(formatInlineCode(modelsDir))
			b.WriteString("\n")
		}
		if ctx.HenjiccInstalled {
			b.WriteString("- 增强桥接：已安装 `ComfyUI-Henjicc`\n")
		}
		switch {
		case endpoint != "" && comfyRoot != "":
			b.WriteString("- 建议初始化：用新安装的 `comfy_ctl.py` 运行 `probe --save-profile --url ")
			b.WriteString(quotePromptArg(endpoint))
			b.WriteString("`；若 ComfyUI 当前未运行，可先运行 `profile set --comfy-root ")
			b.WriteString(quotePromptArg(comfyRoot))
			if modelsDir != "" {
				b.WriteString(" --models-dir ")
				b.WriteString(quotePromptArg(modelsDir))
			}
			b.WriteString("` 记录路径。")
		case endpoint != "":
			b.WriteString("- 建议初始化：用新安装的 `comfy_ctl.py` 运行 `probe --save-profile --url ")
			b.WriteString(quotePromptArg(endpoint))
			b.WriteString("`。")
		case comfyRoot != "":
			b.WriteString("- 建议初始化：用新安装的 `comfy_ctl.py` 运行 `profile set --comfy-root ")
			b.WriteString(quotePromptArg(comfyRoot))
			if modelsDir != "" {
				b.WriteString(" --models-dir ")
				b.WriteString(quotePromptArg(modelsDir))
			}
			b.WriteString("` 记录路径。")
		}
	}

	return b.String()
}

func collectEmbeddedFiles(src fs.FS, root string) ([]bundledFile, string, error) {
	var files []bundledFile
	hasSkillMD := false
	hasEntryPy := false

	err := fs.WalkDir(src, root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if p == root {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if name == "__pycache__" || name == ".git" || name == ".pytest_cache" {
				return fs.SkipDir
			}
			return nil
		}
		lowName := strings.ToLower(name)
		if strings.HasSuffix(lowName, ".pyc") || strings.HasSuffix(lowName, ".pyo") || name == ".DS_Store" {
			return nil
		}
		rel := strings.TrimPrefix(p, root+"/")
		if err := validateRelSlashPath(rel); err != nil {
			return err
		}
		raw, err := fs.ReadFile(src, p)
		if err != nil {
			return fmt.Errorf("读取内置 Skill 文件 %s 失败：%w", rel, err)
		}
		if rel == "SKILL.md" {
			hasSkillMD = true
		}
		if rel == "scripts/comfy_ctl.py" {
			hasEntryPy = true
		}
		files = append(files, bundledFile{relSlash: rel, data: raw})
		return nil
	})
	if err != nil {
		return nil, "", fmt.Errorf("读取内置 Skill 资源失败：%w", err)
	}
	if !hasSkillMD || !hasEntryPy {
		return nil, "", errors.New("内置 Skill 资源不完整：缺少 SKILL.md 或 scripts/comfy_ctl.py")
	}

	sort.Slice(files, func(i, j int) bool {
		return files[i].relSlash < files[j].relSlash
	})

	h := sha256.New()
	for _, f := range files {
		_, _ = fmt.Fprintf(h, "%s\x00%d\x00", f.relSlash, len(f.data))
		_, _ = h.Write(f.data)
		_, _ = h.Write([]byte{'\n'})
	}
	return files, hex.EncodeToString(h.Sum(nil)), nil
}

func validateRelSlashPath(rel string) error {
	if rel == "" || strings.HasPrefix(rel, "/") || strings.Contains(rel, `\`) || strings.Contains(rel, ":") {
		return fmt.Errorf("非法的内置 Skill 文件路径：%q", rel)
	}
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return fmt.Errorf("内置 Skill 文件路径包含非法片段：%q", rel)
		}
	}
	return nil
}

func validateTargetSkillDir(rawDir string, sysDirs []string) (string, error) {
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" {
		return "", errors.New("Skill 目标目录为空")
	}
	if strings.HasPrefix(trimmed, `\\`) || strings.HasPrefix(trimmed, `//`) {
		return "", errors.New("拒绝将 Skill 写入网络共享路径")
	}
	if !isAbsoluteLocalPath(trimmed) {
		return "", fmt.Errorf("Skill 目标目录必须为本地绝对路径：%q", trimmed)
	}
	clean := filepath.Clean(trimmed)
	if appinstall.IsDriveRoot(clean) {
		return "", fmt.Errorf("拒绝将 Skill 写入磁盘根目录：%q", clean)
	}
	if !strings.EqualFold(filepath.Base(clean), SkillName) {
		return "", fmt.Errorf("Skill 目标目录名称必须为 %s：%q", SkillName, clean)
	}
	parent := filepath.Dir(clean)
	if appinstall.IsDriveRoot(parent) || !strings.EqualFold(filepath.Base(parent), skillsParentDirName) {
		return "", fmt.Errorf("Skill 目录必须位于 %s 子目录下：%q", skillsParentDirName, clean)
	}
	for _, sysDir := range sysDirs {
		if isPathWithinDir(clean, sysDir) {
			return "", fmt.Errorf("拒绝将 Skill 写入系统保护目录：%q", clean)
		}
	}
	return clean, nil
}

func ensureRealDir(dir string) error {
	if fi, err := os.Lstat(dir); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return fmt.Errorf("目录 %q 为符号链接或非目录，已拒绝写入", dir)
		}
		return nil
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("检查目录 %q 失败：%w", dir, err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("创建目录 %q 失败：%w", dir, err)
	}
	fi, err := os.Lstat(dir)
	if err != nil || fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return fmt.Errorf("创建后的目录 %q 异常，已拒绝写入", dir)
	}
	return nil
}

func rejectSymlinkPath(p string) error {
	fi, err := os.Lstat(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("目标路径 %q 为符号链接，已拒绝操作", p)
	}
	return nil
}

func isUpToDate(targetDir, digestPath, wantDigest string, files []bundledFile) bool {
	if fi, err := os.Lstat(digestPath); err != nil || fi.Mode()&os.ModeSymlink != 0 || fi.IsDir() {
		return false
	}
	rawDigest, err := os.ReadFile(digestPath)
	if err != nil || !strings.EqualFold(strings.TrimSpace(string(rawDigest)), wantDigest) {
		return false
	}
	tfi, err := os.Lstat(targetDir)
	if err != nil || tfi.Mode()&os.ModeSymlink != 0 || !tfi.IsDir() {
		return false
	}
	for _, f := range files {
		fp := filepath.Join(targetDir, filepath.FromSlash(f.relSlash))
		fi, err := os.Lstat(fp)
		if err != nil || fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 || fi.Size() != int64(len(f.data)) {
			return false
		}
	}
	return true
}

func writeDigestAtomic(digestPath, digest string) error {
	if err := rejectSymlinkPath(digestPath); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(digestPath), ".skill-digest.*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.WriteString(digest + "\n"); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := retryRename(tmpPath, digestPath, 4, 60*time.Millisecond); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func retryRename(src, dst string, attempts int, delay time.Duration) error {
	if attempts < 1 {
		attempts = 1
	}
	var lastErr error
	for i := 0; i < attempts; i++ {
		if err := os.Rename(src, dst); err == nil {
			return nil
		} else {
			lastErr = err
		}
		if i < attempts-1 {
			time.Sleep(delay)
		}
	}
	return lastErr
}

func sanitizeEndpoint(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	// Strip credentials, query strings, and fragments so secrets are never leaked into copied prompts.
	u.Scheme = scheme
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	u.Path = strings.TrimRight(u.Path, "/")
	return u.String()
}

func cleanAbsOrTrim(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	return filepath.Clean(trimmed)
}

func formatInlineCode(val string) string {
	if !strings.Contains(val, "`") {
		return "`" + val + "`"
	}
	return "`` " + val + " ``"
}

func formatCodeBlock(val string) string {
	fence := "```"
	for strings.Contains(val, fence) {
		fence += "`"
	}
	return fence + "text\n" + val + "\n" + fence
}

// quotePromptArg wraps a path or URL in double quotes without doubling Windows backslashes.
func quotePromptArg(val string) string {
	safe := strings.ReplaceAll(val, "\r", "")
	safe = strings.ReplaceAll(safe, "\n", "")
	safe = strings.ReplaceAll(safe, `"`, `\"`)
	return `"` + safe + `"`
}

func isAbsoluteLocalPath(p string) bool {
	if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, `//`) {
		return false
	}
	if len(p) >= 3 && isASCIIAlpha(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/') {
		return true
	}
	return filepath.IsAbs(p)
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func normalizePathForCompare(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	clean := filepath.Clean(trimmed)
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	if len(clean) >= 2 && isASCIIAlpha(clean[0]) && clean[1] == ':' {
		return strings.ToLower(clean)
	}
	return clean
}

func isPathWithinDir(target, dir string) bool {
	t := normalizePathForCompare(target)
	d := normalizePathForCompare(dir)
	if t == "" || d == "" {
		return false
	}
	if t == d {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(d, sep) {
		d += sep
	}
	return strings.HasPrefix(t, d)
}
