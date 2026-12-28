//go:build windows

package comfydetect

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	shell32LaunchDLL = windows.NewLazySystemDLL("shell32.dll")
	procShellExecW   = shell32LaunchDLL.NewProc("ShellExecuteW")
)

// Launch starts ComfyUI using the detected or user-chosen launcher in an independent
// process/console window so closing the installer never terminates ComfyUI.
// Never invokes `cmd.exe /c start` so paths containing `&`, `|`, `^`, or `%VAR%`
// cannot inject shell commands.
func Launch(launcher LauncherCandidate) error {
	target := filepath.Clean(strings.TrimSpace(launcher.Path))
	if target == "" || target == "." {
		return errors.New("未指定 ComfyUI 启动入口")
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
	case "script":
		// Launch .bat/.cmd via ShellExecuteW directly (identical to Explorer double-click,
		// without passing unescaped paths through `cmd.exe /c start`).
		return shellOpen(target, "", workDir)

	case "ps1":
		shellExe := "powershell.exe"
		if p, err := exec.LookPath("pwsh.exe"); err == nil && p != "" {
			shellExe = p
		}
		cmd := exec.Command(shellExe, "-NoExit", "-ExecutionPolicy", "Bypass", "-File", target)
		cmd.Dir = workDir
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_CONSOLE}
		return cmd.Start()

	case "python":
		args := []string{"main.py"}
		if strings.Contains(strings.ToLower(target), "python_embeded") {
			args = append(args, "--windows-standalone-build")
		}
		cmd := exec.Command(target, args...)
		cmd.Dir = workDir
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_CONSOLE}
		return cmd.Start()

	default:
		// .exe / .lnk: ShellExecuteW matches double-clicking in Windows Explorer.
		return shellOpen(target, "", workDir)
	}
}

// OpenFolder opens dir in Windows Explorer after validating it is a real directory.
func OpenFolder(dir string) error {
	clean := filepath.Clean(strings.TrimSpace(dir))
	if clean == "" || clean == "." {
		return errors.New("目录为空")
	}
	st, err := os.Stat(clean)
	if err != nil || !st.IsDir() {
		return fmt.Errorf("目标目录不存在：%s", clean)
	}
	return shellOpen(clean, "", "")
}

func resolveShortcut(lnkPath string) (string, error) {
	abs, err := filepath.Abs(lnkPath)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	const script = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $s = New-Object -ComObject WScript.Shell; $s.CreateShortcut($env:HENJI_LNK_PATH).TargetPath"
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
	cmd.Env = append(os.Environ(), "HENJI_LNK_PATH="+abs)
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
