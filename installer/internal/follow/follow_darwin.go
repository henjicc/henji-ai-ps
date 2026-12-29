//go:build darwin

package follow

import (
	"math"
	"os"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

// macOS window following WITHOUT Accessibility (AXUIElement) or Screen Recording permissions:
//   - CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements)
//     exposes kCGWindowOwnerPID, kCGWindowLayer, kCGWindowBounds, and kCGWindowNumber for every
//     on-screen window without requesting Accessibility or Screen Recording TCC prompts (only
//     kCGWindowName requires Screen Recording, and we match strictly by PID + layer 0).
//   - NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier detects whether Photoshop
//     or this companion is active without Accessibility permissions.
//   - Live titlebar & floating-ball dragging reads [NSEvent mouseLocation] in AppKit screen points,
//     and positioning / z-ordering our own NSPanel runs on the macOS main queue via dispatch_async_f.

const (
	cgWindowListOptionOnScreenOnly        uint32 = 1 << 0
	cgWindowListOptionExcludeDesktopElems uint32 = 1 << 4
	cgNullWindowID                        uint32 = 0
	cfNumberSInt32Type                           = 3
	cfNumberSInt64Type                           = 4
	nsNormalWindowLevel                   int64  = 0
	nsFloatingWindowLevel                 int64  = 3
	nsWindowAbove                         int64  = 1
	nsApplicationActivateIgnoringOtherApp uint64 = 1 << 1
	maxActiveDisplays                     uint32 = 16
)

type cgPoint struct{ X, Y float64 }
type cgSize struct{ Width, Height float64 }
type cgRect struct {
	Origin cgPoint
	Size   cgSize
}

type darwinAPIs struct {
	ready bool

	cgWindowListCopyWindowInfo func(option, relativeTo uint32) uintptr
	cgRectMakeWithDict         func(dict uintptr, rect *cgRect) bool
	cgMainDisplayID            func() uint32
	cgDisplayBounds            func(display uint32) cgRect
	cgGetActiveDisplayList     func(maxDisplays uint32, activeDisplays *uint32, displayCount *uint32) int32

	cfArrayGetCount       func(arr uintptr) int
	cfArrayGetValueAtIdx  func(arr uintptr, idx int) uintptr
	cfDictionaryGetValue  func(dict, key uintptr) uintptr
	cfNumberGetValue      func(num uintptr, numType int, out unsafe.Pointer) bool
	cfRelease             func(cf uintptr)
	dispatchAsyncF        func(queue uintptr, ctx uintptr, work uintptr)
	pthreadMainNP         func() int32
	dispatchMainQueueAddr uintptr

	kOwnerPID uintptr
	kLayer    uintptr
	kBounds   uintptr
	kNumber   uintptr

	clsNSWorkspace          objc.Class
	clsNSRunningApplication objc.Class
	clsNSEvent              objc.Class
	selSharedWorkspace      objc.SEL
	selFrontmostApp         objc.SEL
	selProcessIdentifier    objc.SEL
	selRunningAppWithPID    objc.SEL
	selActivateWithOptions  objc.SEL
	selMouseLocation        objc.SEL
	selFrame                objc.SEL
	selSetFrameOrigin       objc.SEL
	selSetLevel             objc.SEL
	selOrderFrontRegardless objc.SEL
	selOrderWindowRelTo     objc.SEL
	selOrderOut             objc.SEL
	selMakeKeyAndOrderFront objc.SEL
	selResignKeyWindow      objc.SEL
	selIsKeyWindow          objc.SEL
	selIsMiniaturized       objc.SEL
	selDeminiaturize        objc.SEL
}

var (
	macOnce sync.Once
	macAPI  darwinAPIs
)

func loadDarwinAPIs() *darwinAPIs {
	macOnce.Do(func() {
		cg, err1 := purego.Dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", purego.RTLD_LAZY)
		cf, err2 := purego.Dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", purego.RTLD_LAZY)
		sys, err3 := purego.Dlopen("/usr/lib/libSystem.B.dylib", purego.RTLD_LAZY)
		if err1 != nil || err2 != nil || err3 != nil {
			return
		}
		purego.RegisterLibFunc(&macAPI.cgWindowListCopyWindowInfo, cg, "CGWindowListCopyWindowInfo")
		purego.RegisterLibFunc(&macAPI.cgRectMakeWithDict, cg, "CGRectMakeWithDictionaryRepresentation")
		purego.RegisterLibFunc(&macAPI.cgMainDisplayID, cg, "CGMainDisplayID")
		purego.RegisterLibFunc(&macAPI.cgDisplayBounds, cg, "CGDisplayBounds")
		purego.RegisterLibFunc(&macAPI.cgGetActiveDisplayList, cg, "CGGetActiveDisplayList")

		purego.RegisterLibFunc(&macAPI.cfArrayGetCount, cf, "CFArrayGetCount")
		purego.RegisterLibFunc(&macAPI.cfArrayGetValueAtIdx, cf, "CFArrayGetValueAtIndex")
		purego.RegisterLibFunc(&macAPI.cfDictionaryGetValue, cf, "CFDictionaryGetValue")
		purego.RegisterLibFunc(&macAPI.cfNumberGetValue, cf, "CFNumberGetValue")
		purego.RegisterLibFunc(&macAPI.cfRelease, cf, "CFRelease")

		purego.RegisterLibFunc(&macAPI.dispatchAsyncF, sys, "dispatch_async_f")
		purego.RegisterLibFunc(&macAPI.pthreadMainNP, sys, "pthread_main_np")
		mainQ, errQ := purego.Dlsym(sys, "_dispatch_main_q")
		if errQ != nil || mainQ == 0 {
			return
		}
		macAPI.dispatchMainQueueAddr = mainQ

		derefCFString := func(sym string) uintptr {
			addr, err := purego.Dlsym(cg, sym)
			if err != nil || addr == 0 {
				return 0
			}
			return *(*uintptr)(unsafe.Pointer(addr))
		}
		macAPI.kOwnerPID = derefCFString("kCGWindowOwnerPID")
		macAPI.kLayer = derefCFString("kCGWindowLayer")
		macAPI.kBounds = derefCFString("kCGWindowBounds")
		macAPI.kNumber = derefCFString("kCGWindowNumber")
		if macAPI.kOwnerPID == 0 || macAPI.kBounds == 0 {
			return
		}

		macAPI.clsNSWorkspace = objc.GetClass("NSWorkspace")
		macAPI.clsNSRunningApplication = objc.GetClass("NSRunningApplication")
		macAPI.clsNSEvent = objc.GetClass("NSEvent")
		macAPI.selSharedWorkspace = objc.RegisterName("sharedWorkspace")
		macAPI.selFrontmostApp = objc.RegisterName("frontmostApplication")
		macAPI.selProcessIdentifier = objc.RegisterName("processIdentifier")
		macAPI.selRunningAppWithPID = objc.RegisterName("runningApplicationWithProcessIdentifier:")
		macAPI.selActivateWithOptions = objc.RegisterName("activateWithOptions:")
		macAPI.selMouseLocation = objc.RegisterName("mouseLocation")
		macAPI.selFrame = objc.RegisterName("frame")
		macAPI.selSetFrameOrigin = objc.RegisterName("setFrameOrigin:")
		macAPI.selSetLevel = objc.RegisterName("setLevel:")
		macAPI.selOrderFrontRegardless = objc.RegisterName("orderFrontRegardless")
		macAPI.selOrderWindowRelTo = objc.RegisterName("orderWindow:relativeTo:")
		macAPI.selOrderOut = objc.RegisterName("orderOut:")
		macAPI.selMakeKeyAndOrderFront = objc.RegisterName("makeKeyAndOrderFront:")
		macAPI.selResignKeyWindow = objc.RegisterName("resignKeyWindow")
		macAPI.selIsKeyWindow = objc.RegisterName("isKeyWindow")
		macAPI.selIsMiniaturized = objc.RegisterName("isMiniaturized")
		macAPI.selDeminiaturize = objc.RegisterName("deminiaturize:")
		macAPI.ready = true
	})
	if !macAPI.ready {
		return nil
	}
	return &macAPI
}

// Main-thread dispatch queue for pure-Go ObjC/AppKit calls.
var (
	mainQMu   sync.Mutex
	mainQWork = map[uintptr]func(){}
	mainQNext uintptr
	mainQCB   = purego.NewCallback(func(token uintptr) uintptr {
		mainQMu.Lock()
		fn := mainQWork[token]
		delete(mainQWork, token)
		mainQMu.Unlock()
		if fn != nil {
			fn()
		}
		return 0
	})
)

func dispatchMain(api *darwinAPIs, fn func()) {
	if api == nil || fn == nil {
		return
	}
	mainQMu.Lock()
	mainQNext++
	tok := mainQNext
	mainQWork[tok] = fn
	mainQMu.Unlock()
	api.dispatchAsyncF(api.dispatchMainQueueAddr, tok, mainQCB)
}

// runOnMain executes fn synchronously if already on the macOS main thread (e.g. inside
// MyGo OnPointer callbacks), eliminating dispatch latency and drag anchor races; otherwise
// it dispatches asynchronously onto the main queue.
func runOnMain(api *darwinAPIs, fn func()) {
	if api == nil || fn == nil {
		return
	}
	if api.pthreadMainNP != nil && api.pthreadMainNP() != 0 {
		fn()
		return
	}
	dispatchMain(api, fn)
}

// Follower polls Photoshop's on-screen window rect via CGWindowListCopyWindowInfo
// and adjusts our NSPanel/NSWindow on the main queue without requiring Accessibility permission.
type Follower struct {
	self      objc.ID
	pid       atomic.Int32
	collapsed atomic.Bool
	dragging  atomic.Bool
	stopCh    chan struct{}
	stopOnce  sync.Once

	mu                sync.Mutex
	att               offset
	lastHostRect      Rect
	lastSelfRect      Rect
	dragAnchored      bool
	dragStartMouse    cgPoint
	dragStartOrigin   cgPoint
	onStateChange     func(WindowState)
	onDockChange      func(Edge)
	onCollapsedChange func(bool)
}

func Start(window uintptr) *Follower {
	f := &Follower{
		self:   objc.ID(window),
		stopCh: make(chan struct{}),
	}
	go f.loop()
	return f
}

func (f *Follower) SetTarget(pid int) {
	f.pid.Store(int32(pid))
}

func (f *Follower) SetOnStateChange(fn func(WindowState)) {
	f.mu.Lock()
	f.onStateChange = fn
	f.mu.Unlock()
}

func (f *Follower) SetOnDockChange(fn func(Edge)) {
	f.mu.Lock()
	f.onDockChange = fn
	f.mu.Unlock()
}

func (f *Follower) SetOnCollapsedChange(fn func(bool)) {
	f.mu.Lock()
	f.onCollapsedChange = fn
	f.mu.Unlock()
}

func (f *Follower) DockEdge() Edge {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.att.edge
}

func (f *Follower) setAttachmentLocked(next offset) func() {
	prevEdge := f.att.edge
	f.att = next
	if prevEdge == next.edge || f.onDockChange == nil {
		return nil
	}
	cb := f.onDockChange
	edge := next.edge
	return func() { go cb(edge) }
}

func (f *Follower) ToggleDock() {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		return
	}
	targetPID := f.pid.Load()
	hostRect, _, hasHost := Rect{}, int64(0), false
	if targetPID > 0 {
		hostRect, _, hasHost = queryMainWindowQuartz(api, targetPID)
	}
	primaryH := primaryDisplayHeight(api)
	allMons, primaryMon := queryAllMonitorsQuartz(api)

	dispatchMain(api, func() {
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)

		f.mu.Lock()
		var next offset
		if f.att.edge != EdgeNone || !hasHost {
			next = offset{edge: EdgeNone}
		} else {
			hostMon := bestMonitorForRect(hostRect, allMons, primaryMon)
			next = ToggleDockOffset(f.att, selfQuartz, hostRect, hostMon, hostMon, allMons, 96)
		}
		dockNotify := f.setAttachmentLocked(next)
		stateCB := f.onStateChange
		f.mu.Unlock()

		if hasHost && next.edge != EdgeNone {
			hostMon := bestMonitorForRect(hostRect, allMons, primaryMon)
			winW, winH := selfQuartz.Width(), selfQuartz.Height()
			nx, ny := resolveAlignedPosition(next, winW, winH, hostRect, hostMon, hostMon, allMons)
			appKitY := primaryH - (float64(ny) + curFrame.Size.Height)
			objc.Send[struct{}](f.self, api.selSetFrameOrigin, cgPoint{X: float64(nx), Y: appKitY})
			selfQuartz = Rect{Left: nx, Top: ny, Right: nx + winW, Bottom: ny + winH}
			f.mu.Lock()
			f.lastSelfRect = selfQuartz
			f.lastHostRect = hostRect
			f.mu.Unlock()
		}

		if dockNotify != nil {
			dockNotify()
		}
		if stateCB != nil && !f.collapsed.Load() {
			st := WindowState{
				Width:       int(selfQuartz.Width()),
				Height:      int(selfQuartz.Height()),
				X:           selfQuartz.Left,
				Y:           selfQuartz.Top,
				HasPos:      true,
				DockEdge:    next.edge,
				DockInside:  next.inside,
				DockOffsetY: next.dy,
			}
			go stateCB(st)
		}
	})
}

