//go:build windows

package main

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	kernel32Alert                  = windows.NewLazySystemDLL("kernel32.dll")
	procGetUserDefaultUILanguage   = kernel32Alert.NewProc("GetUserDefaultUILanguage")
	user32Alert                    = windows.NewLazySystemDLL("user32.dll")
	procMessageBoxW                = user32Alert.NewProc("MessageBoxW")
)

const (
	langChinesePrimary = 0x04
	mbOK               = 0x00000000
	mbIconError        = 0x00000010
	mbSetForeground    = 0x00010000
	mbTopmost          = 0x00040000
)

func isChineseLocale() bool {
	langID, _, _ := procGetUserDefaultUILanguage.Call()
	return (langID & 0x3FF) == langChinesePrimary
}

func showNativeErrorAlert(title, message string) {
	titlePtr, err1 := windows.UTF16PtrFromString(title)
	msgPtr, err2 := windows.UTF16PtrFromString(message)
	if err1 != nil || err2 != nil {
		return
	}
	_, _, _ = procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(msgPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		mbOK|mbIconError|mbSetForeground|mbTopmost,
	)
}
