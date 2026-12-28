//go:build windows

package main

import (
	"golang.org/x/sys/windows"
)

var (
	user32ProcAllowSetForeground = windows.NewLazySystemDLL("user32.dll").NewProc("AllowSetForegroundWindow")
	wakeEventHandle              windows.Handle
	closeEventHandle             windows.Handle
)

const asfwAny = ^uintptr(0)

// claimInstance ensures only one companion process runs per user session.
// If another instance is already running, it signals that instance to surface its window
// and returns false so the second process exits cleanly instead of fighting for the bridge socket.
func claimInstance() bool {
	mutexName, _ := windows.UTF16PtrFromString(`Local\HenjiAIPhotoshopCompanion`)
	_, err := windows.CreateMutex(nil, false, mutexName) // held until process exits
	if err == windows.ERROR_ALREADY_EXISTS {
		signalExistingInstance()
		return false
	}
	evName, _ := windows.UTF16PtrFromString(`Local\HenjiAIPhotoshopCompanionWake`)
	if h, evErr := windows.CreateEvent(nil, 0, 0, evName); evErr == nil {
		wakeEventHandle = h
	}
	closeName, _ := windows.UTF16PtrFromString(`Local\HenjiAIPhotoshopCompanionClose`)
	if h, evErr := windows.CreateEvent(nil, 0, 0, closeName); evErr == nil {
		closeEventHandle = h
	}
	return true
}

func signalExistingInstance() {
	user32ProcAllowSetForeground.Call(asfwAny)
	evName, _ := windows.UTF16PtrFromString(`Local\HenjiAIPhotoshopCompanionWake`)
	h, err := windows.OpenEvent(windows.EVENT_MODIFY_STATE, false, evName)
	if err != nil {
		return
	}
	_ = windows.SetEvent(h)
	_ = windows.CloseHandle(h)
}

// watchInstanceWake runs onWake whenever a second launch requests the existing window to surface.
func watchInstanceWake(onWake func()) {
	if wakeEventHandle == 0 || onWake == nil {
		return
	}
	go func() {
		for {
			res, err := windows.WaitForSingleObject(wakeEventHandle, windows.INFINITE)
			if err != nil || res != windows.WAIT_OBJECT_0 {
				return
			}
			onWake()
		}
	}()
}

// watchInstanceClose runs onClose when the installer requests a graceful shutdown
// before upgrading or removing henji-companion.exe (works even when hidden or collapsed).
func watchInstanceClose(onClose func()) {
	if closeEventHandle == 0 || onClose == nil {
		return
	}
	go func() {
		res, err := windows.WaitForSingleObject(closeEventHandle, windows.INFINITE)
		if err != nil || res != windows.WAIT_OBJECT_0 {
			return
		}
		onClose()
	}()
}
