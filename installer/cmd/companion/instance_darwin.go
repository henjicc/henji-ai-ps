//go:build darwin

package main

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

var macLockFile *os.File

// claimInstance uses an exclusive advisory flock so two companion processes never fight
// over Photoshop's single-client bridge socket on macOS.
func claimInstance() bool {
	base, err := os.UserCacheDir()
	if err != nil || base == "" {
		base = os.TempDir()
	}
	dir := filepath.Join(base, "HenjiAI")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return true
	}
	lockPath := filepath.Join(dir, "companion.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return true
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = f.Close()
		return false
	}
	_ = f.Truncate(0)
	_, _ = f.Seek(0, 0)
	_, _ = f.WriteString(fmt.Sprintf("%d\n", os.Getpid()))
	macLockFile = f
	return true
}

func watchInstanceWake(func())  {}
func watchInstanceClose(func()) {}
