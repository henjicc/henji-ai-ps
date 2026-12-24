// Package follow keeps the companion window next to Photoshop's main window.
package follow

// Rect is a window or monitor rectangle in physical screen pixels.
type Rect struct{ Left, Top, Right, Bottom int32 }

func (r Rect) Width() int32  { return r.Right - r.Left }
func (r Rect) Height() int32 { return r.Bottom - r.Top }
func (r Rect) Empty() bool   { return r.Right <= r.Left || r.Bottom <= r.Top }

// Intersects reports whether r and o overlap by a positive area.
func (r Rect) Intersects(o Rect) bool {
	return r.Left < o.Right && r.Right > o.Left && r.Top < o.Bottom && r.Bottom > o.Top
}

// IntersectionArea returns the overlapping area in square pixels.
func (r Rect) IntersectionArea(o Rect) int64 {
	if !r.Intersects(o) {
		return 0
	}
	w := int64(min32(r.Right, o.Right) - max32(r.Left, o.Left))
	h := int64(min32(r.Bottom, o.Bottom) - max32(r.Top, o.Top))
	return w * h
}

type Edge int

const (
	EdgeNone Edge = iota
	EdgeLeft
	EdgeRight
)

const baseSnapDistance = 24

// WindowState persists the companion window geometry and dock preference across restarts.
// Width and Height are stored in logical DIPs (96-DPI pixels) for cross-DPI stability;
// X and Y are physical screen pixels normalized against visible monitors on restore.
type WindowState struct {
	Width       int   `json:"width,omitempty"`
	Height      int   `json:"height,omitempty"`
	X           int32 `json:"x,omitempty"`
	Y           int32 `json:"y,omitempty"`
	HasPos      bool  `json:"hasPos,omitempty"`
	DockEdge    Edge  `json:"dockEdge,omitempty"`
	DockInside  bool  `json:"dockInside,omitempty"`
	DockOffsetY int32 `json:"dockOffsetY,omitempty"`
}

func snapThreshold(dpi uint32) int32 {
	if dpi < 72 {
		dpi = 96
	}
	v := int32((uint64(baseSnapDistance)*uint64(dpi) + 48) / 96)
	if v < 12 {
		return 12
	}
	return v
}

// snapEdge reports which vertical edge of host the window was dropped on, inside or outside of it.
func snapEdge(win, host Rect) Edge {
	return snapEdgeWithThreshold(win, host, baseSnapDistance)
}

func snapEdgeWithThreshold(win, host Rect, threshold int32) Edge {
	if win.Bottom <= host.Top || win.Top >= host.Bottom {
		return EdgeNone
	}
	near := func(a, b int32) bool { d := a - b; return d > -threshold && d < threshold }
	switch {
	case near(win.Right, host.Right), near(win.Left, host.Right):
		return EdgeRight
	case near(win.Left, host.Left), near(win.Right, host.Left):
		return EdgeLeft
	}
	return EdgeNone
}

// offset is the window position relative to the edge it is attached to.
type offset struct {
	edge   Edge
	inside bool
	dx, dy int32
}

func attach(win, host Rect) offset {
	return attachWithThreshold(win, host, baseSnapDistance)
}

func attachWithThreshold(win, host Rect, threshold int32) offset {
	o := offset{edge: snapEdgeWithThreshold(win, host, threshold), dy: win.Top - host.Top}
	switch o.edge {
	case EdgeRight: // land flush with the edge, inside or outside
		if win.Left > host.Right-threshold {
			o.dx = 0
			o.inside = false
		} else {
			o.dx = -(win.Right - win.Left)
			o.inside = true
		}
	case EdgeLeft:
		if win.Right < host.Left+threshold {
			o.dx = -(win.Right - win.Left)
			o.inside = false
		} else {
			o.dx = 0
			o.inside = true
		}
	}
	return o
}

func (o offset) position(host Rect) (x, y int32) {
	if o.edge == EdgeRight {
		return host.Right + o.dx, host.Top + o.dy
	}
	return host.Left + o.dx, host.Top + o.dy
}

// IsFullscreen reports whether host covers the entire monitor rectangle (Photoshop F/fullscreen mode).
func IsFullscreen(host, monitor Rect) bool {
	if monitor.Empty() || host.Empty() {
		return false
	}
	return host.Left <= monitor.Left && host.Top <= monitor.Top &&
		host.Right >= monitor.Right && host.Bottom >= monitor.Bottom
}

