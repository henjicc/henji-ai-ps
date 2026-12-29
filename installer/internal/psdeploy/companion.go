package psdeploy

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

// CompanionExeName returns the platform executable name for the floating companion app.
func CompanionExeName() string {
	if runtime.GOOS == "windows" {
		return "henji-companion.exe"
	}
	return "henji-companion"
}

// CompanionInstallDir returns `<LocalAppData>/HenjiAI/companion` (Windows) or `<UserCacheDir>/HenjiAI/companion`.
func CompanionInstallDir() (string, error) {
	sockDir, err := psbridge.SocketDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(sockDir), "companion"), nil
}

// CompanionInstallPath returns the full path where the floating companion binary is installed.
func CompanionInstallPath() (string, error) {
	dir, err := CompanionInstallDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, CompanionExeName()), nil
}

// CompanionPathRegistryFile returns `<root>/companion-path.txt`, read by HenjiBridge's menu command.
func CompanionPathRegistryFile() (string, error) {
	sockDir, err := psbridge.SocketDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(sockDir), "companion-path.txt"), nil
}

// InstalledCompanionVersion reads the installed companion version marker when the binary exists.
func InstalledCompanionVersion() string {
	exePath, err := CompanionInstallPath()
	if err != nil {
		return ""
	}
	st, err := os.Stat(exePath)
	if err != nil || st.IsDir() {
		return ""
	}
	dir := filepath.Dir(exePath)
	raw, err := os.ReadFile(filepath.Join(dir, "version.txt"))
	if err != nil {
		return "0.0.0"
	}
	v := strings.TrimSpace(string(raw))
	if v == "" {
		return "0.0.0"
	}
	return v
}

// InstallBridge deploys `HenjiBridge.8li` (Windows) or `HenjiBridge.plugin` (macOS bundle from
// `.plugin.zip` or `.plugin` directory) into `<pluginsDir>/` with SHA-256 verification and
// atomic staging/rollback.
func InstallBridge(pluginsDir string, payload PayloadSource) error {
	if strings.TrimSpace(pluginsDir) == "" {
		return errors.New("目标 Plug-ins 目录为空")
	}

	// Direct local `.plugin` directory source (dev builds with SkipBridgeVerify).
	if len(payload.BridgeBytes) == 0 && strings.TrimSpace(payload.BridgeFilePath) != "" {
		if st, err := os.Stat(payload.BridgeFilePath); err == nil && st.IsDir() {
			if !payload.SkipBridgeVerify {
				zipped, zerr := psbridge.PackPluginBundleZip(payload.BridgeFilePath)
				if zerr != nil {
					return fmt.Errorf("打包桥接插件目录失败：%w", zerr)
				}
				if err := psbridge.VerifyBridgeBytes(runtime.GOOS, runtime.GOARCH, zipped); err != nil {
					return fmt.Errorf("桥接插件完整性校验失败：%w", err)
				}
				return installMacBridgeFromZip(pluginsDir, zipped, payload.MacUseEnglishPiPL)
			}
			return installMacBridgeFromDir(pluginsDir, payload.BridgeFilePath, payload.MacUseEnglishPiPL)
		}
	}

	var raw []byte
	var err error
	switch {
	case len(payload.BridgeBytes) > 0:
		raw = payload.BridgeBytes
	case strings.TrimSpace(payload.BridgeFilePath) != "":
		raw, err = os.ReadFile(payload.BridgeFilePath)
		if err != nil {
			return fmt.Errorf("读取桥接插件文件失败：%w", err)
		}
	default:
		if runtime.GOOS == "darwin" {
			return errors.New("未找到可部署的 macOS 桥接插件（HenjiBridge.plugin），需先使用 macOS Photoshop SDK 编译桥接包")
		}
		return errors.New("未找到可部署的桥接插件（HenjiBridge.8li）")
	}

	if !payload.SkipBridgeVerify {
		if err := psbridge.VerifyBridgeBytes(runtime.GOOS, runtime.GOARCH, raw); err != nil {
			return fmt.Errorf("桥接插件完整性校验失败：%w", err)
		}
	}

	if isMacPluginZipArchive(raw) {
		return installMacBridgeFromZip(pluginsDir, raw, payload.MacUseEnglishPiPL)
	}

	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return fmt.Errorf("无法创建 Plug-ins 目录：%w", err)
	}

	targetFile := filepath.Join(pluginsDir, psdetect.BridgeFileName)
	stagingFile := filepath.Join(pluginsDir, fmt.Sprintf(".%s.staging-%d", psdetect.BridgeFileName, time.Now().UnixNano()))
	if err := os.WriteFile(stagingFile, raw, 0o644); err != nil {
		return fmt.Errorf("写入临时桥接插件失败：%w", err)
	}
	cleanupStaging := true
	defer func() {
		if cleanupStaging {
			_ = os.Remove(stagingFile)
		}
	}()

	backupFile := filepath.Join(pluginsDir, fmt.Sprintf(".%s.old-%d", psdetect.BridgeFileName, time.Now().UnixNano()))
	hadExisting := false
	if _, err := os.Stat(targetFile); err == nil {
		if err := os.Rename(targetFile, backupFile); err != nil {
			return fmt.Errorf("无法替换桥接插件（Photoshop 正在运行并占用文件，请先关闭 Photoshop 后再重试）：%w", err)
		}
		hadExisting = true
	}

	if err := os.Rename(stagingFile, targetFile); err != nil {
		if hadExisting {
			_ = os.Rename(backupFile, targetFile)
		}
		return fmt.Errorf("部署桥接插件失败：%w", err)
	}
	cleanupStaging = false
	if hadExisting {
		_ = os.Remove(backupFile)
	}
	cleanupStaleBridgeBackups(pluginsDir, backupFile)
	return nil
}

