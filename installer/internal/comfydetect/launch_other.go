//go:build !windows

package comfydetect

import "errors"

func Launch(launcher LauncherCandidate) error {
	return errors.New("当前平台暂不支持自动启动 ComfyUI")
}

func OpenFolder(dir string) error {
	return errors.New("当前平台暂不支持打开目录")
}
