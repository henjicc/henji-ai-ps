//go:build windows

package follow

import (
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
)

var (
	user32                  = windows.NewLazySystemDLL("user32.dll")
	gdi32                   = windows.NewLazySystemDLL("gdi32.dll")
	dwmapi                  = windows.NewLazySystemDLL("dwmapi.dll")
	procSetWinEventHook     = user32.NewProc("SetWinEventHook")
	procUnhookWinEvent      = user32.NewProc("UnhookWinEvent")
	procGetMessage          = user32.NewProc("GetMessageW")
	procPeekMessage         = user32.NewProc("PeekMessageW")
	procPostThreadMessage   = user32.NewProc("PostThreadMessageW")
	procGetWindowRect       = user32.NewProc("GetWindowRect")
	procGetClientRect       = user32.NewProc("GetClientRect")
	procClientToScreen      = user32.NewProc("ClientToScreen")
	procEnumChildWindows    = user32.NewProc("EnumChildWindows")
	procGetParent           = user32.NewProc("GetParent")
	procGetGUIThreadInfo    = user32.NewProc("GetGUIThreadInfo")
	procSetWindowPos        = user32.NewProc("SetWindowPos")
	procIsIconic            = user32.NewProc("IsIconic")
	procIsWindow            = user32.NewProc("IsWindow")
	procGetWindow           = user32.NewProc("GetWindow")
	procShowWindowAsync     = user32.NewProc("ShowWindowAsync")
	procSetForegroundWindow = user32.NewProc("SetForegroundWindow")
	procBringWindowToTop    = user32.NewProc("BringWindowToTop")
	procAttachThreadInput   = user32.NewProc("AttachThreadInput")
	procGetWindowLongPtr    = user32.NewProc("GetWindowLongPtrW")
	procSetWindowLongPtr    = user32.NewProc("SetWindowLongPtrW")
	procSetTimer            = user32.NewProc("SetTimer")
	procKillTimer           = user32.NewProc("KillTimer")
	procMonitorFromWindow   = user32.NewProc("MonitorFromWindow")
	procGetMonitorInfo      = user32.NewProc("GetMonitorInfoW")
	procEnumDisplayMonitors = user32.NewProc("EnumDisplayMonitors")
	procGetDpiForWindow     = user32.NewProc("GetDpiForWindow")
	procSetWindowRgn        = user32.NewProc("SetWindowRgn")
	procGetCursorPos        = user32.NewProc("GetCursorPos")
	procGetAsyncKeyState    = user32.NewProc("GetAsyncKeyState")
	procIsHungAppWindow     = user32.NewProc("IsHungAppWindow")
	procCreateEllipticRgn   = gdi32.NewProc("CreateEllipticRgn")
	procDeleteObject        = gdi32.NewProc("DeleteObject")
	procDwmGetWindowAttr    = dwmapi.NewProc("DwmGetWindowAttribute")
	procDwmSetWindowAttr    = dwmapi.NewProc("DwmSetWindowAttribute")
)

const (
	eventForeground    = 0x0003
	eventMoveSizeEnd   = 0x000B
	eventMinimizeStart = 0x0016
	eventMinimizeEnd   = 0x0017
	eventDestroy       = 0x8001
	eventShow          = 0x8002
	eventLocation      = 0x800B

	wmQuit            = 0x0012
	wmTimer           = 0x0113
	wmTarget          = 0x8000 // WM_APP
	wmPresent         = 0x8001
	wmFocusPS         = 0x8002
	wmRestore         = 0x8003
	wmToggleDock      = 0x8004
	wmActivateText    = 0x8005
	wmRestorePSFocus  = 0x8006
	wmSetCollapsed    = 0x8007
	wmBallDragBegin   = 0x8008
	wmBallDragUpdate  = 0x8009
	wmBallDragEnd     = 0x800A
	wmMoveSizeEnd     = 0x800B

	dwmwaExtendedFrameBounds    = 9
	dwmwaWindowCornerPreference = 33
	dwmwcpDoNotRound            = 1
	dwmwcpRound                 = 2

	gwlStyle                = ^uintptr(15) // -16
	wsPopup                 = 0x80000000
	wsCaption               = 0x00C00000
	wsSysMenu               = 0x00080000
	wsThickFrame            = 0x00040000
	wsMinimizeBox           = 0x00020000
	wsMaximizeBox           = 0x00010000
	collapsedFrameStyleMask = wsPopup | wsCaption | wsSysMenu | wsThickFrame | wsMinimizeBox | wsMaximizeBox

	gwlExStyle     = ^uintptr(19) // -20
	wsExTopmost    = 0x00000008
	wsExNoActivate = 0x08000000

	swpNoSize       = 0x0001
	swpNoMove       = 0x0002
	swpNoZOrder     = 0x0004
	swpNoActivate   = 0x0010
	swpFrameChanged = 0x0020
	swpAsync        = 0x4000
	gwHwndPrev     = 3
	gwOwner        = 4
	hwndTopmost    = ^uintptr(0)
	hwndNotTopmost = ^uintptr(1)
	swHide         = 0
	swShow         = 5
	swShowNA       = 8
	swRestore      = 9

	// Lightweight Z-order / visibility self-healing interval (heals Windows 10/11
	// dropped EVENT_SYSTEM_FOREGROUND after Alt+Tab cancel, taskbar/Start overlay,
	// or minimize-restore races; zero SetWindowPos calls when already consistent).
	reconcileIntervalMs    = 200
	restoreFocusPollMs     = 35
	vkLButton              = 0x01
	vkRButton              = 0x02
	vkMButton              = 0x04

	monitorDefaultToNearest = 2
	monitorInfoPrimaryFlag  = 1

	guiInMenuMode    = 0x0004
	guiPopupMenuMode = 0x0010
)

type guiThreadInfo struct {
	cbSize        uint32
	flags         uint32
	hwndActive    windows.HWND
	hwndFocus     windows.HWND
	hwndCapture   windows.HWND
	hwndMenuOwner windows.HWND
	hwndMoveSize  windows.HWND
	hwndCaret     windows.HWND
	rcCaret       Rect
}

type monitorInfo struct {
	cbSize    uint32
	rcMonitor Rect
	rcWork    Rect
	dwFlags   uint32
}

type point32 struct {
	X, Y int32
}

// Follower owns a thread that listens to window events. The window is never made a child
// or owned window of Photoshop: that would tie their input queues, so a busy Photoshop
// would freeze this app too.
type Follower struct {
	thread         uint32
	self           windows.HWND
	host           windows.HWND
	att            offset
	hidden         bool
	userPositioned bool
	pid            atomic.Uint32
	lastEdge       atomic.Int32
	collapsed      atomic.Bool

	savedLogicalW      int
	savedLogicalH      int
	savedFloatH        int32
	lastWorkspace      Rect
	preview            snapPreviewBar
	thirdPartyNotified bool
	savedFrameStyle    uintptr
	hasSavedFrameStyle bool
	ballLogicalDip     int
	lastBallDPI        uint32
	ballDragActive     bool
	dragAnchorWinX     int32
	dragAnchorWinY     int32
	dragAnchorCurX      int32
	dragAnchorCurY      int32
	reconcileTimerID    uintptr
	restoreTimerID      uintptr
	pendingRestoreFocus bool
	restoreReleaseArmed bool

	mu                     sync.Mutex
	onStateChange          func(WindowState)
	onDockChange           func(Edge)
	onCollapsedChange      func(bool)
	onBeforeActivate       func()
	onThirdPartyForeground func(uint32)
	onForegroundReturn     func()
	pendingState           *WindowState
	activateWaiter         []chan bool
	collapseWaiter         []chan bool
	done                   chan struct{}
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
	f := &Follower{
		self: windows.HWND(window),
		done: make(chan struct{}),
	}
	ready := make(chan struct{})
	go f.run(ready)
	<-ready
	return f
}

