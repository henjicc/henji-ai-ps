package appinstall

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	InstallDirName     = "HenjiAI-PS"
	ExeName            = "HenjiAI-PS.exe"
	MacExeName         = "HenjiAI-PS"
	AppBundleName      = "HenjiAI-PS.app"
	MacBundleID        = "com.henjicc.henji-ai-ps.installer"
	AppDisplayName     = "痕迹AI - PS版"
	ShortcutFileName   = "痕迹AI - PS版.lnk"
	MacShortcutName    = "痕迹AI - PS版.app"
	LegacyShortcutName = "痕迹 AI（Photoshop 版）.lnk"
	LegacyMacShortcut  = "痕迹 AI（Photoshop 版）.app"
	Publisher          = "痕继痕迹 (henjicc)"
	UninstallRegSubkey = `Software\Microsoft\Windows\CurrentVersion\Uninstall\com.henjicc.henji-ai-ps.installer`
	URLInfoAbout       = "https://henjicc.com/t/henji-ai-ps/"
	UpdateCacheDirName = "henji-ai-ps-updates"
	PrefsDirName       = "HenjiAI-PS-Installer"
)

// RunMode decides whether the binary opens the installation wizard or the main manager UI.
type RunMode int

const (
	ModeMain RunMode = iota
	ModeSetup
)

// InstallRecord mirrors the HKCU Uninstall registry entry for the installed application.
type InstallRecord struct {
	DisplayName          string
	DisplayVersion       string
	Publisher            string
	DisplayIcon          string
	InstallLocation      string
	UninstallString      string
	QuietUninstallString string
	URLInfoAbout         string
	EstimatedSizeKB      uint32
}

// RunModeInput holds all inputs needed by DetectRunMode so routing logic is pure and testable.
type RunModeInput struct {
	ForceSetup        bool
	ForceManage       bool
	AfterInstall      bool
	AfterUpdate       bool
	DevEnabled        bool
	SelfExe           string
	DefaultInstallDir string
	Record            *InstallRecord
}

// InstallOptions controls InstallOrUpgrade behavior.
type InstallOptions struct {
	TargetDir        string
	AppVersion       string
	CreateDesktopLnk bool
	CreateStartLnk   bool
	// RequestCloseApp asks a running main instance to exit gracefully.
	// Returning false aborts installation without force-killing any process.
	RequestCloseApp func(timeout time.Duration) bool
}

// InstallResult describes the completed installation or upgrade.
type InstallResult struct {
	InstallDir      string
	ExePath         string
	PreviousVersion string
	WasUpgrade      bool
	DirAdjusted     bool
}

// UninstallOptions controls UninstallApp behavior.
type UninstallOptions struct {
	RemovePrefs           bool
	RequestCloseApp       func(timeout time.Duration) bool
	RequestCloseCompanion func(timeout time.Duration) bool
	// HasInstalledBridge reports whether any Photoshop instance still has the bridge plugin installed.
	// When nil or returning true, the companion executable & registry are kept intact so PS keeps working.
	HasInstalledBridge func() bool
	SelfExe            string
}

// OTATargetCheckInput captures all signals used to validate a headless OTA target path.
type OTATargetCheckInput struct {
	TargetExe         string
	ParentExe         string
	RegInstallDir     string
	DefaultInstallDir string
	SystemDirs        []string
}

// DefaultInstallDir returns the default installation directory for the current OS
// (%LocalAppData%\HenjiAI-PS on Windows; /Applications or ~/Applications on macOS).
func DefaultInstallDir() string {
	if custom := defaultInstallDirOS(); strings.TrimSpace(custom) != "" {
		return custom
	}
	base := localAppDataDir()
	if strings.TrimSpace(base) == "" {
		if cacheDir, err := os.UserCacheDir(); err == nil && strings.TrimSpace(cacheDir) != "" {
			base = cacheDir
		} else {
			base = os.TempDir()
		}
	}
	return filepath.Join(base, InstallDirName)
}

// UpdateCacheDir returns %LocalAppData%\henji-ai-ps-updates.
func UpdateCacheDir() string {
	cacheRoot, err := os.UserCacheDir()
	if err != nil || strings.TrimSpace(cacheRoot) == "" {
		cacheRoot = localAppDataDir()
	}
	if strings.TrimSpace(cacheRoot) == "" {
		cacheRoot = os.TempDir()
	}
	return filepath.Join(cacheRoot, UpdateCacheDirName)
}

