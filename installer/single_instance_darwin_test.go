//go:build darwin

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func testHoldFlock(f *os.File) error {
	return unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB)
}

func TestSingleInstanceFlockBlocksSecondInstanceDarwin(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	name := fmt.Sprintf("app-test-%d.lock", time.Now().UnixNano())

	rel1, ok1 := acquireNamedSingleInstance(name, "")
	if !ok1 {
		t.Fatal("expected first instance to acquire flock")
	}
	defer rel1()

	rel2, _, ok2 := acquireNamedSingleInstanceNoFocus(name)
	if ok2 {
		if rel2 != nil {
			rel2()
		}
		t.Fatal("expected second instance to be blocked while first holds flock")
	}

	rel1()
	rel3, _, ok3 := acquireNamedSingleInstanceNoFocus(name)
	if !ok3 {
		t.Fatal("expected flock to be acquirable again after release")
	}
	rel3()
}

func TestAppAndSetupLocksAreIndependentDarwin(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	suffix := time.Now().UnixNano()
	appName := fmt.Sprintf("app-%d.lock", suffix)
	setupName := fmt.Sprintf("setup-%d.lock", suffix)

	relApp, _, ok := acquireNamedSingleInstanceNoFocus(appName)
	if !ok {
		t.Fatal("expected to acquire app lock")
	}
	defer relApp()

	relSetup, _, ok := acquireNamedSingleInstanceNoFocus(setupName)
	if !ok {
		t.Fatal("expected setup lock to be acquirable while app lock is held")
	}
	defer relSetup()
}

func TestRequestRunningAppCloseWaitsAndReleasesLockDarwin(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	name := fmt.Sprintf("close-wait-%d.lock", time.Now().UnixNano())

	if !requestNamedAppClose(name, "", 500*time.Millisecond) {
		t.Fatal("expected true when lock is not held")
	}
	relCheck, _, ok := acquireNamedSingleInstanceNoFocus(name)
	if !ok {
		t.Fatal("expected lock to remain free after requestNamedAppClose")
	}

	go func() {
		time.Sleep(150 * time.Millisecond)
		relCheck()
	}()
	if !requestNamedAppClose(name, "", 2*time.Second) {
		t.Fatal("expected true once holder releases lock before timeout")
	}

	relCheck2, _, ok := acquireNamedSingleInstanceNoFocus(name)
	if !ok {
		t.Fatal("expected lock to remain free after graceful close confirmation")
	}
	defer relCheck2()

	if requestNamedAppClose(name, "", 250*time.Millisecond) {
		t.Fatal("expected false when holder does not release lock before timeout")
	}
}

func TestIsElevatedPlanPathAllowedDarwin(t *testing.T) {
	uacDir, err := os.MkdirTemp("", "henji-ps-uac-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(uacDir)

	planPath := filepath.Join(uacDir, "plan.json")
	if err := os.WriteFile(planPath, []byte(`{"actions":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !isElevatedPlanPathAllowed(planPath) {
		t.Fatalf("expected valid temp UAC plan path %q to be allowed", planPath)
	}

	// Non-plan filename must be rejected.
	otherFile := filepath.Join(uacDir, "other.json")
	if err := os.WriteFile(otherFile, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if isElevatedPlanPathAllowed(otherFile) {
		t.Fatal("expected non-plan.json file to be rejected")
	}

	// Symlinked plan.json must be rejected.
	linkDir, err := os.MkdirTemp("", "henji-ps-uac-*")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(linkDir)
	linkPlan := filepath.Join(linkDir, "plan.json")
	if err := os.Symlink(planPath, linkPlan); err == nil {
		if isElevatedPlanPathAllowed(linkPlan) {
			t.Fatal("expected symlinked plan.json to be rejected")
		}
	}

	// Arbitrary folder outside system temp must be rejected.
	homeDir := t.TempDir()
	badDir := filepath.Join(homeDir, "custom", "henji-ps-uac-fake")
	_ = os.MkdirAll(badDir, 0o755)
	badPlan := filepath.Join(badDir, "plan.json")
	_ = os.WriteFile(badPlan, []byte(`{}`), 0o600)
	if isElevatedPlanPathAllowed(badPlan) {
		t.Fatal("expected plan.json outside system temp to be rejected")
	}
}

func TestRequestCompanionClosePollsFlockReleaseDarwin(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	if !RequestCompanionClose(200 * time.Millisecond) {
		t.Fatal("expected true when companion.lock does not exist")
	}

	lockPath := companionLockPath()
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	// Hold exclusive flock without our own PID in file so we don't SIGTERM the test runner.
	if err := testHoldFlock(f); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if RequestCompanionClose(200 * time.Millisecond) {
		_ = f.Close()
		t.Fatal("expected false while companion.lock remains held")
	}
	go func() {
		time.Sleep(120 * time.Millisecond)
		_ = f.Close()
	}()
	if !RequestCompanionClose(1500 * time.Millisecond) {
		t.Fatal("expected true once companion.lock is released")
	}
}