func (f *Follower) IsCollapsed() bool {
	return f.collapsed.Load()
}

func (f *Follower) SetCustomCollapsed(collapsed bool) {
	prev := f.collapsed.Swap(collapsed)
	var dockNotify func()
	var collapseCB func(bool)
	f.mu.Lock()
	if collapsed {
		dockNotify = f.setAttachmentLocked(offset{})
	}
	if prev != collapsed {
		collapseCB = f.onCollapsedChange
	}
	f.mu.Unlock()
	if dockNotify != nil {
		dockNotify()
	}
	if collapseCB != nil {
		go collapseCB(collapsed)
	}
	if collapsed {
		f.RestoreHostFocus()
	}
}

func (f *Follower) SetCollapsed(collapsed bool, _ int) bool {
	f.SetCustomCollapsed(collapsed)
	return collapsed
}

// BeginBallDrag anchors a direct AppKit window drag (used by both the companion titlebar
// and the collapsed floating ball in shell.go) without activating the companion app.
func (f *Follower) BeginBallDrag() {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 || api.clsNSEvent == 0 {
		return
	}
	f.mu.Lock()
	f.dragAnchored = false
	f.mu.Unlock()
	f.dragging.Store(true)
	runOnMain(api, func() {
		mouse := objc.Send[cgPoint](objc.ID(api.clsNSEvent), api.selMouseLocation)
		frame := objc.Send[cgRect](f.self, api.selFrame)
		f.mu.Lock()
		f.dragStartMouse = mouse
		f.dragStartOrigin = frame.Origin
		f.dragAnchored = true
		f.mu.Unlock()
	})
}

