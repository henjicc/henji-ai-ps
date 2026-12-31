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

// macOS window following & Photoshop workspace docking WITHOUT requiring Accessibility or
// Screen Recording permissions:
//   - CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements)
//     exposes kCGWindowOwnerPID, kCGWindowLayer, kCGWindowBounds, and kCGWindowNumber for every
//     on-screen window without triggering TCC prompts (only kCGWindowName requires Screen Recording).
//   - Exact inner Photoshop OWL workspace bounds (avoiding Options Bar, Toolbar, and right Layers
//     dock) are reported directly from inside Photoshop's own Cocoa process by HenjiBridge.plugin
//     via SetWorkspaceHint, with zero-permission floating-panel CGWindow classification, silent
//     AXUIElement inspection (only if AXIsProcessTrusted is already true), and host content fallback.
//   - Live titlebar & floating-ball dragging reads [NSEvent mouseLocation] synchronously on the
//     AppKit main thread (via pthread_main_np), displays a 3px Photoshop-blue snap preview bar
//     while hovering a dock seam, and stretches full-height beside Layers/Toolbar when docked inside.

const (
	cgWindowListOptionOnScreenOnly        uint32 = 1 << 0
	cgWindowListOptionExcludeDesktopElems uint32 = 1 << 4
	cgNullWindowID                        uint32 = 0
	cfNumberSInt32Type                           = 3
	cfNumberSInt64Type                           = 4
	cfNumberFloat64Type                          = 6
	cfStringEncodingUTF8                  uint32 = 0x08000100
	axValueTypeCGPoint                    int32  = 1
	axValueTypeCGSize                     int32  = 2
	nsNormalWindowLevel                   int64  = 0
	nsFloatingWindowLevel                 int64  = 3
	nsWindowAbove                         int64  = 1
	nsApplicationActivateIgnoringOtherApp uint64 = 1 << 1
	maxActiveDisplays                     uint32 = 16
	macFallbackTopChrome                  int32  = 64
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

	cfArrayGetCount           func(arr uintptr) int
	cfArrayGetValueAtIdx      func(arr uintptr, idx int) uintptr
	cfDictionaryGetValue      func(dict, key uintptr) uintptr
	cfNumberGetValue          func(num uintptr, numType int, out unsafe.Pointer) bool
	cfStringCreateWithCString func(alloc uintptr, cstr *byte, encoding uint32) uintptr
	cfEqual                   func(a, b uintptr) bool
	cfRelease                 func(cf uintptr)

	// Optional silent AX symbols (only queried when AXIsProcessTrusted() is ALREADY true;
	// never triggers any macOS permission prompt).
	axIsProcessTrusted            func() bool
	axUIElementCreateApplication  func(pid int32) uintptr
	axUIElementCopyAttributeValue func(el, attr uintptr, out *uintptr) int32
	axValueGetValue               func(val uintptr, valueType int32, out unsafe.Pointer) bool
	axAttrWindows                 uintptr
	axAttrChildren                uintptr
	axAttrRole                    uintptr
	axAttrPosition                uintptr
	axAttrSize                    uintptr
	axRoleScrollBar               uintptr
	axRoleTextField               uintptr

	dispatchAsyncF        func(queue uintptr, ctx uintptr, work uintptr)
	pthreadMainNP         func() int32
	dispatchMainQueueAddr uintptr

	kOwnerPID uintptr
	kLayer    uintptr
	kBounds   uintptr
	kNumber   uintptr
	kAlpha    uintptr

	clsNSWorkspace          objc.Class
	clsNSRunningApplication objc.Class
	clsNSEvent              objc.Class
	clsNSWindow             objc.Class
	clsNSColor              objc.Class
	clsNSScreen             objc.Class

	selAlloc                 objc.SEL
	selInitWithContentRect   objc.SEL
	selSharedWorkspace       objc.SEL
	selFrontmostApp          objc.SEL
	selProcessIdentifier     objc.SEL
	selRunningAppWithPID     objc.SEL
	selActivateWithOptions   objc.SEL
	selMouseLocation         objc.SEL
	selFrame                 objc.SEL
	selVisibleFrame          objc.SEL
	selScreens               objc.SEL
	selCount                 objc.SEL
	selObjectAtIndex         objc.SEL
	selSetFrameOrigin        objc.SEL
	selSetFrameDisplay       objc.SEL
	selSetBackgroundColor    objc.SEL
	selSetOpaque             objc.SEL
	selSetHasShadow          objc.SEL
	selSetIgnoresMouseEvents objc.SEL
	selSetReleasedWhenClosed objc.SEL
	selSetCollectionBehavior objc.SEL
	selSetLevel              objc.SEL
	selOrderFrontRegardless  objc.SEL
	selOrderBack             objc.SEL
	selOrderWindowRelTo      objc.SEL
	selOrderOut              objc.SEL
	selIsVisible             objc.SEL
	selClose                 objc.SEL
	selMakeKeyAndOrderFront  objc.SEL
	selResignKeyWindow       objc.SEL
	selIsKeyWindow           objc.SEL
	selIsMiniaturized        objc.SEL
	selDeminiaturize         objc.SEL
	selColorWithSRGB         objc.SEL
}

var (
	macOnce sync.Once
	macAPI  darwinAPIs
)

func cfStr(api *darwinAPIs, s string) uintptr {
	if api == nil || api.cfStringCreateWithCString == nil {
		return 0
	}
	b := append([]byte(s), 0)
	return api.cfStringCreateWithCString(0, &b[0], cfStringEncodingUTF8)
}