// UserPrefsDir returns %APPDATA%\HenjiAI-PS-Installer.
func UserPrefsDir() string {
	base, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(base) == "" {
		return ""
	}
	return filepath.Join(base, PrefsDirName)
}

// IsDriveRoot reports whether raw points to a disk/filesystem root (such as C:\, D:\, / or \\host\share).
func IsDriveRoot(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if len(trimmed) >= 2 && isASCIIAlpha(trimmed[0]) && trimmed[1] == ':' {
		if strings.Trim(trimmed[2:], `\/`) == "" {
			return true
		}
	}
	clean := filepath.Clean(trimmed)
	if clean == string(filepath.Separator) || clean == "/" || clean == `\` {
		return true
	}
	if vol := filepath.VolumeName(clean); vol != "" {
		if strings.Trim(clean[len(vol):], `\/`) == "" {
			return true
		}
	}
	return filepath.Dir(clean) == clean
}

// NormalizeInstallDir validates and normalizes a user-chosen installation directory with three guards:
//  1. Reject disk/filesystem root directories (e.g. C:\, D:\).
//  2. If the selected directory exists, is non-empty, and does not already contain HenjiAI-PS.exe,
//     automatically append \HenjiAI-PS so unrelated user files are never mixed into our folder.
//  3. If the directory already ends in HenjiAI-PS (case-insensitive) and is empty (or does not exist yet),
//     keep it as-is without double-nesting \HenjiAI-PS\HenjiAI-PS.
func NormalizeInstallDir(rawDir string) (resolved string, adjusted bool, err error) {
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" {
		return "", false, errors.New("请选择安装目录")
	}
	if IsDriveRoot(trimmed) {
		return "", false, errors.New("不能直接安装到磁盘根目录，请选择子文件夹")
	}
	clean := trimmed
	if abs, absErr := filepath.Abs(trimmed); absErr == nil {
		clean = abs
	} else {
		clean = filepath.Clean(trimmed)
	}
	if IsDriveRoot(clean) {
		return "", false, errors.New("不能直接安装到磁盘根目录，请选择子文件夹")
	}

	if fi, statErr := os.Stat(clean); statErr == nil {
		if !fi.IsDir() {
			return "", false, errors.New("所选安装路径已存在同名文件，请更换目录")
		}
		if fileExists(filepath.Join(clean, ExeName)) {
			return clean, false, nil
		}
		if runtime.GOOS == "darwin" {
			if isMacApplicationsDir(clean) || dirExists(filepath.Join(clean, AppBundleName)) || fileExists(filepath.Join(clean, MacExeName)) {
				return clean, false, nil
			}
		}
		entries, readErr := os.ReadDir(clean)
		if readErr != nil {
			return "", false, fmt.Errorf("无法读取目标目录：%w", readErr)
		}
		if len(entries) == 0 {
			// Empty directory (including an empty folder already named HenjiAI-PS): never double-nest.
			return clean, false, nil
		}
		return filepath.Join(clean, InstallDirName), true, nil
	} else if !os.IsNotExist(statErr) {
		return "", false, fmt.Errorf("无法访问目标目录：%w", statErr)
	}

	return clean, false, nil
}

// DetectRunMode determines whether the current process should run as the main manager UI
// or as the installation/upgrade wizard.
func DetectRunMode(in RunModeInput) RunMode {
	if in.ForceSetup {
		return ModeSetup
	}
	if in.AfterUpdate || in.AfterInstall || in.ForceManage {
		return ModeMain
	}
	if in.DevEnabled {
		return ModeMain
	}
	if in.Record != nil && strings.TrimSpace(in.Record.InstallLocation) != "" {
		loc := strings.TrimSpace(in.Record.InstallLocation)
		if matchesInstalledExe(in.SelfExe, loc) {
			return ModeMain
		}
	}
	if strings.TrimSpace(in.DefaultInstallDir) != "" {
		if matchesInstalledExe(in.SelfExe, strings.TrimSpace(in.DefaultInstallDir)) {
			return ModeMain
		}
	}
	if isMacInstalledAppExe(in.SelfExe) {
		return ModeMain
	}
	return ModeSetup
}

func matchesInstalledExe(selfExe, installDir string) bool {
	if strings.TrimSpace(selfExe) == "" || strings.TrimSpace(installDir) == "" {
		return false
	}
	if samePathFold(selfExe, filepath.Join(installDir, ExeName)) {
		return true
	}
	if samePathFold(selfExe, filepath.Join(installDir, MacExeName)) {
		return true
	}
	if samePathFold(selfExe, filepath.Join(installDir, AppBundleName, "Contents", "MacOS", MacExeName)) {
		return true
	}
	if strings.HasSuffix(strings.ToLower(installDir), ".app") {
		if samePathFold(selfExe, filepath.Join(installDir, "Contents", "MacOS", MacExeName)) {
			return true
		}
	}
	return false
}

func isMacInstalledAppExe(selfExe string) bool {
	clean := filepath.ToSlash(filepath.Clean(strings.TrimSpace(selfExe)))
	low := strings.ToLower(clean)
	if !strings.HasSuffix(low, "/"+strings.ToLower(AppBundleName)+"/contents/macos/"+strings.ToLower(MacExeName)) {
		return false
	}
	if strings.HasPrefix(low, "/applications/") {
		return true
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		userApps := strings.ToLower(filepath.ToSlash(filepath.Join(home, "Applications"))) + "/"
		if strings.HasPrefix(low, userApps) {
			return true
		}
	}
	return false
}

func isMacApplicationsDir(dir string) bool {
	clean := strings.TrimRight(filepath.ToSlash(filepath.Clean(strings.TrimSpace(dir))), "/")
	if strings.EqualFold(clean, "/Applications") {
		return true
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		userApps := strings.TrimRight(filepath.ToSlash(filepath.Join(home, "Applications")), "/")
		if strings.EqualFold(clean, userApps) {
			return true
		}
	}
	return false
}

// DefaultSystemDirs returns protected OS/program directories that OTA replacement must never touch.
func DefaultSystemDirs() []string {
	raw := []string{
		os.Getenv("SystemRoot"),
		os.Getenv("WINDIR"),
		os.Getenv("ProgramFiles"),
		os.Getenv("ProgramFiles(x86)"),
		os.Getenv("ProgramW6432"),
		`C:\Windows`,
		`C:\Windows\System32`,
		`C:\Windows\SysWOW64`,
		`C:\Program Files`,
		`C:\Program Files (x86)`,
		"/System",
		"/usr",
		"/bin",
		"/sbin",
		"/Library",
		"/etc",
		"/private/etc",
		"/dev",
	}
	if winRoot := strings.TrimSpace(os.Getenv("SystemRoot")); winRoot != "" {
		raw = append(raw, filepath.Join(winRoot, "System32"), filepath.Join(winRoot, "SysWOW64"))
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, d := range raw {
		norm := normalizePathForCompare(d)
		if norm == "" || seen[norm] {
			continue
		}
		seen[norm] = true
		out = append(out, filepath.Clean(strings.TrimSpace(d)))
	}
	return out
}

// ValidateOTATarget enforces strict security boundaries on `--apply-ota-update --target`
// so an untrusted caller can never abuse the binary to overwrite arbitrary executables.
func ValidateOTATarget(in OTATargetCheckInput) error {
	raw := strings.TrimSpace(in.TargetExe)
	if raw == "" {
		return errors.New("缺少 OTA 更新目标路径")
	}
	if strings.HasPrefix(raw, `\\`) || strings.HasPrefix(raw, `//`) {
		return errors.New("拒绝覆盖网络共享路径中的可执行文件")
	}
	if !isAbsoluteLocalPath(raw) {
		return fmt.Errorf("OTA 目标必须为本地绝对路径：%q", raw)
	}
	cleanTarget := filepath.Clean(raw)
	if !isAllowedOTATargetFile(cleanTarget) {
		return fmt.Errorf("OTA 目标必须为可执行程序文件：%q", cleanTarget)
	}
	if IsDriveRoot(filepath.Dir(cleanTarget)) {
		// Files directly in a drive root like C:\foo.exe are also disallowed unless matching explicit boundary;
		// disallowing drive root prevents targeting root-level system loaders.
		return errors.New("拒绝覆盖磁盘根目录下的可执行文件")
	}

	if hasSymlinkComponent(cleanTarget) {
		return errors.New("拒绝覆盖符号链接路径")
	}
	if fi, err := os.Lstat(cleanTarget); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			return errors.New("拒绝覆盖符号链接目标")
		}
		if fi.IsDir() {
			return errors.New("OTA 目标路径不能是目录")
		}
	}

	sysDirs := in.SystemDirs
	if len(sysDirs) == 0 {
		sysDirs = DefaultSystemDirs()
	}
	for _, sysDir := range sysDirs {
		if isPathWithinDir(cleanTarget, sysDir) {
			return fmt.Errorf("拒绝覆盖系统保护目录中的文件：%s", cleanTarget)
		}
	}

	matchesParent := strings.TrimSpace(in.ParentExe) != "" && samePathFold(cleanTarget, in.ParentExe)
	matchesRegDir := strings.TrimSpace(in.RegInstallDir) != "" &&
		isPathWithinDir(cleanTarget, in.RegInstallDir) &&
		!samePathFold(cleanTarget, in.RegInstallDir)
	matchesDefaultDir := strings.TrimSpace(in.DefaultInstallDir) != "" &&
		isPathWithinDir(cleanTarget, in.DefaultInstallDir) &&
		!samePathFold(cleanTarget, in.DefaultInstallDir)

	if !matchesParent && !matchesRegDir && !matchesDefaultDir {
		return fmt.Errorf("OTA 目标不在已安装目录内且与父进程不匹配：%s", cleanTarget)
	}
	return nil
}

