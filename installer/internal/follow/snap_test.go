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