func isMacPluginZipArchive(raw []byte) bool {
	if len(raw) < 4 || raw[0] != 'P' || raw[1] != 'K' || raw[2] != 0x03 || raw[3] != 0x04 {
		return false
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return false
	}
	for _, f := range zr.File {
		norm := strings.ToLower(strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "./"))
		if norm == "contents/info.plist" || strings.HasSuffix(norm, ".plugin/contents/info.plist") {
			return true
		}
	}
	return false
}

func installMacBridgeFromZip(pluginsDir string, zipBytes []byte, useEnglishPiPL bool) error {
	return stageAndSwapMacBridgeBundle(pluginsDir, useEnglishPiPL, func(stagingDir string) error {
		return extractMacPluginZip(zipBytes, stagingDir)
	})
}

func installMacBridgeFromDir(pluginsDir, srcBundleDir string, useEnglishPiPL bool) error {
	return stageAndSwapMacBridgeBundle(pluginsDir, useEnglishPiPL, func(stagingDir string) error {
		if err := copyDirContents(srcBundleDir, stagingDir); err != nil {
			return fmt.Errorf("复制桥接插件包失败：%w", err)
		}
		return ensureMacBundleExecPermissions(stagingDir)
	})
}

func stageAndSwapMacBridgeBundle(pluginsDir string, useEnglishPiPL bool, populate func(stagingDir string) error) error {
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return fmt.Errorf("无法创建 Plug-ins 目录：%w", err)
	}
	stagingDir := filepath.Join(pluginsDir, fmt.Sprintf(".%s.staging-%d", psdetect.MacBridgeBundleName, time.Now().UnixNano()))
	if err := os.MkdirAll(stagingDir, 0o755); err != nil {
		return fmt.Errorf("无法创建临时桥接目录：%w", err)
	}
	cleanupStaging := true
	defer func() {
		if cleanupStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	if err := populate(stagingDir); err != nil {
		return err
	}
	if err := validateStagedMacBridgeBundle(stagingDir); err != nil {
		return err
	}
	forceResign := false
	if useEnglishPiPL {
		enPiPL := filepath.Join(stagingDir, "Contents", "Resources", "HenjiBridge.en-pipl")
		mainRsrc := filepath.Join(stagingDir, "Contents", "Resources", "HenjiBridge.rsrc")
		if rawEn, rerr := os.ReadFile(enPiPL); rerr == nil && len(rawEn) > 0 {
			if werr := os.WriteFile(mainRsrc, rawEn, 0o644); werr == nil {
				_ = os.Remove(enPiPL)
				forceResign = true
			}
		}
	}
	ensureDarwinAdHocSigned(stagingDir, true, forceResign)

	targetDir := filepath.Join(pluginsDir, psdetect.MacBridgeBundleName)
	backupDir := filepath.Join(pluginsDir, fmt.Sprintf(".%s.old-%d", psdetect.MacBridgeBundleName, time.Now().UnixNano()))
	hadExisting := false
	if _, err := os.Stat(targetDir); err == nil {
		if err := os.Rename(targetDir, backupDir); err != nil {
			return fmt.Errorf("无法替换桥接插件（请先关闭 Photoshop 后再重试）：%w", err)
		}
		hadExisting = true
	}
	if err := os.Rename(stagingDir, targetDir); err != nil {
		if hadExisting {
			_ = os.Rename(backupDir, targetDir)
		}
		return fmt.Errorf("部署 macOS 桥接插件失败：%w", err)
	}
	cleanupStaging = false
	if hadExisting {
		_ = os.RemoveAll(backupDir)
	}
	cleanupStaleBridgeBackups(pluginsDir, backupDir)
	return nil
}

