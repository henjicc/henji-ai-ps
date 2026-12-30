//go:build darwin

package appinstall

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const macInstallRecordFileName = "install-record.json"

func defaultInstallDirOS() string {
	if canWriteDir("/Applications") {
		return "/Applications"
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, "Applications")
	}
	return "/Applications"
}

func localAppDataDir() string {
	if dir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(dir) != "" {
		return dir
	}
	return os.TempDir()
}

func canWriteDir(dir string) bool {
	if !dirExists(dir) {
		return false
	}
	f, err := os.CreateTemp(dir, ".henji-write-check-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

// DesktopShortcutPath returns ~/Desktop/痕迹 AI（Photoshop 版）.app.
func DesktopShortcutPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("无法定位用户桌面目录")
	}
	return filepath.Join(home, "Desktop", MacShortcutName), nil
}

// StartMenuShortcutPath is Windows-only; macOS uses /Applications + Launchpad/Spotlight.
func StartMenuShortcutPath() (string, error) {
	return "", errors.New("macOS 无开始菜单快捷方式")
}

// ShortcutStatus reports whether a Desktop shortcut currently exists on macOS.
func ShortcutStatus() (hasDesktop, hasStartMenu bool) {
	if p, err := DesktopShortcutPath(); err == nil {
		if _, err := os.Lstat(p); err == nil {
			hasDesktop = true
		}
	}
	return hasDesktop, false
}

// CreateShortcut creates or replaces a macOS Desktop symlink pointing to targetPath.
func CreateShortcut(lnkPath, targetPath, _, _, _ string, _ int) error {
	if strings.TrimSpace(lnkPath) == "" || strings.TrimSpace(targetPath) == "" {
		return errors.New("快捷方式路径或目标路径为空")
	}
	if err := os.MkdirAll(filepath.Dir(lnkPath), 0o755); err != nil {
		return fmt.Errorf("创建快捷方式目录失败：%w", err)
	}
	if fi, err := os.Lstat(lnkPath); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(lnkPath)
		} else {
			return fmt.Errorf("桌面已存在同名文件或目录：%s", lnkPath)
		}
	}
	return os.Symlink(targetPath, lnkPath)
}

func installRecordPath() string {
	prefsDir := UserPrefsDir()
	if strings.TrimSpace(prefsDir) == "" {
		return ""
	}
	return filepath.Join(prefsDir, macInstallRecordFileName)
}

// ReadInstallRecord reads the per-user macOS install record JSON, returning (nil, nil) if absent.
func ReadInstallRecord() (*InstallRecord, error) {
	p := installRecordPath()
	if p == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var rec InstallRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, nil
	}
	if strings.TrimSpace(rec.InstallLocation) == "" {
		return nil, nil
	}
	return &rec, nil
}