// UpdateBallDrag moves the window smoothly with the live AppKit cursor position.
func (f *Follower) UpdateBallDrag() {
	if !f.dragging.Load() {
		return
	}
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 || api.clsNSEvent == 0 {
		return
	}
	runOnMain(api, func() {
		if !f.dragging.Load() {
			return
		}
		f.mu.Lock()
		anchored := f.dragAnchored
		startMouse := f.dragStartMouse
		startOrigin := f.dragStartOrigin
		f.mu.Unlock()
		if !anchored {
			return
		}
		mouse := objc.Send[cgPoint](objc.ID(api.clsNSEvent), api.selMouseLocation)
		nx := startOrigin.X + (mouse.X - startMouse.X)
		ny := startOrigin.Y + (mouse.Y - startMouse.Y)
		objc.Send[struct{}](f.self, api.selSetFrameOrigin, cgPoint{X: nx, Y: ny})
	})
}

// EndBallDrag finishes dragging, clamps the window onto visible monitors, evaluates
// magnetic docking against Photoshop when expanded, and persists WindowState.
func (f *Follower) EndBallDrag() {
	if !f.dragging.Load() {
		return
	}
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		f.dragging.Store(false)
		return
	}
	targetPID := f.pid.Load()
	hostRect, _, hasHost := Rect{}, int64(0), false
	if targetPID > 0 {
		hostRect, _, hasHost = queryMainWindowQuartz(api, targetPID)
	}
	primaryH := primaryDisplayHeight(api)
	allMons, primaryMon := queryAllMonitorsQuartz(api)
	isCollapsed := f.collapsed.Load()

	runOnMain(api, func() {
		if !f.dragging.Load() {
			return
		}
		defer f.dragging.Store(false)

		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)
		winW, winH := selfQuartz.Width(), selfQuartz.Height()

		nx, ny := NormalizeRestoredOrigin(selfQuartz.Left, selfQuartz.Top, winW, winH, allMons, primaryMon)
		nextAtt := offset{}
		if !isCollapsed && hasHost {
			dropped := Rect{Left: nx, Top: ny, Right: nx + winW, Bottom: ny + winH}
			nextAtt = attach(dropped, hostRect)
			if nextAtt.edge != EdgeNone {
				hostMon := bestMonitorForRect(hostRect, allMons, primaryMon)
				nx, ny = resolveAlignedPosition(nextAtt, winW, winH, hostRect, hostMon, hostMon, allMons)
			}
		}
		if nx != selfQuartz.Left || ny != selfQuartz.Top {
			appKitY := primaryH - (float64(ny) + curFrame.Size.Height)
			objc.Send[struct{}](f.self, api.selSetFrameOrigin, cgPoint{X: float64(nx), Y: appKitY})
			selfQuartz = Rect{Left: nx, Top: ny, Right: nx + winW, Bottom: ny + winH}
		}

		f.mu.Lock()
		f.dragAnchored = false
		f.lastSelfRect = selfQuartz
		if hasHost {
			f.lastHostRect = hostRect
		}
		var dockNotify func()
		if !isCollapsed {
			dockNotify = f.setAttachmentLocked(nextAtt)
		}
		stateCB := f.onStateChange
		att := f.att
		f.mu.Unlock()

		if dockNotify != nil {
			dockNotify()
		}
		if stateCB != nil && !isCollapsed {
			st := WindowState{
				Width:       int(winW),
				Height:      int(winH),
				X:           selfQuartz.Left,
				Y:           selfQuartz.Top,
				HasPos:      true,
				DockEdge:    att.edge,
				DockInside:  att.inside,
				DockOffsetY: att.dy,
			}
			go stateCB(st)
		}
	})
}

