//go:build windows

package comfydetect

import (
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	shell32LaunchDLL = windows.NewLazySystemDLL("shell32.dll")
	procShellExecW   = shell32LaunchDLL.NewProc("ShellExecuteW")
)

// Launch starts ComfyUI using the detected or user-chosen launcher in an independent
// process/console window so closing the installer never terminates ComfyUI.
func Launch(launcher LauncherCandidate) error {
	target := strings.TrimSpace(launcher.Path)
	if target == "" {
		return errors.New("未指定 ComfyUI 启动入口")
	}
	workDir := strings.TrimSpace(launcher.WorkDir)
	if workDir == "" {
		workDir = filepath.Dir(target)
	}

	switch launcher.Kind {
	case "script":
		// Open user's .bat/.cmd in a fresh normal console window rooted at workDir.
		cmd := exec.Command("cmd.exe", "/c", "start", "", "/D", workDir, target)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		return cmd.Start()

	case "ps1":
		shellExe := "powershell.exe"
		if p, err := exec.LookPath("pwsh.exe"); err == nil && p != "" {
			shellExe = p
		}
		cmd := exec.Command("cmd.exe", "/c", "start", "", "/D", workDir, shellExe, "-NoExit", "-ExecutionPolicy", "Bypass", "-File", target)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		return cmd.Start()

	case "python":
		args := []string{"/c", "start", "", "/D", workDir, target, "main.py"}
		if strings.Contains(strings.ToLower(target), "python_embeded") {
			args = append(args, "--windows-standalone-build")
		}
		cmd := exec.Command("cmd.exe", args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		return cmd.Start()

	default:
		// .exe / .lnk: ShellExecuteW matches double-clicking in Windows Explorer.
		return shellOpen(target, "", workDir)
	}
}

// OpenFolder opens dir in Windows Explorer.
func OpenFolder(dir string) error {
	clean := filepath.Clean(strings.TrimSpace(dir))
	if clean == "" {
		return errors.New("目录为空")
	}
	return shellOpen("explorer.exe", clean, clean)
}

func resolveShortcut(lnkPath string) (string, error) {
	abs, err := filepath.Abs(lnkPath)
	if err != nil {
		return "", err
	}
	escaped := strings.ReplaceAll(abs, "'", "''")
	script := "$s = New-Object -ComObject WScript.Shell; $s.CreateShortcut('" + escaped + "').TargetPath"
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	target := strings.TrimSpace(string(out))
	if target == "" {
		return "", errors.New("快捷方式目标为空")
	}
	return target, nil
}

func shellOpen(file, params, dir string) error {
	verbPtr, _ := windows.UTF16PtrFromString("open")
	filePtr, err := windows.UTF16PtrFromString(file)
	if err != nil {
		return err
	}
	var paramsPtr *uint16
	if params != "" {
		paramsPtr, _ = windows.UTF16PtrFromString(params)
	}
	var dirPtr *uint16
	if dir != "" {
		dirPtr, _ = windows.UTF16PtrFromString(dir)
	}
	r1, _, callErr := procShellExecW.Call(
		0,
		uintptr(unsafe.Pointer(verbPtr)),
		uintptr(unsafe.Pointer(filePtr)),
		uintptr(unsafe.Pointer(paramsPtr)),
		uintptr(unsafe.Pointer(dirPtr)),
		uintptr(windows.SW_SHOWNORMAL),
	)
	if r1 <= 32 {
		return fmt.Errorf("打开失败 (%d)：%v", r1, callErr)
	}
	return nil
}
