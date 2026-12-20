//go:build darwin

package updater

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func configureHiddenOTACmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
}

func launchInstallerPlatform(packagePath string) error {
	if strings.EqualFold(filepath.Ext(packagePath), ".dmg") {
		return exec.Command("/usr/bin/open", packagePath).Start()
	}
	cmd := exec.Command(packagePath, "--after-update")
	cmd.Dir = filepath.Dir(packagePath)
	return cmd.Start()
}

func launchOTAUpdatePlatform(packagePath, targetExe, fromVersion string) error {
	if strings.EqualFold(filepath.Ext(packagePath), ".dmg") {
		selfExe, err := os.Executable()
		if err != nil {
			return fmt.Errorf("无法定位当前程序路径：%w", err)
		}
		args := buildMacOTAUpdateArgs(packagePath, targetExe, os.Getpid(), fromVersion)
		cmd := exec.Command(selfExe, args...)
		cmd.Dir = filepath.Dir(packagePath)
		configureHiddenOTACmd(cmd)
		return cmd.Start()
	}
	return errors.New("macOS OTA 安装包格式不受支持（期望 .dmg）")
}
