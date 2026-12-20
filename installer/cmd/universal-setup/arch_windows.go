//go:build windows

package main

import (
	"fmt"
	"syscall"
	"unsafe"
)

var (
	kernel32DLL           = syscall.NewLazyDLL("kernel32.dll")
	procGetCurrentProcess = kernel32DLL.NewProc("GetCurrentProcess")
	procIsWow64Process2   = kernel32DLL.NewProc("IsWow64Process2")
	procGetNativeSysInfo  = kernel32DLL.NewProc("GetNativeSystemInfo")

	user32DLL       = syscall.NewLazyDLL("user32.dll")
	procMessageBoxW = user32DLL.NewProc("MessageBoxW")
)

const (
	mbOK        = 0x00000000
	mbIconError = 0x00000010
)

type winSystemInfo struct {
	wProcessorArchitecture      uint16
	wReserved                   uint16
	dwPageSize                  uint32
	lpMinimumApplicationAddress uintptr
	lpMaximumApplicationAddress uintptr
	dwActiveProcessorMask       uintptr
	dwNumberOfProcessors        uint32
	dwProcessorType             uint32
	dwAllocationGranularity     uint32
	wProcessorLevel             uint16
	wProcessorRevision          uint16
}

// detectNativeArch queries the real host OS hardware architecture so an x64
// universal stub running under Prism on ARM64 Windows still extracts and installs
// the 100% native ARM64 binary.
func detectNativeArch() (string, error) {
	if procIsWow64Process2.Find() == nil {
		hProcess, _, _ := procGetCurrentProcess.Call()
		var processMachine uint16
		var nativeMachine uint16
		r1, _, _ := procIsWow64Process2.Call(
			hProcess,
			uintptr(unsafe.Pointer(&processMachine)),
			uintptr(unsafe.Pointer(&nativeMachine)),
		)
		if r1 != 0 && nativeMachine != 0 {
			return selectNativeArch(nativeMachine)
		}
	}

	if procGetNativeSysInfo.Find() == nil {
		var si winSystemInfo
		_, _, _ = procGetNativeSysInfo.Call(uintptr(unsafe.Pointer(&si)))
		return selectNativeArch(processorArchToMachine(si.wProcessorArchitecture))
	}

	return "", fmt.Errorf("无法检测当前 Windows 系统硬件架构")
}

func showErrorDialog(title, message string) {
	titlePtr, err := syscall.UTF16PtrFromString(title)
	if err != nil {
		return
	}
	msgPtr, err := syscall.UTF16PtrFromString(message)
	if err != nil {
		return
	}
	_, _, _ = procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(msgPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		mbOK|mbIconError,
	)
}
