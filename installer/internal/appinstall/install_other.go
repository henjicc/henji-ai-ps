//go:build !windows && !darwin

package appinstall

import (
	"errors"
	"os"
)

func defaultInstallDirOS() string {
	return ""
}

func localAppDataDir() string {
	if dir, err := os.UserCacheDir(); err == nil {
		return dir
	}
	return os.TempDir()
}

func DesktopShortcutPath() (string, error) {
	return "", errors.New("仅 Windows 支持快捷方式")
}

func StartMenuShortcutPath() (string, error) {
	return "", errors.New("仅 Windows 支持快捷方式")
}

func ShortcutStatus() (hasDesktop, hasStartMenu bool) {
	return false, false
}

func CreateShortcut(_, _, _, _, _ string, _ int) error {
	return errors.New("仅 Windows 支持快捷方式")
}

func ReadInstallRecord() (*InstallRecord, error) {
	return nil, nil
}

func WriteInstallRecord(_, _ string) error {
	return nil
}

func DeleteInstallRecord() error {
	return nil
}

func InstallOrUpgrade(_ InstallOptions) (*InstallResult, error) {
	return nil, errors.New("仅 Windows 支持此安装流程")
}

func ApplyOTAUpdate(_ string, _ int, _, _ string) error {
	return errors.New("当前平台暂不支持原地 OTA 更新")
}

func ApplyOTAUpdateWithPackage(_, _ string, _ int, _, _ string) error {
	return errors.New("当前平台暂不支持原地 OTA 更新")
}

func UninstallApp(_ UninstallOptions) error {
	return errors.New("仅 Windows 支持卸载流程")
}