// SetOnStateChange registers a callback invoked whenever the user finishes moving or resizing the companion.
func (f *Follower) SetOnStateChange(fn func(WindowState)) {
	f.mu.Lock()
	f.onStateChange = fn
	f.mu.Unlock()
}

// SetOnDockChange registers a callback invoked whenever the docked edge changes (docked vs floating).
func (f *Follower) SetOnDockChange(fn func(Edge)) {
	f.mu.Lock()
	f.onDockChange = fn
	f.mu.Unlock()
}

// SelfThreadID returns the Win32 UI thread ID that owns the companion window.
func (f *Follower) SelfThreadID() uint32 {
	if f.self == 0 {
		return 0
	}
	var pid uint32
	tid, err := windows.GetWindowThreadProcessId(f.self, &pid)
	if err != nil {
		return 0
	}
	return tid
}

// SelfHWND returns the native Win32 HWND of the companion window.
func (f *Follower) SelfHWND() uintptr {
	return uintptr(f.self)
}

// SetActivationHooks registers callbacks used to coordinate the Photoshop deactivation shield:
//   - onBeforeActivate fires synchronously just before SetForegroundWindow(self)
//   - onThirdPartyForeground fires asynchronously when foreground switches to a third-party app
func (f *Follower) SetActivationHooks(onBeforeActivate func(), onThirdPartyForeground func(fgTid uint32)) {
	f.mu.Lock()
	f.onBeforeActivate = onBeforeActivate
	f.onThirdPartyForeground = onThirdPartyForeground
	f.mu.Unlock()
}

// SetOnForegroundReturn registers a callback fired asynchronously when foreground
// returns to Photoshop or the companion after another application was active or hidden.
func (f *Follower) SetOnForegroundReturn(fn func()) {
	f.mu.Lock()
	f.onForegroundReturn = fn
	f.mu.Unlock()
}

// SetWorkspaceHint and SetWorkspaceRequester are no-ops on Windows where Win32
// EnumChildWindows directly reads Photoshop's OWL.Dock rectangles.
func (*Follower) SetWorkspaceHint(Rect, Rect)  {}
func (*Follower) SetWorkspaceRequester(func()) {}

// DockEdge returns the currently active dock edge (EdgeNone when floating freely).
func (f *Follower) DockEdge() Edge {
	return Edge(f.lastEdge.Load())
}

// ToggleDock snaps the window flush to Photoshop's nearest edge when floating, or detaches when docked.
func (f *Follower) ToggleDock() {
	procPostThreadMessage.Call(uintptr(f.thread), wmToggleDock, 0, 0)
}

// IsCollapsed reports whether the companion window is currently shrunk to a floating ball.
func (f *Follower) IsCollapsed() bool {
	return f.collapsed.Load()
}

// SetCustomCollapsed informs the follower that the native GPU shell is managing
// its own transparent collapsed floating ball geometry without GDI SetWindowRgn.
func (f *Follower) SetCustomCollapsed(collapsed bool) {
	f.collapsed.Store(collapsed)
	if collapsed {
		f.setAttachment(offset{})
		f.RestoreHostFocus()
	}
}

// SetOnCollapsedChange registers a callback invoked when collapsed state toggles.
func (f *Follower) SetOnCollapsedChange(fn func(bool)) {
	f.mu.Lock()
	f.onCollapsedChange = fn
	f.mu.Unlock()
}

// SetCollapsed shrinks the companion into a circular floating ball or expands it back to full panel size.
func (f *Follower) SetCollapsed(collapsed bool, ballDip int) bool {
	if ballDip <= 0 {
		ballDip = 52
	}
	select {
	case <-f.done:
		return f.collapsed.Load()
	default:
	}
	done := make(chan bool, 1)
	f.mu.Lock()
	f.collapseWaiter = append(f.collapseWaiter, done)
	f.mu.Unlock()
	flag := uintptr(0)
	if collapsed {
		flag = 1
	}
	if r, _, _ := procPostThreadMessage.Call(uintptr(f.thread), wmSetCollapsed, flag, uintptr(ballDip)); r == 0 {
		f.removeCollapseWaiter(done)
		return f.collapsed.Load()
	}
	select {
	case actual := <-done:
		return actual
	case <-f.done:
		return f.collapsed.Load()
	}
}

func (f *Follower) removeCollapseWaiter(target chan bool) {
	f.mu.Lock()
	for i, ch := range f.collapseWaiter {
		if ch == target {
			f.collapseWaiter = append(f.collapseWaiter[:i], f.collapseWaiter[i+1:]...)
			break
		}
	}
	f.mu.Unlock()
}

func (f *Follower) removeActivateWaiter(target chan bool) {
	f.mu.Lock()
	for i, ch := range f.activateWaiter {
		if ch == target {
			f.activateWaiter = append(f.activateWaiter[:i], f.activateWaiter[i+1:]...)
			break
		}
	}
	f.mu.Unlock()
}

// BeginBallDrag captures the current window and cursor anchor for flicker-free floating ball dragging.
func (f *Follower) BeginBallDrag() {
	procPostThreadMessage.Call(uintptr(f.thread), wmBallDragBegin, 0, 0)
}

// UpdateBallDrag moves the collapsed floating ball directly to follow the physical cursor position.
func (f *Follower) UpdateBallDrag() {
	procPostThreadMessage.Call(uintptr(f.thread), wmBallDragUpdate, 0, 0)
}

// EndBallDrag finishes floating ball dragging and clamps the ball onto visible monitors.
func (f *Follower) EndBallDrag() {
	procPostThreadMessage.Call(uintptr(f.thread), wmBallDragEnd, 0, 0)
}

// NotifyMoveSizeEnd informs the follower that a custom frameless drag or resize completed
// so edge docking and persisted window geometry update immediately.
func (f *Follower) NotifyMoveSizeEnd() {
	procPostThreadMessage.Call(uintptr(f.thread), wmMoveSizeEnd, 0, 0)
}

// Restore applies saved geometry & dock preferences clamped onto currently attached displays.
func (f *Follower) Restore(st WindowState) {
	cp := st
	f.mu.Lock()
	f.pendingState = &cp
	f.mu.Unlock()
	procPostThreadMessage.Call(uintptr(f.thread), wmRestore, 0, 0)
}

// Present ensures the companion window is visible, restored from minimized, on-screen, and focused.
func (f *Follower) Present() {
	procPostThreadMessage.Call(uintptr(f.thread), wmPresent, 0, 0)
}

// FocusHost returns keyboard focus to Photoshop's main window when attached.
func (f *Follower) FocusHost() {
	procPostThreadMessage.Call(uintptr(f.thread), wmFocusPS, 0, 0)
}

