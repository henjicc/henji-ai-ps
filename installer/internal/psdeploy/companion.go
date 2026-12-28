package psdeploy

import (
	"errors"
	"fmt"
	"os"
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

// InstallBridge deploys `HenjiBridge.8li` into `<pluginsDir>/HenjiBridge.8li` with SHA-256 verification
// and atomic staging/rollback. If Photoshop is running and locks the `.8li`, returns an actionable error.
func InstallBridge(pluginsDir string, payload PayloadSource) error {
	if strings.TrimSpace(pluginsDir) == "" {
		return errors.New("目标 Plug-ins 目录为空")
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
		return errors.New("未找到可部署的桥接插件（HenjiBridge.8li）")
	}

	if !payload.SkipBridgeVerify {
		if err := psbridge.VerifyBridgeBytes(runtime.GOOS, runtime.GOARCH, raw); err != nil {
			return fmt.Errorf("桥接插件完整性校验失败：%w", err)
		}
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

func cleanupStaleBridgeBackups(pluginsDir, exclude string) {
	entries, err := os.ReadDir(pluginsDir)
	if err != nil {
		return
	}
	oldPrefix := "." + psdetect.BridgeFileName + ".old-"
	stagePrefix := "." + psdetect.BridgeFileName + ".staging-"
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if !strings.HasPrefix(name, oldPrefix) && !strings.HasPrefix(name, stagePrefix) {
			continue
		}
		full := filepath.Join(pluginsDir, name)
		if exclude != "" && strings.EqualFold(full, exclude) {
			continue
		}
		_ = os.Remove(full)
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
