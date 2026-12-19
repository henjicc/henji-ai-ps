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
