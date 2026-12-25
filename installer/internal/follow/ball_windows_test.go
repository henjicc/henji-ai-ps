//go:build windows

package follow

import (
	"runtime"
	"syscall"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	procCreateWindowExW = user32.NewProc("CreateWindowExW")
	procDestroyWindow   = user32.NewProc("DestroyWindow")
	procGetClientRect   = user32.NewProc("GetClientRect")
	procGetWindowRgnBox = user32.NewProc("GetWindowRgnBox")
)

func TestCollapsedPopupStyleAllowsCompactBallSize(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	cls, err := syscall.UTF16PtrFromString("STATIC")
	if err != nil {
		t.Fatal(err)
	}
	title, err := syscall.UTF16PtrFromString("henji-ball-test")
	if err != nil {
		t.Fatal(err)
	}
	const wsOverlappedStyle = wsCaption | wsSysMenu | wsThickFrame
	rawHwnd, _, callErr := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(cls)),
		uintptr(unsafe.Pointer(title)),
		wsOverlappedStyle,
		0, 0, 360, 680,
		0, 0, 0, 0,
	)
	if rawHwnd == 0 {
		t.Fatalf("CreateWindowExW failed: %v", callErr)
	}
	hwnd := windows.HWND(rawHwnd)
	defer procDestroyWindow.Call(uintptr(hwnd))

	const ballPx int32 = 52
	savedStyle := applyCollapsedPopupStyle(hwnd)
	if savedStyle&wsCaption == 0 || savedStyle&wsSysMenu == 0 {
		t.Fatalf("savedStyle = 0x%x, expected WS_CAPTION|WS_SYSMENU bits", savedStyle)
	}

	procSetWindowPos.Call(uintptr(hwnd), 0, 0, 0, uintptr(ballPx), uintptr(ballPx), swpNoMove|swpNoZOrder|swpNoActivate|swpFrameChanged)
	applyCircularRegion(hwnd, ballPx, ballPx)

	wr, ok := windowRect(hwnd)
	if !ok {
		t.Fatal("windowRect failed")
	}
	if wr.Width() != ballPx || wr.Height() != ballPx {
		t.Fatalf("collapsed window rect = %dx%d, want exact %dx%d (not OS caption min track width)", wr.Width(), wr.Height(), ballPx, ballPx)
	}
	var cr Rect
	procGetClientRect.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&cr)))
	if cr.Width() != ballPx || cr.Height() != ballPx {
		t.Fatalf("collapsed client rect = %dx%d, want exact %dx%d", cr.Width(), cr.Height(), ballPx, ballPx)
	}
	var rgnBox Rect
	rgnType, _, _ := procGetWindowRgnBox.Call(uintptr(hwnd), uintptr(unsafe.Pointer(&rgnBox)))
	if rgnType == 0 {
		t.Fatal("expected circular window region to be set")
	}
	if rgnBox.Left != 0 || rgnBox.Top != 0 || rgnBox.Right != ballPx || rgnBox.Bottom != ballPx {
		t.Fatalf("rgnBox = %+v, want (0,0)-(%d,%d)", rgnBox, ballPx, ballPx)
	}

	// Expanding clears region and restores original WS_CAPTION|WS_SYSMENU without mutating visibility.
	procSetWindowRgn.Call(uintptr(hwnd), 0, 1)
	restoreNormalFrameStyle(hwnd, savedStyle)
	procSetWindowPos.Call(uintptr(hwnd), 0, 0, 0, 360, 680, swpNoMove|swpNoZOrder|swpNoActivate|swpFrameChanged)

	afterStyle, _, _ := procGetWindowLongPtr.Call(uintptr(hwnd), gwlStyle)
	if afterStyle&wsPopup != 0 {
		t.Fatalf("restored style still has WS_POPUP: 0x%x", afterStyle)
	}
	if afterStyle&wsCaption == 0 || afterStyle&wsSysMenu == 0 {
		t.Fatalf("restored style missing WS_CAPTION|WS_SYSMENU: 0x%x", afterStyle)
	}
	if afterStyle&0x10000000 != 0 {
		t.Fatalf("restored style unexpectedly set WS_VISIBLE: 0x%x", afterStyle)
	}
}
