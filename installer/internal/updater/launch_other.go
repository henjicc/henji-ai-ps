//go:build !windows && !darwin

package updater

import (
	"errors"
	"os/exec"
	"path/filepath"
)

func configureHiddenOTACmd(_ *exec.Cmd) {}

func launchInstallerPlatform(exePath string) error {
	cmd := exec.Command(exePath, "--after-update")
	cmd.Dir = filepath.Dir(exePath)
	return cmd.Start()
}

func launchOTAUpdatePlatform(_, _, _ string) error {
	return errors.New("当前平台暂不支持自动原地更新")
}