func extractMacPluginZip(zipBytes []byte, destDir string) error {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return fmt.Errorf("解析 macOS 桥接插件包失败：%w", err)
	}
	if len(zr.File) > maxPluginZipEntries {
		return fmt.Errorf("桥接插件包条目数超出上限 (%d)", maxPluginZipEntries)
	}

	stripPrefix := ""
	for _, f := range zr.File {
		norm := strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "./")
		low := strings.ToLower(norm)
		if low == "contents/info.plist" {
			stripPrefix = ""
			break
		}
		if strings.HasSuffix(low, "/contents/info.plist") {
			cand := norm[:len(norm)-len("contents/info.plist")]
			if stripPrefix == "" || len(cand) < len(stripPrefix) {
				stripPrefix = cand
			}
		}
	}

	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	var totalExtracted int64
	for _, f := range zr.File {
		if f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("检测到不允许的符号链接 ZIP 条目：%s", f.Name)
		}
		norm := strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "./")
		if strings.HasPrefix(norm, "/") || strings.Contains(norm, ":") {
			return fmt.Errorf("检测到越界 ZIP 路径：%s", f.Name)
		}
		if stripPrefix != "" {
			if !strings.HasPrefix(norm, stripPrefix) {
				continue
			}
			norm = strings.TrimPrefix(norm, stripPrefix)
		}
		if norm == "" {
			continue
		}
		nativeRel := filepath.FromSlash(norm)
		if filepath.IsAbs(nativeRel) || filepath.VolumeName(nativeRel) != "" {
			return fmt.Errorf("检测到越界 ZIP 路径：%s", f.Name)
		}
		target := filepath.Join(absDest, nativeRel)
		if !isSubpath(absDest, target) {
			return fmt.Errorf("检测到越界 ZIP 路径：%s", f.Name)
		}
		if strings.HasSuffix(norm, "/") || f.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		mode := os.FileMode(0o644)
		if f.Mode().Perm()&0o111 != 0 || strings.HasPrefix(strings.ToLower(norm), "contents/macos/") {
			mode = 0o755
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			_ = rc.Close()
			return err
		}
		n, copyErr := io.Copy(out, io.LimitReader(rc, maxPluginSingleFile+1))
		closeErr := out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		if n > maxPluginSingleFile {
			return fmt.Errorf("桥接插件单文件超出 32 MB 上限：%s", f.Name)
		}
		totalExtracted += n
		if totalExtracted > maxPluginTotalExtract {
			return errors.New("桥接插件总解压体积超出 128 MB 上限")
		}
	}
	return ensureMacBundleExecPermissions(absDest)
}

func ensureMacBundleExecPermissions(bundleDir string) error {
	macosDir := filepath.Join(bundleDir, "Contents", "MacOS")
	entries, err := os.ReadDir(macosDir)
	if err != nil {
		return fmt.Errorf("桥接插件缺少 Contents/MacOS 目录：%w", err)
	}
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		_ = os.Chmod(filepath.Join(macosDir, ent.Name()), 0o755)
	}
	return nil
}

func validateStagedMacBridgeBundle(bundleDir string) error {
	plistPath := filepath.Join(bundleDir, "Contents", "Info.plist")
	if st, err := os.Stat(plistPath); err != nil || st.IsDir() || st.Size() == 0 {
		return errors.New("macOS 桥接插件缺少有效的 Contents/Info.plist")
	}
	macosDir := filepath.Join(bundleDir, "Contents", "MacOS")
	entries, err := os.ReadDir(macosDir)
	if err != nil {
		return errors.New("macOS 桥接插件缺少 Contents/MacOS 可执行目录")
	}
	hasExec := false
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		if st, serr := ent.Info(); serr == nil && st.Size() > 0 {
			hasExec = true
			break
		}
	}
	if !hasExec {
		return errors.New("macOS 桥接插件缺少主可执行文件")
	}
	return nil
}