// IsSafeUpdateCacheFile verifies that candidate lies strictly inside updateCacheDir,
// is not a symlink, and is not the currently executing binary.
func IsSafeUpdateCacheFile(candidate, selfExe, updateCacheDir string) bool {
	c := strings.TrimSpace(candidate)
	dir := strings.TrimSpace(updateCacheDir)
	if c == "" || dir == "" || !isAbsoluteLocalPath(c) {
		return false
	}
	cleanCandidate := filepath.Clean(c)
	cleanDir := filepath.Clean(dir)
	if !isPathWithinDir(cleanCandidate, cleanDir) || samePathFold(cleanCandidate, cleanDir) {
		return false
	}
	if selfExe != "" && samePathFold(cleanCandidate, selfExe) {
		return false
	}
	if hasSymlinkComponent(cleanCandidate) {
		return false
	}
	if fi, err := os.Lstat(cleanCandidate); err == nil {
		if fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
			return false
		}
	}
	return true
}

// TransactionalReplaceFile replaces targetPath with srcPath using a rollback-safe
// `.old` / `.new` + SHA-256 verification protocol resilient to short antivirus file locks.
func TransactionalReplaceFile(srcPath, targetPath string) error {
	return transactionalReplaceFileWithHooks(srcPath, targetPath, nil, nil)
}

