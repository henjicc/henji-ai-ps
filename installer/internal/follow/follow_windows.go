//go:build windows

package follow

import (
	"runtime"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32                = windows.NewLazySystemDLL("user32.dll")
	procSetWinEventHook   = user32.NewProc("SetWinEventHook")
	procUnhookWinEvent    = user32.NewProc("UnhookWinEvent")
	procGetMessage        = user32.NewProc("GetMessageW")
	procPeekMessage       = user32.NewProc("PeekMessageW")
	procPostThreadMessage = user32.NewProc("PostThreadMessageW")
	procGetWindowRect     = user32.NewProc("GetWindowRect")
	procSetWindowPos      = user32.NewProc("SetWindowPos")
	procIsIconic          = user32.NewProc("IsIconic")
	procGetWindow         = user32.NewProc("GetWindow")
	procShowWindowAsync   = user32.NewProc("ShowWindowAsync")
)

const (
	eventForeground    = 0x0003
	eventMoveSizeEnd   = 0x000B
	eventMinimizeStart = 0x0016
	eventMinimizeEnd   = 0x0017
	eventDestroy       = 0x8001
	eventShow          = 0x8002
	eventLocation      = 0x800B

	wmQuit   = 0x0012
	wmTarget = 0x8000 // WM_APP

	swpNoSize      = 0x0001
	swpNoMove      = 0x0002
	swpNoZOrder    = 0x0004
	swpNoActivate  = 0x0010
	swpAsync       = 0x4000
	gwHwndPrev     = 3
	hwndTopmost    = ^uintptr(0)
	hwndNotTopmost = ^uintptr(1)
	swHide         = 0
	swShowNA       = 8
)

// Follower owns a thread that listens to window events. The window is never made a child
// or owned window of Photoshop: that would tie their input queues, so a busy Photoshop
// would freeze this app too.
type Follower struct {
	thread uint32
	self   windows.HWND
	host   windows.HWND
	att    offset
	hidden bool
	pid    atomic.Uint32
}

// active is read by the hook callback, which carries no user data; one follower runs at a time.
var active atomic.Pointer[Follower]

var hookCallback = syscall.NewCallback(func(_, event uintptr, hwnd windows.HWND, object, child, _, _ uintptr) uintptr {
	if f := active.Load(); f != nil && int32(object) == 0 && int32(child) == 0 {
		f.onEvent(uint32(event), hwnd)
	}
	return 0
})

// Start follows no one until SetTarget names a Photoshop process.
func Start(window uintptr) *Follower {
	f := &Follower{self: windows.HWND(window)}
	ready := make(chan struct{})
	go f.run(ready)
	<-ready
	return f
}

// SetTarget switches to the Photoshop process pid; 0 lets the window float freely.
func (f *Follower) SetTarget(pid int) {
	f.pid.Store(uint32(pid))
	procPostThreadMessage.Call(uintptr(f.thread), wmTarget, 0, 0)
}

func (f *Follower) Stop() { procPostThreadMessage.Call(uintptr(f.thread), wmQuit, 0, 0) }

func (f *Follower) run(ready chan struct{}) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	f.thread = windows.GetCurrentThreadId()
	active.Store(f)
	defer active.CompareAndSwap(f, nil)

	var msg struct {
		hwnd           windows.HWND
		message        uint32
		wParam, lParam uintptr
		time           uint32
		x, y           int32
		private        uint32
	}
	// Creates the thread's message queue, so that messages posted right away are not lost.
	procPeekMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 0)
	for _, r := range [][2]uintptr{
		{eventForeground, eventForeground}, {eventMoveSizeEnd, eventMoveSizeEnd},
		{eventMinimizeStart, eventMinimizeEnd}, {eventDestroy, eventShow}, {eventLocation, eventLocation},
	} {
		if h, _, _ := procSetWinEventHook.Call(r[0], r[1], 0, hookCallback, 0, 0, 0); h != 0 {
			defer procUnhookWinEvent.Call(h)
		}
	}
	close(ready)
	for {
		r, _, _ := procGetMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(r) <= 0 {
			return
		}
		if msg.message == wmTarget {
			f.retarget()
		}
	}
}

