// Package follow keeps the companion window next to Photoshop's main window.
package follow

// Rect is a window rectangle in physical screen pixels.
type Rect struct{ Left, Top, Right, Bottom int32 }

type Edge int

const (
	EdgeNone Edge = iota
	EdgeLeft
	EdgeRight
)

const snapDistance = 24

// snapEdge reports which vertical edge of host the window was dropped on, inside or outside of it.
func snapEdge(win, host Rect) Edge {
	if win.Bottom <= host.Top || win.Top >= host.Bottom {
		return EdgeNone
	}
	near := func(a, b int32) bool { d := a - b; return d > -snapDistance && d < snapDistance }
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
	dx, dy int32
}

func attach(win, host Rect) offset {
	o := offset{edge: snapEdge(win, host), dy: win.Top - host.Top}
	switch o.edge {
	case EdgeRight: // land flush with the edge, inside or outside
		if win.Left > host.Right-snapDistance {
			o.dx = 0
		} else {
			o.dx = -(win.Right - win.Left)
		}
	case EdgeLeft:
		if win.Right < host.Left+snapDistance {
			o.dx = -(win.Right - win.Left)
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