// WriteInstallRecord atomically persists the macOS install record JSON.
func WriteInstallRecord(installDir, version string) error {
	cleanDir := cleanPathAbs(installDir)
	if cleanDir == "" {
		return errors.New("安装目录为空")
	}
	p := installRecordPath()
	if p == "" {
		return errors.New("无法确定配置目录")
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}

	appBundle := filepath.Join(cleanDir, AppBundleName)
	exePath := filepath.Join(appBundle, "Contents", "MacOS", MacExeName)
	if !fileExists(exePath) && fileExists(filepath.Join(cleanDir, MacExeName)) {
		exePath = filepath.Join(cleanDir, MacExeName)
	}

	rec := InstallRecord{
		DisplayName:          AppDisplayName,
		DisplayVersion:       strings.TrimSpace(version),
		Publisher:            Publisher,
		DisplayIcon:          appBundle,
		InstallLocation:      cleanDir,
		UninstallString:      fmt.Sprintf(`"%s" --uninstall-app`, exePath),
		QuietUninstallString: fmt.Sprintf(`"%s" --uninstall-app --quiet`, exePath),
		URLInfoAbout:         URLInfoAbout,
	}
	raw, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(p), ".install-record.*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, p); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// DeleteInstallRecord removes the macOS install record JSON if present.
func DeleteInstallRecord() error {
	p := installRecordPath()
	if p == "" {
		return nil
	}
	err := os.Remove(p)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// InstallOrUpgrade installs or upgrades HenjiAI-PS.app into opts.TargetDir on macOS.
func InstallOrUpgrade(opts InstallOptions) (*InstallResult, error) {
	resolvedDir, adjusted, err := NormalizeInstallDir(opts.TargetDir)
	if err != nil {
		return nil, err
	}
	existingRec, _ := ReadInstallRecord()

	selfExe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("无法定位当前安装程序：%w", err)
	}
	if evalSelf, rerr := filepath.EvalSymlinks(selfExe); rerr == nil && evalSelf != "" {
		selfExe = evalSelf
	}
	selfBundle := findEnclosingAppBundle(selfExe)

	var targetExe string
	var shortcutTarget string
	if selfBundle != "" {
		targetBundle := filepath.Join(resolvedDir, AppBundleName)
		targetExe = filepath.Join(targetBundle, "Contents", "MacOS", MacExeName)
		shortcutTarget = targetBundle
	} else {
		targetExe = filepath.Join(resolvedDir, MacExeName)
		shortcutTarget = targetExe
	}

	prevVersion := ""
	wasUpgrade := fileExists(targetExe)
	if existingRec != nil {
		if strings.TrimSpace(existingRec.DisplayVersion) != "" {
			prevVersion = strings.TrimSpace(existingRec.DisplayVersion)
		}
		if strings.TrimSpace(existingRec.InstallLocation) != "" {
			wasUpgrade = true
		}
	}

	if opts.RequestCloseApp != nil {
		if !opts.RequestCloseApp(6 * time.Second) {
			return nil, errors.New("主程序正在运行且未能自动关闭，请先手动关闭痕迹 AI 后再重试")
		}
	}

	if selfBundle != "" {
		targetBundle := filepath.Join(resolvedDir, AppBundleName)
		if err := transactionalReplaceAppBundle(selfBundle, targetBundle); err != nil {
			return nil, err
		}
	} else {
		if err := TransactionalReplaceFile(selfExe, targetExe); err != nil {
			return nil, err
		}
	}

	if desktopPath, err := DesktopShortcutPath(); err == nil {
		legacyDesktop := filepath.Join(filepath.Dir(desktopPath), LegacyMacShortcut)
		if _, stErr := os.Lstat(legacyDesktop); stErr == nil {
			_ = os.Remove(legacyDesktop)
		}
		if opts.CreateDesktopLnk {
			_ = CreateShortcut(desktopPath, shortcutTarget, resolvedDir, AppDisplayName, shortcutTarget, 0)
		} else if _, stErr := os.Lstat(desktopPath); stErr == nil {
			_ = os.Remove(desktopPath)
		}
	}

	if err := WriteInstallRecord(resolvedDir, opts.AppVersion); err != nil {
		return nil, err
	}

	return &InstallResult{
		InstallDir:      resolvedDir,
		ExePath:         targetExe,
		PreviousVersion: prevVersion,
		WasUpgrade:      wasUpgrade,
		DirAdjusted:     adjusted,
	}, nil
}

// ApplyOTAUpdate applies a macOS OTA update from the current process or DMG package.
func ApplyOTAUpdate(targetExe string, parentPID int, fromVersion, appVersion string) error {
	return ApplyOTAUpdateWithPackage(targetExe, "", parentPID, fromVersion, appVersion)
}

// ApplyOTAUpdateWithPackage performs rollback-safe macOS in-place OTA replacement:
//  1. Queries parent executable path before waiting;
//  2. Enforces strict ValidateOTATarget and UpdateCacheDir boundaries;
//  3. Waits up to 15s for parentPID to exit cleanly;
//  4. Mounts the verified .dmg read-only (`hdiutil attach -nobrowse -readonly -plist`),
//     validates HenjiAI-PS.app's bundle ID, and transactionally replaces the target .app;
//  5. Relaunches the updated .app with `--after-update --updated-from <from> --cleanup-exe <dmg>`.
func ApplyOTAUpdateWithPackage(targetExe, packagePath string, parentPID int, fromVersion, appVersion string) error {
	parentExe := readDarwinProcessExe(parentPID)

	rec, _ := ReadInstallRecord()
	regDir := ""
	if rec != nil {
		regDir = strings.TrimSpace(rec.InstallLocation)
	}
	defaultDir := DefaultInstallDir()

	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe:         targetExe,
		ParentExe:         parentExe,
		RegInstallDir:     regDir,
		DefaultInstallDir: defaultDir,
	}); err != nil {
		return err
	}

	selfExe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("无法定位当前程序路径：%w", err)
	}

	cleanPackage := strings.TrimSpace(packagePath)
	if cleanPackage != "" {
		cleanPackage = cleanPathAbs(cleanPackage)
		if !strings.EqualFold(filepath.Ext(cleanPackage), ".dmg") {
			return fmt.Errorf("macOS OTA 安装包必须为 .dmg 文件：%q", cleanPackage)
		}
		if !IsSafeUpdateCacheFile(cleanPackage, selfExe, UpdateCacheDir()) {
			return fmt.Errorf("拒绝使用更新缓存目录之外的 OTA 安装包：%q", cleanPackage)
		}
	}

	cleanTarget := cleanPathAbs(targetExe)
	waitForDarwinProcessExit(parentPID, 15*time.Second)

	targetBundle := findEnclosingAppBundle(cleanTarget)
	cleanupTarget := cleanPackage
	if cleanupTarget == "" {
		cleanupTarget = selfExe
	}

	var replaceErr error
	installedVersion := strings.TrimSpace(appVersion)
	if cleanPackage != "" {
		var mountedVer string
		mountedVer, replaceErr = applyDMGPatchToTarget(cleanPackage, cleanTarget, targetBundle)
		if mountedVer != "" {
			installedVersion = mountedVer
		}
	} else if selfBundle := findEnclosingAppBundle(selfExe); selfBundle != "" && targetBundle != "" {
		replaceErr = transactionalReplaceAppBundle(selfBundle, targetBundle)
	} else {
		replaceErr = TransactionalReplaceFile(selfExe, cleanTarget)
	}

	if replaceErr != nil {
		if fileExists(cleanTarget) {
			_ = LaunchInstalledApp(cleanTarget, nil)
		}
		return replaceErr
	}

	// Refresh install record if updating an installed location.
	installDir := filepath.Dir(cleanTarget)
	if targetBundle != "" {
		installDir = filepath.Dir(targetBundle)
	}
	if matchesInstalledExe(cleanTarget, regDir) || matchesInstalledExe(cleanTarget, defaultDir) || isMacInstalledAppExe(cleanTarget) {
		_ = WriteInstallRecord(installDir, installedVersion)
	}

	args := []string{"--after-update"}
	if strings.TrimSpace(fromVersion) != "" {
		args = append(args, "--updated-from", strings.TrimSpace(fromVersion))
	}
	if cleanupTarget != "" && !samePathFold(cleanupTarget, cleanTarget) {
		args = append(args, "--cleanup-exe", cleanupTarget)
	}
	return LaunchInstalledApp(cleanTarget, args)
}