// ActivateForTextInput ensures the companion window can receive keyboard input and
// transitions it from WS_EX_NOACTIVATE background to foreground when needed.
// Returns true ONLY when an actual activation transition occurred (false if already active).
func (f *Follower) ActivateForTextInput() bool {
	select {
	case <-f.done:
		return false
	default:
	}
	done := make(chan bool, 1)
	f.mu.Lock()
	f.activateWaiter = append(f.activateWaiter, done)
	f.mu.Unlock()
	if r, _, _ := procPostThreadMessage.Call(uintptr(f.thread), wmActivateText, 0, 0); r == 0 {
		f.removeActivateWaiter(done)
		return false
	}
	select {
	case changed := <-done:
		return changed
	case <-f.done:
		return false
	}
}

// RestoreHostFocus re-enables non-activating tool-window mode and, if the companion
// currently holds foreground activation, returns foreground activation to Photoshop
// so selection marching ants stay visible immediately.
func (f *Follower) RestoreHostFocus() {
	procPostThreadMessage.Call(uintptr(f.thread), wmRestorePSFocus, 0, 0)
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
	defer func() {
		f.preview.destroy()
		active.CompareAndSwap(f, nil)
		f.mu.Lock()
		cWaiters := f.collapseWaiter
		f.collapseWaiter = nil
		aWaiters := f.activateWaiter
		f.activateWaiter = nil
		f.mu.Unlock()
		curCollapsed := f.collapsed.Load()
		for _, ch := range cWaiters {
			select {
			case ch <- curCollapsed:
			default:
			}
		}
		for _, ch := range aWaiters {
			select {
			case ch <- false:
			default:
			}
		}
		close(f.done)
	}()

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
	if timerID, _, _ := procSetTimer.Call(0, 0, reconcileIntervalMs, 0); timerID != 0 {
		f.reconcileTimerID = timerID
		defer procKillTimer.Call(0, timerID)
	}
	defer f.cancelPendingRestoreFocus()
	close(ready)
	for {
		r, _, _ := procGetMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(r) <= 0 {
			return
		}
		switch msg.message {
		case wmTimer:
			if f.restoreTimerID != 0 && msg.wParam == f.restoreTimerID {
				f.onRestoreFocusTimer()
			} else {
				f.onTimer()
			}
		case wmTarget:
			f.retarget()
		case wmPresent:
			f.presentSelf()
		case wmFocusPS:
			if f.host != 0 {
				f.setNoActivate(true)
				if !iconic(f.host) {
					procSetForegroundWindow.Call(uintptr(f.host))
				}
			}
		case wmActivateText:
			f.applyActivateForTextInput()
		case wmRestorePSFocus:
			f.applyRestoreHostFocus()
		case wmRestore:
			f.applyRestore()
		case wmToggleDock:
			f.applyToggleDock()
		case wmSetCollapsed:
			f.applySetCollapsed(msg.wParam != 0, int(msg.lParam))
		case wmBallDragBegin:
			f.applyBallDragBegin()
		case wmBallDragUpdate:
			f.applyBallDragUpdate()
		case wmBallDragEnd:
			f.applyBallDragEnd()
		case wmMoveSizeEnd:
			f.onEvent(eventMoveSizeEnd, f.self)
		}
	}
}

func (f *Follower) applyRestore() {
	f.mu.Lock()
	st := f.pendingState
	f.pendingState = nil
	f.mu.Unlock()
	if st == nil {
		return
	}
	win, ok := windowRect(f.self)
	if !ok {
		return
	}
	w, h := win.Width(), win.Height()
	if st.FloatHeight >= 460 {
		dpi := windowDPI(f.self)
		f.savedFloatH = int32((uint64(st.FloatHeight)*uint64(dpi) + 48) / 96)
	}
	if st.HasPos {
		f.userPositioned = true
		works, primary := listMonitorWorkAreas()
		nx, ny := NormalizeRestoredOrigin(st.X, st.Y, w, h, works, primary)
		procSetWindowPos.Call(uintptr(f.self), 0, uintptr(nx), uintptr(ny), 0, 0, swpNoSize|swpNoActivate|swpAsync|swpNoZOrder)
	}
	if st.DockEdge != EdgeNone {
		o := offset{edge: st.DockEdge, inside: st.DockInside, dy: st.DockOffsetY}
		switch o.edge {
		case EdgeRight:
			if o.inside {
				o.dx = -w
			}
		case EdgeLeft:
			if !o.inside {
				o.dx = -w
			}
		}
		f.setAttachment(o)
		if f.host != 0 {
			f.align()
		}
	}
}

func (f *Follower) setAttachment(o offset) {
	f.att = o
	prev := Edge(f.lastEdge.Swap(int32(o.edge)))
	if prev != o.edge {
		f.mu.Lock()
		cb := f.onDockChange
		f.mu.Unlock()
		if cb != nil {
			go cb(o.edge)
		}
	}
}

func (f *Follower) applyToggleDock() {
	if f.collapsed.Load() {
		return
	}
	if f.host == 0 {
		f.setAttachment(offset{})
		return
	}
	win, ok1 := windowRect(f.self)
	host, ok2 := visibleWindowRect(f.host)
	if !ok1 || !ok2 {
		return
	}
	if f.att.edge != EdgeNone {
		// Undock back into floating card mode, restoring pre-dock comfortable height.
		f.userPositioned = true
		wasEdge := f.att.edge
		wasInside := f.att.inside
		f.setAttachment(offset{})
		nx, ny := win.Left, win.Top
		nh := win.Height()
		if f.savedFloatH >= 400 && f.savedFloatH < nh {
			nh = f.savedFloatH
		}
		f.savedFloatH = 0
		if wasInside {
			if wasEdge == EdgeRight {
				nx -= 24
			} else if wasEdge == EdgeLeft {
				nx += 24
			}
			ny += 24
		}
		works, primary := listMonitorWorkAreas()
		nx, ny = NormalizeRestoredOrigin(nx, ny, win.Width(), nh, works, primary)
		procSetWindowPos.Call(uintptr(f.self), 0, uintptr(nx), uintptr(ny), uintptr(win.Width()), uintptr(nh), swpNoActivate|swpNoZOrder)
		f.emitState()
		return
	}

	hostMon, hostWork := monitorRectsForWindow(f.host)
	allWorks, _ := listMonitorWorkAreas()
	dpi := windowDPI(f.host)
	next := ToggleDockOffset(f.att, win, host, hostMon, hostWork, allWorks, dpi)
	if f.savedFloatH == 0 {
		f.savedFloatH = win.Height()
	}
	f.userPositioned = true
	f.setAttachment(next)
	if next.edge != EdgeNone {
		f.align()
	}
	f.emitState()
}