func (f *Follower) NotifyMoveSizeEnd() {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 || f.collapsed.Load() {
		return
	}
	targetPID := f.pid.Load()
	hostRect, _, hasHost := Rect{}, int64(0), false
	if targetPID > 0 {
		hostRect, _, hasHost = queryMainWindowQuartz(api, targetPID)
	}
	primaryH := primaryDisplayHeight(api)
	runOnMain(api, func() {
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)
		f.mu.Lock()
		f.lastSelfRect = selfQuartz
		var dockNotify func()
		if hasHost {
			f.lastHostRect = hostRect
			dockNotify = f.setAttachmentLocked(attach(selfQuartz, hostRect))
		}
		stateCB := f.onStateChange
		att := f.att
		f.mu.Unlock()
		if dockNotify != nil {
			dockNotify()
		}
		if stateCB != nil {
			go stateCB(WindowState{
				Width:       int(selfQuartz.Width()),
				Height:      int(selfQuartz.Height()),
				X:           selfQuartz.Left,
				Y:           selfQuartz.Top,
				HasPos:      true,
				DockEdge:    att.edge,
				DockInside:  att.inside,
				DockOffsetY: att.dy,
			})
		}
	})
}
func (f *Follower) SelfThreadID() uint32                   { return 0 }
func (f *Follower) SelfHWND() uintptr                      { return uintptr(f.self) }
func (f *Follower) SetActivationHooks(func(), func(uint32)) {}

