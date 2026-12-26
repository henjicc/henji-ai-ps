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

const baseSnapDistance = 44

// DockEdgeName converts an Edge into a stable wire identifier for the UI.
func DockEdgeName(e Edge) string {
	switch e {
	case EdgeLeft:
		return "left"
	case EdgeRight:
		return "right"
	default:
		return ""
	}
}

// WindowState persists the companion window geometry and dock preference across restarts.
// Width and Height are stored in logical DIPs (96-DPI pixels) for cross-DPI stability;
// X and Y are physical screen pixels normalized against visible monitors on restore.
type WindowState struct {
	Width       int   `json:"width,omitempty"`
	Height      int   `json:"height,omitempty"`
	FloatHeight int   `json:"floatHeight,omitempty"`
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

// AttachWorkspace checks magnetic snap targets against BOTH Photoshop's inner OWL workspace
// (flush beside the right Layers/Properties dock or left Toolbar without overlapping them)
// and Photoshop's outer left/right window edges (when floating outside PS).
func AttachWorkspace(win, host, workspace Rect, threshold int32) offset {
	if workspace.Empty() {
		return attachWithThreshold(win, host, threshold)
	}
	if win.Bottom <= host.Top || win.Top >= host.Bottom {
		return offset{}
	}
	near := func(a, b int32) bool { d := a - b; return d > -threshold && d < threshold }
	winW := win.Width()

	// 1. Prefer inner workspace seams (right next to PS Layers dock or left Toolbar)
	// so dragging toward the Layers dock snaps cleanly beside it without covering it.
	if near(win.Right, workspace.Right) {
		return offset{edge: EdgeRight, inside: true, dx: -winW, dy: 0}
	}
	if near(win.Left, workspace.Left) {
		return offset{edge: EdgeLeft, inside: true, dx: 0, dy: 0}
	}

	// 2. Outer edges of Photoshop (e.g. non-maximized PS or multi-monitor side-by-side).
	if near(win.Left, host.Right) {
		return attachWithThreshold(win, host, threshold)
	}
	if near(win.Right, host.Left) {
		return attachWithThreshold(win, host, threshold)
	}

	// 3. Fallback when dragging all the way to the outer host edge inside PS (no dock or dock collapsed).
	if near(win.Right, host.Right) {
		return offset{edge: EdgeRight, inside: true, dx: -winW, dy: 0}
	}
	if near(win.Left, host.Left) {
		return offset{edge: EdgeLeft, inside: true, dx: 0, dy: 0}
	}
	return offset{}
}

// ResolveWorkspaceDockedRect computes the exact screen rectangle for a docked companion window.
// When docked inside Photoshop's workspace (inside == true), the panel stretches cleanly from
// workspace.Top (below Options Bar) to workspace.Bottom right beside PS's Layers dock or Toolbar
// with zero overlap; when docked outside, it follows Photoshop's outer edge at its floating height.
func ResolveWorkspaceDockedRect(o offset, winW, winH int32, host, workspace, hostMonitor, hostWork Rect, allWorks []Rect) (Rect, bool) {
	if o.edge == EdgeNone {
		return Rect{}, false
	}
	if workspace.Empty() {
		workspace = host
	}
	if o.inside {
		ws := workspace
		if !hostWork.Empty() {
			// Clamp workspace vertically within monitor work area (never under Windows taskbar).
			if ws.Top < hostWork.Top {
				ws.Top = hostWork.Top
			}
			if ws.Bottom > hostWork.Bottom {
				ws.Bottom = hostWork.Bottom
			}
		}
		h := ws.Height()
		if h < 360 {
			h = winH
		}
		var x int32
		if o.edge == EdgeRight {
			x = ws.Right - winW
			if x < ws.Left {
				x = ws.Left
			}
		} else {
			x = ws.Left
		}
		y := ws.Top
		if !hostWork.Empty() {
			x, y = ClampToWorkArea(x, y, winW, h, hostWork)
		}
		return Rect{Left: x, Top: y, Right: x + winW, Bottom: y + h}, true
	}

	// Outside dock: if Photoshop fills the monitor and no neighbor monitor holds the outside slot,
	// gracefully dock inside beside Layers/Toolbar instead of overlapping Photoshop's right dock.
	x, y := o.position(host)
	cand := Rect{Left: x, Top: y, Right: x + winW, Bottom: y + winH}
	outsideFits := !IsFullscreen(host, hostMonitor) &&
		((len(allWorks) > 0 && visibleFraction(cand, allWorks) >= 0.85) || (!hostWork.Empty() && cand.Left >= hostWork.Left && cand.Right <= hostWork.Right))
	if !outsideFits {
		inner := o
		inner.inside = true
		return ResolveWorkspaceDockedRect(inner, winW, winH, host, workspace, hostMonitor, hostWork, allWorks)
	}
	rx, ry := resolveAlignedPosition(o, winW, winH, host, hostMonitor, hostWork, allWorks)
	return Rect{Left: rx, Top: ry, Right: rx + winW, Bottom: ry + winH}, false
}

// SnapPreviewLine returns the 3px vertical Photoshop-blue guide bar rectangle when a dragged
// window is hovering inside a magnetic dock snap zone.
func SnapPreviewLine(win, host, workspace Rect, threshold int32) (Rect, bool) {
	o := AttachWorkspace(win, host, workspace, threshold)
	if o.edge == EdgeNone {
		return Rect{}, false
	}
	if workspace.Empty() {
		workspace = host
	}
	top := workspace.Top
	bot := workspace.Bottom
	if bot <= top {
		top, bot = host.Top, host.Bottom
	}
	const barW = int32(3)
	var x int32
	switch {
	case o.edge == EdgeRight && o.inside:
		x = workspace.Right - barW
	case o.edge == EdgeLeft && o.inside:
		x = workspace.Left
	case o.edge == EdgeRight && !o.inside:
		x = host.Right
	default: // EdgeLeft && !inside
		x = host.Left - barW
	}
	return Rect{Left: x, Top: top, Right: x + barW, Bottom: bot}, true
}

// ClassifyWorkspaceFromDocks computes Photoshop's inner canvas rectangle from its client area
// and direct visible OWL.Dock child rectangles (avoiding Options bar, Toolbar, and Layers dock).
func ClassifyWorkspaceFromDocks(client Rect, docks []Rect) Rect {
	if client.Empty() {
		return client
	}
	ws := client
	cw, ch := client.Width(), client.Height()
	for _, r := range docks {
		if r.Empty() || !r.Intersects(client) {
			continue
		}
		rw, rh := r.Width(), r.Height()
		// Top horizontal bar (Options / Control bar)
		if rw > cw*60/100 && r.Top <= client.Top+80 && rh < ch/3 {
			if r.Bottom > ws.Top {
				ws.Top = r.Bottom
			}
			continue
		}
		// Bottom horizontal dock (Timeline / Status dock)
		if rw > cw*60/100 && r.Bottom >= client.Bottom-80 && rh < ch/2 {
			if r.Top < ws.Bottom {
				ws.Bottom = r.Top
			}
			continue
		}
		// Left vertical dock (Toolbar / left panel column)
		if rh > ch*40/100 && r.Left <= client.Left+80 && rw < cw/2 {
			if r.Right > ws.Left {
				ws.Left = r.Right
			}
			continue
		}
		// Right vertical dock (Layers / Properties / Swatches panel columns)
		if rh > ch*40/100 && r.Right >= client.Right-80 && rw < cw/2 {
			if r.Left < ws.Right {
				ws.Right = r.Left
			}
			continue
		}
	}
	if ws.Width() < 200 || ws.Height() < 200 {
		return client
	}
	return ws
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
	// Magnetically align top/bottom flush when dropped near the host's vertical corners.
	if o.edge != EdgeNone {
		vSnap := threshold * 3 / 4
		if vSnap < 16 {
			vSnap = 16
		}
		if o.dy > -vSnap && o.dy < vSnap {
			o.dy = 0
		} else if bDiff := win.Bottom - host.Bottom; bDiff > -vSnap && bDiff < vSnap {
			o.dy = host.Height() - win.Height()
		}
	}
	return o
}

// DefaultAutoDockOffset chooses a clean initial dock position when the companion has no saved position:
// flush outside Photoshop's right edge when space is available (zero overlap with PS panels),
// otherwise flush inside Photoshop's right edge below the menu/options bar.
func DefaultAutoDockOffset(winW, winH int32, host, hostMonitor, hostWork Rect, allWorks []Rect, dpi uint32) offset {
	if dpi < 72 {
		dpi = 96
	}
	topOffset := int32((64*uint64(dpi) + 48) / 96)
	if host.Height() > 0 && winH+topOffset > host.Height() {
		topOffset = 0
	}
	if !IsFullscreen(host, hostMonitor) {
		outside := Rect{Left: host.Right, Top: host.Top + topOffset, Right: host.Right + winW, Bottom: host.Top + topOffset + winH}
		if len(allWorks) > 0 && visibleFraction(outside, allWorks) >= 0.85 {
			return offset{edge: EdgeRight, inside: false, dx: 0, dy: topOffset}
		}
		if !hostWork.Empty() && outside.Right <= hostWork.Right {
			return offset{edge: EdgeRight, inside: false, dx: 0, dy: topOffset}
		}
	}
	return offset{edge: EdgeRight, inside: true, dx: -winW, dy: topOffset}
}

// ToggleDockOffset detaches when already docked, or snaps cleanly to Photoshop's nearest horizontal edge.
func ToggleDockOffset(current offset, win, host, hostMonitor, hostWork Rect, allWorks []Rect, dpi uint32) offset {
	if current.edge != EdgeNone {
		return offset{edge: EdgeNone}
	}
	winW, winH := win.Width(), win.Height()
	winCenterX := win.Left + winW/2
	hostCenterX := host.Left + host.Width()/2
	dy := win.Top - host.Top
	if dy < 0 {
		dy = 0
	}
	if host.Height() > winH && dy > host.Height()-winH {
		dy = host.Height() - winH
	}
	if winCenterX < hostCenterX {
		// Prefer outside left if room exists, else inside left.
		if !IsFullscreen(host, hostMonitor) {
			outLeft := Rect{Left: host.Left - winW, Top: host.Top + dy, Right: host.Left, Bottom: host.Top + dy + winH}
			if (len(allWorks) > 0 && visibleFraction(outLeft, allWorks) >= 0.85) || (!hostWork.Empty() && outLeft.Left >= hostWork.Left) {
				return offset{edge: EdgeLeft, inside: false, dx: -winW, dy: dy}
			}
		}
		return offset{edge: EdgeLeft, inside: true, dx: 0, dy: dy}
	}
	// Prefer outside right if room exists, else inside right.
	if !IsFullscreen(host, hostMonitor) {
		outRight := Rect{Left: host.Right, Top: host.Top + dy, Right: host.Right + winW, Bottom: host.Top + dy + winH}
		if (len(allWorks) > 0 && visibleFraction(outRight, allWorks) >= 0.85) || (!hostWork.Empty() && outRight.Right <= hostWork.Right) {
			return offset{edge: EdgeRight, inside: false, dx: 0, dy: dy}
		}
	}
	return offset{edge: EdgeRight, inside: true, dx: -winW, dy: dy}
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