func applyDMGPatchToTarget(dmgPath, cleanTarget, targetBundle string) (string, error) {
	mountPoint, err := attachDMGReadOnly(dmgPath)
	if err != nil {
		return "", err
	}
	defer detachDMG(mountPoint)

	mountedApp, err := findVerifiedAppInMount(mountPoint)
	if err != nil {
		return "", err
	}
	mountedVersion := readBundleShortVersion(mountedApp)
	if targetBundle != "" {
		return mountedVersion, transactionalReplaceAppBundle(mountedApp, targetBundle)
	}
	mountedBin := filepath.Join(mountedApp, "Contents", "MacOS", MacExeName)
	if !fileExists(mountedBin) {
		return "", fmt.Errorf("镜像中的应用缺少主程序：%s", mountedBin)
	}
	return mountedVersion, TransactionalReplaceFile(mountedBin, cleanTarget)
}

func readBundleShortVersion(appBundle string) string {
	raw, err := os.ReadFile(filepath.Join(appBundle, "Contents", "Info.plist"))
	if err != nil {
		return ""
	}
	dec := xml.NewDecoder(bytes.NewReader(raw))
	expectShort := false
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		el, ok := tok.(xml.StartElement)
		if !ok {
			continue
		}
		switch el.Name.Local {
		case "key":
			var k string
			if dec.DecodeElement(&k, &el) == nil {
				expectShort = strings.TrimSpace(k) == "CFBundleShortVersionString"
			}
		case "string":
			if expectShort {
				var val string
				if dec.DecodeElement(&val, &el) == nil {
					return strings.TrimSpace(val)
				}
				expectShort = false
			}
		default:
			expectShort = false
		}
	}
	return ""
}