func (f *Follower) applySetCollapsed(collapse bool, ballDip int) {
	defer func() {
		state := f.collapsed.Load()
		f.mu.Lock()
		waiters := f.collapseWaiter
		f.collapseWaiter = nil
		cb := f.onCollapsedChange
		f.mu.Unlock()
		for _, ch := range waiters {
			ch <- state
			close(ch)
		}
		if cb != nil {
			go cb(state)
		}
	}()
	if f.self == 0 {
		return
	}
	if ballDip <= 0 {
		ballDip = 52
	}
	if collapse {
		if f.collapsed.Load() {
			return
		}
		win, ok := windowRect(f.self)
		if !ok {
			return
		}
		vis, okVis := visibleWindowRect(f.self)
		if !okVis {
			vis = win
		}
		dpi := windowDPI(f.self)
		logW := int((int64(win.Width())*96 + int64(dpi)/2) / int64(dpi))
		logH := int((int64(win.Height())*96 + int64(dpi)/2) / int64(dpi))
		if logW < 300 {
			logW = 360
		}
		if logH < 460 {
			logH = 680
		}
		f.savedLogicalW = logW
		f.savedLogicalH = logH
		f.ballLogicalDip = ballDip
		f.emitState()

		f.collapsed.Store(true)
		f.ballDragActive = false
		f.userPositioned = true
		f.setAttachment(offset{})

		// Switch from WS_CAPTION overlapped style to WS_POPUP so Windows does not clamp
		// the 52 DIP floating ball width to the caption minimum (~69-136 DIPs).
		savedStyle := applyCollapsedPopupStyle(f.self)
		if !f.hasSavedFrameStyle {
			f.savedFrameStyle = savedStyle
			f.hasSavedFrameStyle = true
		}

		ballPx := int32((uint64(ballDip)*uint64(dpi) + 48) / 96)
		if ballPx < 36 {
			ballPx = 36
		}
		f.lastBallDPI = dpi
		bx := vis.Right - ballPx
		by := vis.Top
		works, primary := listMonitorWorkAreas()
		bx, by = NormalizeRestoredOrigin(bx, by, ballPx, ballPx, works, primary)
		procSetWindowPos.Call(uintptr(f.self), 0, uintptr(bx), uintptr(by), uintptr(ballPx), uintptr(ballPx), swpNoZOrder|swpNoActivate|swpFrameChanged)
		applyCircularRegion(f.self, ballPx, ballPx)
		f.applyRestoreHostFocus()
		return
	}

	if !f.collapsed.Load() {
		return
	}
	ball, ok := windowRect(f.self)
	f.collapsed.Store(false)
	f.ballDragActive = false
	procSetWindowRgn.Call(uintptr(f.self), 0, 1)
	if f.hasSavedFrameStyle {
		restoreNormalFrameStyle(f.self, f.savedFrameStyle)
		f.hasSavedFrameStyle = false
	} else {
		setCornerPreference(f.self, dwmwcpRound)
	}

	dpi := windowDPI(f.self)
	logW := f.savedLogicalW
	logH := f.savedLogicalH
	if logW < 300 {
		logW = 360
	}
	if logH < 460 {
		logH = 680
	}
	expW := int32((uint64(logW)*uint64(dpi) + 48) / 96)
	expH := int32((uint64(logH)*uint64(dpi) + 48) / 96)
	works, primary := listMonitorWorkAreas()
	var nx, ny int32
	if ok {
		_, curWork := monitorRectsForWindow(f.self)
		ballMidX := (ball.Left + ball.Right) / 2
		if !curWork.Empty() && ballMidX < (curWork.Left+curWork.Right)/2 {
			nx = ball.Left
		} else {
			nx = ball.Right - expW
		}
		ny = ball.Top
	} else {
		nx = primary.Right - expW - 24
		ny = primary.Top + 60
	}
	nx, ny = NormalizeRestoredOrigin(nx, ny, expW, expH, works, primary)
	procSetWindowPos.Call(uintptr(f.self), 0, uintptr(nx), uintptr(ny), uintptr(expW), uintptr(expH), swpNoZOrder|swpNoActivate|swpFrameChanged)
	f.emitState()
}

func setCornerPreference(h windows.HWND, pref int32) {
	if h == 0 || procDwmSetWindowAttr.Find() != nil {
		return
	}
	procDwmSetWindowAttr.Call(uintptr(h), dwmwaWindowCornerPreference, uintptr(unsafe.Pointer(&pref)), unsafe.Sizeof(pref))
}

func applyCollapsedPopupStyle(h windows.HWND) uintptr {
	curStyle, _, _ := procGetWindowLongPtr.Call(uintptr(h), gwlStyle)
	saved := curStyle & collapsedFrameStyleMask
	popupStyle := (curStyle &^ collapsedFrameStyleMask) | wsPopup
	if popupStyle != curStyle {
		procSetWindowLongPtr.Call(uintptr(h), gwlStyle, popupStyle)
	}
	setCornerPreference(h, dwmwcpDoNotRound)
	return saved
}

func restoreNormalFrameStyle(h windows.HWND, savedFrameStyle uintptr) {
	curStyle, _, _ := procGetWindowLongPtr.Call(uintptr(h), gwlStyle)
	restored := (curStyle &^ collapsedFrameStyleMask) | (savedFrameStyle & collapsedFrameStyleMask)
	if restored != curStyle {
		procSetWindowLongPtr.Call(uintptr(h), gwlStyle, restored)
	}
	setCornerPreference(h, dwmwcpRound)
}

func applyCircularRegion(h windows.HWND, fallbackW, fallbackH int32) {
	w, hPx := fallbackW, fallbackH
	if actual, ok := windowRect(h); ok && actual.Width() > 0 && actual.Height() > 0 {
		w, hPx = actual.Width(), actual.Height()
	}
	// GDI CreateEllipticRgn excludes the right/bottom edges, so (0, 0, w+1, h+1)
	// produces an exact [0..w-1] x [0..h-1] circular region covering the full window.
	if hrgn, _, _ := procCreateEllipticRgn.Call(0, 0, uintptr(w+1), uintptr(hPx+1)); hrgn != 0 {
		if r, _, _ := procSetWindowRgn.Call(uintptr(h), hrgn, 1); r == 0 {
			procDeleteObject.Call(hrgn)
		}
	}
}

func (f *Follower) applyBallDragBegin() {
	if f.self == 0 {
		return
	}
	win, ok := windowRect(f.self)
	if !ok {
		return
	}
	var pt point32
	if r, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt))); r == 0 {
		return
	}
	f.dragAnchorWinX = win.Left
	f.dragAnchorWinY = win.Top
	f.dragAnchorCurX = pt.X
	f.dragAnchorCurY = pt.Y
	f.ballDragActive = true
}

func (f *Follower) applyBallDragUpdate() {
	if !f.ballDragActive || f.self == 0 {
		return
	}
	var pt point32
	if r, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt))); r == 0 {
		return
	}
	nx := f.dragAnchorWinX + (pt.X - f.dragAnchorCurX)
	ny := f.dragAnchorWinY + (pt.Y - f.dragAnchorCurY)
	procSetWindowPos.Call(uintptr(f.self), 0, uintptr(nx), uintptr(ny), 0, 0, swpNoSize|swpNoZOrder|swpNoActivate)
	if f.collapsed.Load() && f.ballLogicalDip > 0 {
		dpi := windowDPI(f.self)
		if dpi != f.lastBallDPI {
			f.lastBallDPI = dpi
			ballPx := int32((uint64(f.ballLogicalDip)*uint64(dpi) + 48) / 96)
			if ballPx < 36 {
				ballPx = 36
			}
			procSetWindowPos.Call(uintptr(f.self), 0, 0, 0, uintptr(ballPx), uintptr(ballPx), swpNoMove|swpNoZOrder|swpNoActivate)
			applyCircularRegion(f.self, ballPx, ballPx)
		}
		return
	}
	// Show crisp Photoshop-blue vertical snap preview guide when dragging panel near a dock zone.
	if !f.collapsed.Load() && f.host != 0 {
		if win, ok1 := windowRect(f.self); ok1 {
			if host, ok2 := visibleWindowRect(f.host); ok2 {
				ws := queryPhotoshopWorkspace(f.host)
				if line, hit := SnapPreviewLine(win, host, ws, snapThreshold(windowDPI(f.host))); hit {
					f.preview.show(line)
				} else {
					f.preview.hide()
				}
			}
		}
	}
}

