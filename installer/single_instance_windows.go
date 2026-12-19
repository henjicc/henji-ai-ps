//go:build windows

package main

import (
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const singleInstanceMutexName = "Local\\HenjiAIPhotoshopInstallerMutex"

var (
	user32SI                = syscall.NewLazyDLL("user32.dll")
	procFindWindowW         = user32SI.NewProc("FindWindowW")
	procShowWindow          = user32SI.NewProc("ShowWindow")
	procSetForegroundWindow = user32SI.NewProc("SetForegroundWindow")
	procIsIconic            = user32SI.NewProc("IsIconic")
)

const swRestore = 9

// acquireSingleInstance claims a per-session Windows named mutex so only one
// GUI window of the installer can run at a time (regardless of executable name).
// If another instance is already open, it restores and focuses that window and
// returns (nil, false).
func acquireSingleInstance(windowTitle string) (release func(), ok bool) {
	return acquireNamedSingleInstance(singleInstanceMutexName, windowTitle)
}

// acquireSingleInstanceWithHandoff retries briefly when launched right after a
// self-update so the exiting old process can finish releasing the mutex cleanly.
func acquireSingleInstanceWithHandoff(windowTitle string, waitHandoff bool) (func(), bool) {
	attempts := 1
	if waitHandoff {
		attempts = 30
	}
	for i := 0; i < attempts; i++ {
		if rel, ok := acquireNamedSingleInstanceNoFocus(singleInstanceMutexName); ok {
			return rel, true
		}
		if i < attempts-1 {
			time.Sleep(100 * time.Millisecond)
		}
	}
	focusExistingWindow(windowTitle)
	return nil, false
}

func acquireNamedSingleInstance(mutexName, windowTitle string) (func(), bool) {
	if rel, ok := acquireNamedSingleInstanceNoFocus(mutexName); ok {
		return rel, true
	}
	focusExistingWindow(windowTitle)
	return nil, false
}

func acquireNamedSingleInstanceNoFocus(mutexName string) (func(), bool) {
	namePtr, err := windows.UTF16PtrFromString(mutexName)
	if err != nil {
		return func() {}, true
	}
	handle, err := windows.CreateMutex(nil, false, namePtr)
	if err == windows.ERROR_ALREADY_EXISTS {
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		return nil, false
	}
	if err != nil {
		return func() {}, true
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = windows.CloseHandle(handle)
		})
	}, true
}

func focusExistingWindow(windowTitle string) {
	if windowTitle == "" {
		return
	}
	titlePtr, err := syscall.UTF16PtrFromString(windowTitle)
	if err != nil {
		return
	}
	hwnd, _, _ := procFindWindowW.Call(0, uintptr(unsafe.Pointer(titlePtr)))
	if hwnd == 0 {
		return
	}
	iconic, _, _ := procIsIconic.Call(hwnd)
	if iconic != 0 {
		_, _, _ = procShowWindow.Call(hwnd, swRestore)
	}
	_, _, _ = procSetForegroundWindow.Call(hwnd)
}
