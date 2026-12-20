//go:build windows

package updater

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/windows"
)

func configureHiddenOTACmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
	}
}

func launchInstallerPlatform(exePath string) error {
	cmd := exec.Command(exePath, "--after-update")
	cmd.Dir = filepath.Dir(exePath)
	return cmd.Start()
}

func launchOTAUpdatePlatform(exePath, targetExe, fromVersion string) error {
	args := buildOTAUpdateArgs(targetExe, os.Getpid(), fromVersion)
	cmd := exec.Command(exePath, args...)
	cmd.Dir = filepath.Dir(exePath)
	configureHiddenOTACmd(cmd)
	return cmd.Start()
}