func hasMachOMagicFile(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var hdr [4]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		return false
	}
	magic := binary.BigEndian.Uint32(hdr[:])
	switch magic {
	case 0xFEEDFACF, 0xCFFAEDFE, 0xFEEDFACE, 0xCEFAEDFE, 0xCAFEBABE, 0xBEBAFECA:
		return true
	default:
		return false
	}
}

// ensureDarwinAdHocSignedIfNeeded clears quarantine attributes and ensures real Mach-O binaries
// or bundles carry at least an ad-hoc code signature so Apple Silicon arm64 never SIGKILLs them.
func ensureDarwinAdHocSignedIfNeeded(target string, isBundle bool) {
	ensureDarwinAdHocSigned(target, isBundle, false)
}

func ensureDarwinAdHocSigned(target string, isBundle bool, force bool) {
	if runtime.GOOS != "darwin" {
		return
	}
	if isBundle {
		macosDir := filepath.Join(target, "Contents", "MacOS")
		entries, err := os.ReadDir(macosDir)
		if err != nil {
			return
		}
		hasMachO := false
		for _, ent := range entries {
			if !ent.IsDir() && hasMachOMagicFile(filepath.Join(macosDir, ent.Name())) {
				hasMachO = true
				break
			}
		}
		if !hasMachO {
			return
		}
		_ = exec.Command("/usr/bin/xattr", "-dr", "com.apple.quarantine", target).Run()
		if force || exec.Command("/usr/bin/codesign", "--verify", "--deep", "--strict", target).Run() != nil {
			_ = exec.Command("/usr/bin/codesign", "--force", "--deep", "--sign", "-", target).Run()
		}
		return
	}
	if !hasMachOMagicFile(target) {
		return
	}
	_ = exec.Command("/usr/bin/xattr", "-d", "com.apple.quarantine", target).Run()
	if force || exec.Command("/usr/bin/codesign", "--verify", "--strict", target).Run() != nil {
		_ = exec.Command("/usr/bin/codesign", "--force", "--sign", "-", target).Run()
	}
}

func cleanupStaleBridgeBackups(pluginsDir, exclude string) {
	entries, err := os.ReadDir(pluginsDir)
	if err != nil {
		return
	}
	winOldPrefix := "." + psdetect.BridgeFileName + ".old-"
	winStagePrefix := "." + psdetect.BridgeFileName + ".staging-"
	macOldPrefix := "." + psdetect.MacBridgeBundleName + ".old-"
	macStagePrefix := "." + psdetect.MacBridgeBundleName + ".staging-"
	for _, ent := range entries {
		name := ent.Name()
		full := filepath.Join(pluginsDir, name)
		if exclude != "" && strings.EqualFold(full, exclude) {
			continue
		}
		if ent.IsDir() {
			if strings.HasPrefix(name, macOldPrefix) || strings.HasPrefix(name, macStagePrefix) {
				_ = os.RemoveAll(full)
			}
			continue
		}
		if strings.HasPrefix(name, winOldPrefix) || strings.HasPrefix(name, winStagePrefix) {
			_ = os.Remove(full)
		}
	}
}

// UninstallBridge removes `HenjiBridge.8li` (or macOS `HenjiBridge.plugin`) from pluginsDir.
func UninstallBridge(pluginsDir string) error {
	if strings.TrimSpace(pluginsDir) == "" {
		return nil
	}
	winFile := filepath.Join(pluginsDir, psdetect.BridgeFileName)
	if _, err := os.Stat(winFile); err == nil {
		if err := os.Remove(winFile); err != nil {
			return fmt.Errorf("无法卸载桥接插件（请先关闭 Photoshop 后再重试）：%w", err)
		}
	}
	macDir := filepath.Join(pluginsDir, psdetect.MacBridgeBundleName)
	if _, err := os.Stat(macDir); err == nil {
		if err := os.RemoveAll(macDir); err != nil {
			return fmt.Errorf("无法卸载 macOS 桥接插件：%w", err)
		}
	}
	cleanupStaleBridgeBackups(pluginsDir, "")
	return nil
}

// DeployCompanionApp installs or upgrades the standalone floating companion executable
// into the per-user directory and registers `companion-path.txt` for Photoshop's menu command.
func DeployCompanionApp(payload PayloadSource) (string, error) {
	dstExe, err := CompanionInstallPath()
	if err != nil {
		return "", err
	}
	return DeployCompanionAppTo(dstExe, payload)
}