func (f *Follower) Restore(st WindowState) {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		return
	}
	var dockNotify func()
	f.mu.Lock()
	if st.DockEdge != EdgeNone {
		dx := int32(0)
		if st.DockEdge == EdgeRight && st.DockInside && st.Width > 0 {
			dx = -int32(st.Width)
		} else if st.DockEdge == EdgeLeft && !st.DockInside && st.Width > 0 {
			dx = -int32(st.Width)
		}
		dockNotify = f.setAttachmentLocked(offset{edge: st.DockEdge, inside: st.DockInside, dx: dx, dy: st.DockOffsetY})
	}
	f.mu.Unlock()
	if dockNotify != nil {
		dockNotify()
	}
	if !st.HasPos {
		return
	}
	allMons, primaryMon := queryAllMonitorsQuartz(api)
	primaryH := primaryDisplayHeight(api)
	dispatchMain(api, func() {
		cur := objc.Send[cgRect](f.self, api.selFrame)
		winW := int32(math.Round(cur.Size.Width))
		winH := int32(math.Round(cur.Size.Height))
		if winW <= 0 {
			winW = 392
		}
		if winH <= 0 {
			winH = 712
		}
		nx, ny := NormalizeRestoredOrigin(st.X, st.Y, winW, winH, allMons, primaryMon)
		appKitY := primaryH - (float64(ny) + cur.Size.Height)
		objc.Send[struct{}](f.self, api.selSetFrameOrigin, cgPoint{X: float64(nx), Y: appKitY})
		f.mu.Lock()
		f.lastSelfRect = Rect{Left: nx, Top: ny, Right: nx + winW, Bottom: ny + winH}
		f.mu.Unlock()
	})
}