func attachDMGReadOnly(dmgPath string) (string, error) {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		cmd := exec.CommandContext(ctx, "/usr/bin/hdiutil", "attach", "-nobrowse", "-readonly", "-noautoopen", "-plist", dmgPath)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		cancel()
		if err == nil {
			mountPoint := parseHdiutilMountPoint(stdout.Bytes())
			if mountPoint == "" || !dirExists(mountPoint) {
				return "", errors.New("无法解析更新镜像的挂载目录")
			}
			return mountPoint, nil
		}
		errMsg := strings.TrimSpace(stderr.String())
		lastErr = fmt.Errorf("挂载更新镜像失败：%v (%s)", err, errMsg)
		if attempt < 2 && (strings.Contains(strings.ToLower(errMsg), "busy") || strings.Contains(strings.ToLower(errMsg), "temporarily unavailable")) {
			time.Sleep(time.Duration(attempt+1) * 800 * time.Millisecond)
			continue
		}
		break
	}
	return "", lastErr
}

func detachDMG(mountPoint string) {
	if strings.TrimSpace(mountPoint) == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_ = exec.CommandContext(ctx, "/usr/bin/hdiutil", "detach", "-force", mountPoint).Run()
}

// parseHdiutilMountPoint extracts the first `<key>mount-point</key><string>...</string>`
// from `hdiutil attach -plist` XML output.
func parseHdiutilMountPoint(raw []byte) string {
	dec := xml.NewDecoder(bytes.NewReader(raw))
	expectMount := false
	for {
		tok, err := dec.Token()
		if err == io.EOF || err != nil {
			break
		}
		el, ok := tok.(xml.StartElement)
		if !ok {
			continue
		}
		switch el.Name.Local {
		case "key":
			var k string
			if err := dec.DecodeElement(&k, &el); err == nil {
				expectMount = strings.TrimSpace(k) == "mount-point"
			}
		case "string":
			if expectMount {
				var val string
				if err := dec.DecodeElement(&val, &el); err == nil && strings.TrimSpace(val) != "" {
					return strings.TrimSpace(val)
				}
				expectMount = false
			}
		default:
			expectMount = false
		}
	}
	return ""
}

func findVerifiedAppInMount(mountPoint string) (string, error) {
	cand := filepath.Join(mountPoint, AppBundleName)
	if !dirExists(cand) {
		entries, err := os.ReadDir(mountPoint)
		if err != nil {
			return "", fmt.Errorf("读取更新镜像内容失败：%w", err)
		}
		for _, ent := range entries {
			if strings.HasSuffix(strings.ToLower(ent.Name()), ".app") {
				cand = filepath.Join(mountPoint, ent.Name())
				break
			}
		}
	}
	fi, err := os.Lstat(cand)
	if err != nil || !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("更新镜像中未找到有效的 .app 应用包")
	}
	plistPath := filepath.Join(cand, "Contents", "Info.plist")
	rawPlist, err := os.ReadFile(plistPath)
	if err != nil {
		return "", errors.New("更新镜像中的应用包缺少 Info.plist")
	}
	if !strings.Contains(string(rawPlist), MacBundleID) {
		return "", fmt.Errorf("更新镜像中的应用包标识不匹配（期望 %s）", MacBundleID)
	}
	if !fileExists(filepath.Join(cand, "Contents", "MacOS", MacExeName)) {
		return "", errors.New("更新镜像中的应用包缺少可执行主程序")
	}
	return cand, nil
}

