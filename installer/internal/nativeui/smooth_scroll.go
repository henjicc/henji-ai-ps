package nativeui

import (
	"math"
	"sync"

	"github.com/egoist/mygo/ui"
)

const maxKeyedSmoothScrolls = 64

var (
	keyedScrollMu sync.Mutex
	keyedScrolls  = make(map[string]*SmoothScroll)
)

// SmoothScroll wraps *ui.ScrollState with 120Hz spring wheel deceleration while
// keeping precision touchpads 1:1 and letting Ctrl/Cmd+Wheel pass through for zoom.
type SmoothScroll struct {
	State *ui.ScrollState

	mu        sync.Mutex
	targetX   float32
	targetY   float32
	hasTarget bool
}

// SmoothScrollFor returns a bounded keyed SmoothScroll instance for scroll containers.
func SmoothScrollFor(key string) *SmoothScroll {
	if key == "" {
		return nil
	}
	keyedScrollMu.Lock()
	defer keyedScrollMu.Unlock()
	if ss, ok := keyedScrolls[key]; ok {
		return ss
	}
	if len(keyedScrolls) >= maxKeyedSmoothScrolls {
		clear(keyedScrolls)
	}
	ss := &SmoothScroll{State: ui.NewScrollState()}
	keyedScrolls[key] = ss
	return ss
}

// AttachSmoothScroll wires silky 120Hz spring mouse-wheel scrolling onto any ScrollView.
func AttachSmoothScroll(el ui.Element, key string, reduce bool) ui.Element {
	ss := SmoothScrollFor(key)
	if ss == nil {
		return el
	}
	return ss.Attach(el, reduce)
}

// Attach binds TrackScroll and smooth spring wheel interception onto el.
func (ss *SmoothScroll) Attach(el ui.Element, reduce bool) ui.Element {
	if ss == nil {
		return el
	}
	ss.mu.Lock()
	if ss.State == nil {
		ss.State = ui.NewScrollState()
	}
	st := ss.State
	ss.mu.Unlock()

	el.TrackScroll(st)
	el.OnScroll(func(ev ui.ScrollEvent) bool {
		if ev.Precise || ev.Momentum || ev.Mods&(ui.Ctrl|ui.Cmd) != 0 {
			ss.mu.Lock()
			ss.hasTarget = false
			ss.mu.Unlock()
			return false
		}
		dx, dy := ev.DX, ev.DY
		if ev.Mods&ui.Shift != 0 && dx == 0 {
			dx, dy = dy, 0
		}
		return ss.onWheel(st, dx, dy, reduce)
	})
	return el
}

func (ss *SmoothScroll) onWheel(st *ui.ScrollState, dx, dy float32, reduce bool) bool {
	if dx == 0 && dy == 0 {
		return false
	}
	maxX, maxY := st.MaxX(), st.MaxY()
	curX, curY := st.X(), st.Y()
	scrolling := st.Scrolling()

	ss.mu.Lock()
	baseX, baseY := curX, curY
	if ss.hasTarget && scrolling {
		if dy != 0 && (dy > 0) == (ss.targetY > curY) {
			baseY = ss.targetY
		}
		if dx != 0 && (dx > 0) == (ss.targetX > curX) {
			baseX = ss.targetX
		}
	}
	nextX := clampF32(baseX+dx, 0, maxX)
	nextY := clampF32(baseY+dy, 0, maxY)
	moved := math.Abs(float64(nextX-curX)) > 0.25 || math.Abs(float64(nextY-curY)) > 0.25 ||
		(ss.hasTarget && (math.Abs(float64(nextX-ss.targetX)) > 0.25 || math.Abs(float64(nextY-ss.targetY)) > 0.25))
	if !moved {
		ss.mu.Unlock()
		return false
	}
	ss.targetX, ss.targetY = nextX, nextY
	ss.hasTarget = true
	ss.mu.Unlock()

	if reduce {
		st.ScrollTo(nextX, nextY)
		return true
	}
	st.ScrollTo(nextX, nextY, SmoothWheelSpring)
	return true
}