func (f *Follower) Present() {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		return
	}
	dispatchMain(api, func() {
		if objc.Send[bool](f.self, api.selIsMiniaturized) {
			objc.Send[struct{}](f.self, api.selDeminiaturize, objc.ID(0))
		}
		objc.Send[struct{}](f.self, api.selOrderFrontRegardless)
		objc.Send[struct{}](f.self, api.selMakeKeyAndOrderFront, objc.ID(0))
	})
}

func (f *Follower) FocusHost() {
	if f.dragging.Load() {
		return
	}
	api := loadDarwinAPIs()
	if api == nil {
		return
	}
	pid := f.pid.Load()
	selfPID := int32(os.Getpid())
	frontPID := frontmostPID(api)
	dispatchMain(api, func() {
		if f.dragging.Load() {
			return
		}
		// Relinquish NSPanel key-window input immediately so Photoshop single-key shortcuts work,
		// without deactivating Photoshop if Photoshop is already the active frontmost app.
		if f.self != 0 && objc.Send[bool](f.self, api.selIsKeyWindow) {
			objc.Send[struct{}](f.self, api.selResignKeyWindow)
		}
		if pid > 0 && api.clsNSRunningApplication != 0 && (frontPID == selfPID || frontPID == pid) {
			app := objc.Send[objc.ID](objc.ID(api.clsNSRunningApplication), api.selRunningAppWithPID, pid)
			if app != 0 && frontPID != pid {
				objc.Send[bool](app, api.selActivateWithOptions, nsApplicationActivateIgnoringOtherApp)
			}
		}
	})
}

func (f *Follower) ActivateForTextInput() bool {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		return false
	}
	dispatchMain(api, func() {
		if !objc.Send[bool](f.self, api.selIsKeyWindow) {
			objc.Send[struct{}](f.self, api.selMakeKeyAndOrderFront, objc.ID(0))
		}
	})
	return true
}

func (f *Follower) RestoreHostFocus() {
	f.FocusHost()
}

func (f *Follower) Stop() {
	f.stopOnce.Do(func() {
		close(f.stopCh)
	})
}

func (f *Follower) loop() {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		return
	}
	selfPID := int32(os.Getpid())
	ticker := time.NewTicker(120 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-f.stopCh:
			return
		case <-ticker.C:
			f.tick(api, selfPID)
		}
	}
}

