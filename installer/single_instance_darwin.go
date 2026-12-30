//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	appSingleInstanceLockName   = "app.lock"
	setupSingleInstanceLockName = "setup.lock"
)

// acquireSingleInstance claims the main manager single-instance lock.
func acquireSingleInstance(windowTitle string) (release func(), ok bool) {
	return acquireNamedSingleInstance(appSingleInstanceLockName, windowTitle)
}

// acquireSingleInstanceWithHandoff retries briefly when launched right after an
// install or OTA update so the exiting old process can release app.lock cleanly.
func acquireSingleInstanceWithHandoff(windowTitle string, waitHandoff bool) (func(), bool) {
	return acquireNamedSingleInstanceWithHandoff(appSingleInstanceLockName, windowTitle, waitHandoff)
}

// acquireSetupSingleInstance claims the dedicated Setup/Uninstall wizard lock so
// the setup or uninstall wizard can run alongside a running main manager window
// and gracefully ask it to close before replacing files.
func acquireSetupSingleInstance(windowTitle string) (func(), bool) {
	return acquireNamedSingleInstance(setupSingleInstanceLockName, windowTitle)
}

func singleInstanceLockPath(lockName string) string {
	base, err := os.UserCacheDir()
	if err != nil || strings.TrimSpace(base) == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "HenjiAI-PS-Installer", "locks", lockName)
}

func acquireNamedSingleInstanceWithHandoff(lockName, windowTitle string, waitHandoff bool) (func(), bool) {
	attempts := 1
	if waitHandoff {
		attempts = 30
	}
	for i := 0; i < attempts; i++ {
		if rel, _, ok := acquireNamedSingleInstanceNoFocus(lockName); ok {
			return rel, true
		}
		if i < attempts-1 {
			time.Sleep(100 * time.Millisecond)
		}
	}
	if rel, holderPID, ok := acquireNamedSingleInstanceNoFocus(lockName); ok {
		return rel, true
	} else {
		focusExistingWindow(holderPID, windowTitle)
	}
	return nil, false
}

func acquireNamedSingleInstance(lockName, windowTitle string) (func(), bool) {
	rel, holderPID, ok := acquireNamedSingleInstanceNoFocus(lockName)
	if ok {
		return rel, true
	}
	focusExistingWindow(holderPID, windowTitle)
	return nil, false
}

func acquireNamedSingleInstanceNoFocus(lockName string) (release func(), holderPID int, ok bool) {
	lockPath := singleInstanceLockPath(lockName)
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return func() {}, 0, true
	}
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return func() {}, 0, true
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		pid := readLockFilePID(lockPath)
		_ = f.Close()
		if err == unix.EWOULDBLOCK || err == unix.EAGAIN {
			return nil, pid, false
		}
		return func() {}, 0, true
	}

	_ = f.Truncate(0)
	_, _ = f.Seek(0, 0)
	_, _ = f.WriteString(fmt.Sprintf("%d\n", os.Getpid()))
	_ = f.Sync()

	var once sync.Once
	return func() {
		once.Do(func() {
			_ = unix.Flock(int(f.Fd()), unix.LOCK_UN)
			_ = f.Close()
		})
	}, 0, true
}

func readLockFilePID(lockPath string) int {
	raw, err := os.ReadFile(lockPath)
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}

// RequestRunningAppClose politely asks a running main manager process to exit via SIGTERM
// and polls until app.lock becomes acquirable (releasing it immediately once confirmed).
// Returns true if no main app is running or it exited cleanly before timeout; never SIGKILLs.
func RequestRunningAppClose(windowTitle string, timeout time.Duration) bool {
	return requestNamedAppClose(appSingleInstanceLockName, windowTitle, timeout)
}

func companionLockPath() string {
	base, err := os.UserCacheDir()
	if err != nil || strings.TrimSpace(base) == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "HenjiAI", "companion.lock")
}

// RequestCompanionClose politely asks a running macOS floating companion process to flush and exit
// via SIGTERM, polling until its advisory flock on companion.lock is released.
func RequestCompanionClose(timeout time.Duration) bool {
	return requestLockPathClose(companionLockPath(), timeout)
}

func requestNamedAppClose(lockName, _ string, timeout time.Duration) bool {
	return requestLockPathClose(singleInstanceLockPath(lockName), timeout)
}

func tryAcquireLockFile(lockPath string) (release func(), ok bool) {
	if _, err := os.Stat(lockPath); os.IsNotExist(err) {
		return func() {}, true
	}
	f, err := os.OpenFile(lockPath, os.O_RDWR, 0o600)
	if err != nil {
		if os.IsNotExist(err) {
			return func() {}, true
		}
		return func() {}, true
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = f.Close()
		if err == unix.EWOULDBLOCK || err == unix.EAGAIN {
			return nil, false
		}
		return func() {}, true
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = unix.Flock(int(f.Fd()), unix.LOCK_UN)
			_ = f.Close()
		})
	}, true
}

func requestLockPathClose(lockPath string, timeout time.Duration) bool {
	if rel, ok := tryAcquireLockFile(lockPath); ok {
		rel()
		return true
	}

	sentTerm := false
	deadline := time.Now().Add(timeout)
	for {
		if !sentTerm {
			pid := readLockFilePID(lockPath)
			if pid > 0 && pid != os.Getpid() {
				_ = syscall.Kill(pid, syscall.SIGTERM)
				sentTerm = true
			}
		}
		if rel, ok := tryAcquireLockFile(lockPath); ok {
			rel()
			return true
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(80 * time.Millisecond)
	}
	if rel, ok := tryAcquireLockFile(lockPath); ok {
		rel()
		return true
	}
	return false
}

func focusExistingWindow(pid int, _ string) {
	if pid <= 0 || pid == os.Getpid() {
		return
	}
	// When packaged as a macOS .app bundle, `/usr/bin/open <bundle.app>` activates the
	// already-running instance via LaunchServices with zero Accessibility/Automation TCC prompts.
	exe, err := os.Executable()
	if err != nil {
		return
	}
	cur := filepath.Clean(exe)
	for cur != "" {
		if strings.HasSuffix(strings.ToLower(cur), ".app") {
			if st, statErr := os.Stat(cur); statErr == nil && st.IsDir() {
				_ = exec.Command("/usr/bin/open", cur).Start()
				return
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
}

func handoffExternalHJPS(hjpsPath, _ string) {
	if strings.TrimSpace(hjpsPath) == "" {
		return
	}
	if abs, err := filepath.Abs(strings.TrimSpace(hjpsPath)); err == nil {
		hjpsPath = abs
	}
	if base, err := os.UserConfigDir(); err == nil && strings.TrimSpace(base) != "" {
		target := filepath.Join(base, "HenjiAI-PS-Installer", "pending-open-ext.txt")
		_ = os.MkdirAll(filepath.Dir(target), 0o755)
		_ = os.WriteFile(target, []byte(hjpsPath), 0o600)
	}
}

func startExternalHJPSListener(onOpen func(path string)) func() {
	if onOpen == nil {
		return func() {}
	}
	base, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(base) == "" {
		return func() {}
	}
	target := filepath.Join(base, "HenjiAI-PS-Installer", "pending-open-ext.txt")
	stopCh := make(chan struct{})
	go func() {
		ticker := time.NewTicker(400 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				raw, readErr := os.ReadFile(target)
				if readErr != nil {
					continue
				}
				_ = os.Remove(target)
				if p := strings.TrimSpace(string(raw)); p != "" {
					onOpen(p)
				}
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() { close(stopCh) })
	}
}