func (f *Follower) retarget() {
	f.host = 0
	if pid := f.pid.Load(); pid != 0 {
		f.host = mainWindow(pid)
	}
	f.att = offset{}
	if f.host != 0 {
		f.reattach()
	}
	f.refresh(windows.GetForegroundWindow())
}

func (f *Follower) onEvent(event uint32, hwnd windows.HWND) {
	// The bridge connects while Photoshop is still starting, before its main window shows.
	if f.host == 0 && (event == eventShow || event == eventForeground) {
		if pid := f.pid.Load(); pid != 0 && processOf(hwnd) == pid && mainWindow(pid) != 0 {
			f.retarget()
			return
		}
	}
	switch event {
	case eventForeground:
		f.refresh(hwnd)
	case eventMinimizeStart, eventMinimizeEnd:
		if hwnd == f.host {
			f.refresh(windows.GetForegroundWindow())
		}
	case eventMoveSizeEnd:
		if hwnd == f.self && f.host != 0 {
			f.reattach()
			f.align()
		}
	case eventLocation:
		if hwnd == f.host {
			f.align()
		}
	case eventDestroy:
		if hwnd == f.host {
			f.host = 0
			f.refresh(windows.GetForegroundWindow())
		}
	}
}

func (f *Follower) reattach() {
	win, ok1 := windowRect(f.self)
	host, ok2 := windowRect(f.host)
	if ok1 && ok2 {
		f.att = attach(win, host)
	}
}

// align moves the window along with Photoshop when it is attached to one of its edges.
func (f *Follower) align() {
	if f.att.edge == EdgeNone || iconic(f.host) {
		return
	}
	host, ok := windowRect(f.host)
	if !ok {
		return
	}
	x, y := f.att.position(host)
	procSetWindowPos.Call(uintptr(f.self), 0, uintptr(x), uintptr(y), 0, 0, swpNoSize|swpNoActivate|swpAsync|swpNoZOrder)
}

// refresh shows the window above Photoshop, but never above other apps.
func (f *Follower) refresh(foreground windows.HWND) {
	if f.host == 0 {
		f.show(true)
		f.setZ(hwndNotTopmost)
		return
	}
	if iconic(f.host) {
		f.show(false)
		return
	}
	f.show(true)
	if pid := processOf(foreground); pid == f.pid.Load() || pid == windows.GetCurrentProcessId() {
		f.setZ(hwndTopmost)
		return
	}
	// Leaving the topmost band puts a window above every normal one, so slot it back in just above Photoshop.
	f.setZ(hwndNotTopmost)
	above, _, _ := procGetWindow.Call(uintptr(f.host), gwHwndPrev)
	if above != 0 && windows.HWND(above) != f.self {
		f.setZ(above)
	}
}

func (f *Follower) setZ(after uintptr) {
	procSetWindowPos.Call(uintptr(f.self), after, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate|swpAsync)
}

func (f *Follower) show(visible bool) {
	if visible == !f.hidden {
		return // keep a window the user closed or minimized as it is
	}
	f.hidden = !visible
	cmd := uintptr(swShowNA)
	if !visible {
		cmd = swHide
	}
	procShowWindowAsync.Call(uintptr(f.self), cmd)
}

func processOf(h windows.HWND) (pid uint32) {
	windows.GetWindowThreadProcessId(h, &pid)
	return pid
}

func iconic(h windows.HWND) bool {
	r, _, _ := procIsIconic.Call(uintptr(h))
	return r != 0
}

func windowRect(h windows.HWND) (r Rect, ok bool) {
	n, _, _ := procGetWindowRect.Call(uintptr(h), uintptr(unsafe.Pointer(&r)))
	return r, n != 0
}

func mainWindow(pid uint32) (found windows.HWND) {
	search := &windowSearch{pid: pid}
	_ = windows.EnumWindows(enumCallback, unsafe.Pointer(search))
	return search.found
}

type windowSearch struct {
	pid   uint32
	found windows.HWND
}

var enumCallback = syscall.NewCallback(func(h windows.HWND, param *windowSearch) uintptr {
	if processOf(h) != param.pid || !windows.IsWindowVisible(h) {
		return 1
	}
	var name [64]uint16
	n, _ := windows.GetClassName(h, &name[0], int32(len(name)))
	if windows.UTF16ToString(name[:n]) != "Photoshop" {
		return 1
	}
	param.found = h
	return 0
})