func (f *Follower) tick(api *darwinAPIs, selfPID int32) {
	if f.dragging.Load() {
		return
	}
	targetPID := f.pid.Load()
	if targetPID <= 0 {
		return
	}
	hostRect, hostWinNum, ok := queryMainWindowQuartz(api, targetPID)
	if !ok {
		return
	}
	frontPID := frontmostPID(api)
	primaryH := primaryDisplayHeight(api)
	allMons, primaryMon := queryAllMonitorsQuartz(api)
	hostMon := bestMonitorForRect(hostRect, allMons, primaryMon)
	isCollapsed := f.collapsed.Load()

	dispatchMain(api, func() {
		if f.dragging.Load() {
			return
		}
		// 1. Update z-order: float above Photoshop when Photoshop or companion is frontmost,
		// otherwise drop to normal level directly above Photoshop so third-party apps aren't covered.
		if frontPID == targetPID || frontPID == selfPID {
			objc.Send[struct{}](f.self, api.selSetLevel, nsFloatingWindowLevel)
		} else {
			if objc.Send[bool](f.self, api.selIsKeyWindow) {
				objc.Send[struct{}](f.self, api.selResignKeyWindow)
			}
			objc.Send[struct{}](f.self, api.selSetLevel, nsNormalWindowLevel)
			if hostWinNum > 0 {
				objc.Send[struct{}](f.self, api.selOrderWindowRelTo, nsWindowAbove, int64(hostWinNum))
			}
		}

		if isCollapsed {
			return
		}

		// 2. Track user moves/resizes of our own window and follow when Photoshop moves.
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)

		f.mu.Lock()
		selfMoved := f.lastSelfRect != (Rect{}) && selfQuartz != f.lastSelfRect
		hostMoved := f.lastHostRect != (Rect{}) && hostRect != f.lastHostRect
		if selfMoved {
			dockNotify := f.setAttachmentLocked(attach(selfQuartz, hostRect))
			f.lastSelfRect = selfQuartz
			cb := f.onStateChange
			st := WindowState{
				Width:       int(selfQuartz.Width()),
				Height:      int(selfQuartz.Height()),
				X:           selfQuartz.Left,
				Y:           selfQuartz.Top,
				HasPos:      true,
				DockEdge:    f.att.edge,
				DockInside:  f.att.inside,
				DockOffsetY: f.att.dy,
			}
			f.mu.Unlock()
			if dockNotify != nil {
				dockNotify()
			}
			if cb != nil {
				go cb(st)
			}
			return
		}
		var initDockNotify func()
		if f.lastHostRect == (Rect{}) {
			if f.att.edge == EdgeNone {
				initDockNotify = f.setAttachmentLocked(attach(selfQuartz, hostRect))
			}
			f.lastHostRect = hostRect
			f.lastSelfRect = selfQuartz
		}
		att := f.att
		f.lastHostRect = hostRect
		f.mu.Unlock()
		if initDockNotify != nil {
			initDockNotify()
		}

		if hostMoved && att.edge != EdgeNone {
			winW, winH := selfQuartz.Width(), selfQuartz.Height()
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
			nx, ny := resolveAlignedPosition(att, winW, winH, hostRect, hostMon, hostMon, allMons)
			appKitY := primaryH - (float64(ny) + curFrame.Size.Height)
			objc.Send[struct{}](f.self, api.selSetFrameOrigin, cgPoint{X: float64(nx), Y: appKitY})
			f.mu.Lock()
			f.lastSelfRect = Rect{Left: nx, Top: ny, Right: nx + winW, Bottom: ny + winH}
			f.mu.Unlock()
		}
	})
}

func appKitToQuartzRect(frame cgRect, primaryH float64) Rect {
	return Rect{
		Left:   int32(math.Round(frame.Origin.X)),
		Top:    int32(math.Round(primaryH - (frame.Origin.Y + frame.Size.Height))),
		Right:  int32(math.Round(frame.Origin.X + frame.Size.Width)),
		Bottom: int32(math.Round(primaryH - frame.Origin.Y)),
	}
}

func cgRectToQuartz(r cgRect) Rect {
	return Rect{
		Left:   int32(math.Round(r.Origin.X)),
		Top:    int32(math.Round(r.Origin.Y)),
		Right:  int32(math.Round(r.Origin.X + r.Size.Width)),
		Bottom: int32(math.Round(r.Origin.Y + r.Size.Height)),
	}
}