func (f *Follower) applyBallDragEnd() {
	f.preview.hide()
	if !f.ballDragActive {
		return
	}
	f.ballDragActive = false
	if f.self == 0 {
		return
	}
	if !f.collapsed.Load() {
		f.onEvent(eventMoveSizeEnd, f.self)
		return
	}
	if win, ok := windowRect(f.self); ok {
		works, primary := listMonitorWorkAreas()
		nx, ny := NormalizeRestoredOrigin(win.Left, win.Top, win.Width(), win.Height(), works, primary)
		if nx != win.Left || ny != win.Top {
			procSetWindowPos.Call(uintptr(f.self), 0, uintptr(nx), uintptr(ny), 0, 0, swpNoSize|swpNoZOrder|swpNoActivate)
		}
	}
}

func (f *Follower) presentSelf() {
	f.hidden = false
	if iconic(f.self) {
		procShowWindowAsync.Call(uintptr(f.self), swRestore)
	} else if f.host != 0 {
		procShowWindowAsync.Call(uintptr(f.self), swShowNA)
	} else {
		procShowWindowAsync.Call(uintptr(f.self), swShow)
	}
	// Clamp onto a visible monitor in case display topology changed while hidden.
	if win, ok := windowRect(f.self); ok {
		works, primary := listMonitorWorkAreas()
		if visibleFraction(win, works) < 0.25 {
			nx, ny := NormalizeRestoredOrigin(win.Left, win.Top, win.Width(), win.Height(), works, primary)
			procSetWindowPos.Call(uintptr(f.self), 0, uintptr(nx), uintptr(ny), 0, 0, swpNoSize|swpNoActivate|swpAsync|swpNoZOrder)
		}
	}
	if f.host != 0 {
		f.setNoActivate(true)
		f.setZSync(hwndTopmost)
		return
	}
	f.setNoActivate(false)
	f.setZSync(hwndNotTopmost)
	procSetForegroundWindow.Call(uintptr(f.self))
}

func (f *Follower) setNoActivate(on bool) {
	if f.self == 0 {
		return
	}
	ex, _, _ := procGetWindowLongPtr.Call(uintptr(f.self), gwlExStyle)
	next := ex
	if on {
		next |= wsExNoActivate
	} else {
		next &^= wsExNoActivate
	}
	if next != ex {
		procSetWindowLongPtr.Call(uintptr(f.self), gwlExStyle, next)
	}
}

func attachThreadInput(a, b uint32, attach bool) bool {
	if a == 0 || b == 0 || a == b {
		return false
	}
	flag := uintptr(0)
	if attach {
		flag = 1
	}
	r, _, _ := procAttachThreadInput.Call(uintptr(a), uintptr(b), flag)
	return r != 0
}

func hasNoActivate(h windows.HWND) bool {
	if h == 0 {
		return false
	}
	ex, _, _ := procGetWindowLongPtr.Call(uintptr(h), gwlExStyle)
	return ex&wsExNoActivate != 0
}

func (f *Follower) applyActivateForTextInput() {
	changed := false
	defer func() {
		f.mu.Lock()
		waiters := f.activateWaiter
		f.activateWaiter = nil
		f.mu.Unlock()
		for _, ch := range waiters {
			ch <- changed
			close(ch)
		}
	}()
	if f.self == 0 {
		return
	}
	f.cancelPendingRestoreFocus()
	// Pure no-op when already foreground and activatable so repeated clicks inside
	// text inputs never trigger redundant SetForegroundWindow / WebView2 MoveFocus calls.
	if windows.GetForegroundWindow() == f.self && !hasNoActivate(f.self) {
		return
	}
	applog.Debug("focus", "ActivateForTextInput activating companion window")
	changed = true
	f.mu.Lock()
	beforeActivate := f.onBeforeActivate
	f.mu.Unlock()
	if beforeActivate != nil {
		beforeActivate()
	}
	f.setNoActivate(false)
	if f.host != 0 && !isTopmost(f.self) {
		f.setZSync(hwndTopmost)
	}
	fg := windows.GetForegroundWindow()
	if fg == f.self {
		return
	}
	procSetForegroundWindow.Call(uintptr(f.self))
	if windows.GetForegroundWindow() == f.self {
		return
	}
	// Cross-process clicks into a previously WS_EX_NOACTIVATE WebView2 window leave Windows'
	// foreground lock with Photoshop. Attach the foreground thread to BOTH the UI thread that
	// actually owns f.self (selfTid) and the follower thread (f.thread) so SetForegroundWindow
	// succeeds reliably on the first click and typing (e.g. Shift+2 '@') never leaks to Photoshop.
	var fgPid, selfPid uint32
	fgTid, err1 := windows.GetWindowThreadProcessId(fg, &fgPid)
	selfTid, err2 := windows.GetWindowThreadProcessId(f.self, &selfPid)
	curTid := f.thread
	if err1 == nil && err2 == nil && !isHungWindow(fg) {
		attFgSelf := attachThreadInput(fgTid, selfTid, true)
		attFgCur := curTid != selfTid && attachThreadInput(fgTid, curTid, true)
		attCurSelf := curTid != selfTid && attachThreadInput(curTid, selfTid, true)
		procBringWindowToTop.Call(uintptr(f.self))
		procSetForegroundWindow.Call(uintptr(f.self))
		if windows.GetForegroundWindow() != f.self {
			// Activate explicitly without SWP_NOACTIVATE as a secondary nudge while attached.
			zTarget := hwndNotTopmost
			if f.host != 0 {
				zTarget = hwndTopmost
			}
			procSetWindowPos.Call(uintptr(f.self), zTarget, 0, 0, 0, 0, swpNoMove|swpNoSize)
		}
		if attCurSelf {
			attachThreadInput(curTid, selfTid, false)
		}
		if attFgCur {
			attachThreadInput(fgTid, curTid, false)
		}
		if attFgSelf {
			attachThreadInput(fgTid, selfTid, false)
		}
	}
}

func anyMouseButtonDown() bool {
	for _, vk := range [...]uintptr{vkLButton, vkRButton, vkMButton} {
		state, _, _ := procGetAsyncKeyState.Call(vk)
		if state&0x8000 != 0 {
			return true
		}
	}
	return false
}

func (f *Follower) cancelPendingRestoreFocus() {
	f.pendingRestoreFocus = false
	f.restoreReleaseArmed = false
	if f.restoreTimerID != 0 {
		procKillTimer.Call(0, f.restoreTimerID)
		f.restoreTimerID = 0
	}
}

func (f *Follower) scheduleDeferredRestoreFocus() {
	f.pendingRestoreFocus = true
	f.restoreReleaseArmed = false
	if f.restoreTimerID == 0 {
		id, _, _ := procSetTimer.Call(0, 0, restoreFocusPollMs, 0)
		f.restoreTimerID = id
	}
}

