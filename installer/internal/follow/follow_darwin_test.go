//go:build darwin

package follow

import (
	"os"
	"testing"
)

func TestDarwinAPIsLoadAndScreenQueries(t *testing.T) {
	api := loadDarwinAPIs()
	if api == nil || !api.ready {
		t.Fatal("loadDarwinAPIs failed on macOS (check purego Dlsym symbol names)")
	}
	if api.pthreadMainNP == nil {
		t.Fatal("expected pthread_main_np symbol to load on macOS")
	}
	screens, primary := queryAllMonitorsQuartz(api)
	if len(screens) == 0 || primary.Empty() {
		t.Fatalf("expected non-empty display bounds, screens=%v primary=%+v", screens, primary)
	}
	// Querying CGWindowListCopyWindowInfo for our own PID must not crash or leak.
	_, _, _ = queryMainWindowQuartz(api, int32(os.Getpid()))
}

func TestRunOnMainExecutesSyncWhenOnMainThread(t *testing.T) {
	called := false
	api := &darwinAPIs{
		pthreadMainNP: func() int32 { return 1 },
	}
	runOnMain(api, func() {
		called = true
	})
	if !called {
		t.Fatal("expected runOnMain to execute synchronously when pthread_main_np() != 0")
	}
}

func TestFocusHostSkippedWhileDragging(t *testing.T) {
	f := &Follower{}
	f.dragging.Store(true)
	// Must return immediately without touching ObjC/AppKit while dragging is active.
	f.FocusHost()
	if !f.dragging.Load() {
		t.Fatal("FocusHost must not clear dragging state")
	}
}