// transactionalReplaceAppBundle atomically swaps a macOS `.app` bundle using
// `ditto` staging + `.old` rollback, preserving symlinks, permissions, and signatures.
func transactionalReplaceAppBundle(srcApp, dstApp string) error {
	cleanSrc := cleanPathAbs(srcApp)
	cleanDst := cleanPathAbs(dstApp)
	if cleanSrc == "" || cleanDst == "" {
		return errors.New("源应用或目标应用路径为空")
	}
	if samePathFold(cleanSrc, cleanDst) {
		if !dirExists(cleanDst) {
			return fmt.Errorf("目标应用不存在：%s", cleanDst)
		}
		return nil
	}

	parentDir := filepath.Dir(cleanDst)
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return fmt.Errorf("创建安装目录失败：%w", err)
	}

	if !canWriteDir(parentDir) {
		return replaceAppBundleElevated(cleanSrc, cleanDst)
	}

	ts := time.Now().UnixNano()
	newApp := filepath.Join(parentDir, fmt.Sprintf(".%s.new-%d", filepath.Base(cleanDst), ts))
	oldApp := filepath.Join(parentDir, fmt.Sprintf(".%s.old-%d", filepath.Base(cleanDst), ts))
	_ = os.RemoveAll(newApp)
	_ = os.RemoveAll(oldApp)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	var stderr bytes.Buffer
	dittoCmd := exec.CommandContext(ctx, "/usr/bin/ditto", cleanSrc, newApp)
	dittoCmd.Stderr = &stderr
	if err := dittoCmd.Run(); err != nil {
		_ = os.RemoveAll(newApp)
		return fmt.Errorf("复制新版本应用包失败：%v (%s)", err, strings.TrimSpace(stderr.String()))
	}

	// Best-effort remove Gatekeeper quarantine attribute inherited from browser/cache download.
	_ = exec.Command("/usr/bin/xattr", "-dr", "com.apple.quarantine", newApp).Run()

	if !fileExists(filepath.Join(newApp, "Contents", "MacOS", MacExeName)) {
		_ = os.RemoveAll(newApp)
		return errors.New("新版本应用包完整性校验失败，已取消替换")
	}

	hadExisting := dirExists(cleanDst)
	if hadExisting {
		if err := retryRename(cleanDst, oldApp, 15, 150*time.Millisecond); err != nil {
			_ = os.RemoveAll(newApp)
			return fmt.Errorf("旧版本应用正被占用，请先关闭后再重试：%w", err)
		}
	}

	if err := retryRename(newApp, cleanDst, 15, 150*time.Millisecond); err != nil {
		_ = os.RemoveAll(newApp)
		if hadExisting {
			_ = retryRename(oldApp, cleanDst, 10, 100*time.Millisecond)
		}
		return fmt.Errorf("替换应用包失败（已回滚旧版本）：%w", err)
	}

	if hadExisting {
		_ = os.RemoveAll(oldApp)
	}
	return nil
}