func (f *Follower) onRestoreFocusTimer() {
	if !f.pendingRestoreFocus {
		f.cancelPendingRestoreFocus()
		return
	}
	// Never yank foreground back to Photoshop while any mouse button is held down:
	// doing so mid-click sends WM_CANCELMODE and cancels ButtonBase.OnClick.
	if anyMouseButtonDown() {
		f.restoreReleaseArmed = false
		return
	}
	// Wait one extra tick after button release so WM_LBUTTONUP -> OnClick finishes cleanly.
	if !f.restoreReleaseArmed {
		f.restoreReleaseArmed = true
		return
	}
	f.cancelPendingRestoreFocus()
	f.executeRestoreHostFocus()
}

func (f *Follower) executeRestoreHostFocus() {
	if f.host == 0 {
		f.setNoActivate(false)
		return
	}
	f.setNoActivate(true)
	// Only hand focus back to Photoshop when our own companion is currently foreground
	// so we never yank focus away from another app the user switched to.
	fg := windows.GetForegroundWindow()
	if processOf(fg) == windows.GetCurrentProcessId() && !iconic(f.host) {
		applog.Debug("focus", "RestoreHostFocus returning foreground to Photoshop")
		procSetForegroundWindow.Call(uintptr(f.host))
	}
}

func (f *Follower) applyRestoreHostFocus() {
	if f.host == 0 {
		f.cancelPendingRestoreFocus()
		f.setNoActivate(false)
		return
	}
	if anyMouseButtonDown() {
		applog.Debug("focus", "RestoreHostFocus deferred while mouse button is pressed")
		f.scheduleDeferredRestoreFocus()
		return
	}
	f.cancelPendingRestoreFocus()
	f.executeRestoreHostFocus()
}

func (f *Follower) retarget() {
	f.host = 0
	if pid := f.pid.Load(); pid != 0 {
		f.host = mainWindow(pid)
	}
	if f.host != 0 {
		f.setNoActivate(true)
		if f.att.edge == EdgeNone {
			if !f.userPositioned {
				// First launch with no saved geometry: auto-dock cleanly to Photoshop's right edge.
				if win, ok1 := windowRect(f.self); ok1 {
					if host, ok2 := visibleWindowRect(f.host); ok2 {
						hostMon, hostWork := monitorRectsForWindow(f.host)
						allWorks, _ := listMonitorWorkAreas()
						f.setAttachment(DefaultAutoDockOffset(win.Width(), win.Height(), host, hostMon, hostWork, allWorks, windowDPI(f.host)))
						f.align()
					}
				}
			} else {
				f.reattach()
				if f.att.edge != EdgeNone {
					f.align()
				}
			}
		} else {
			f.align()
		}
	} else {
		f.setNoActivate(false)
		f.setAttachment(offset{})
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
		// Read live foreground instead of trusting a potentially stale queued event HWND so
		// rapid focus transitions (e.g. ActivateForTextInput right after PS click) never
		// re-enable WS_EX_NOACTIVATE or demote the wrong window.
		actualFg := windows.GetForegroundWindow()
		if actualFg == 0 {
			actualFg = hwnd
		}
		if f.host != 0 {
			fgPid := processOf(actualFg)
			if fgPid != windows.GetCurrentProcessId() {
				// Whenever Photoshop or another app takes foreground, restore non-activating mode
				// so subsequent button/dropdown clicks in the companion never steal PS's marching ants.
				f.setNoActivate(true)
			}
			f.notifyThirdPartyForeground(actualFg, fgPid)
		}
		f.refresh(actualFg)
	case eventMinimizeStart, eventMinimizeEnd:
		if hwnd == f.host {
			f.refresh(windows.GetForegroundWindow())
		}
	case eventMoveSizeEnd:
		if hwnd == f.self {
			if f.collapsed.Load() {
				return
			}
			f.userPositioned = true
			wasDockedInside := f.att.edge != EdgeNone && f.att.inside
			if f.host != 0 {
				f.reattach()
				if f.att.edge != EdgeNone {
					f.align()
				} else if wasDockedInside && f.savedFloatH >= 400 {
					// Detached from full-height workspace dock: restore comfortable floating height.
					if win, ok := windowRect(f.self); ok && win.Height() > f.savedFloatH {
						procSetWindowPos.Call(uintptr(f.self), 0, 0, 0, uintptr(win.Width()), uintptr(f.savedFloatH), swpNoMove|swpNoActivate|swpNoZOrder)
					}
					f.savedFloatH = 0
				}
			}
			f.emitState()
		}
	case eventLocation:
		if f.host != 0 && (hwnd == f.host || (f.att.edge != EdgeNone && processOf(hwnd) == f.pid.Load())) {
			f.align()
		}
	case eventDestroy:
		if hwnd == f.host {
			f.host = 0
			f.refresh(windows.GetForegroundWindow())
		}
	}
}

func (f *Follower) emitState() {
	if f.collapsed.Load() {
		return
	}
	f.mu.Lock()
	cb := f.onStateChange
	f.mu.Unlock()
	if cb == nil {
		return
	}
	win, ok := windowRect(f.self)
	if !ok {
		return
	}
	dpi := windowDPI(f.self)
	logicalW := int((int64(win.Width())*96 + int64(dpi)/2) / int64(dpi))
	logicalH := int((int64(win.Height())*96 + int64(dpi)/2) / int64(dpi))
	floatH := 0
	if f.savedFloatH > 0 {
		floatH = int((int64(f.savedFloatH)*96 + int64(dpi)/2) / int64(dpi))
	} else if f.att.edge == EdgeNone || !f.att.inside {
		floatH = logicalH
	}
	st := WindowState{
		Width:       logicalW,
		Height:      logicalH,
		FloatHeight: floatH,
		X:           win.Left,
		Y:           win.Top,
		HasPos:      true,
		DockEdge:    f.att.edge,
		DockInside:  f.att.inside,
		DockOffsetY: f.att.dy,
	}
	go cb(st)
}

func (f *Follower) notifyThirdPartyForeground(fg windows.HWND, fgPid uint32) {
	psPid := f.pid.Load()
	if psPid == 0 || fg == 0 {
		return
	}
	if fgPid == psPid || fgPid == windows.GetCurrentProcessId() {
		wasThirdParty := f.thirdPartyNotified
		f.thirdPartyNotified = false
		if wasThirdParty {
			f.mu.Lock()
			cb := f.onForegroundReturn
			f.mu.Unlock()
			if cb != nil {
				go cb()
			}
		}
		return
	}
	if f.thirdPartyNotified {
		return
	}
	f.thirdPartyNotified = true
	var p uint32
	fgTid, _ := windows.GetWindowThreadProcessId(fg, &p)
	f.mu.Lock()
	cb := f.onThirdPartyForeground
	f.mu.Unlock()
	if cb != nil {
		go cb(fgTid)
	}
}

func (f *Follower) reattach() {
	win, ok1 := windowRect(f.self)
	host, ok2 := visibleWindowRect(f.host)
	if ok1 && ok2 {
		dpi := windowDPI(f.host)
		ws := queryPhotoshopWorkspace(f.host)
		next := AttachWorkspace(win, host, ws, snapThreshold(dpi))
		if next.edge != EdgeNone && next.inside && f.savedFloatH == 0 {
			f.savedFloatH = win.Height()
		}
		f.setAttachment(next)
	}
}

