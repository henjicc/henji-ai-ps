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

func TestDarwinWorkspaceHintAndQuartzRoundtrip(t *testing.T) {
	api := loadDarwinAPIs()
	if api == nil || !api.ready {
		t.Fatal("loadDarwinAPIs failed on macOS")
	}
	if api.clsNSWindow == 0 || api.clsNSColor == 0 || api.clsNSScreen == 0 {
		t.Fatal("expected NSWindow/NSColor/NSScreen classes to resolve on macOS")
	}

	// Quartz <-> AppKit rect conversion must roundtrip exactly.
	const primaryH = 956.0
	in := Rect{Left: 720, Top: 97, Right: 1082, Bottom: 881}
	roundtrip := appKitToQuartzRect(quartzToAppKitRect(in, primaryH), primaryH)
	if roundtrip != in {
		t.Fatalf("Quartz/AppKit roundtrip mismatch: got %+v, want %+v", roundtrip, in)
	}

	// Bridge workspace hint must drive inner-Photoshop docking beside right Layers dock
	// and left Toolbar without overlapping them.
	host := Rect{Left: 0, Top: 33, Right: 1470, Bottom: 881}
	ws := Rect{Left: 40, Top: 97, Right: 1082, Bottom: 881}
	f := &Follower{}
	f.SetWorkspaceHint(host, ws)

	resolved := f.resolveWorkspace(api, 0, host)
	if resolved != ws {
		t.Fatalf("resolveWorkspace = %+v, want bridge hint %+v", resolved, ws)
	}

	// Dragging panel near inner right Layers dock seam (x=1082) must trigger preview + full-height snap.
	dragged := Rect{Left: 710, Top: 140, Right: 1070, Bottom: 820}
	line, hit := SnapPreviewLine(dragged, host, resolved, snapThreshold(96))
	if !hit || line.Right != ws.Right || line.Top != ws.Top || line.Bottom != ws.Bottom {
		t.Fatalf("expected inner right preview line at x=%d y=%d..%d, got hit=%v line=%+v", ws.Right, ws.Top, ws.Bottom, hit, line)
	}
	att := AttachWorkspace(dragged, host, resolved, snapThreshold(96))
	if att.edge != EdgeRight || !att.inside {
		t.Fatalf("expected inside right attachment, got %+v", att)
	}
	mon := Rect{Left: 0, Top: 0, Right: 1470, Bottom: 956}
	work := Rect{Left: 0, Top: 33, Right: 1470, Bottom: 881}
	docked, stretched := ResolveWorkspaceDockedRect(att, 360, 680, host, resolved, mon, work, []Rect{work})
	if !stretched {
		t.Fatal("expected inside workspace dock to stretch full height")
	}
	want := Rect{Left: 722, Top: 97, Right: 1082, Bottom: 881}
	if docked != want {
		t.Fatalf("docked rect = %+v, want %+v", docked, want)
	}
}

func TestDarwinHostVisibilityDecision(t *testing.T) {
	const psPID, selfPID, chromePID = int32(100), int32(200), int32(300)

	// 1. Photoshop minimized / hidden / on another Space -> always hide companion.
	if got := decideHostVisibility(false, psPID, psPID, selfPID, false); got != hostVisHide {
		t.Fatalf("minimized/off-space PS: got %v, want hostVisHide", got)
	}
	if got := decideHostVisibility(false, chromePID, psPID, selfPID, false); got != hostVisHide {
		t.Fatalf("minimized PS + other app active: got %v, want hostVisHide", got)
	}

	// 2. Photoshop or companion frontmost -> show floating above PS.
	if got := decideHostVisibility(true, psPID, psPID, selfPID, true); got != hostVisShowFloating {
		t.Fatalf("PS frontmost: got %v, want hostVisShowFloating", got)
	}
	if got := decideHostVisibility(true, selfPID, psPID, selfPID, true); got != hostVisShowFloating {
		t.Fatalf("companion frontmost: got %v, want hostVisShowFloating", got)
	}

	// 3. Another app frontmost AND overlapping companion -> hide cleanly (never float over other app).
	if got := decideHostVisibility(true, chromePID, psPID, selfPID, true); got != hostVisHide {
		t.Fatalf("switched app covering companion: got %v, want hostVisHide", got)
	}

	// 4. Another app frontmost side-by-side NOT overlapping companion -> stay normal behind active app.
	if got := decideHostVisibility(true, chromePID, psPID, selfPID, false); got != hostVisShowNormalBehind {
		t.Fatalf("side-by-side non-overlapping app: got %v, want hostVisShowNormalBehind", got)
	}

	// 5. Overlap check helper.
	comp := Rect{Left: 722, Top: 97, Right: 1082, Bottom: 881}
	sideFinder := Rect{Left: 50, Top: 120, Right: 650, Bottom: 600}
	coveringBrowser := Rect{Left: 0, Top: 33, Right: 1470, Bottom: 881}
	if isRectCoveredByAny(comp, []Rect{sideFinder}) {
		t.Fatal("non-overlapping Finder should not mark companion covered")
	}
	if !isRectCoveredByAny(comp, []Rect{sideFinder, coveringBrowser}) {
		t.Fatal("overlapping browser above PS should mark companion covered")
	}
}
