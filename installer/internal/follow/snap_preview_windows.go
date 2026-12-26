//go:build windows

package follow

import (
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procRegisterClassExW = user32.NewProc("RegisterClassExW")
	procCreateWindowExW  = user32.NewProc("CreateWindowExW")
	procDestroyWindow    = user32.NewProc("DestroyWindow")
	procDefWindowProcW   = user32.NewProc("DefWindowProcW")
	procShowWindow       = user32.NewProc("ShowWindow")
	procCreateSolidBrush = gdi32.NewProc("CreateSolidBrush")
)

const (
	wsExTransparent = 0x00000020
	wsExToolWindow  = 0x00000080
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

var (
	snapPreviewClassOnce sync.Once
	snapPreviewClassName *uint16
	snapPreviewBrush     uintptr
	snapPreviewProc      = syscall.NewCallback(func(hwnd uintptr, msg uint32, wp, lp uintptr) uintptr {
		r, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wp, lp)
		return r
	})
)

func ensureSnapPreviewClass() {
	snapPreviewClassOnce.Do(func() {
		name, err := windows.UTF16PtrFromString("HenjiSnapPreviewBar")
		if err != nil {
			return
		}
		// Photoshop dock highlight cyan-blue (#09A8F7 -> COLORREF 0x00F7A809).
		brush, _, _ := procCreateSolidBrush.Call(0x00F7A809)
		snapPreviewBrush = brush
		wc := wndClassExW{
			cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
			lpfnWndProc:   snapPreviewProc,
			hbrBackground: brush,
			lpszClassName: name,
		}
		if r, _, _ := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc))); r != 0 {
			snapPreviewClassName = name
		}
	})
}

// snapPreviewBar owns a tiny click-through Photoshop-blue vertical guide shown
// strictly while dragging the companion window near a magnetic dock edge.
type snapPreviewBar struct {
	hwnd    windows.HWND
	visible bool
	last    Rect
}

func (b *snapPreviewBar) show(r Rect) {
	if r.Empty() {
		b.hide()
		return
	}
	if b.hwnd == 0 {
		ensureSnapPreviewClass()
		if snapPreviewClassName == nil {
			return
		}
		exStyle := uintptr(wsExTopmost | wsExNoActivate | wsExTransparent | wsExToolWindow)
		h, _, _ := procCreateWindowExW.Call(
			exStyle,
			uintptr(unsafe.Pointer(snapPreviewClassName)),
			0,
			wsPopup,
			uintptr(r.Left), uintptr(r.Top), uintptr(r.Width()), uintptr(r.Height()),
			0, 0, 0, 0,
		)
		if h == 0 {
			return
		}
		b.hwnd = windows.HWND(h)
	}
	if !b.visible || b.last != r {
		b.last = r
		procSetWindowPos.Call(
			uintptr(b.hwnd), hwndTopmost,
			uintptr(r.Left), uintptr(r.Top), uintptr(r.Width()), uintptr(r.Height()),
			swpNoActivate,
		)
		if !b.visible {
			procShowWindow.Call(uintptr(b.hwnd), swShowNA)
			b.visible = true
		}
	}
}

func (b *snapPreviewBar) hide() {
	if b.hwnd == 0 || !b.visible {
		return
	}
	procShowWindow.Call(uintptr(b.hwnd), swHide)
	b.visible = false
	b.last = Rect{}
}

func (b *snapPreviewBar) destroy() {
	if b.hwnd != 0 {
		procDestroyWindow.Call(uintptr(b.hwnd))
		b.hwnd = 0
		b.visible = false
		b.last = Rect{}
	}
}