// DeployCompanionAppTo installs or upgrades the companion binary to dstExe (testable override).
func DeployCompanionAppTo(dstExe string, payload PayloadSource) (string, error) {
	if strings.TrimSpace(dstExe) == "" {
		return "", errors.New("悬浮窗目标路径为空")
	}
	var srcPath string
	var cleanupTmp string
	switch {
	case strings.TrimSpace(payload.CompanionExePath) != "":
		srcPath = payload.CompanionExePath
	case len(payload.CompanionBytes) > 0:
		tmp, err := os.CreateTemp("", "henji-companion-*.tmp")
		if err != nil {
			return "", fmt.Errorf("准备悬浮窗程序失败：%w", err)
		}
		cleanupTmp = tmp.Name()
		if _, werr := tmp.Write(payload.CompanionBytes); werr != nil {
			_ = tmp.Close()
			_ = os.Remove(cleanupTmp)
			return "", fmt.Errorf("写入临时悬浮窗程序失败：%w", werr)
		}
		if cerr := tmp.Close(); cerr != nil {
			_ = os.Remove(cleanupTmp)
			return "", cerr
		}
		srcPath = cleanupTmp
	default:
		return "", errors.New("未找到可部署的悬浮窗程序")
	}
	if cleanupTmp != "" {
		defer os.Remove(cleanupTmp)
	}

	// Ask any running companion instance to close gracefully so binary replacement succeeds.
	if payload.RequestCloseCompanion != nil {
		_ = payload.RequestCloseCompanion(4 * time.Second)
	}

	if err := appinstall.TransactionalReplaceFile(srcPath, dstExe); err != nil {
		return "", fmt.Errorf("安装悬浮窗程序失败：%w", err)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(dstExe, 0o755)
	}
	ensureDarwinAdHocSignedIfNeeded(dstExe, false)

	if ver := strings.TrimSpace(payload.CompanionVersion); ver != "" {
		_ = os.WriteFile(filepath.Join(filepath.Dir(dstExe), "version.txt"), []byte(ver+"\n"), 0o644)
	}

	// Register companion-path.txt atomically so Photoshop menu can launch companion immediately.
	if regFile := payload.CompanionRegistryPath; regFile != "" {
		_ = writeCompanionPathAtomic(regFile, dstExe)
	} else if regPath, rerr := CompanionPathRegistryFile(); rerr == nil {
		_ = writeCompanionPathAtomic(regPath, dstExe)
	}
	return dstExe, nil
}

// RemoveCompanionApp deletes the installed companion binary, version marker, and menu registry file,
// preserving user preferences and API keys.
func RemoveCompanionApp(requestClose func(time.Duration) bool) error {
	exePath, err := CompanionInstallPath()
	if err != nil {
		return nil
	}
	regPath, _ := CompanionPathRegistryFile()
	return RemoveCompanionAppAt(exePath, regPath, requestClose)
}

// RemoveCompanionAppAt removes the companion executable & path registry at explicit paths (testable).
func RemoveCompanionAppAt(exePath, regPath string, requestClose func(time.Duration) bool) error {
	if requestClose != nil {
		_ = requestClose(4 * time.Second)
	}
	if strings.TrimSpace(exePath) != "" {
		if err := appinstall.RemoveFileWithRetry(exePath, 3*time.Second); err != nil {
			return fmt.Errorf("无法删除悬浮窗程序（请先关闭痕迹 AI 悬浮窗后再重试）：%w", err)
		}
		dir := filepath.Dir(exePath)
		_ = os.Remove(filepath.Join(dir, "version.txt"))
		_ = os.Remove(exePath + ".old")
		_ = os.Remove(exePath + ".new")
		_ = os.Remove(dir) // only succeeds if empty
	}
	if strings.TrimSpace(regPath) != "" {
		_ = os.Remove(regPath)
	}
	return nil
}

func writeCompanionPathAtomic(target, exePath string) error {
	root := filepath.Dir(target)
	if err := os.MkdirAll(root, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(root, ".companion-path-*")
	if err != nil {
		return os.WriteFile(target, []byte(exePath), 0o644)
	}
	tmpPath := tmp.Name()
	_, werr := tmp.WriteString(exePath)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		_ = os.Remove(tmpPath)
		return werr
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return os.WriteFile(target, []byte(exePath), 0o644)
	}
	return nil
}
