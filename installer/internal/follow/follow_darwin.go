//go:build darwin

package follow

import (
	"math"
	"os"
	"sync"
	"sync/atomic"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
	"time"
)

// macOS window following WITHOUT Accessibility (AXUIElement) or Screen Recording permissions:
//   - CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements)
//     exposes kCGWindowOwnerPID, kCGWindowLayer, kCGWindowBounds, and kCGWindowNumber for every
//     on-screen window without requesting Accessibility or Screen Recording TCC prompts (only
//     kCGWindowName requires Screen Recording, and we match strictly by PID + layer 0).
//   - NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier detects whether Photoshop
//     or this companion is active without Accessibility permissions.
//   - Positioning and z-ordering our own NSWindow runs on the macOS main queue via dispatch_async_f.

const (
	cgWindowListOptionOnScreenOnly         uint32 = 1 << 0
	cgWindowListOptionExcludeDesktopElems  uint32 = 1 << 4
	cgNullWindowID                         uint32 = 0
	cfNumberSInt32Type                            = 3
	cfNumberSInt64Type                            = 4
	nsNormalWindowLevel                    int64  = 0
	nsFloatingWindowLevel                  int64  = 3
	nsWindowAbove                          int64  = 1
	nsApplicationActivateIgnoringOtherApps uint64 = 1 << 1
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

	cfArrayGetCount       func(arr uintptr) int
	cfArrayGetValueAtIdx  func(arr uintptr, idx int) uintptr
	cfDictionaryGetValue  func(dict, key uintptr) uintptr
	cfNumberGetValue      func(num uintptr, numType int, out unsafe.Pointer) bool
	cfRelease             func(cf uintptr)
	dispatchAsyncF        func(queue uintptr, ctx uintptr, work uintptr)
	dispatchMainQueueAddr uintptr

	kOwnerPID uintptr
	kLayer    uintptr
	kBounds   uintptr
	kNumber   uintptr

	clsNSWorkspace          objc.Class
	clsNSRunningApplication objc.Class
	selSharedWorkspace      objc.SEL
	selFrontmostApp         objc.SEL
	selProcessIdentifier    objc.SEL
	selRunningAppWithPID    objc.SEL
	selActivateWithOptions  objc.SEL
	selFrame                objc.SEL
	selSetFrameOrigin       objc.SEL
	selSetLevel             objc.SEL
	selOrderFrontRegardless objc.SEL
	selOrderWindowRelTo     objc.SEL
	selOrderOut             objc.SEL
	selMakeKeyAndOrderFront objc.SEL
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

		purego.RegisterLibFunc(&macAPI.cfArrayGetCount, cf, "CFArrayGetCount")
		purego.RegisterLibFunc(&macAPI.cfArrayGetValueAtIdx, cf, "CFArrayGetValueAtIndex")
		purego.RegisterLibFunc(&macAPI.cfDictionaryGetValue, cf, "CFDictionaryGetValue")
		purego.RegisterLibFunc(&macAPI.cfNumberGetValue, cf, "CFNumberGetValue")
		purego.RegisterLibFunc(&macAPI.cfRelease, cf, "CFRelease")

		purego.RegisterLibFunc(&macAPI.dispatchAsyncF, sys, "dispatch_async_f")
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
		macAPI.selSharedWorkspace = objc.RegisterName("sharedWorkspace")
		macAPI.selFrontmostApp = objc.RegisterName("frontmostApplication")
		macAPI.selProcessIdentifier = objc.RegisterName("processIdentifier")
		macAPI.selRunningAppWithPID = objc.RegisterName("runningApplicationWithProcessIdentifier:")
		macAPI.selActivateWithOptions = objc.RegisterName("activateWithOptions:")
		macAPI.selFrame = objc.RegisterName("frame")
		macAPI.selSetFrameOrigin = objc.RegisterName("setFrameOrigin:")
		macAPI.selSetLevel = objc.RegisterName("setLevel:")
		macAPI.selOrderFrontRegardless = objc.RegisterName("orderFrontRegardless")
		macAPI.selOrderWindowRelTo = objc.RegisterName("orderWindow:relativeTo:")
		macAPI.selOrderOut = objc.RegisterName("orderOut:")
		macAPI.selMakeKeyAndOrderFront = objc.RegisterName("makeKeyAndOrderFront:")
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

// Follower polls Photoshop's on-screen window rect via CGWindowListCopyWindowInfo
// and adjusts our NSWindow on the main queue without requiring Accessibility permission.
type Follower struct {
	self          objc.ID
	pid           atomic.Int32
	stopCh        chan struct{}
	stopOnce      sync.Once
	mu            sync.Mutex
	att           offset
	lastHostRect  Rect
	lastSelfRect  Rect
	onStateChange func(WindowState)
	onDockChange  func(Edge)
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

func (f *Follower) DockEdge() Edge {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.att.edge
}

func (f *Follower) ToggleDock() {
	f.mu.Lock()
	next := EdgeRight
	if f.att.edge != EdgeNone {
		next = EdgeNone
	}
	f.att = offset{edge: next, inside: false}
	cb := f.onDockChange
	f.mu.Unlock()
	if cb != nil {
		go cb(next)
	}
}

func (f *Follower) IsCollapsed() bool               { return false }
func (f *Follower) SetCustomCollapsed(bool)         {}
func (f *Follower) SetOnCollapsedChange(func(bool)) {}
func (f *Follower) SetCollapsed(bool, int) bool     { return false }
func (f *Follower) BeginBallDrag()                  {}
func (f *Follower) UpdateBallDrag()                 {}
func (f *Follower) EndBallDrag()                    {}
func (f *Follower) NotifyMoveSizeEnd()              {}
func (f *Follower) SelfThreadID() uint32            { return 0 }
func (f *Follower) SelfHWND() uintptr               { return uintptr(f.self) }
func (f *Follower) SetActivationHooks(func(), func(uint32)) {}

func (f *Follower) Restore(st WindowState) {
	api := loadDarwinAPIs()
	if api == nil || f.self == 0 {
		return
	}
	f.mu.Lock()
	if st.DockEdge != EdgeNone {
		f.att = offset{edge: st.DockEdge, inside: st.DockInside, dy: st.DockOffsetY}
	}
	f.mu.Unlock()
	if !st.HasPos {
		return
	}
	dispatchMain(api, func() {
		primaryH := primaryDisplayHeight(api)
		cur := objc.Send[cgRect](f.self, api.selFrame)
		winH := cur.Size.Height
		if winH <= 0 {
			winH = 680
		}
		appKitY := primaryH - (float64(st.Y) + winH)
		objc.Send[struct{}](f.self, api.selSetFrameOrigin, cgPoint{X: float64(st.X), Y: appKitY})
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
		objc.Send[struct{}](f.self, api.selMakeKeyAndOrderFront, objc.ID(0))
	})
}

func (f *Follower) FocusHost() {
	api := loadDarwinAPIs()
	pid := f.pid.Load()
	if api == nil || pid <= 0 || api.clsNSRunningApplication == 0 {
		return
	}
	dispatchMain(api, func() {
		app := objc.Send[objc.ID](objc.ID(api.clsNSRunningApplication), api.selRunningAppWithPID, pid)
		if app != 0 {
			objc.Send[bool](app, api.selActivateWithOptions, nsApplicationActivateIgnoringOtherApps)
		}
	})
}

func (f *Follower) ActivateForTextInput() bool {
	f.Present()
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
	targetPID := f.pid.Load()
	if targetPID <= 0 {
		dispatchMain(api, func() {
			objc.Send[struct{}](f.self, api.selSetLevel, nsNormalWindowLevel)
		})
		return
	}
	hostRect, hostWinNum, ok := queryMainWindowQuartz(api, targetPID)
	if !ok {
		return
	}
	frontPID := frontmostPID(api)
	primaryH := primaryDisplayHeight(api)
	monRect := Rect{Left: 0, Top: 0, Right: int32(math.Round(api.cgDisplayBounds(api.cgMainDisplayID()).Size.Width)), Bottom: int32(math.Round(primaryH))}

	dispatchMain(api, func() {
		// 1. Update z-order: float above Photoshop when Photoshop or companion is frontmost,
		// otherwise drop to normal level directly above Photoshop so other apps aren't covered.
		if frontPID == targetPID || frontPID == selfPID {
			objc.Send[struct{}](f.self, api.selSetLevel, nsFloatingWindowLevel)
			objc.Send[struct{}](f.self, api.selOrderFrontRegardless)
		} else {
			objc.Send[struct{}](f.self, api.selSetLevel, nsNormalWindowLevel)
			if hostWinNum > 0 {
				objc.Send[struct{}](f.self, api.selOrderWindowRelTo, nsWindowAbove, int64(hostWinNum))
			}
		}

		// 2. Track user moves of our own window and align when host moves.
		curFrame := objc.Send[cgRect](f.self, api.selFrame)
		selfQuartz := Rect{
			Left:   int32(math.Round(curFrame.Origin.X)),
			Top:    int32(math.Round(primaryH - (curFrame.Origin.Y + curFrame.Size.Height))),
			Right:  int32(math.Round(curFrame.Origin.X + curFrame.Size.Width)),
			Bottom: int32(math.Round(primaryH - curFrame.Origin.Y)),
		}

		f.mu.Lock()
		selfMoved := f.lastSelfRect != (Rect{}) && selfQuartz != f.lastSelfRect
		hostMoved := f.lastHostRect != (Rect{}) && hostRect != f.lastHostRect
		if selfMoved {
			f.att = attach(selfQuartz, hostRect)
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
			if cb != nil {
				go cb(st)
			}
			return
		}
		if f.lastHostRect == (Rect{}) {
			if f.att.edge == EdgeNone {
				f.att = attach(selfQuartz, hostRect)
			}
			f.lastHostRect = hostRect
			f.lastSelfRect = selfQuartz
		}
		att := f.att
		f.lastHostRect = hostRect
		f.mu.Unlock()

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
			nx, ny := resolveAlignedPosition(att, winW, winH, hostRect, monRect, monRect, []Rect{monRect})
			appKitY := primaryH - (float64(ny) + curFrame.Size.Height)
			objc.Send[struct{}](f.self, api.selSetFrameOrigin, cgPoint{X: float64(nx), Y: appKitY})
			f.mu.Lock()
			f.lastSelfRect = Rect{Left: nx, Top: ny, Right: nx + winW, Bottom: ny + winH}
			f.mu.Unlock()
		}
	})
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
			bestRect = Rect{
				Left:   int32(math.Round(r.Origin.X)),
				Top:    int32(math.Round(r.Origin.Y)),
				Right:  int32(math.Round(r.Origin.X + r.Size.Width)),
				Bottom: int32(math.Round(r.Origin.Y + r.Size.Height)),
			}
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