func transactionalReplaceFileWithHooks(
	srcPath, targetPath string,
	afterCopyHook func(newPath string) error,
	beforeFinalRenameHook func(newPath, targetPath string) error,
) error {
	cleanSrc := cleanPathAbs(srcPath)
	cleanTarget := cleanPathAbs(targetPath)
	if cleanSrc == "" || cleanTarget == "" {
		return errors.New("源文件或目标文件路径为空")
	}
	// Repairing in-place when already running from the exact target binary is a safe no-op.
	if samePathFold(cleanSrc, cleanTarget) {
		if !fileExists(cleanTarget) {
			return fmt.Errorf("目标可执行文件不存在：%s", cleanTarget)
		}
		return nil
	}

	srcSHA, err := sha256File(cleanSrc)
	if err != nil {
		return fmt.Errorf("读取安装源校验值失败：%w", err)
	}
	if err := os.MkdirAll(filepath.Dir(cleanTarget), 0o755); err != nil {
		return fmt.Errorf("创建安装目录失败：%w", err)
	}

	oldPath := cleanTarget + ".old"
	newPath := cleanTarget + ".new"

	// Step 1: clear any stale .old / .new remnants from interrupted runs.
	_ = RemoveFileWithRetry(oldPath, 2*time.Second)
	_ = RemoveFileWithRetry(newPath, 1*time.Second)

	// Step 2: move existing target aside to .old with brief retries for AV scanners.
	hadTarget := fileExists(cleanTarget)
	if hadTarget {
		if err := retryRename(cleanTarget, oldPath, 20, 150*time.Millisecond); err != nil {
			return fmt.Errorf("旧版本主程序正被占用，请先关闭后再重试：%w", err)
		}
	}

	rollback := func() {
		_ = os.Remove(newPath)
		if hadTarget {
			_ = retryRename(oldPath, cleanTarget, 10, 100*time.Millisecond)
		}
	}

	// Step 3: stream-copy src -> .new, fsync, and verify disk SHA-256 matches srcSHA.
	if err := copyFileAndSync(cleanSrc, newPath); err != nil {
		rollback()
		return fmt.Errorf("写入新版本文件失败：%w", err)
	}
	if afterCopyHook != nil {
		if err := afterCopyHook(newPath); err != nil {
			rollback()
			return err
		}
	}
	newSHA, err := sha256File(newPath)
	if err != nil || !strings.EqualFold(newSHA, srcSHA) {
		rollback()
		return errors.New("写入后的新版本文件完整性校验失败，已自动回滚旧版本")
	}

	// Step 4: atomically promote .new -> target.
	if beforeFinalRenameHook != nil {
		if err := beforeFinalRenameHook(newPath, cleanTarget); err != nil {
			rollback()
			return err
		}
	}
	if err := retryRename(newPath, cleanTarget, 15, 120*time.Millisecond); err != nil {
		rollback()
		return fmt.Errorf("替换主程序文件失败（已回滚旧版本）：%w", err)
	}

	// Step 5: best-effort immediate cleanup of .old (any locked .old is cleaned on next startup).
	if hadTarget {
		_ = os.Remove(oldPath)
	}
	return nil
}

