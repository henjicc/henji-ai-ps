//go:build windows

package main

import (
	"fmt"
	"testing"
	"time"
)

func TestSingleInstanceMutexBlocksSecondInstance(t *testing.T) {
	name := fmt.Sprintf("Local\\HenjiAIPhotoshopInstallerTest_%d", time.Now().UnixNano())
	release1, ok1 := acquireNamedSingleInstance(name, "")
	if !ok1 {
		t.Fatal("expected first instance to acquire mutex")
	}
	defer release1()

	release2, ok2 := acquireNamedSingleInstance(name, "")
	if ok2 {
		if release2 != nil {
			release2()
		}
		t.Fatal("expected second instance to be blocked while first holds mutex")
	}

	release1()
	release3, ok3 := acquireNamedSingleInstance(name, "")
	if !ok3 {
		t.Fatal("expected mutex to be acquirable again after release")
	}
	release3()
}

func TestAppAndSetupMutexesAreIndependent(t *testing.T) {
	suffix := time.Now().UnixNano()
	appName := fmt.Sprintf("Local\\HenjiAppTest_%d", suffix)
	setupName := fmt.Sprintf("Local\\HenjiSetupTest_%d", suffix)

	relApp, ok := acquireNamedSingleInstanceNoFocus(appName)
	if !ok {
		t.Fatal("expected to acquire app test mutex")
	}
	defer relApp()

	relSetup, ok := acquireNamedSingleInstanceNoFocus(setupName)
	if !ok {
		t.Fatal("expected setup mutex to be acquirable while app mutex is held")
	}
	defer relSetup()
}

func TestRequestRunningAppCloseWaitsAndReleasesLock(t *testing.T) {
	name := fmt.Sprintf("Local\\HenjiCloseWaitTest_%d", time.Now().UnixNano())

	// 1. Not running: returns true immediately without keeping mutex locked.
	if !requestNamedAppClose(name, "", 500*time.Millisecond) {
		t.Fatal("expected true when mutex is not held")
	}
	relCheck, ok := acquireNamedSingleInstanceNoFocus(name)
	if !ok {
		t.Fatal("expected mutex to remain free after requestNamedAppClose")
	}

	// 2. Held and released asynchronously before timeout -> returns true and leaves mutex free.
	go func() {
		time.Sleep(200 * time.Millisecond)
		relCheck()
	}()
	if !requestNamedAppClose(name, "", 2*time.Second) {
		t.Fatal("expected true once holder releases mutex before timeout")
	}
	relCheck2, ok := acquireNamedSingleInstanceNoFocus(name)
	if !ok {
		t.Fatal("expected mutex to remain free after graceful close confirmation")
	}
	defer relCheck2()

	// 3. Held past timeout -> returns false (does not hang or force-kill).
	if requestNamedAppClose(name, "", 250*time.Millisecond) {
		t.Fatal("expected false when holder does not release mutex before timeout")
	}
}