// align moves (and when workspace-docked, full-height fits) the window flush beside
// Photoshop's Layers dock, Toolbar, or outer frame.
func (f *Follower) align() {
	if f.collapsed.Load() || f.att.edge == EdgeNone || f.host == 0 || iconic(f.host) {
		return
	}
	host, ok1 := visibleWindowRect(f.host)
	win, ok2 := windowRect(f.self)
	if !ok1 || !ok2 {
		return
	}
	ws := queryPhotoshopWorkspace(f.host)
	f.lastWorkspace = ws
	att := f.att
	winW, winH := win.Width(), win.Height()
	if att.edge == EdgeRight {
		if att.inside {
			att.dx = -winW
		} else {
			att.dx = 0
		}
	} else if att.edge == EdgeLeft {
		if att.inside {
			att.dx = 0
		} else {
			att.dx = -winW
		}
	}
	hostMon, hostWork := monitorRectsForWindow(f.host)
	allWorks, _ := listMonitorWorkAreas()
	target, stretched := ResolveWorkspaceDockedRect(att, winW, winH, host, ws, hostMon, hostWork, allWorks)
	if target.Empty() {
		return
	}
	if stretched && f.savedFloatH == 0 {
		f.savedFloatH = winH
	}
	if target == win {
		return
	}
	flags := uintptr(swpNoActivate | swpNoZOrder)
	if target.Width() == winW && target.Height() == winH {
		flags |= swpNoSize
	}
	procSetWindowPos.Call(uintptr(f.self), 0, uintptr(target.Left), uintptr(target.Top), uintptr(target.Width()), uintptr(target.Height()), flags)
}

func (f *Follower) onTimer() {
	if f.self == 0 {
		return
	}
	pid := f.pid.Load()
	if pid == 0 {
		return
	}
	if f.host == 0 || !isWindow(f.host) {
		if mainWindow(pid) != 0 {
			f.retarget()
		}
		return
	}
	if !f.collapsed.Load() && !f.ballDragActive && f.att.edge != EdgeNone && !iconic(f.host) {
		ws := queryPhotoshopWorkspace(f.host)
		if ws != f.lastWorkspace {
			f.align()
		}
	}
	fg := windows.GetForegroundWindow()
	if fg == 0 {
		return
	}
	fgPid := processOf(fg)
	if fgPid != windows.GetCurrentProcessId() {
		f.setNoActivate(true)
	}
	f.notifyThirdPartyForeground(fg, fgPid)
	f.refresh(fg)
}

// findInsertAfterAboveHost finds the lowest visible non-topmost foreign window currently above f.host.
// It deliberately stops before the WS_EX_TOPMOST band because passing a topmost HWND to
// SetWindowPos would silently re-promote f.self into the topmost band above other apps.
func (f *Follower) findInsertAfterAboveHost() windows.HWND {
	psPid := f.pid.Load()
	cur := f.host
	for steps := 0; steps < 256; steps++ {
		prev, _, _ := procGetWindow.Call(uintptr(cur), gwHwndPrev)
		if prev == 0 {
			return 0
		}
		h := windows.HWND(prev)
		cur = h
		if h == f.self {
			continue
		}
		if isTopmost(h) {
			return 0
		}
		if !windows.IsWindowVisible(h) {
			continue
		}
		if psPid != 0 && processOf(h) == psPid {
			continue
		}
		return h
	}
	return 0
}

// isAbove reports whether upper sits strictly above lower in Z-order.
func isAbove(upper, lower windows.HWND) bool {
	if upper == 0 || lower == 0 || upper == lower {
		return false
	}
	uTop := isTopmost(upper)
	lTop := isTopmost(lower)
	if uTop != lTop {
		return uTop
	}
	cur := lower
	for steps := 0; steps < 2048; steps++ {
		prev, _, _ := procGetWindow.Call(uintptr(cur), gwHwndPrev)
		if prev == 0 {
			return false
		}
		h := windows.HWND(prev)
		if h == upper {
			return true
		}
		cur = h
	}
	return false
}

// refresh keeps the companion reliably above Photoshop whenever Photoshop (or the companion)
// is active, and cleanly tucked immediately above Photoshop (never stuck above other apps)
// whenever another application is active.
func (f *Follower) refresh(foreground windows.HWND) {
	if f.self == 0 {
		return
	}
	if f.host != 0 && !isWindow(f.host) {
		f.host = mainWindow(f.pid.Load())
	}
	if f.host == 0 {
		f.show(true)
		if isTopmost(f.self) {
			f.setZSync(hwndNotTopmost)
		}
		return
	}
	if iconic(f.host) {
		if isTopmost(f.self) {
			f.setZSync(hwndNotTopmost)
		}
		f.show(false)
		return
	}
	f.show(true)
	if foreground == 0 {
		foreground = windows.GetForegroundWindow()
	}
	if pid := processOf(foreground); pid == f.pid.Load() || pid == windows.GetCurrentProcessId() {
		// Do not raise f.self over our own modal file/alert dialogs.
		if pid == windows.GetCurrentProcessId() && foreground != f.self {
			return
		}
		// Do not cover Photoshop's own modal/owned dialogs (Save As, Color Picker, Camera Raw, Liquify)
		// or active top-bar / canvas context popup menus.
		if pid == f.pid.Load() && ((foreground != f.host && isOwnedOrPopupDialog(foreground, f.host)) || isPhotoshopMenuActive(f.host)) {
			if isTopmost(f.self) {
				f.setZSync(hwndNotTopmost)
			}
			return
		}
		if !isTopmost(f.self) || !isAbove(f.self, f.host) {
			f.setZSync(hwndTopmost)
		}
		return
	}
	// Another application is foreground: synchronously clear WS_EX_TOPMOST first so subsequent
	// non-topmost placement can never race or get ignored, then slot just below the nearest
	// non-topmost window above Photoshop (skipping any topmost windows to avoid re-promotion).
	if isTopmost(f.self) {
		f.setZSync(hwndNotTopmost)
	}
	insertAfter := f.findInsertAfterAboveHost()
	if insertAfter != 0 {
		if isAbove(f.self, insertAfter) || !isAbove(f.self, f.host) {
			f.setZSync(uintptr(insertAfter))
		}
	} else if !isAbove(f.self, f.host) {
		// Photoshop is currently the topmost normal window (e.g. user clicked Taskbar/Start);
		// keep the companion directly above Photoshop at the top of the non-topmost band.
		f.setZSync(hwndNotTopmost)
	}
}

func (f *Follower) setZSync(after uintptr) {
	procSetWindowPos.Call(uintptr(f.self), after, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate)
}

func (f *Follower) show(visible bool) {
	currentlyVisible := windows.IsWindowVisible(f.self)
	if visible == currentlyVisible && visible == !f.hidden {
		return
	}
	wasHidden := f.hidden
	f.hidden = !visible
	if visible == currentlyVisible {
		return
	}
	cmd := uintptr(swShowNA)
	if !visible {
		cmd = swHide
	}
	procShowWindowAsync.Call(uintptr(f.self), cmd)
	if visible && wasHidden {
		f.mu.Lock()
		cb := f.onForegroundReturn
		f.mu.Unlock()
		if cb != nil {
			go cb()
		}
	}
}

