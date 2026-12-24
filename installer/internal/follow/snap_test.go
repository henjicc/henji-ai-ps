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
	// 200% DPI should double the snap threshold from 24px to 48px.
	if got := snapThreshold(192); got != 48 {
		t.Fatalf("snapThreshold(192) = %d, want 48", got)
	}
	if got := snapThreshold(144); got != 36 {
		t.Fatalf("snapThreshold(144) = %d, want 36", got)
	}

	primaryMon := Rect{0, 0, 1920, 1080}
	primaryWork := Rect{0, 0, 1920, 1040}
	secondWork := Rect{1920, 0, 3840, 1040}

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
