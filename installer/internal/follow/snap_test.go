package follow

import "testing"

func TestAttachedWindowMovesWithHost(t *testing.T) {
	host := Rect{100, 50, 1100, 850}
	moved := Rect{-1800, 20, -900, 700} // another monitor, different size
	cases := []struct {
		name string
		win  Rect
		edge Edge
		x    int32
	}{
		{"inside right", Rect{790, 150, 1090, 650}, EdgeRight, -900 - 300},
		{"outside right", Rect{1110, 150, 1410, 650}, EdgeRight, -900},
		{"inside left", Rect{95, 150, 395, 650}, EdgeLeft, -1800},
		{"outside left", Rect{-190, 150, 110, 650}, EdgeLeft, -1800 - 300},
	}
	for _, c := range cases {
		o := attach(c.win, host)
		x, y := o.position(moved)
		if o.edge != c.edge || x != c.x || y != 120 {
			t.Errorf("%s: edge %v at %d,%d", c.name, o.edge, x, y)
		}
	}
	for _, free := range []Rect{{400, 150, 700, 650}, {1090, 900, 1390, 1200}} {
		if e := attach(free, host).edge; e != EdgeNone {
			t.Errorf("%v snapped to %v", free, e)
		}
	}
}

func TestMultiMonitorMixedDPIFullscreenAndRestore(t *testing.T) {
	// 200% DPI should double the snap threshold from 44px to 88px.
	if got := snapThreshold(192); got != 88 {
		t.Fatalf("snapThreshold(192) = %d, want 88", got)
	}
	if got := snapThreshold(144); got != 66 {
		t.Fatalf("snapThreshold(144) = %d, want 66", got)
	}

	primaryMon := Rect{0, 0, 1920, 1080}
	primaryWork := Rect{0, 0, 1920, 1040}
	secondWork := Rect{1920, 0, 3840, 1040}

	// Auto-dock chooses outside-right when space is available, and flips inside-right when fullscreen.
	hostWindowed := Rect{200, 100, 1400, 900}
	autoWin := DefaultAutoDockOffset(360, 680, hostWindowed, primaryMon, primaryWork, []Rect{primaryWork}, 96)
	if autoWin.edge != EdgeRight || autoWin.inside {
		t.Fatalf("expected outside-right auto-dock when space available, got %+v", autoWin)
	}
	autoFull := DefaultAutoDockOffset(360, 680, primaryMon, primaryMon, primaryWork, []Rect{primaryWork}, 96)
	if autoFull.edge != EdgeRight || !autoFull.inside {
		t.Fatalf("expected inside-right auto-dock when fullscreen, got %+v", autoFull)
	}
	// ToggleDock detaches when docked and re-attaches when floating.
	if detached := ToggleDockOffset(autoWin, Rect{1400, 164, 1760, 844}, hostWindowed, primaryMon, primaryWork, []Rect{primaryWork}, 96); detached.edge != EdgeNone {
		t.Fatalf("expected ToggleDock to detach, got %+v", detached)
	}
	if reattached := ToggleDockOffset(offset{}, Rect{300, 164, 660, 844}, hostWindowed, primaryMon, primaryWork, []Rect{primaryWork}, 96); reattached.edge != EdgeLeft {
		t.Fatalf("expected ToggleDock near left half to dock left, got %+v", reattached)
	}

	// Single-monitor fullscreen Photoshop with outside-right docked companion -> clamps inside work area.
	oOutRight := offset{edge: EdgeRight, inside: false, dx: 0, dy: 80}
	x, y := resolveAlignedPosition(oOutRight, 360, 680, primaryMon, primaryMon, primaryWork, []Rect{primaryWork})
	if x != 1920-360 || y != 80 {
		t.Fatalf("fullscreen single monitor clamp = (%d,%d), want (%d,80)", x, y, 1920-360)
	}

	// Dual-monitor normal host docked outside right onto second monitor -> stays on second monitor.
	hostNearRight := Rect{900, 40, 1920, 1000}
	x2, y2 := resolveAlignedPosition(oOutRight, 360, 680, hostNearRight, primaryMon, primaryWork, []Rect{primaryWork, secondWork})
	if x2 != 1920 || y2 != 120 {
		t.Fatalf("dual monitor outside-right dock = (%d,%d), want (1920,120)", x2, y2)
	}

	// Restoring saved coordinates from an unplugged second monitor falls back onto primary work area.
	rx, ry := NormalizeRestoredOrigin(2600, 200, 360, 680, []Rect{primaryWork}, primaryWork)
	if rx < primaryWork.Left || rx+360 > primaryWork.Right || ry < primaryWork.Top || ry+680 > primaryWork.Bottom {
		t.Fatalf("restored off-screen origin (%d,%d) not clamped into %+v", rx, ry, primaryWork)
	}
}