// CleanupAfterStartup silently removes leftover `.old` files beside the current exe,
// and after strict boundary validation deletes cleanupExe and stale cached update installers.
func CleanupAfterStartup(cleanupExe string) {
	selfExe, err := os.Executable()
	if err != nil {
		selfExe = ""
	}
	cleanupAfterStartupWithDirs(selfExe, cleanupExe, UpdateCacheDir())
}

func cleanupAfterStartupWithDirs(selfExe, cleanupExe, updateCacheDir string) {
	if strings.TrimSpace(selfExe) != "" {
		dir := filepath.Dir(selfExe)
		_ = RemoveFileWithRetry(filepath.Join(dir, ExeName+".old"), 1500*time.Millisecond)
		selfOld := selfExe + ".old"
		if !samePathFold(selfOld, filepath.Join(dir, ExeName+".old")) {
			_ = RemoveFileWithRetry(selfOld, 1500*time.Millisecond)
		}
	}

	if strings.TrimSpace(cleanupExe) != "" {
		if IsSafeUpdateCacheFile(cleanupExe, selfExe, updateCacheDir) {
			_ = RemoveFileWithRetry(cleanupExe, 4*time.Second)
		}
	}

	cleanCacheDir := strings.TrimSpace(updateCacheDir)
	if cleanCacheDir == "" || hasSymlinkComponent(cleanCacheDir) {
		return
	}
	entries, err := os.ReadDir(cleanCacheDir)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(ent.Name()))
		if ext != ".exe" && ext != ".dmg" && ext != ".part" && ext != ".old" && ext != ".new" {
			continue
		}
		full := filepath.Join(cleanCacheDir, ent.Name())
		if !IsSafeUpdateCacheFile(full, selfExe, cleanCacheDir) {
			continue
		}
		_ = os.Remove(full)
	}
}

