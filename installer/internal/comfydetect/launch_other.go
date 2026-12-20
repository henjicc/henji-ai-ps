//go:build !windows && !darwin

package comfydetect

import "errors"

func Launch(launcher LauncherCandidate) error {
	return errors.New("当前平台暂不支持自动启动 ComfyUI")
}

func OpenFolder(dir string) error {
	return errors.New("当前平台暂不支持打开目录")
}

func resolveShortcut(_ string) (string, error) {
	return "", errors.New("非 Windows 平台不支持 .lnk 快捷方式")
}
