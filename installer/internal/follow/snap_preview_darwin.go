//go:build darwin

package follow

import "github.com/ebitengine/purego/objc"

const (
	nsWindowStyleMaskBorderless     uint64 = 0
	nsBackingStoreBuffered          uint64 = 2
	nsSnapPreviewWindowLevel        int64  = nsFloatingWindowLevel + 1
	nsCollectionCanJoinAllSpaces    uint64 = 1 << 0
	nsCollectionFullScreenAuxiliary uint64 = 1 << 8
)

// snapPreviewBar owns a tiny click-through Photoshop cyan-blue (#09A8F7) vertical guide bar
// shown strictly while dragging the companion window near a magnetic dock seam.
// All methods MUST be invoked on the macOS main thread.
type snapPreviewBar struct {
	win     objc.ID
	visible bool
	last    Rect
}

func (b *snapPreviewBar) show(api *darwinAPIs, r Rect, primaryH float64) {
	if api == nil || r.Empty() || api.clsNSWindow == 0 || api.clsNSColor == 0 {
		b.hide(api)
		return
	}
	appKitRect := quartzToAppKitRect(r, primaryH)
	if b.win == 0 {
		alloc := objc.Send[objc.ID](objc.ID(api.clsNSWindow), api.selAlloc)
		if alloc == 0 {
			return
		}
		win := objc.Send[objc.ID](
			alloc,
			api.selInitWithContentRect,
			appKitRect,
			nsWindowStyleMaskBorderless,
			nsBackingStoreBuffered,
			false,
		)
		if win == 0 {
			return
		}
		// Photoshop dock highlight cyan-blue (#09A8F7).
		color := objc.Send[objc.ID](
			objc.ID(api.clsNSColor),
			api.selColorWithSRGB,
			float64(9.0/255.0),
			float64(168.0/255.0),
			float64(247.0/255.0),
			float64(1.0),
		)
		if color != 0 {
			objc.Send[struct{}](win, api.selSetBackgroundColor, color)
		}
		objc.Send[struct{}](win, api.selSetOpaque, true)
		objc.Send[struct{}](win, api.selSetHasShadow, false)
		objc.Send[struct{}](win, api.selSetIgnoresMouseEvents, true)
		objc.Send[struct{}](win, api.selSetReleasedWhenClosed, false)
		objc.Send[struct{}](win, api.selSetLevel, nsSnapPreviewWindowLevel)
		objc.Send[struct{}](win, api.selSetCollectionBehavior, nsCollectionCanJoinAllSpaces|nsCollectionFullScreenAuxiliary)
		b.win = win
	}
	if !b.visible || b.last != r {
		b.last = r
		objc.Send[struct{}](b.win, api.selSetFrameDisplay, appKitRect, true)
		objc.Send[struct{}](b.win, api.selOrderFrontRegardless)
		b.visible = true
	}
}

func (b *snapPreviewBar) hide(api *darwinAPIs) {
	if b.win == 0 || !b.visible || api == nil {
		return
	}
	objc.Send[struct{}](b.win, api.selOrderOut, objc.ID(0))
	b.visible = false
	b.last = Rect{}
}

func (b *snapPreviewBar) destroy(api *darwinAPIs) {
	if b.win == 0 || api == nil {
		return
	}
	objc.Send[struct{}](b.win, api.selOrderOut, objc.ID(0))
	objc.Send[struct{}](b.win, api.selClose)
	b.win = 0
	b.visible = false
	b.last = Rect{}
}
