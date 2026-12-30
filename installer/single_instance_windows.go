//go:build windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
)

const (
	appSingleInstanceMutexName       = "Local\\HenjiAIPhotoshopInstallerMutex"
	setupSingleInstanceMutexName     = "Local\\HenjiAIPhotoshopSetupMutex"
	companionSingleInstanceMutexName = "Local\\HenjiAIPhotoshopCompanion"
	companionCloseEventName          = "Local\\HenjiAIPhotoshopCompanionClose"
	openExtEventName                 = "Local\\HenjiAIPhotoshopOpenExtEvent"
	companionWindowTitle             = "痕迹 AI"
)

var (
	user32SI                = syscall.NewLazyDLL("user32.dll")
	procFindWindowW         = user32SI.NewProc("FindWindowW")
	procShowWindow          = user32SI.NewProc("ShowWindow")
	procSetForegroundWindow = user32SI.NewProc("SetForegroundWindow")
	procIsIconic            = user32SI.NewProc("IsIconic")
	procPostMessageW        = user32SI.NewProc("PostMessageW")
)

const (
	swRestore = 9
	wmClose   = 0x0010
)

// acquireSingleInstance claims the main manager single-instance mutex.
func acquireSingleInstance(windowTitle string) (release func(), ok bool) {
	return acquireNamedSingleInstance(appSingleInstanceMutexName, windowTitle)
}

// acquireSingleInstanceWithHandoff retries briefly when launched right after an
// install or OTA update so the exiting old process can release AppMutex cleanly.
func acquireSingleInstanceWithHandoff(windowTitle string, waitHandoff bool) (func(), bool) {
	return acquireNamedSingleInstanceWithHandoff(appSingleInstanceMutexName, windowTitle, waitHandoff)
}

// acquireSetupSingleInstance claims the dedicated Setup/Uninstall wizard mutex so
// the setup or uninstall wizard can run alongside a running main manager window
// and gracefully ask it to close before replacing files.
func acquireSetupSingleInstance(windowTitle string) (func(), bool) {
	return acquireNamedSingleInstance(setupSingleInstanceMutexName, windowTitle)
}

func acquireNamedSingleInstanceWithHandoff(mutexName, windowTitle string, waitHandoff bool) (func(), bool) {
	attempts := 1
	if waitHandoff {
		attempts = 30
	}
	for i := 0; i < attempts; i++ {
		if rel, ok := acquireNamedSingleInstanceNoFocus(mutexName); ok {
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

// RequestRunningAppClose politely asks a running main manager window to close via WM_CLOSE
// and polls until AppMutex becomes acquirable (releasing it immediately once confirmed).
// Returns true if no main app is running or it exited cleanly before timeout; never force-kills.
func RequestRunningAppClose(windowTitle string, timeout time.Duration) bool {
	return requestNamedAppClose(appSingleInstanceMutexName, windowTitle, timeout)
}

// RequestCompanionClose politely asks a running floating companion window to close via its
// named close event (with WM_CLOSE fallback for older builds) and polls until its mutex exits.
func RequestCompanionClose(timeout time.Duration) bool {
	signalNamedEvent(companionCloseEventName)
	return requestNamedAppClose(companionSingleInstanceMutexName, companionWindowTitle, timeout)
}

func signalNamedEvent(name string) {
	evPtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return
	}
	h, err := windows.OpenEvent(windows.EVENT_MODIFY_STATE, false, evPtr)
	if err != nil {
		return
	}
	_ = windows.SetEvent(h)
	_ = windows.CloseHandle(h)
}

func requestNamedAppClose(mutexName, windowTitle string, timeout time.Duration) bool {
	if rel, ok := acquireNamedSingleInstanceNoFocus(mutexName); ok {
		rel()
		return true
	}

	postedClose := false
	deadline := time.Now().Add(timeout)
	for {
		if !postedClose && windowTitle != "" {
			if hwnd := findWindowByTitle(windowTitle); hwnd != 0 {
				_, _, _ = procPostMessageW.Call(hwnd, wmClose, 0, 0)
				postedClose = true
			}
		}
		if rel, ok := acquireNamedSingleInstanceNoFocus(mutexName); ok {
			rel()
			return true
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if rel, ok := acquireNamedSingleInstanceNoFocus(mutexName); ok {
		rel()
		return true
	}
	return false
}

func findWindowByTitle(windowTitle string) uintptr {
	if windowTitle == "" {
		return 0
	}
	titlePtr, err := syscall.UTF16PtrFromString(windowTitle)
	if err != nil {
		return 0
	}
	hwnd, _, _ := procFindWindowW.Call(0, uintptr(unsafe.Pointer(titlePtr)))
	return hwnd
}

func focusExistingWindow(windowTitle string) {
	hwnd := findWindowByTitle(windowTitle)
	if hwnd == 0 {
		return
	}
	iconic, _, _ := procIsIconic.Call(hwnd)
	if iconic != 0 {
		_, _, _ = procShowWindow.Call(hwnd, swRestore)
	}
	_, _, _ = procSetForegroundWindow.Call(hwnd)
}

func pendingExternalHJPSPath() string {
	dir := appinstall.UserPrefsDir()
	if strings.TrimSpace(dir) == "" {
		dir = os.TempDir()
	}
	return filepath.Join(dir, "pending-open-ext.txt")
}

// handoffExternalHJPS delivers a double-clicked .hjps path to an already-running
// Manager instance via an atomic handoff file + Win32 named event, then focuses it.
func handoffExternalHJPS(hjpsPath, windowTitle string) {
	abs := strings.TrimSpace(hjpsPath)
	if abs == "" {
		return
	}
	if resolved, err := filepath.Abs(abs); err == nil {
		abs = resolved
	}
	target := pendingExternalHJPSPath()
	_ = os.MkdirAll(filepath.Dir(target), 0o755)
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, []byte(abs), 0o600); err == nil {
		_ = os.Rename(tmp, target)
	}
	signalNamedEvent(openExtEventName)
	focusExistingWindow(windowTitle)
}

// startExternalHJPSListener listens with zero idle CPU for double-click .hjps handoffs
// from secondary invocations and invokes onOpen with the file path.
func startExternalHJPSListener(onOpen func(path string)) func() {
	if onOpen == nil {
		return func() {}
	}
	evPtr, err := windows.UTF16PtrFromString(openExtEventName)
	if err != nil {
		return func() {}
	}
	openEv, err := windows.CreateEvent(nil, 0, 0, evPtr)
	if err != nil {
		return func() {}
	}
	stopEv, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.CloseHandle(openEv)
		return func() {}
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		handles := []windows.Handle{openEv, stopEv}
		for {
			waitRes, waitErr := windows.WaitForMultipleObjects(handles, false, windows.INFINITE)
			if waitErr != nil || waitRes != windows.WAIT_OBJECT_0 {
				return
			}
			target := pendingExternalHJPSPath()
			raw, readErr := os.ReadFile(target)
			if readErr != nil {
				continue
			}
			_ = os.Remove(target)
			if p := strings.TrimSpace(string(raw)); p != "" {
				onOpen(p)
			}
		}
	}()

	var once sync.Once
	return func() {
		once.Do(func() {
			_ = windows.SetEvent(stopEv)
			wg.Wait()
			_ = windows.CloseHandle(openEv)
			_ = windows.CloseHandle(stopEv)
		})
	}
}