func TestWorkspaceDockingAvoidsPhotoshopDocksAndShowsPreview(t *testing.T) {
	// Realistic maximized 2560x1400 Photoshop layout:
	//   Top Options Bar:   (0, 24) .. (2560, 61)
	//   Left Toolbar:      (0, 60) .. (73, 1400)
	//   Right Layers Dock: (2112, 60) .. (2560, 1400)
	client := Rect{0, 24, 2560, 1400}
	docks := []Rect{
		{0, 24, 2560, 61},
		{0, 60, 73, 1400},
		{2112, 60, 2560, 1400},
	}
	ws := ClassifyWorkspaceFromDocks(client, docks)
	wantWS := Rect{73, 61, 2112, 1400}
	if ws != wantWS {
		t.Fatalf("ClassifyWorkspaceFromDocks = %+v, want %+v", ws, wantWS)
	}

	host := Rect{0, 0, 2560, 1400}
	mon := Rect{0, 0, 2560, 1440}
	work := Rect{0, 0, 2560, 1400}

	// Dragging panel near the left border of Layers dock snaps flush beside it (not over Layers!).
	draggedNearLayers := Rect{1760, 120, 2120, 800}
	att := AttachWorkspace(draggedNearLayers, host, ws, 44)
	if att.edge != EdgeRight || !att.inside {
		t.Fatalf("expected inner right workspace attach, got %+v", att)
	}
	dockedRect, stretched := ResolveWorkspaceDockedRect(att, 360, 680, host, ws, mon, work, []Rect{work})
	if !stretched {
		t.Fatalf("expected workspace dock to stretch full height")
	}
	wantDocked := Rect{2112 - 360, 61, 2112, 1400}
	if dockedRect != wantDocked {
		t.Fatalf("ResolveWorkspaceDockedRect = %+v, want %+v (must not overlap Layers at x>=2112)", dockedRect, wantDocked)
	}

	// Blue magnetic snap preview bar sits flush on the Layers seam (x=2109..2112, y=61..1400).
	line, hit := SnapPreviewLine(draggedNearLayers, host, ws, 44)
	if !hit || line.Right != 2112 || line.Top != 61 || line.Bottom != 1400 {
		t.Fatalf("SnapPreviewLine = (%+v, %v), want seam at x=2112 y=61..1400", line, hit)
	}

	// Dragging near left Toolbar snaps flush beside Toolbar (x=73..433, y=61..1400).
	draggedNearTools := Rect{80, 120, 440, 800}
	attL := AttachWorkspace(draggedNearTools, host, ws, 44)
	if attL.edge != EdgeLeft || !attL.inside {
		t.Fatalf("expected inner left workspace attach, got %+v", attL)
	}
	leftRect, stretchedL := ResolveWorkspaceDockedRect(attL, 360, 680, host, ws, mon, work, []Rect{work})
	if !stretchedL || leftRect != (Rect{73, 61, 73 + 360, 1400}) {
		t.Fatalf("left workspace docked rect = (%+v, %v)", leftRect, stretchedL)
	}

	// Dragging in the middle of the canvas does NOT snap and shows NO preview bar.
	if _, hitMid := SnapPreviewLine(Rect{900, 200, 1260, 880}, host, ws, 44); hitMid {
		t.Fatalf("expected no snap preview in middle of canvas")
	}
}