func queryAllMonitorsQuartz(api *darwinAPIs) (all []Rect, primary Rect) {
	mainBounds := api.cgDisplayBounds(api.cgMainDisplayID())
	primary = cgRectToQuartz(mainBounds)
	if primary.Empty() {
		primary = Rect{Left: 0, Top: 0, Right: 1920, Bottom: 1080}
	}
	if api.cgGetActiveDisplayList == nil {
		return []Rect{primary}, primary
	}
	var ids [maxActiveDisplays]uint32
	var count uint32
	if api.cgGetActiveDisplayList(maxActiveDisplays, &ids[0], &count) != 0 || count == 0 {
		return []Rect{primary}, primary
	}
	if count > maxActiveDisplays {
		count = maxActiveDisplays
	}
	all = make([]Rect, 0, int(count))
	for i := uint32(0); i < count; i++ {
		r := cgRectToQuartz(api.cgDisplayBounds(ids[i]))
		if !r.Empty() {
			all = append(all, r)
		}
	}
	if len(all) == 0 {
		all = []Rect{primary}
	}
	return all, primary
}

func bestMonitorForRect(target Rect, all []Rect, fallback Rect) Rect {
	best := fallback
	var bestArea int64
	for _, m := range all {
		if a := target.IntersectionArea(m); a > bestArea {
			bestArea = a
			best = m
		}
	}
	return best
}

func primaryDisplayHeight(api *darwinAPIs) float64 {
	b := api.cgDisplayBounds(api.cgMainDisplayID())
	if b.Size.Height <= 0 {
		return 1080
	}
	return b.Size.Height
}

func frontmostPID(api *darwinAPIs) int32 {
	if api.clsNSWorkspace == 0 {
		return 0
	}
	ws := objc.Send[objc.ID](objc.ID(api.clsNSWorkspace), api.selSharedWorkspace)
	if ws == 0 {
		return 0
	}
	app := objc.Send[objc.ID](ws, api.selFrontmostApp)
	if app == 0 {
		return 0
	}
	return objc.Send[int32](app, api.selProcessIdentifier)
}

func queryMainWindowQuartz(api *darwinAPIs, targetPID int32) (Rect, int64, bool) {
	arr := api.cgWindowListCopyWindowInfo(cgWindowListOptionOnScreenOnly|cgWindowListOptionExcludeDesktopElems, cgNullWindowID)
	if arr == 0 {
		return Rect{}, 0, false
	}
	defer api.cfRelease(arr)

	n := api.cfArrayGetCount(arr)
	var bestRect Rect
	var bestArea int64
	var bestNum int64
	found := false

	for i := 0; i < n; i++ {
		dict := api.cfArrayGetValueAtIdx(arr, i)
		if dict == 0 {
			continue
		}
		pidNum := api.cfDictionaryGetValue(dict, api.kOwnerPID)
		if pidNum == 0 {
			continue
		}
		var pid int32
		if !api.cfNumberGetValue(pidNum, cfNumberSInt32Type, unsafe.Pointer(&pid)) || pid != targetPID {
			continue
		}
		if api.kLayer != 0 {
			if layerNum := api.cfDictionaryGetValue(dict, api.kLayer); layerNum != 0 {
				var layer int32
				if api.cfNumberGetValue(layerNum, cfNumberSInt32Type, unsafe.Pointer(&layer)) && layer != 0 {
					continue
				}
			}
		}
		boundsDict := api.cfDictionaryGetValue(dict, api.kBounds)
		if boundsDict == 0 {
			continue
		}
		var r cgRect
		if !api.cgRectMakeWithDict(boundsDict, &r) || r.Size.Width < 200 || r.Size.Height < 200 {
			continue
		}
		area := int64(r.Size.Width * r.Size.Height)
		if area > bestArea {
			bestArea = area
			bestRect = cgRectToQuartz(r)
			if api.kNumber != 0 {
				if numObj := api.cfDictionaryGetValue(dict, api.kNumber); numObj != 0 {
					var num int64
					if api.cfNumberGetValue(numObj, cfNumberSInt64Type, unsafe.Pointer(&num)) {
						bestNum = num
					}
				}
			}
			found = true
		}
	}
	return bestRect, bestNum, found
}
