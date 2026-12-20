//go:build !windows

package main

import (
	"errors"
	"fmt"
	"os"
)

func detectNativeArch() (string, error) {
	return "", errors.New("痕迹 AI 通用安装器仅支持在 Windows 10/11（x64 / ARM64）上运行")
}

func showErrorDialog(title, message string) {
	fmt.Fprintf(os.Stderr, "%s: %s\n", title, message)
}
