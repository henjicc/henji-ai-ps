//go:build darwin

package comfydetect

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Launch starts ComfyUI on macOS in a detached application or Terminal window so
// closing the installer never terminates ComfyUI and no AppleEvents TCC prompt is needed.
func Launch(launcher LauncherCandidate) error {
	target := filepath.Clean(strings.TrimSpace(launcher.Path))
	if target == "" || target == "." {
		return errors.New("未指定 ComfyUI 启动入口")
	}

	// If target is a `.app` bundle or an executable inside a `.app` bundle, open via LaunchServices.
	if appBundle := findEnclosingAppBundle(target); appBundle != "" {
		return exec.Command("/usr/bin/open", "-a", appBundle).Start()
	}

	st, err := os.Stat(target)
	if err != nil || st.IsDir() {
		return fmt.Errorf("ComfyUI 启动文件不存在：%s", target)
	}

	workDir := filepath.Clean(strings.TrimSpace(launcher.WorkDir))
	if workDir == "" || workDir == "." {
		workDir = filepath.Dir(target)
	}

	switch launcher.Kind {
	case "python":
		return launchInMacTerminal(workDir, posixQuote(target)+" main.py")

	case "sh", "script":
		ext := strings.ToLower(filepath.Ext(target))
		if ext == ".command" {
			return launchInMacTerminal(workDir, "/bin/sh "+posixQuote(target))
		}
		return launchInMacTerminal(workDir, "/bin/sh "+posixQuote(target))

	default:
		// Executable binary or arbitrary macOS launcher file.
		return exec.Command("/usr/bin/open", target).Start()
	}
}

// OpenFolder opens dir in macOS Finder after validating it is a real directory.
func OpenFolder(dir string) error {
	clean := filepath.Clean(strings.TrimSpace(dir))
	if clean == "" || clean == "." {
		return errors.New("目录为空")
	}
	st, err := os.Stat(clean)
	if err != nil || !st.IsDir() {
		return fmt.Errorf("目标目录不存在：%s", clean)
	}
	return exec.Command("/usr/bin/open", clean).Start()
}

func resolveShortcut(_ string) (string, error) {
	return "", errors.New("macOS 不支持 .lnk 快捷方式")
}

// launchInMacTerminal creates a self-cleaning temporary `.command` script and opens
// it with Terminal.app via `/usr/bin/open -a Terminal`, avoiding AppleScript TCC prompts.
func launchInMacTerminal(workDir, execCmd string) error {
	f, err := os.CreateTemp("", "henji-comfy-launch-*.command")
	if err != nil {
		return fmt.Errorf("创建临时启动脚本失败：%w", err)
	}
	scriptPath := f.Name()
	body := fmt.Sprintf("#!/bin/sh\nrm -f -- %s\ncd %s || exit 1\nexec %s\n",
		posixQuote(scriptPath),
		posixQuote(workDir),
		execCmd,
	)
	if _, err := f.WriteString(body); err != nil {
		_ = f.Close()
		_ = os.Remove(scriptPath)
		return fmt.Errorf("写入临时启动脚本失败：%w", err)
	}
	if err := f.Chmod(0o700); err != nil {
		_ = f.Close()
		_ = os.Remove(scriptPath)
		return fmt.Errorf("设置启动脚本权限失败：%w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(scriptPath)
		return err
	}
	if err := exec.Command("/usr/bin/open", "-a", "Terminal", scriptPath).Start(); err != nil {
		_ = os.Remove(scriptPath)
		return fmt.Errorf("打开终端启动 ComfyUI 失败：%w", err)
	}
	return nil
}

func posixQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