// EnsureInstallRecordIfDefault silently repairs a missing install record when
// the app is already running from the default installation location.
func EnsureInstallRecordIfDefault(selfExe, appVersion string) {
	if strings.TrimSpace(selfExe) == "" || strings.TrimSpace(appVersion) == "" {
		return
	}
	defaultDir := DefaultInstallDir()
	installDir := ""
	switch {
	case matchesInstalledExe(selfExe, defaultDir):
		installDir = defaultDir
	case isMacInstalledAppExe(selfExe):
		if appBundle := findEnclosingAppBundle(selfExe); appBundle != "" {
			installDir = filepath.Dir(appBundle)
		}
	default:
		return
	}
	rec, err := ReadInstallRecord()
	if err == nil && rec != nil && strings.TrimSpace(rec.InstallLocation) != "" {
		if samePathFold(rec.InstallLocation, installDir) && strings.TrimSpace(rec.DisplayVersion) != strings.TrimSpace(appVersion) {
			_ = WriteInstallRecord(installDir, appVersion)
		}
		return
	}
	_ = WriteInstallRecord(installDir, appVersion)
}

// LaunchInstalledApp starts exePath with args in its own directory without waiting for exit.
func LaunchInstalledApp(exePath string, args []string) error {
	cleanExe := cleanPathAbs(exePath)
	if cleanExe == "" {
		return errors.New("启动路径为空")
	}
	if runtime.GOOS == "darwin" {
		if appBundle := findEnclosingAppBundle(cleanExe); appBundle != "" && fileExists(filepath.Join(appBundle, "Contents", "Info.plist")) {
			openArgs := []string{"-n", appBundle}
			if len(args) > 0 {
				openArgs = append(openArgs, "--args")
				openArgs = append(openArgs, args...)
			}
			if err := exec.Command("/usr/bin/open", openArgs...).Start(); err == nil {
				return nil
			}
		}
	}
	cmd := exec.Command(cleanExe, args...)
	cmd.Dir = filepath.Dir(cleanExe)
	return cmd.Start()
}

// RemoveFileWithRetry retries removing path until it succeeds, vanishes, or timeout elapses.
func RemoveFileWithRetry(path string, timeout time.Duration) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	deadline := time.Now().Add(timeout)
	var lastErr error
	for {
		err := os.Remove(path)
		if err == nil || os.IsNotExist(err) {
			return nil
		}
		lastErr = err
		if time.Now().After(deadline) {
			return lastErr
		}
		time.Sleep(150 * time.Millisecond)
	}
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

func copyFileAndSync(srcPath, dstPath string) error {
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()

	dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	closed := false
	defer func() {
		if !closed {
			_ = dst.Close()
		}
	}()

	if _, err := io.Copy(dst, src); err != nil {
		return err
	}
	if err := dst.Sync(); err != nil {
		return err
	}
	closed = true
	return dst.Close()
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func fileExists(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir()
}

func dirExists(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && fi.IsDir()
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

func isAllowedOTATargetFile(cleanTarget string) bool {
	if strings.EqualFold(filepath.Ext(cleanTarget), ".exe") {
		return true
	}
	if runtime.GOOS == "darwin" {
		if strings.EqualFold(filepath.Base(cleanTarget), MacExeName) {
			return true
		}
		slash := strings.ToLower(filepath.ToSlash(cleanTarget))
		if strings.Contains(slash, ".app/contents/macos/") && filepath.Ext(cleanTarget) == "" {
			return true
		}
	}
	return false
}

func cleanPathAbs(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	if abs, err := filepath.Abs(trimmed); err == nil {
		return filepath.Clean(abs)
	}
	return filepath.Clean(trimmed)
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
	// Also fold Windows-like drive paths consistently in unit tests.
	if len(clean) >= 2 && isASCIIAlpha(clean[0]) && clean[1] == ':' {
		return strings.ToLower(clean)
	}
	return clean
}

func samePathFold(a, b string) bool {
	na := normalizePathForCompare(a)
	nb := normalizePathForCompare(b)
	return na != "" && na == nb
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

func isAbsoluteLocalPath(p string) bool {
	if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, `//`) {
		return false
	}
	if len(p) >= 3 && isASCIIAlpha(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/') {
		return true
	}
	return filepath.IsAbs(p)
}

func hasSymlinkComponent(target string) bool {
	cur := filepath.Clean(target)
	for {
		skipSystemRootLink := runtime.GOOS == "darwin" && (cur == "/var" || cur == "/tmp" || cur == "/etc")
		if !skipSystemRootLink {
			if fi, err := os.Lstat(cur); err == nil {
				if fi.Mode()&os.ModeSymlink != 0 {
					return true
				}
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur || parent == "" {
			break
		}
		cur = parent
	}
	return false
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}