// ClampToWorkArea keeps a window of size (w, h) completely reachable within work.
func ClampToWorkArea(x, y, w, h int32, work Rect) (int32, int32) {
	if work.Empty() {
		return x, y
	}
	if w >= work.Width() {
		x = work.Left
	} else {
		if x < work.Left {
			x = work.Left
		}
		if x+w > work.Right {
			x = work.Right - w
		}
	}
	if h >= work.Height() {
		y = work.Top
	} else {
		if y < work.Top {
			y = work.Top
		}
		if y+h > work.Bottom {
			y = work.Bottom - h
		}
	}
	return x, y
}

// visibleFraction returns what fraction of r (0..1) lies inside the union of monitors' work areas.
func visibleFraction(r Rect, works []Rect) float64 {
	total := int64(r.Width()) * int64(r.Height())
	if total <= 0 {
		return 0
	}
	var best int64
	for _, w := range works {
		if a := r.IntersectionArea(w); a > best {
			best = a
		}
	}
	return float64(best) / float64(total)
}

// resolveAlignedPosition computes the docked companion origin for host while staying visible
// across multi-monitor setups, mixed DPI, maximized windows, and Photoshop fullscreen mode.
func resolveAlignedPosition(o offset, winW, winH int32, host, hostMonitor, hostWork Rect, allWorks []Rect) (int32, int32) {
	x, y := o.position(host)
	candidate := Rect{Left: x, Top: y, Right: x + winW, Bottom: y + winH}

	// In Photoshop fullscreen mode, prefer keeping the docked window inside the host monitor
	// so it never disappears behind the screen edge.
	if IsFullscreen(host, hostMonitor) {
		if o.edge == EdgeRight && !o.inside && visibleFraction(candidate, allWorks) < 0.85 {
			x = hostWork.Right - winW
		} else if o.edge == EdgeLeft && !o.inside && visibleFraction(candidate, allWorks) < 0.85 {
			x = hostWork.Left
		}
		return ClampToWorkArea(x, y, winW, winH, hostWork)
	}

	// If docked outside onto a neighboring monitor where the window is mostly visible,
	// clamp gently to that neighboring monitor's work area instead of pulling it back.
	if len(allWorks) > 0 {
		bestIdx := -1
		var bestArea int64
		for i, w := range allWorks {
			if a := candidate.IntersectionArea(w); a > bestArea {
				bestArea = a
				bestIdx = i
			}
		}
		total := int64(winW) * int64(winH)
		if bestIdx >= 0 && total > 0 && float64(bestArea)/float64(total) >= 0.5 {
			return ClampToWorkArea(x, y, winW, winH, allWorks[bestIdx])
		}
	}

	// Otherwise (single monitor or host pushed against screen edge), flip inside hostWork so it stays accessible.
	if !hostWork.Empty() {
		if o.edge == EdgeRight && x+winW > hostWork.Right {
			x = hostWork.Right - winW
		} else if o.edge == EdgeLeft && x < hostWork.Left {
			x = hostWork.Left
		}
		return ClampToWorkArea(x, y, winW, winH, hostWork)
	}
	return x, y
}

// NormalizeRestoredOrigin ensures a saved physical origin (x, y) for a window of physical size (w, h)
// lands visibly on one of the currently attached monitors (or primaryWork if the previous monitor was unplugged).
func NormalizeRestoredOrigin(x, y, w, h int32, works []Rect, primaryWork Rect) (int32, int32) {
	r := Rect{Left: x, Top: y, Right: x + w, Bottom: y + h}
	bestIdx := -1
	var bestArea int64
	for i, wk := range works {
		if a := r.IntersectionArea(wk); a > bestArea {
			bestArea = a
			bestIdx = i
		}
	}
	if bestIdx >= 0 && bestArea > 0 {
		return ClampToWorkArea(x, y, w, h, works[bestIdx])
	}
	if !primaryWork.Empty() {
		return ClampToWorkArea(primaryWork.Right-w-24, primaryWork.Top+64, w, h, primaryWork)
	}
	if len(works) > 0 {
		return ClampToWorkArea(works[0].Right-w-24, works[0].Top+64, w, h, works[0])
	}
	return x, y
}

func min32(a, b int32) int32 {
	if a < b {
		return a
	}
	return b
}

func max32(a, b int32) int32 {
	if a > b {
		return a
	}
	return b
}