func replaceAppBundleElevated(srcApp, dstApp string) error {
	parentDir := filepath.Dir(dstApp)
	ts := strconv.FormatInt(time.Now().UnixNano(), 10)
	newApp := filepath.Join(parentDir, "."+filepath.Base(dstApp)+".new-"+ts)
	oldApp := filepath.Join(parentDir, "."+filepath.Base(dstApp)+".old-"+ts)

	q := func(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
	shellCmd := strings.Join([]string{
		"set -e",
		"/usr/bin/ditto " + q(srcApp) + " " + q(newApp),
		"/usr/bin/xattr -dr com.apple.quarantine " + q(newApp) + " 2>/dev/null || true",
		"if [ -d " + q(dstApp) + " ]; then /bin/mv " + q(dstApp) + " " + q(oldApp) + "; fi",
		"if ! /bin/mv " + q(newApp) + " " + q(dstApp) + "; then if [ -d " + q(oldApp) + " ]; then /bin/mv " + q(oldApp) + " " + q(dstApp) + "; fi; /bin/rm -rf " + q(newApp) + "; exit 1; fi",
		"/bin/rm -rf " + q(oldApp),
	}, "; ")

	escaped := strings.ReplaceAll(strings.ReplaceAll(shellCmd, `\`, `\\`), `"`, `\"`)
	script := fmt.Sprintf(`do shell script "%s" with administrator privileges with prompt "痕迹 AI 需要管理员权限以更新应用程序目录中的应用。"`, escaped)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-e", script)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if strings.Contains(msg, "-128") || strings.Contains(strings.ToLower(msg), "user canceled") {
			return errors.New("已取消管理员权限授权")
		}
		if msg != "" {
			return fmt.Errorf("提权安装应用失败：%s", msg)
		}
		return fmt.Errorf("提权安装应用失败：%w", err)
	}
	return nil
}

func readDarwinProcessExe(pid int) string {
	if pid <= 0 {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-o", "comm=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func waitForDarwinProcessExit(pid int, timeout time.Duration) {
	if pid <= 0 || pid == os.Getpid() {
		return
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// UninstallApp removes the Desktop shortcut, install record, update cache, optional prefs,
// and removes HenjiAI-PS.app cleanly without touching Photoshop plugins or ComfyUI data.
func UninstallApp(opts UninstallOptions) error {
	if opts.RequestCloseApp != nil {
		if !opts.RequestCloseApp(6 * time.Second) {
			return errors.New("主程序正在运行且未能自动关闭，请先手动关闭痕迹 AI 后再卸载")
		}
	}

	selfExe := strings.TrimSpace(opts.SelfExe)
	if selfExe == "" {
		if exe, err := os.Executable(); err == nil {
			selfExe = exe
		}
	}

	rec, _ := ReadInstallRecord()
	var targetPath string
	if rec != nil && strings.TrimSpace(rec.InstallLocation) != "" {
		loc := cleanPathAbs(rec.InstallLocation)
		bundle := filepath.Join(loc, AppBundleName)
		if dirExists(bundle) {
			targetPath = bundle
		} else if fileExists(filepath.Join(loc, MacExeName)) {
			targetPath = filepath.Join(loc, MacExeName)
		}
	}
	if targetPath == "" && selfExe != "" {
		if b := findEnclosingAppBundle(selfExe); b != "" && strings.EqualFold(filepath.Base(b), AppBundleName) {
			targetPath = b
		} else {
			targetPath = cleanPathAbs(selfExe)
		}
	}

	if desktopPath, err := DesktopShortcutPath(); err == nil {
		if _, stErr := os.Lstat(desktopPath); stErr == nil {
			_ = os.Remove(desktopPath)
		}
		legacyDesktop := filepath.Join(filepath.Dir(desktopPath), LegacyMacShortcut)
		if _, stErr := os.Lstat(legacyDesktop); stErr == nil {
			_ = os.Remove(legacyDesktop)
		}
	}

	if err := DeleteInstallRecord(); err != nil {
		return fmt.Errorf("删除安装记录失败：%w", err)
	}

	if cacheDir := UpdateCacheDir(); cacheDir != "" && strings.EqualFold(filepath.Base(cacheDir), UpdateCacheDirName) {
		_ = os.RemoveAll(cacheDir)
	}

	if opts.RemovePrefs {
		if prefsDir := UserPrefsDir(); prefsDir != "" && strings.EqualFold(filepath.Base(prefsDir), PrefsDirName) {
			_ = os.RemoveAll(prefsDir)
		}
	}

	if targetPath != "" && !IsDriveRoot(targetPath) && !isProtectedSystemPath(targetPath) {
		base := filepath.Base(targetPath)
		if strings.EqualFold(base, AppBundleName) || strings.EqualFold(base, MacExeName) {
			isSelf := selfExe != "" && (samePathFold(selfExe, targetPath) || isPathWithinDir(selfExe, targetPath))
			if isSelf {
				if err := scheduleMacSelfDelete(targetPath); err != nil {
					return fmt.Errorf("安排主程序自删除失败：%w", err)
				}
			} else {
				_ = os.RemoveAll(targetPath)
			}
		}
	}
	return nil
}

func isProtectedSystemPath(target string) bool {
	for _, sysDir := range DefaultSystemDirs() {
		if isPathWithinDir(target, sysDir) {
			return true
		}
	}
	return false
}

func scheduleMacSelfDelete(targetPath string) error {
	// Pass target strictly via HENJI_DEL_TARGET env var (zero command-string interpolation).
	cmd := exec.Command("/bin/sh", "-c", `sleep 1; if [ -n "$HENJI_DEL_TARGET" ]; then /bin/rm -rf -- "$HENJI_DEL_TARGET"; fi`)
	cmd.Dir = os.TempDir()
	cmd.Env = append(os.Environ(), "HENJI_DEL_TARGET="+targetPath)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return cmd.Start()
}