func isTopmost(h windows.HWND) bool {
	if h == 0 {
		return false
	}
	ex, _, _ := procGetWindowLongPtr.Call(uintptr(h), gwlExStyle)
	return ex&wsExTopmost != 0
}

func isWindow(h windows.HWND) bool {
	if h == 0 {
		return false
	}
	r, _, _ := procIsWindow.Call(uintptr(h))
	return r != 0
}

func windowDPI(h windows.HWND) uint32 {
	if procGetDpiForWindow.Find() == nil {
		if r, _, _ := procGetDpiForWindow.Call(uintptr(h)); r >= 72 && r <= 960 {
			return uint32(r)
		}
	}
	return 96
}

func monitorRectsForWindow(h windows.HWND) (mon Rect, work Rect) {
	hm, _, _ := procMonitorFromWindow.Call(uintptr(h), monitorDefaultToNearest)
	if hm == 0 {
		return Rect{}, Rect{}
	}
	var mi monitorInfo
	mi.cbSize = uint32(unsafe.Sizeof(mi))
	if r, _, _ := procGetMonitorInfo.Call(hm, uintptr(unsafe.Pointer(&mi))); r != 0 {
		return mi.rcMonitor, mi.rcWork
	}
	return Rect{}, Rect{}
}

type monitorCollect struct {
	works   []Rect
	primary Rect
}

var (
	enumMonitorMu  sync.Mutex
	enumMonitorCol *monitorCollect
)

var enumMonitorCallback = syscall.NewCallback(func(hm, _, _, _ uintptr) uintptr {
	col := enumMonitorCol
	if col == nil {
		return 0
	}
	var mi monitorInfo
	mi.cbSize = uint32(unsafe.Sizeof(mi))
	if r, _, _ := procGetMonitorInfo.Call(hm, uintptr(unsafe.Pointer(&mi))); r != 0 {
		col.works = append(col.works, mi.rcWork)
		if mi.dwFlags&monitorInfoPrimaryFlag != 0 {
			col.primary = mi.rcWork
		}
	}
	return 1
})

func listMonitorWorkAreas() ([]Rect, Rect) {
	enumMonitorMu.Lock()
	col := &monitorCollect{}
	enumMonitorCol = col
	procEnumDisplayMonitors.Call(0, 0, enumMonitorCallback, 0)
	enumMonitorCol = nil
	enumMonitorMu.Unlock()
	if col.primary.Empty() && len(col.works) > 0 {
		col.primary = col.works[0]
	}
	return col.works, col.primary
}

func isHungWindow(h windows.HWND) bool {
	if h == 0 || procIsHungAppWindow.Find() != nil {
		return false
	}
	r, _, _ := procIsHungAppWindow.Call(uintptr(h))
	return r != 0
}

func isPhotoshopMenuActive(host windows.HWND) bool {
	if host == 0 || procGetGUIThreadInfo.Find() != nil {
		return false
	}
	var pid uint32
	tid, err := windows.GetWindowThreadProcessId(host, &pid)
	if err != nil || tid == 0 {
		return false
	}
	var gti guiThreadInfo
	gti.cbSize = uint32(unsafe.Sizeof(gti))
	if r, _, _ := procGetGUIThreadInfo.Call(uintptr(tid), uintptr(unsafe.Pointer(&gti))); r == 0 {
		return false
	}
	return gti.flags&(guiInMenuMode|guiPopupMenuMode) != 0 || gti.hwndMenuOwner != 0
}

func isOwnedOrPopupDialog(h, host windows.HWND) bool {
	if h == 0 || h == host {
		return false
	}
	owner, _, _ := procGetWindow.Call(uintptr(h), gwOwner)
	if windows.HWND(owner) == host {
		return true
	}
	style, _, _ := procGetWindowLongPtr.Call(uintptr(h), gwlStyle)
	if style&wsPopup != 0 {
		return true
	}
	var clsBuf [64]uint16
	if n, err := windows.GetClassName(h, &clsBuf[0], int32(len(clsBuf))); err == nil && n > 0 {
		cls := windows.UTF16ToString(clsBuf[:n])
		if cls == "#32768" || cls == "PSPopup" || cls == "OWL.Popup" || cls == "OWL.Menu" {
			return true
		}
	}
	return false
}

type owlDockCollect struct {
	host  windows.HWND
	docks []Rect
}

var (
	owlDockMu  sync.Mutex
	owlDockCol *owlDockCollect
)

var owlDockEnumCallback = syscall.NewCallback(func(ch windows.HWND, _ uintptr) uintptr {
	col := owlDockCol
	if col == nil {
		return 0
	}
	if !windows.IsWindowVisible(ch) {
		return 1
	}
	parent, _, _ := procGetParent.Call(uintptr(ch))
	if windows.HWND(parent) != col.host {
		return 1
	}
	var clsBuf [32]uint16
	n, err := windows.GetClassName(ch, &clsBuf[0], int32(len(clsBuf)))
	if err != nil || n == 0 || windows.UTF16ToString(clsBuf[:n]) != "OWL.Dock" {
		return 1
	}
	if r, ok := windowRect(ch); ok && !r.Empty() {
		col.docks = append(col.docks, r)
	}
	return 1
})

func clientScreenRect(h windows.HWND) (Rect, bool) {
	var rc Rect
	if r, _, _ := procGetClientRect.Call(uintptr(h), uintptr(unsafe.Pointer(&rc))); r == 0 || rc.Empty() {
		return Rect{}, false
	}
	tl := point32{X: rc.Left, Y: rc.Top}
	br := point32{X: rc.Right, Y: rc.Bottom}
	if r, _, _ := procClientToScreen.Call(uintptr(h), uintptr(unsafe.Pointer(&tl))); r == 0 {
		return Rect{}, false
	}
	if r, _, _ := procClientToScreen.Call(uintptr(h), uintptr(unsafe.Pointer(&br))); r == 0 {
		return Rect{}, false
	}
	return Rect{Left: tl.X, Top: tl.Y, Right: br.X, Bottom: br.Y}, true
}

// queryPhotoshopWorkspace reads Photoshop's live inner canvas bounds by subtracting its
// visible top-level OWL.Dock rails (Options bar, Toolbar, right Layers/Properties dock).
func queryPhotoshopWorkspace(host windows.HWND) Rect {
	if host == 0 {
		return Rect{}
	}
	client, ok := clientScreenRect(host)
	if !ok {
		client, _ = visibleWindowRect(host)
	}
	if client.Empty() {
		return Rect{}
	}
	owlDockMu.Lock()
	col := &owlDockCollect{host: host}
	owlDockCol = col
	procEnumChildWindows.Call(uintptr(host), owlDockEnumCallback, 0)
	owlDockCol = nil
	owlDockMu.Unlock()
	return ClassifyWorkspaceFromDocks(client, col.docks)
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

// visibleWindowRect returns the DWM visible window frame without invisible Windows 10/11
// shadow/resize borders so snapping lands flush with zero gap.
func visibleWindowRect(h windows.HWND) (r Rect, ok bool) {
	if procDwmGetWindowAttr.Find() == nil {
		hr, _, _ := procDwmGetWindowAttr.Call(uintptr(h), dwmwaExtendedFrameBounds, uintptr(unsafe.Pointer(&r)), unsafe.Sizeof(r))
		if hr == 0 && !r.Empty() {
			return r, true
		}
	}
	return windowRect(h)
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
