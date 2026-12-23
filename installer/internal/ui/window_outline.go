package ui

import (
	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"
)

// WindowOutline keeps the near-black window distinguishable on a black background.
// Windows 11 colors its own frame, which follows the rounded corners. Windows 10 leaves
// a hidden-titlebar window without any frame, so the line is drawn inside the content.
type WindowOutline struct {
	drawn *mui.Signal[bool]
}

func NewWindowOutline() *WindowOutline {
	return &WindowOutline{drawn: mui.NewSignal(false)}
}

// Wrap adds the drawn outline above a window's content.
func (o *WindowOutline) Wrap(view func()) func() {
	return func() {
		view()
		mui.Show(o.drawn.Get, func() {
			mui.Overlay(func() {
				// Four strips rather than one bordered box, which would take the pointer
				// from the whole window. One physical pixel each: a DIP rounds to uneven
				// sides at fractional scales such as 150%.
				scale := mui.Current().Scale()
				strip := func(place func(px float32) s.Attr) {
					mui.Box().Style(s.Position(s.Absolute), s.Background(ColWindowOutline), s.Dynamic(func() s.Attr {
						return place(1 / max(scale.Get(), 1))
					}))
				}
				strip(func(px float32) s.Attr { return s.Of(s.Top(0), s.Left(0), s.Right(0), s.Height(px)) })
				strip(func(px float32) s.Attr { return s.Of(s.Bottom(0), s.Left(0), s.Right(0), s.Height(px)) })
				strip(func(px float32) s.Attr { return s.Of(s.Top(0), s.Bottom(0), s.Left(0), s.Width(px)) })
				strip(func(px float32) s.Attr { return s.Of(s.Top(0), s.Bottom(0), s.Right(0), s.Width(px)) })
			})
		})
	}
}

// Attach picks the outline for the window's system. Call it on the main thread.
func (o *WindowOutline) Attach(win *mygo.Window) {
	if !needsDrawnOutline(win.NativeHandle()) {
		return
	}
	o.drawn.Set(!win.IsMaximized())
	win.OnMaximize(func() { o.drawn.Set(false) })
	win.OnUnmaximize(func() { o.drawn.Set(true) })
}