func loadDarwinAPIs() *darwinAPIs {
	macOnce.Do(func() {
		cg, err1 := purego.Dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", purego.RTLD_LAZY)
		cf, err2 := purego.Dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", purego.RTLD_LAZY)
		sys, err3 := purego.Dlopen("/usr/lib/libSystem.B.dylib", purego.RTLD_LAZY)
		if err1 != nil || err2 != nil || err3 != nil {
			return
		}
		_, _ = purego.Dlopen("/System/Library/Frameworks/AppKit.framework/AppKit", purego.RTLD_LAZY)
		purego.RegisterLibFunc(&macAPI.cgWindowListCopyWindowInfo, cg, "CGWindowListCopyWindowInfo")
		purego.RegisterLibFunc(&macAPI.cgRectMakeWithDict, cg, "CGRectMakeWithDictionaryRepresentation")
		purego.RegisterLibFunc(&macAPI.cgMainDisplayID, cg, "CGMainDisplayID")
		purego.RegisterLibFunc(&macAPI.cgDisplayBounds, cg, "CGDisplayBounds")
		purego.RegisterLibFunc(&macAPI.cgGetActiveDisplayList, cg, "CGGetActiveDisplayList")

		purego.RegisterLibFunc(&macAPI.cfArrayGetCount, cf, "CFArrayGetCount")
		purego.RegisterLibFunc(&macAPI.cfArrayGetValueAtIdx, cf, "CFArrayGetValueAtIndex")
		purego.RegisterLibFunc(&macAPI.cfDictionaryGetValue, cf, "CFDictionaryGetValue")
		purego.RegisterLibFunc(&macAPI.cfNumberGetValue, cf, "CFNumberGetValue")
		purego.RegisterLibFunc(&macAPI.cfStringCreateWithCString, cf, "CFStringCreateWithCString")
		purego.RegisterLibFunc(&macAPI.cfEqual, cf, "CFEqual")
		purego.RegisterLibFunc(&macAPI.cfRelease, cf, "CFRelease")

		purego.RegisterLibFunc(&macAPI.dispatchAsyncF, sys, "dispatch_async_f")
		purego.RegisterLibFunc(&macAPI.pthreadMainNP, sys, "pthread_main_np")
		mainQ, errQ := purego.Dlsym(sys, "_dispatch_main_q")
		if errQ != nil || mainQ == 0 {
			return
		}
		macAPI.dispatchMainQueueAddr = mainQ

		// Optional ApplicationServices for silent AX inspection when already trusted.
		if as, errAS := purego.Dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", purego.RTLD_LAZY); errAS == nil {
			if sym, err := purego.Dlsym(as, "AXIsProcessTrusted"); err == nil && sym != 0 {
				purego.RegisterLibFunc(&macAPI.axIsProcessTrusted, as, "AXIsProcessTrusted")
				purego.RegisterLibFunc(&macAPI.axUIElementCreateApplication, as, "AXUIElementCreateApplication")
				purego.RegisterLibFunc(&macAPI.axUIElementCopyAttributeValue, as, "AXUIElementCopyAttributeValue")
				purego.RegisterLibFunc(&macAPI.axValueGetValue, as, "AXValueGetValue")
				macAPI.axAttrWindows = cfStr(&macAPI, "AXWindows")
				macAPI.axAttrChildren = cfStr(&macAPI, "AXChildren")
				macAPI.axAttrRole = cfStr(&macAPI, "AXRole")
				macAPI.axAttrPosition = cfStr(&macAPI, "AXPosition")
				macAPI.axAttrSize = cfStr(&macAPI, "AXSize")
				macAPI.axRoleScrollBar = cfStr(&macAPI, "AXScrollBar")
				macAPI.axRoleTextField = cfStr(&macAPI, "AXTextField")
			}
		}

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
		macAPI.kAlpha = derefCFString("kCGWindowAlpha")
		if macAPI.kOwnerPID == 0 || macAPI.kBounds == 0 {
			return
		}

		macAPI.clsNSWorkspace = objc.GetClass("NSWorkspace")
		macAPI.clsNSRunningApplication = objc.GetClass("NSRunningApplication")
		macAPI.clsNSEvent = objc.GetClass("NSEvent")
		macAPI.clsNSWindow = objc.GetClass("NSWindow")
		macAPI.clsNSColor = objc.GetClass("NSColor")
		macAPI.clsNSScreen = objc.GetClass("NSScreen")

		macAPI.selAlloc = objc.RegisterName("alloc")
		macAPI.selInitWithContentRect = objc.RegisterName("initWithContentRect:styleMask:backing:defer:")
		macAPI.selSharedWorkspace = objc.RegisterName("sharedWorkspace")
		macAPI.selFrontmostApp = objc.RegisterName("frontmostApplication")
		macAPI.selProcessIdentifier = objc.RegisterName("processIdentifier")
		macAPI.selRunningAppWithPID = objc.RegisterName("runningApplicationWithProcessIdentifier:")
		macAPI.selActivateWithOptions = objc.RegisterName("activateWithOptions:")
		macAPI.selMouseLocation = objc.RegisterName("mouseLocation")
		macAPI.selFrame = objc.RegisterName("frame")
		macAPI.selVisibleFrame = objc.RegisterName("visibleFrame")
		macAPI.selScreens = objc.RegisterName("screens")
		macAPI.selCount = objc.RegisterName("count")
		macAPI.selObjectAtIndex = objc.RegisterName("objectAtIndex:")
		macAPI.selSetFrameOrigin = objc.RegisterName("setFrameOrigin:")
		macAPI.selSetFrameDisplay = objc.RegisterName("setFrame:display:")
		macAPI.selSetBackgroundColor = objc.RegisterName("setBackgroundColor:")
		macAPI.selSetOpaque = objc.RegisterName("setOpaque:")
		macAPI.selSetHasShadow = objc.RegisterName("setHasShadow:")
		macAPI.selSetIgnoresMouseEvents = objc.RegisterName("setIgnoresMouseEvents:")
		macAPI.selSetReleasedWhenClosed = objc.RegisterName("setReleasedWhenClosed:")
		macAPI.selSetCollectionBehavior = objc.RegisterName("setCollectionBehavior:")
		macAPI.selSetLevel = objc.RegisterName("setLevel:")
		macAPI.selOrderFrontRegardless = objc.RegisterName("orderFrontRegardless")
		macAPI.selOrderBack = objc.RegisterName("orderBack:")
		macAPI.selOrderWindowRelTo = objc.RegisterName("orderWindow:relativeTo:")
		macAPI.selOrderOut = objc.RegisterName("orderOut:")
		macAPI.selIsVisible = objc.RegisterName("isVisible")
		macAPI.selClose = objc.RegisterName("close")
		macAPI.selMakeKeyAndOrderFront = objc.RegisterName("makeKeyAndOrderFront:")
		macAPI.selResignKeyWindow = objc.RegisterName("resignKeyWindow")
		macAPI.selIsKeyWindow = objc.RegisterName("isKeyWindow")
		macAPI.selIsMiniaturized = objc.RegisterName("isMiniaturized")
		macAPI.selDeminiaturize = objc.RegisterName("deminiaturize:")
		macAPI.selColorWithSRGB = objc.RegisterName("colorWithSRGBRed:green:blue:alpha:")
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
	stopped   atomic.Bool

	preview             snapPreviewBar // main-thread only
	hiddenForHost       bool           // main-thread only
	currentLevel        int64          // main-thread only
	hasLevel            bool           // main-thread only
	wasForegroundActive bool           // main-thread only
	hasObservedVis      bool           // main-thread only

	mu                  sync.Mutex
	att                 offset
	savedFloatH         int32
	userPositioned      bool
	lastHostRect        Rect
	lastSelfRect        Rect
	lastWorkspace       Rect
	bridgeHostRect      Rect
	bridgeWorkspace     Rect
	lastWSRequest       time.Time
	dragAnchored        bool
	dragStartMouse      cgPoint
	dragStartOrigin     cgPoint
	dragHostRect        Rect
	dragHasHost         bool
	dragPrimaryH        float64
	onStateChange       func(WindowState)
	onDockChange        func(Edge)
	onCollapsedChange   func(bool)
	onForegroundReturn  func()
	onRequestWorkspace  func()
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
	prev := f.pid.Swap(int32(pid))
	if pid == 0 {
		f.mu.Lock()
		f.bridgeHostRect = Rect{}
		f.bridgeWorkspace = Rect{}
		f.lastHostRect = Rect{}
		f.lastWorkspace = Rect{}
		dockNotify := f.setAttachmentLocked(offset{})
		f.mu.Unlock()
		if dockNotify != nil {
			dockNotify()
		}
		if api := loadDarwinAPIs(); api != nil && f.self != 0 && !f.stopped.Load() {
			dispatchMain(api, func() {
				if f.stopped.Load() || f.self == 0 {
					return
				}
				if f.hiddenForHost {
					f.hiddenForHost = false
					f.setWindowLevelMain(api, nsNormalWindowLevel)
					objc.Send[struct{}](f.self, api.selOrderFrontRegardless)
				} else {
					f.setWindowLevelMain(api, nsNormalWindowLevel)
				}
			})
		}
		return
	}
	if prev != int32(pid) {
		f.requestWorkspaceNow(true)
	}
}

// SetWorkspaceHint stores exact inner Photoshop workspace bounds reported from inside
// Photoshop's own Cocoa process by HenjiBridge.plugin (zero macOS permissions required).
func (f *Follower) SetWorkspaceHint(host, workspace Rect) {
	if host.Empty() || workspace.Empty() {
		return
	}
	f.mu.Lock()
	f.bridgeHostRect = host
	f.bridgeWorkspace = workspace
	f.mu.Unlock()
}

// SetWorkspaceRequester registers a non-blocking callback that asks HenjiBridge.plugin
// to refresh and push the latest Cocoa OWL workspace geometry.
func (f *Follower) SetWorkspaceRequester(fn func()) {
	f.mu.Lock()
	f.onRequestWorkspace = fn
	f.mu.Unlock()
	if fn != nil && f.pid.Load() > 0 {
		f.requestWorkspaceNow(true)
	}
}

func (f *Follower) requestWorkspaceNow(force bool) {
	f.mu.Lock()
	cb := f.onRequestWorkspace
	now := time.Now()
	if cb == nil || (!force && now.Sub(f.lastWSRequest) < 450*time.Millisecond) {
		f.mu.Unlock()
		return
	}
	f.lastWSRequest = now
	f.mu.Unlock()
	go cb()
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

func (f *Follower) SetOnForegroundReturn(fn func()) {
	f.mu.Lock()
	f.onForegroundReturn = fn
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

func (f *Follower) buildWindowStateLocked(selfQuartz Rect) WindowState {
	floatH := int(f.savedFloatH)
	if floatH <= 0 && (f.att.edge == EdgeNone || !f.att.inside) {
		floatH = int(selfQuartz.Height())
	}
	return WindowState{
		Width:       int(selfQuartz.Width()),
		Height:      int(selfQuartz.Height()),
		FloatHeight: floatH,
		X:           selfQuartz.Left,
		Y:           selfQuartz.Top,
		HasPos:      true,
		DockEdge:    f.att.edge,
		DockInside:  f.att.inside,
		DockOffsetY: f.att.dy,
	}
}

func (f *Follower) ToggleDock() {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		return
	}
	targetPID := f.pid.Load()
	hostRect, _, hasHost := Rect{}, int64(0), false
	if targetPID > 0 {
		f.requestWorkspaceNow(true)
		hostRect, _, hasHost = queryMainWindowQuartz(api, targetPID)
	}
	primaryH := primaryDisplayHeight(api)

	runOnMain(api, func() {
		allMons, allWorks, primaryMon, primaryWork := queryScreenGeometryMain(api, primaryH)
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)
		winW, winH := selfQuartz.Width(), selfQuartz.Height()

		var ws Rect
		if hasHost {
			ws = f.resolveWorkspace(api, targetPID, hostRect)
		}

		f.mu.Lock()
		wasDockedInside := f.att.edge != EdgeNone && f.att.inside
		var next offset
		if f.att.edge != EdgeNone || !hasHost {
			next = offset{edge: EdgeNone}
		} else {
			hostMon, hostWork := bestMonitorAndWorkForRect(hostRect, allMons, allWorks, primaryMon, primaryWork)
			next = ToggleDockOffset(f.att, selfQuartz, hostRect, hostMon, hostWork, allWorks, 96)
		}

		if hasHost && next.edge != EdgeNone {
			hostMon, hostWork := bestMonitorAndWorkForRect(hostRect, allMons, allWorks, primaryMon, primaryWork)
			target, stretched := ResolveWorkspaceDockedRect(next, winW, winH, hostRect, ws, hostMon, hostWork, allWorks)
			if stretched {
				next.inside = true
				if f.savedFloatH == 0 {
					f.savedFloatH = winH
				}
			}
			if !target.Empty() && target != selfQuartz {
				setWindowFrameQuartz(api, f.self, target, primaryH)
				selfQuartz = target
			}
			f.lastSelfRect = selfQuartz
			f.lastHostRect = hostRect
			f.lastWorkspace = ws
		} else if wasDockedInside && f.savedFloatH >= 400 {
			// Detaching from full-height workspace dock: restore comfortable floating height.
			restoreH := f.savedFloatH
			f.savedFloatH = 0
			if selfQuartz.Height() > restoreH {
				restored := Rect{
					Left:   selfQuartz.Left,
					Top:    selfQuartz.Top,
					Right:  selfQuartz.Left + winW,
					Bottom: selfQuartz.Top + restoreH,
				}
				setWindowFrameQuartz(api, f.self, restored, primaryH)
				selfQuartz = restored
			}
			f.lastSelfRect = selfQuartz
		}

		f.userPositioned = true
		dockNotify := f.setAttachmentLocked(next)
		stateCB := f.onStateChange
		st := f.buildWindowStateLocked(selfQuartz)
		f.mu.Unlock()

		if dockNotify != nil {
			dockNotify()
		}
		if stateCB != nil && !f.collapsed.Load() {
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
	targetPID := f.pid.Load()
	hostRect, _, hasHost := Rect{}, int64(0), false
	if targetPID > 0 && !f.collapsed.Load() {
		f.requestWorkspaceNow(true)
		hostRect, _, hasHost = queryMainWindowQuartz(api, targetPID)
	}
	primaryH := primaryDisplayHeight(api)

	f.mu.Lock()
	f.dragAnchored = false
	f.dragHostRect = hostRect
	f.dragHasHost = hasHost
	f.dragPrimaryH = primaryH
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

// UpdateBallDrag moves the window smoothly with the live AppKit cursor position and renders
// a Photoshop-blue vertical snap preview guide when hovering near a magnetic dock seam.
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
		hostRect := f.dragHostRect
		hasHost := f.dragHasHost
		primaryH := f.dragPrimaryH
		f.mu.Unlock()
		if !anchored {
			return
		}
		mouse := objc.Send[cgPoint](objc.ID(api.clsNSEvent), api.selMouseLocation)
		nx := startOrigin.X + (mouse.X - startMouse.X)
		ny := startOrigin.Y + (mouse.Y - startMouse.Y)
		objc.Send[struct{}](f.self, api.selSetFrameOrigin, cgPoint{X: nx, Y: ny})

		if f.collapsed.Load() || !hasHost {
			f.preview.hide(api)
			return
		}
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)
		ws := f.resolveWorkspace(api, f.pid.Load(), hostRect)
		if line, hit := SnapPreviewLine(selfQuartz, hostRect, ws, snapThreshold(96)); hit {
			f.preview.show(api, line, primaryH)
		} else {
			f.preview.hide(api)
		}
	})
}

// EndBallDrag finishes dragging, hides the snap preview guide, clamps the window onto
// visible monitors, evaluates magnetic inner/outer workspace docking against Photoshop,
// stretches or restores floating height cleanly, and persists WindowState.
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
	isCollapsed := f.collapsed.Load()

	runOnMain(api, func() {
		f.preview.hide(api)
		if !f.dragging.Load() {
			return
		}
		defer f.dragging.Store(false)

		allMons, allWorks, primaryMon, primaryWork := queryScreenGeometryMain(api, primaryH)
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)
		winW, winH := selfQuartz.Width(), selfQuartz.Height()

		nx, ny := NormalizeRestoredOrigin(selfQuartz.Left, selfQuartz.Top, winW, winH, allWorks, primaryWork)
		dropped := Rect{Left: nx, Top: ny, Right: nx + winW, Bottom: ny + winH}
		target := dropped
		nextAtt := offset{}
		var ws Rect

		f.mu.Lock()
		wasDockedInside := f.att.edge != EdgeNone && f.att.inside
		savedFloatH := f.savedFloatH
		f.mu.Unlock()

		if !isCollapsed && hasHost {
			ws = f.resolveWorkspace(api, targetPID, hostRect)
			nextAtt = AttachWorkspace(dropped, hostRect, ws, snapThreshold(96))
			if nextAtt.edge != EdgeNone {
				if nextAtt.inside && savedFloatH == 0 {
					savedFloatH = winH
				}
				hostMon, hostWork := bestMonitorAndWorkForRect(hostRect, allMons, allWorks, primaryMon, primaryWork)
				resolved, stretched := ResolveWorkspaceDockedRect(nextAtt, winW, winH, hostRect, ws, hostMon, hostWork, allWorks)
				if !resolved.Empty() {
					target = resolved
				}
				if stretched {
					nextAtt.inside = true
					if savedFloatH == 0 {
						savedFloatH = winH
					}
				}
			} else if wasDockedInside && savedFloatH >= 400 {
				// Detached from full-height workspace dock: restore comfortable floating height.
				if dropped.Height() > savedFloatH {
					target = Rect{
						Left:   dropped.Left,
						Top:    dropped.Top,
						Right:  dropped.Left + winW,
						Bottom: dropped.Top + savedFloatH,
					}
					rx, ry := NormalizeRestoredOrigin(target.Left, target.Top, target.Width(), target.Height(), allWorks, primaryWork)
					target = Rect{Left: rx, Top: ry, Right: rx + target.Width(), Bottom: ry + target.Height()}
				}
				savedFloatH = 0
			}
		}

		if target != selfQuartz {
			setWindowFrameQuartz(api, f.self, target, primaryH)
			selfQuartz = target
		}

		f.mu.Lock()
		f.dragAnchored = false
		f.userPositioned = true
		f.savedFloatH = savedFloatH
		f.lastSelfRect = selfQuartz
		if hasHost {
			f.lastHostRect = hostRect
			f.lastWorkspace = ws
		}
		var dockNotify func()
		if !isCollapsed {
			dockNotify = f.setAttachmentLocked(nextAtt)
		}
		stateCB := f.onStateChange
		st := f.buildWindowStateLocked(selfQuartz)
		f.mu.Unlock()

		if dockNotify != nil {
			dockNotify()
		}
		if stateCB != nil && !isCollapsed {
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
		allMons, allWorks, primaryMon, primaryWork := queryScreenGeometryMain(api, primaryH)
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)

		var ws Rect
		var dockNotify func()
		f.mu.Lock()
		f.userPositioned = true
		if hasHost {
			ws = f.resolveWorkspace(api, targetPID, hostRect)
			nextAtt := AttachWorkspace(selfQuartz, hostRect, ws, snapThreshold(96))
			if nextAtt.edge != EdgeNone {
				if nextAtt.inside && f.savedFloatH == 0 {
					f.savedFloatH = selfQuartz.Height()
				}
				hostMon, hostWork := bestMonitorAndWorkForRect(hostRect, allMons, allWorks, primaryMon, primaryWork)
				if resolved, stretched := ResolveWorkspaceDockedRect(nextAtt, selfQuartz.Width(), selfQuartz.Height(), hostRect, ws, hostMon, hostWork, allWorks); !resolved.Empty() {
					if stretched {
						nextAtt.inside = true
					}
					if resolved != selfQuartz {
						setWindowFrameQuartz(api, f.self, resolved, primaryH)
						selfQuartz = resolved
					}
				}
			}
			f.lastHostRect = hostRect
			f.lastWorkspace = ws
			dockNotify = f.setAttachmentLocked(nextAtt)
		}
		f.lastSelfRect = selfQuartz
		stateCB := f.onStateChange
		st := f.buildWindowStateLocked(selfQuartz)
		f.mu.Unlock()

		if dockNotify != nil {
			dockNotify()
		}
		if stateCB != nil {
			go stateCB(st)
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
	if st.FloatHeight >= 400 {
		f.savedFloatH = int32(st.FloatHeight)
	}
	if st.HasPos || st.DockEdge != EdgeNone {
		f.userPositioned = true
	}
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
	primaryH := primaryDisplayHeight(api)
	runOnMain(api, func() {
		_, allWorks, _, primaryWork := queryScreenGeometryMain(api, primaryH)
		cur := objc.Send[cgRect](f.self, api.selFrame)
		winW := int32(math.Round(cur.Size.Width))
		winH := int32(math.Round(cur.Size.Height))
		if winW <= 0 {
			winW = 392
		}
		if winH <= 0 {
			winH = 712
		}
		nx, ny := NormalizeRestoredOrigin(st.X, st.Y, winW, winH, allWorks, primaryWork)
		target := Rect{Left: nx, Top: ny, Right: nx + winW, Bottom: ny + winH}
		setWindowFrameQuartz(api, f.self, target, primaryH)
		f.mu.Lock()
		f.lastSelfRect = target
		f.mu.Unlock()
	})
}

func (f *Follower) Present() {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 || f.stopped.Load() {
		return
	}
	hasTarget := f.pid.Load() > 0
	dispatchMain(api, func() {
		if f.stopped.Load() || f.self == 0 {
			return
		}
		f.hiddenForHost = false
		if hasTarget {
			f.setWindowLevelMain(api, nsFloatingWindowLevel)
		} else {
			f.setWindowLevelMain(api, nsNormalWindowLevel)
		}
		if objc.Send[bool](f.self, api.selIsMiniaturized) {
			objc.Send[struct{}](f.self, api.selDeminiaturize, objc.ID(0))
		}
		objc.Send[struct{}](f.self, api.selOrderFrontRegardless)
		objc.Send[struct{}](f.self, api.selMakeKeyAndOrderFront, objc.ID(0))
	})
}

func (f *Follower) FocusHost() {
	if f.dragging.Load() || f.stopped.Load() {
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
		if f.dragging.Load() || f.stopped.Load() {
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
	if api == nil || f.self == 0 || f.stopped.Load() {
		return false
	}
	dispatchMain(api, func() {
		if f.stopped.Load() || f.self == 0 {
			return
		}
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
		f.stopped.Store(true)
		close(f.stopCh)
		if api := loadDarwinAPIs(); api != nil {
			runOnMain(api, func() {
				f.preview.destroy(api)
			})
		}
	})
}

func (f *Follower) loop() {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		return
	}
	selfPID := int32(os.Getpid())
	ticker := time.NewTicker(80 * time.Millisecond)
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

type hostVisibilityAction int

const (
	hostVisHide hostVisibilityAction = iota
	hostVisShowFloating
	hostVisShowNormalBehind
)

func decideHostVisibility(hasHost bool, frontPID, targetPID, selfPID int32, coveredByForeign bool) hostVisibilityAction {
	if !hasHost {
		return hostVisHide
	}
	if frontPID == targetPID || frontPID == selfPID {
		return hostVisShowFloating
	}
	if coveredByForeign {
		return hostVisHide
	}
	return hostVisShowNormalBehind
}

func isRectCoveredByAny(target Rect, foreign []Rect) bool {
	if target.Empty() || len(foreign) == 0 {
		return false
	}
	for _, r := range foreign {
		if target.Intersects(r) {
			return true
		}
	}
	return false
}

func (f *Follower) setWindowLevelMain(api *darwinAPIs, level int64) {
	if f.hasLevel && f.currentLevel == level {
		return
	}
	objc.Send[struct{}](f.self, api.selSetLevel, level)
	f.currentLevel = level
	f.hasLevel = true
}

func (f *Follower) hideForHostMain(api *darwinAPIs) {
	f.preview.hide(api)
	if objc.Send[bool](f.self, api.selIsKeyWindow) {
		objc.Send[struct{}](f.self, api.selResignKeyWindow)
	}
	f.setWindowLevelMain(api, nsNormalWindowLevel)
	if !f.hiddenForHost || objc.Send[bool](f.self, api.selIsVisible) {
		objc.Send[struct{}](f.self, api.selOrderOut, objc.ID(0))
	}
	f.hiddenForHost = true
	f.wasForegroundActive = false
	f.hasObservedVis = true
}

func (f *Follower) tick(api *darwinAPIs, selfPID int32) {
	if f.dragging.Load() || f.stopped.Load() {
		return
	}
	targetPID := f.pid.Load()
	if targetPID <= 0 {
		return
	}
	snap := queryHostWindowSnapshotQuartz(api, targetPID, selfPID)
	if !snap.hasHost {
		// Photoshop is minimized, hidden (Cmd+H), or on another Space: hide our companion too.
		dispatchMain(api, func() {
			if f.stopped.Load() || f.self == 0 || f.dragging.Load() || f.pid.Load() != targetPID {
				return
			}
			f.hideForHostMain(api)
		})
		return
	}

	hostRect := snap.hostRect
	primaryH := primaryDisplayHeight(api)
	isCollapsed := f.collapsed.Load()
	if !isCollapsed {
		f.mu.Lock()
		wantRefresh := f.att.edge != EdgeNone || hostRect != f.lastHostRect || f.bridgeWorkspace.Empty()
		f.mu.Unlock()
		if wantRefresh {
			f.requestWorkspaceNow(false)
		}
	}
	ws := f.resolveWorkspace(api, targetPID, hostRect)

	dispatchMain(api, func() {
		if f.stopped.Load() || f.self == 0 || f.dragging.Load() || f.pid.Load() != targetPID {
			return
		}
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := appKitToQuartzRect(curFrame, primaryH)

		// 1. Update visibility & z-order on the main thread using live frontmost app + global Z-order.
		frontPID := frontmostPID(api)
		covered := isRectCoveredByAny(selfQuartz, snap.foreignAboveHost)
		switch decideHostVisibility(true, frontPID, targetPID, selfPID, covered) {
		case hostVisHide:
			f.hideForHostMain(api)
			return
		case hostVisShowFloating:
			f.setWindowLevelMain(api, nsFloatingWindowLevel)
			if f.hiddenForHost || !objc.Send[bool](f.self, api.selIsVisible) {
				objc.Send[struct{}](f.self, api.selOrderFrontRegardless)
				f.hiddenForHost = false
			}
			returning := f.hasObservedVis && !f.wasForegroundActive
			f.wasForegroundActive = true
			f.hasObservedVis = true
			if returning {
				f.mu.Lock()
				cb := f.onForegroundReturn
				f.mu.Unlock()
				if cb != nil {
					go cb()
				}
			}
		case hostVisShowNormalBehind:
			// Photoshop is visible side-by-side with a non-overlapping foreign window: keep
			// normal level without calling cross-process orderWindow:relativeTo: (which can
			// promote NSPanel above the newly activated app).
			f.setWindowLevelMain(api, nsNormalWindowLevel)
			if f.hiddenForHost {
				objc.Send[struct{}](f.self, api.selOrderBack, objc.ID(0))
				f.hiddenForHost = false
			}
			f.wasForegroundActive = false
			f.hasObservedVis = true
		}

		if isCollapsed {
			return
		}

		// 2. Track user moves/resizes of our own window and follow Photoshop window & workspace docks.
		allMons, allWorks, primaryMon, primaryWork := queryScreenGeometryMain(api, primaryH)
		hostMon, hostWork := bestMonitorAndWorkForRect(hostRect, allMons, allWorks, primaryMon, primaryWork)

		f.mu.Lock()
		selfMoved := f.lastSelfRect != (Rect{}) && selfQuartz != f.lastSelfRect
		hostMoved := f.lastHostRect != (Rect{}) && hostRect != f.lastHostRect
		wsChanged := f.lastWorkspace != (Rect{}) && ws != f.lastWorkspace
		firstAttach := f.lastHostRect == (Rect{})

		if selfMoved {
			dockNotify := f.setAttachmentLocked(AttachWorkspace(selfQuartz, hostRect, ws, snapThreshold(96)))
			f.lastSelfRect = selfQuartz
			f.lastWorkspace = ws
			cb := f.onStateChange
			st := f.buildWindowStateLocked(selfQuartz)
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
		if firstAttach {
			if f.att.edge == EdgeNone {
				if !f.userPositioned {
					initDockNotify = f.setAttachmentLocked(DefaultAutoDockOffset(selfQuartz.Width(), selfQuartz.Height(), hostRect, hostMon, hostWork, allWorks, 96))
				} else {
					initDockNotify = f.setAttachmentLocked(AttachWorkspace(selfQuartz, hostRect, ws, snapThreshold(96)))
				}
			}
			f.lastHostRect = hostRect
			f.lastSelfRect = selfQuartz
			f.lastWorkspace = ws
		}
		att := f.att
		f.lastHostRect = hostRect
		f.lastWorkspace = ws
		f.mu.Unlock()
		if initDockNotify != nil {
			initDockNotify()
		}

		if (firstAttach || hostMoved || wsChanged) && att.edge != EdgeNone {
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
			target, stretched := ResolveWorkspaceDockedRect(att, winW, winH, hostRect, ws, hostMon, hostWork, allWorks)
			if !target.Empty() && target != selfQuartz {
				setWindowFrameQuartz(api, f.self, target, primaryH)
				f.mu.Lock()
				if stretched && f.savedFloatH == 0 {
					f.savedFloatH = winH
				}
				if stretched && !f.att.inside {
					f.att.inside = true
				}
				f.lastSelfRect = target
				f.mu.Unlock()
			}
		}
	})
}

func (f *Follower) resolveWorkspace(api *darwinAPIs, targetPID int32, hostRect Rect) Rect {
	if hostRect.Empty() {
		return Rect{}
	}
	// 1. Bridge-reported exact Cocoa OWL workspace (zero macOS permissions).
	f.mu.Lock()
	bHost := f.bridgeHostRect
	bWS := f.bridgeWorkspace
	f.mu.Unlock()
	if !bWS.Empty() && rectsNearlyEqual(bHost, hostRect, 12) && bWS.Intersects(hostRect) {
		return clampWorkspaceToHost(bWS, hostRect)
	}

	// 2. Floating panels / Application Frame OFF via CGWindowListCopyWindowInfo (zero permissions).
	if targetPID > 0 {
		if docks := queryFloatingDocksQuartz(api, targetPID, hostRect); len(docks) > 0 {
			if ws := ClassifyWorkspaceFromDocks(hostRect, docks); ws != hostRect {
				return ws
			}
		}
	}

	// 3. Silent AX inspection (ONLY if AXIsProcessTrusted() is ALREADY true; never prompts).
	if targetPID > 0 {
		if ws, ok := queryWorkspaceViaSilentAX(api, targetPID, hostRect); ok {
			return clampWorkspaceToHost(ws, hostRect)
		}
	}

	// 4. Clean macOS default content rect below titlebar + Options bar.
	return defaultMacWorkspaceRect(hostRect)
}

func defaultMacWorkspaceRect(host Rect) Rect {
	ws := host
	if ws.Height() > macFallbackTopChrome+200 {
		ws.Top += macFallbackTopChrome
	}
	return ws
}

func rectsNearlyEqual(a, b Rect, tol int32) bool {
	abs := func(v int32) int32 {
		if v < 0 {
			return -v
		}
		return v
	}
	return abs(a.Left-b.Left) <= tol &&
		abs(a.Top-b.Top) <= tol &&
		abs(a.Right-b.Right) <= tol &&
		abs(a.Bottom-b.Bottom) <= tol
}

func clampWorkspaceToHost(ws, host Rect) Rect {
	if ws.Left < host.Left {
		ws.Left = host.Left
	}
	if ws.Top < host.Top {
		ws.Top = host.Top
	}
	if ws.Right > host.Right {
		ws.Right = host.Right
	}
	if ws.Bottom > host.Bottom {
		ws.Bottom = host.Bottom
	}
	if ws.Width() < 200 || ws.Height() < 200 {
		return defaultMacWorkspaceRect(host)
	}
	return ws
}

func setWindowFrameQuartz(api *darwinAPIs, win objc.ID, target Rect, primaryH float64) {
	if api == nil || win == 0 || target.Empty() {
		return
	}
	objc.Send[struct{}](win, api.selSetFrameDisplay, quartzToAppKitRect(target, primaryH), true)
}

func quartzToAppKitRect(r Rect, primaryH float64) cgRect {
	return cgRect{
		Origin: cgPoint{X: float64(r.Left), Y: primaryH - float64(r.Bottom)},
		Size:   cgSize{Width: float64(r.Width()), Height: float64(r.Height())},
	}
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

// queryScreenGeometryMain queries NSScreen frame + visibleFrame (excluding macOS Menu Bar
// and Dock) on the main thread, falling back to CGDisplayBounds if NSScreen is unavailable.
func queryScreenGeometryMain(api *darwinAPIs, primaryH float64) (allMons, allWorks []Rect, primaryMon, primaryWork Rect) {
	if api != nil && api.clsNSScreen != 0 {
		screens := objc.Send[objc.ID](objc.ID(api.clsNSScreen), api.selScreens)
		if screens != 0 {
			count := objc.Send[uint64](screens, api.selCount)
			for i := uint64(0); i < count; i++ {
				sc := objc.Send[objc.ID](screens, api.selObjectAtIndex, i)
				if sc == 0 {
					continue
				}
				fr := appKitToQuartzRect(objc.Send[cgRect](sc, api.selFrame), primaryH)
				vf := appKitToQuartzRect(objc.Send[cgRect](sc, api.selVisibleFrame), primaryH)
				if fr.Empty() {
					continue
				}
				if vf.Empty() {
					vf = fr
				}
				allMons = append(allMons, fr)
				allWorks = append(allWorks, vf)
				if i == 0 {
					primaryMon = fr
					primaryWork = vf
				}
			}
		}
	}
	if len(allMons) > 0 {
		return allMons, allWorks, primaryMon, primaryWork
	}
	allMons, primaryMon = queryAllMonitorsQuartz(api)
	return allMons, allMons, primaryMon, primaryMon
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

func bestMonitorAndWorkForRect(target Rect, allMons, allWorks []Rect, fallbackMon, fallbackWork Rect) (Rect, Rect) {
	bestMon := fallbackMon
	bestWork := fallbackWork
	var bestArea int64
	for i, m := range allMons {
		if a := target.IntersectionArea(m); a > bestArea {
			bestArea = a
			bestMon = m
			if i < len(allWorks) {
				bestWork = allWorks[i]
			} else {
				bestWork = m
			}
		}
	}
	return bestMon, bestWork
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

type hostWindowSnapshot struct {
	hostRect         Rect
	hostWinNum       int64
	hasHost          bool
	foreignAboveHost []Rect
}

// queryHostWindowSnapshotQuartz inspects the global front-to-back on-screen CGWindow list
// in one call, returning Photoshop's main normal window AND all visible foreign normal
// windows that sit strictly above Photoshop in global Z-order.
func queryHostWindowSnapshotQuartz(api *darwinAPIs, targetPID, selfPID int32) hostWindowSnapshot {
	arr := api.cgWindowListCopyWindowInfo(cgWindowListOptionOnScreenOnly|cgWindowListOptionExcludeDesktopElems, cgNullWindowID)
	if arr == 0 {
		return hostWindowSnapshot{}
	}
	defer api.cfRelease(arr)

	type foreignEntry struct {
		idx  int
		rect Rect
	}

	n := api.cfArrayGetCount(arr)
	var snap hostWindowSnapshot
	var bestArea int64
	bestHostIdx := -1
	var foreign []foreignEntry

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
		if !api.cfNumberGetValue(pidNum, cfNumberSInt32Type, unsafe.Pointer(&pid)) {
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
		if api.kAlpha != 0 {
			if alphaNum := api.cfDictionaryGetValue(dict, api.kAlpha); alphaNum != 0 {
				var alpha float64
				if api.cfNumberGetValue(alphaNum, cfNumberFloat64Type, unsafe.Pointer(&alpha)) && alpha <= 0.05 {
					continue
				}
			}
		}
		boundsDict := api.cfDictionaryGetValue(dict, api.kBounds)
		if boundsDict == 0 {
			continue
		}
		var r cgRect
		if !api.cgRectMakeWithDict(boundsDict, &r) {
			continue
		}
		if pid == targetPID {
			if r.Size.Width < 200 || r.Size.Height < 200 {
				continue
			}
			area := int64(r.Size.Width * r.Size.Height)
			if area > bestArea {
				bestArea = area
				bestHostIdx = i
				snap.hostRect = cgRectToQuartz(r)
				snap.hasHost = true
				if api.kNumber != 0 {
					if numObj := api.cfDictionaryGetValue(dict, api.kNumber); numObj != 0 {
						var num int64
						if api.cfNumberGetValue(numObj, cfNumberSInt64Type, unsafe.Pointer(&num)) {
							snap.hostWinNum = num
						}
					}
				}
			}
			continue
		}
		if pid != selfPID && r.Size.Width >= 80 && r.Size.Height >= 80 {
			qr := cgRectToQuartz(r)
			if !qr.Empty() {
				foreign = append(foreign, foreignEntry{idx: i, rect: qr})
			}
		}
	}

	if snap.hasHost && bestHostIdx > 0 {
		for _, fe := range foreign {
			if fe.idx < bestHostIdx {
				snap.foreignAboveHost = append(snap.foreignAboveHost, fe.rect)
			}
		}
	}
	return snap
}

func queryMainWindowQuartz(api *darwinAPIs, targetPID int32) (Rect, int64, bool) {
	snap := queryHostWindowSnapshotQuartz(api, targetPID, int32(os.Getpid()))
	return snap.hostRect, snap.hostWinNum, snap.hasHost
}

// queryFloatingDocksQuartz collects other visible Photoshop windows (e.g. Toolbar, Options Bar,
// and Layers dock when Photoshop's macOS Application Frame is disabled).
func queryFloatingDocksQuartz(api *darwinAPIs, targetPID int32, host Rect) []Rect {
	arr := api.cgWindowListCopyWindowInfo(cgWindowListOptionOnScreenOnly|cgWindowListOptionExcludeDesktopElems, cgNullWindowID)
	if arr == 0 {
		return nil
	}
	defer api.cfRelease(arr)

	n := api.cfArrayGetCount(arr)
	var docks []Rect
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
		boundsDict := api.cfDictionaryGetValue(dict, api.kBounds)
		if boundsDict == 0 {
			continue
		}
		var cr cgRect
		if !api.cgRectMakeWithDict(boundsDict, &cr) || cr.Size.Width < 16 || cr.Size.Height < 16 {
			continue
		}
		r := cgRectToQuartz(cr)
		if r == host || !r.Intersects(host) {
			continue
		}
		docks = append(docks, r)
	}
	return docks
}

// queryWorkspaceViaSilentAX reads Photoshop's inner canvas bounds from its direct AXWindow
// children strictly when AXIsProcessTrusted() is ALREADY true (never triggers a permission prompt).
func queryWorkspaceViaSilentAX(api *darwinAPIs, targetPID int32, host Rect) (Rect, bool) {
	if api == nil || api.axIsProcessTrusted == nil || !api.axIsProcessTrusted() {
		return Rect{}, false
	}
	appEl := api.axUIElementCreateApplication(targetPID)
	if appEl == 0 {
		return Rect{}, false
	}
	defer api.cfRelease(appEl)

	var winsRef uintptr
	if api.axUIElementCopyAttributeValue(appEl, api.axAttrWindows, &winsRef) != 0 || winsRef == 0 {
		return Rect{}, false
	}
	defer api.cfRelease(winsRef)

	winCount := api.cfArrayGetCount(winsRef)
	var targetWin uintptr
	for i := 0; i < winCount; i++ {
		w := api.cfArrayGetValueAtIdx(winsRef, i)
		if w == 0 {
			continue
		}
		wr, ok := axElementRect(api, w)
		if ok && rectsNearlyEqual(wr, host, 16) {
			targetWin = w
			break
		}
	}
	if targetWin == 0 {
		return Rect{}, false
	}

	var chRef uintptr
	if api.axUIElementCopyAttributeValue(targetWin, api.axAttrChildren, &chRef) != 0 || chRef == 0 {
		return Rect{}, false
	}
	defer api.cfRelease(chRef)

	ws := defaultMacWorkspaceRect(host)
	chCount := api.cfArrayGetCount(chRef)
	var bestVBar Rect
	var foundVBar bool
	var zoomFieldLeft int32
	var foundZoom bool

	for i := 0; i < chCount; i++ {
		c := api.cfArrayGetValueAtIdx(chRef, i)
		if c == 0 {
			continue
		}
		var roleRef uintptr
		if api.axUIElementCopyAttributeValue(c, api.axAttrRole, &roleRef) != 0 || roleRef == 0 {
			continue
		}
		isScroll := api.axRoleScrollBar != 0 && api.cfEqual(roleRef, api.axRoleScrollBar)
		isText := api.axRoleTextField != 0 && api.cfEqual(roleRef, api.axRoleTextField)
		api.cfRelease(roleRef)
		if !isScroll && !isText {
			continue
		}
		r, ok := axElementRect(api, c)
		if !ok || r.Empty() {
			continue
		}
		if isScroll && r.Width() <= 32 && r.Height() > host.Height()*40/100 {
			if !foundVBar || r.Height() > bestVBar.Height() {
				bestVBar = r
				foundVBar = true
			}
		}
		if isText && r.Bottom >= host.Bottom-28 && r.Width() >= 30 && r.Width() <= 120 && r.Left >= host.Left+24 && r.Left < host.Left+host.Width()/2 {
			if !foundZoom || r.Left < zoomFieldLeft {
				zoomFieldLeft = r.Left
				foundZoom = true
			}
		}
	}

	if !foundVBar && !foundZoom {
		return Rect{}, false
	}
	if foundVBar {
		if bestVBar.Right > host.Left+200 && bestVBar.Right <= host.Right {
			ws.Right = bestVBar.Right
		}
		// Document canvas scrollbar starts just below the ~28px document tab strip;
		// align workspace.Top flush with the top of the tab strip & right Layers dock.
		topCand := bestVBar.Top - 28
		if topCand >= host.Top+56 && topCand <= host.Top+120 {
			ws.Top = topCand
		}
	}
	if foundZoom && zoomFieldLeft < ws.Right-200 {
		ws.Left = zoomFieldLeft
	}
	if ws.Width() < 200 || ws.Height() < 200 {
		return Rect{}, false
	}
	return ws, true
}

func axElementRect(api *darwinAPIs, el uintptr) (Rect, bool) {
	var posRef, szRef uintptr
	if api.axUIElementCopyAttributeValue(el, api.axAttrPosition, &posRef) != 0 || posRef == 0 {
		return Rect{}, false
	}
	defer api.cfRelease(posRef)
	if api.axUIElementCopyAttributeValue(el, api.axAttrSize, &szRef) != 0 || szRef == 0 {
		return Rect{}, false
	}
	defer api.cfRelease(szRef)
	var p cgPoint
	var sz cgSize
	if !api.axValueGetValue(posRef, axValueTypeCGPoint, unsafe.Pointer(&p)) ||
		!api.axValueGetValue(szRef, axValueTypeCGSize, unsafe.Pointer(&sz)) {
		return Rect{}, false
	}
	return cgRectToQuartz(cgRect{Origin: p, Size: sz}), true
}
