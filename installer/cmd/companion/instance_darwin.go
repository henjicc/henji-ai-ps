//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

var (
	macLockMu   sync.Mutex
	macLockFile *os.File
)

func companionLockPath() string {
	base, err := os.UserCacheDir()
	if err != nil || strings.TrimSpace(base) == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "HenjiAI", "companion.lock")
}

// claimInstance uses an exclusive advisory flock so two companion processes never fight
// over Photoshop's single-client bridge socket on macOS. When another instance already holds
// the lock, it sends SIGUSR1 to wake/expand that instance and returns false.
func claimInstance() bool {
	lockPath := companionLockPath()
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return true
	}
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return true
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = f.Close()
		if pid := readCompanionLockPID(lockPath); pid > 0 && pid != os.Getpid() {
			_ = syscall.Kill(pid, syscall.SIGUSR1)
		}
		return false
	}
	_ = f.Truncate(0)
	_, _ = f.Seek(0, 0)
	_, _ = f.WriteString(fmt.Sprintf("%d\n", os.Getpid()))
	_ = f.Sync()
	macLockMu.Lock()
	macLockFile = f
	macLockMu.Unlock()
	return true
}

func releaseCompanionLock() {
	macLockMu.Lock()
	f := macLockFile
	macLockFile = nil
	macLockMu.Unlock()
	if f != nil {
		_ = unix.Flock(int(f.Fd()), unix.LOCK_UN)
		_ = f.Close()
	}
}

func readCompanionLockPID(lockPath string) int {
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

// watchInstanceWake surfaces and expands the existing companion window when a second launch
// or Photoshop's File -> Automate -> Henji AI menu command signals SIGUSR1.
func watchInstanceWake(onWake func()) {
	if onWake == nil {
		return
	}
	ch := make(chan os.Signal, 2)
	signal.Notify(ch, syscall.SIGUSR1)
	go func() {
		for range ch {
			onWake()
		}
	}()
}

// watchInstanceClose flushes task persistence, releases companion.lock, and closes the window
// when the installer/uninstaller sends SIGTERM before upgrading or removing henji-companion.
func watchInstanceClose(onClose func()) {
	if onClose == nil {
		return
	}
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-ch
		onClose()
		releaseCompanionLock()
	}()
}
