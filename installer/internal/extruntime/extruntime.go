package extruntime

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
)

const (
	// DefaultMemoryLimit caps each isolated extension's QuickJS heap (256 MiB for large image data URLs).
	DefaultMemoryLimit uintptr = 256 << 20
	// DefaultMaxStack caps JS recursion depth so stack overflow raises an Error instead of crashing Go.
	DefaultMaxStack uintptr = 1 << 20
	// DefaultLoadTimeout bounds initial extension evaluation/module loading.
	DefaultLoadTimeout = 10 * time.Second
	// DefaultCancelGrace is the cleanup window after cancellation during which new ctx.http.fetch calls
	// are still allowed (with timeout clamped to remaining grace) before forced termination.
	DefaultCancelGrace = 5 * time.Second

	maxTimersPerInstance = 256
	syncPsCallTimeout    = 15 * time.Second
)

// ErrClosed is returned when invoking a closed extension instance.
var ErrClosed = errors.New("extruntime: instance closed")

// PhotoshopHost receives Photoshop method calls from an extension when declared in
// manifest.permissions.photoshop and provided by the host (e.g. companion bridge or test stub).
type PhotoshopHost interface {
	Call(ctx context.Context, method string, argsJSON json.RawMessage) (json.RawMessage, error)
}

// Host supplies host capabilities for one isolated extension instance.
// Implementations are already scoped to that extension's ID.
type Host interface {
	Fetch(ctx context.Context, req companion.ExtFetchRequest) (*companion.ExtFetchResponse, error)
	GetSecret(ctx context.Context, key string) (string, error)
	SetSecret(ctx context.Context, key, value string) error
	StorageGet(key string) (string, bool)
	StorageSet(key, value string)
	StorageRemove(key string)
	Toast(message, kind string)
	Photoshop() PhotoshopHost
}

// Options configures a single isolated extension QuickJS instance.
type Options struct {
	ID            string
	Manifest      json.RawMessage
	Code          string
	Config        map[string]string
	HasWebSession bool
	Host          Host

	// Native QuickJS library loading options: either pass a preloaded Lib or DLLPath/DLLGzip/CacheDir.
	Lib      *jsruntime.NativeLib
	DLLPath  string
	DLLGzip  []byte
	CacheDir string

	// MemoryLimit and MaxStack bound QuickJS heap & stack per extension (defaults applied if 0).
	MemoryLimit uintptr
	MaxStack    uintptr

	// LoadTimeout caps initial module evaluation (defaults to DefaultLoadTimeout if <= 0).
	LoadTimeout time.Duration
	// InterruptGrace is the cleanup/grace window after Invoke cancellation before forced termination (defaults to DefaultCancelGrace = 5s if <= 0).
	InterruptGrace time.Duration

	// LogFunc optionally receives console.* output from the extension.
	LogFunc func(level, msg string)
}

type actorTask struct {
	callID int32
	fn     func(*jsruntime.Engine)
}

type activeCall struct {
	inFlightCtx    context.Context
	inFlightCancel context.CancelFunc
	cancelled      atomic.Bool
	doneCh         chan invokeReply

	cleanupMu       sync.Mutex
	cleanupCtx      context.Context
	cleanupCancel   context.CancelFunc
	cleanupDeadline time.Time
	cleanupDoneCh   chan struct{}
	cleanupDoneOnce sync.Once
}

func (c *activeCall) markCleanupDone() {
	c.cleanupDoneOnce.Do(func() {
		close(c.cleanupDoneCh)
	})
}

func (c *activeCall) cancelCleanup() {
	c.cleanupMu.Lock()
	cancel := c.cleanupCancel
	c.cleanupMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

type invokeReply struct {
	ok         bool
	resultJSON json.RawMessage
	errMsg     string
}

// Instance runs one extension in its own isolated QuickJS-NG engine with a strict Go-side
// callback allowlist. It is safe for concurrent Invoke calls and Close.
type Instance struct {
	id             string
	host           Host
	logFunc        func(level, msg string)
	startTime      time.Time
	psAvailable    bool
	psCanRead      bool
	psCanBatchPlay bool
	psCanWrite     bool
	interruptGrace time.Duration

	instanceCtx    context.Context
	instanceCancel context.CancelFunc

	tasks   chan actorTask
	stopCh  chan struct{}
	doneCh  chan struct{}
	closeMu sync.Mutex
	closed  bool

	cleanupWg sync.WaitGroup
	timerWg   sync.WaitGroup

	engMu              sync.Mutex
	eng                *jsruntime.Engine
	wantCloseInterrupt bool

	actorCallID            atomic.Int32
	actorExecSeq           atomic.Uint64
	actorExecStartUnixNano atomic.Int64
	needGC                 atomic.Bool

	loading atomic.Bool

	exportsMu sync.RWMutex
	exports   map[string]struct{}

	timerMu sync.Mutex
	timers  map[int32]context.CancelFunc

	callSeq atomic.Int32
	callsMu sync.RWMutex
	calls   map[int32]*activeCall
}

// New creates an isolated QuickJS-NG instance, loads the extension module, and discovers its exported functions.
func New(ctx context.Context, opts Options) (*Instance, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	extID := strings.ToLower(strings.TrimSpace(opts.ID))
	if extID == "" {
		return nil, errors.New("extruntime: extension ID is required")
	}
	if opts.Host == nil {
		return nil, errors.New("extruntime: Host is required")
	}
	if strings.TrimSpace(opts.Code) == "" {
		return nil, errors.New("extruntime: extension code is required")
	}

	manifestRaw := opts.Manifest
	if len(manifestRaw) == 0 {
		manifestRaw = json.RawMessage(`{}`)
	}
	policy, err := companion.ParseExtManifestPolicy(manifestRaw)
	if err != nil {
		return nil, fmt.Errorf("extruntime: %w", err)
	}

	mergedConfig := mergeConfigWithManifestDefaults(manifestRaw, opts.Config)

	lib := opts.Lib
	if lib == nil {
		lib, err = jsruntime.LoadNativeLib(opts.DLLPath, opts.DLLGzip, opts.CacheDir)
		if err != nil {
			return nil, fmt.Errorf("extruntime: load quickjs: %w", err)
		}
	}

	memLimit := opts.MemoryLimit
	if memLimit == 0 {
		memLimit = DefaultMemoryLimit
	}
	maxStack := opts.MaxStack
	if maxStack == 0 {
		maxStack = DefaultMaxStack
	}
	loadTimeout := opts.LoadTimeout
	if loadTimeout <= 0 {
		loadTimeout = DefaultLoadTimeout
	}
	interruptGrace := opts.InterruptGrace
	if interruptGrace <= 0 {
		interruptGrace = DefaultCancelGrace
	}

	hasPsHost := opts.Host.Photoshop() != nil
	psCanRead := hasPsHost && allowPhotoshopRead(policy.Photoshop)
	psCanBatchPlay := hasPsHost && allowPhotoshopBatchPlay(policy.Photoshop)
	psCanWrite := hasPsHost && allowPhotoshopWrite(policy.Photoshop)
	psAvailable := psCanRead || psCanBatchPlay || psCanWrite

	bootPayload, err := json.Marshal(struct {
		ID             string            `json:"id"`
		Manifest       json.RawMessage   `json:"manifest"`
		Config         map[string]string `json:"config"`
		HasWebSession  bool              `json:"hasWebSession"`
		PsAvailable    bool              `json:"psAvailable"`
		PsCanRead      bool              `json:"psCanRead"`
		PsCanBatchPlay bool              `json:"psCanBatchPlay"`
		PsCanWrite     bool              `json:"psCanWrite"`
	}{
		ID:             extID,
		Manifest:       manifestRaw,
		Config:         mergedConfig,
		HasWebSession:  opts.HasWebSession,
		PsAvailable:    psAvailable,
		PsCanRead:      psCanRead,
		PsCanBatchPlay: psCanBatchPlay,
		PsCanWrite:     psCanWrite,
	})
	if err != nil {
		return nil, fmt.Errorf("extruntime: marshal boot payload: %w", err)
	}

	cjsCode := transpileSimpleEsmToCjs(opts.Code)

	instCtx, instCancel := context.WithCancel(context.Background())

	inst := &Instance{
		id:             extID,
		host:           opts.Host,
		logFunc:        opts.LogFunc,
		startTime:      time.Now(),
		psAvailable:    psAvailable,
		psCanRead:      psCanRead,
		psCanBatchPlay: psCanBatchPlay,
		psCanWrite:     psCanWrite,
		interruptGrace: interruptGrace,
		instanceCtx:    instCtx,
		instanceCancel: instCancel,
		tasks:          make(chan actorTask, 256),
		stopCh:         make(chan struct{}),
		doneCh:         make(chan struct{}),
		exports:        map[string]struct{}{},
		timers:         map[int32]context.CancelFunc{},
		calls:          map[int32]*activeCall{},
	}
	inst.loading.Store(true)

	loadCtx, loadCancel := context.WithTimeout(ctx, loadTimeout)
	defer loadCancel()

	initErrCh := make(chan error, 1)
	go inst.actorLoop(lib, memLimit, maxStack, string(bootPayload), cjsCode, initErrCh)

	select {
	case err := <-initErrCh:
		inst.loading.Store(false)
		if err != nil {
			_ = inst.Close()
			return nil, err
		}
		return inst, nil
	case <-loadCtx.Done():
		inst.loading.Store(false)
		_ = inst.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, loadCtx.Err()
	}
}

func (i *Instance) actorLoop(
	lib *jsruntime.NativeLib,
	memLimit, maxStack uintptr,
	bootJSON, cjsCode string,
	initErrCh chan<- error,
) {
	// QuickJS checks native stack bounds relative to the creating OS thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(i.doneCh)

	eng, err := jsruntime.NewEngine(lib, memLimit, maxStack, i.handleNativeOp)
	if err != nil {
		initErrCh <- err
		return
	}
	i.engMu.Lock()
	i.eng = eng
	alreadyClosing := i.wantCloseInterrupt
	if alreadyClosing {
		eng.SetInterrupt(true)
	}
	i.engMu.Unlock()
	defer func() {
		i.engMu.Lock()
		i.eng = nil
		i.engMu.Unlock()
		eng.Close()
	}()
	if alreadyClosing {
		initErrCh <- ErrClosed
		return
	}

	eng.SetGlobalStr("__EXT_BOOT_JSON__", bootJSON)
	if err := eng.Eval("<ext-bootstrap>", []byte(bootstrapJS)); err != nil {
		initErrCh <- fmt.Errorf("extruntime: bootstrap failed: %w", err)
		return
	}

	loadArgs, err := json.Marshal([]string{cjsCode})
	if err != nil {
		initErrCh <- err
		return
	}
	if err := eng.EmitEvent("loadModule", loadArgs); err != nil {
		initErrCh <- fmt.Errorf("extruntime: load extension %q failed: %w", i.id, err)
		return
	}

	initErrCh <- nil

	for {
		select {
		case <-i.stopCh:
			return
		default:
		}
		select {
		case <-i.stopCh:
			return
		case task := <-i.tasks:
			if task.fn != nil {
				i.actorCallID.Store(task.callID)
				i.actorExecStartUnixNano.Store(time.Now().UnixNano())
				i.actorExecSeq.Add(1)
				task.fn(eng)
				i.actorExecSeq.Add(1)
				i.actorCallID.Store(0)

				i.engMu.Lock()
				closing := i.wantCloseInterrupt
				if !closing {
					eng.SetInterrupt(false)
				}
				i.engMu.Unlock()

				if !closing && i.needGC.Swap(false) {
					eng.GC()
				}
			}
		}
	}
}

// ID returns the extension's normalized identifier.
func (i *Instance) ID() string {
	return i.id
}

// Has reports whether the extension exported a callable function with the given name.
func (i *Instance) Has(name string) bool {
	i.exportsMu.RLock()
	_, ok := i.exports[name]
	i.exportsMu.RUnlock()
	return ok
}

// Exports returns the sorted list of exported function names.
func (i *Instance) Exports() []string {
	i.exportsMu.RLock()
	out := make([]string, 0, len(i.exports))
	for k := range i.exports {
		out = append(out, k)
	}
	i.exportsMu.RUnlock()
	sort.Strings(out)
	return out
}

// Invoke calls an exported extension function with the given JSON arguments (array or single JSON value)
// and returns its JSON-encoded result. Supports concurrent invocations and prompt cancellation.
func (i *Instance) Invoke(ctx context.Context, fnName string, argsJSON json.RawMessage) (json.RawMessage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case <-i.stopCh:
		return nil, ErrClosed
	default:
	}

	if !i.Has(fnName) {
		return nil, fmt.Errorf("扩展「%s」未导出函数 %q", i.id, fnName)
	}

	callID := i.nextCallID()
	inFlightCtx, inFlightCancel := context.WithCancel(ctx)
	call := &activeCall{
		inFlightCtx:    inFlightCtx,
		inFlightCancel: inFlightCancel,
		doneCh:         make(chan invokeReply, 1),
		cleanupDoneCh:  make(chan struct{}),
	}

	i.callsMu.Lock()
	select {
	case <-i.stopCh:
		i.callsMu.Unlock()
		inFlightCancel()
		return nil, ErrClosed
	default:
		i.calls[callID] = call
	}
	i.callsMu.Unlock()

	cleanupImmediate := func(markCancelled bool) {
		if markCancelled {
			call.cancelled.Store(true)
		}
		inFlightCancel()
		call.cancelCleanup()
		call.markCleanupDone()
		i.callsMu.Lock()
		delete(i.calls, callID)
		i.callsMu.Unlock()
	}

	argsStr := strings.TrimSpace(string(argsJSON))
	if argsStr == "" {
		argsStr = "[]"
	}
	payload, err := json.Marshal([]any{callID, fnName, argsStr})
	if err != nil {
		cleanupImmediate(true)
		return nil, err
	}
	posted := i.postActor(callID, func(eng *jsruntime.Engine) {
		if err := eng.EmitEvent("invoke", payload); err != nil {
			// If QuickJS aborted during eval/microtask drain (e.g. OOM or stack overflow),
			// reclaim memory and fail the pending Invoke immediately so it never hangs.
			eng.GC()
			if call.cancelled.Load() {
				call.markCleanupDone()
				return
			}
			select {
			case call.doneCh <- invokeReply{ok: false, errMsg: err.Error()}:
			default:
			}
		}
	})
	if !posted {
		cleanupImmediate(true)
		return nil, ErrClosed
	}

	select {
	case rep := <-call.doneCh:
		cleanupImmediate(false)
		if !rep.ok {
			return nil, errors.New(rep.errMsg)
		}
		return rep.resultJSON, nil
	case <-ctx.Done():
		seqAtCancel := i.actorExecSeq.Load()
		// Arm cleanupCtx BEFORE flipping cancelled & aborting in-flight requests so any
		// catch/finally block woken by the abort can immediately issue cleanup ctx.http.fetch calls.
		deadline := time.Now().Add(i.interruptGrace)
		cleanupCtx, cleanupCancel := context.WithDeadline(i.instanceCtx, deadline)
		call.cleanupMu.Lock()
		call.cleanupCtx = cleanupCtx
		call.cleanupCancel = cleanupCancel
		call.cleanupDeadline = deadline
		call.cleanupMu.Unlock()

		call.cancelled.Store(true)
		inFlightCancel()
		i.tryEmitCancel(callID)
		i.startCleanupWatchdog(callID, call, seqAtCancel)
		return nil, ctx.Err()
	case <-i.stopCh:
		cleanupImmediate(true)
		return nil, ErrClosed
	}
}

// Close interrupts any running JS, cancels active calls, cleanup tasks, and timers,
// stops the actor goroutine, and frees the QuickJS engine.
func (i *Instance) Close() error {
	i.closeMu.Lock()
	if i.closed {
		i.closeMu.Unlock()
		return nil
	}
	i.closed = true
	i.instanceCancel()
	close(i.stopCh)
	i.closeMu.Unlock()

	i.engMu.Lock()
	i.wantCloseInterrupt = true
	if i.eng != nil {
		i.eng.SetInterrupt(true)
	}
	i.engMu.Unlock()

	i.timerMu.Lock()
	for id, cancel := range i.timers {
		cancel()
		delete(i.timers, id)
	}
	i.timerMu.Unlock()

	i.callsMu.Lock()
	for id, call := range i.calls {
		call.cancelled.Store(true)
		call.inFlightCancel()
		call.cancelCleanup()
		call.markCleanupDone()
		delete(i.calls, id)
	}
	i.callsMu.Unlock()

	<-i.doneCh
	i.cleanupWg.Wait()
	i.timerWg.Wait()
	return nil
}

func (i *Instance) tryEmitCancel(callID int32) {
	payload, err := json.Marshal([]any{callID})
	if err != nil {
		return
	}
	select {
	case <-i.stopCh:
		return
	default:
	}
	select {
	case i.tasks <- actorTask{callID: callID, fn: func(eng *jsruntime.Engine) {
		_ = eng.EmitEvent("cancelCall", payload)
	}}:
	default:
	}
}

func (i *Instance) tryEmitAbortCall(callID int32) {
	payload, err := json.Marshal([]any{callID})
	if err != nil {
		return
	}
	select {
	case <-i.stopCh:
		return
	default:
	}
	select {
	case i.tasks <- actorTask{callID: callID, fn: func(eng *jsruntime.Engine) {
		_ = eng.EmitEvent("abortCall", payload)
	}}:
	default:
	}
}

func (i *Instance) startCleanupWatchdog(callID int32, call *activeCall, seqAtCancel uint64) {
	i.cleanupWg.Add(1)
	go func() {
		defer i.cleanupWg.Done()

		call.cleanupMu.Lock()
		cleanupCtx := call.cleanupCtx
		cleanupCancel := call.cleanupCancel
		call.cleanupMu.Unlock()

		finishedNormally := false
		select {
		case <-call.cleanupDoneCh:
			finishedNormally = true
		case <-cleanupCtx.Done():
		case <-i.stopCh:
		}

		if cleanupCancel != nil {
			cleanupCancel()
		}
		i.callsMu.Lock()
		delete(i.calls, callID)
		i.callsMu.Unlock()

		if finishedNormally {
			return
		}
		select {
		case <-i.stopCh:
			return
		default:
		}

		i.tryEmitAbortCall(callID)
		i.interruptWedgedCall(callID, seqAtCancel)
	}()
}

func (i *Instance) interruptWedgedCall(callID int32, seqAtCancel uint64) {
	seq := i.actorExecSeq.Load()
	if seq%2 == 0 {
		return
	}
	runningCall := i.actorCallID.Load()
	if seq == seqAtCancel && (runningCall == callID || runningCall == 0) {
		i.interruptIfSeq(seq)
		return
	}
	if runningCall == callID {
		i.interruptIfSeq(seq)
		return
	}
	// Never interrupt a healthy sibling invocation running on the same instance.
	if runningCall != 0 && runningCall != callID {
		return
	}
	// Timer/unattributed synchronous task wedged in QuickJS: interrupt after grace elapses.
	startNano := i.actorExecStartUnixNano.Load()
	elapsed := time.Since(time.Unix(0, startNano))
	if elapsed < i.interruptGrace {
		t2 := time.NewTimer(i.interruptGrace - elapsed)
		defer t2.Stop()
		select {
		case <-i.stopCh:
			return
		case <-t2.C:
		}
		if i.actorExecSeq.Load() != seq {
			return
		}
	}
	i.interruptIfSeq(seq)
}

func (i *Instance) interruptIfSeq(targetSeq uint64) {
	i.engMu.Lock()
	defer i.engMu.Unlock()
	if i.eng == nil || i.wantCloseInterrupt {
		return
	}
	if i.actorExecSeq.Load() == targetSeq {
		i.eng.SetInterrupt(true)
	}
}

func (i *Instance) nextCallID() int32 {
	for {
		id := i.callSeq.Add(1)
		if id > 0 {
			return id
		}
	}
}

func (i *Instance) postActor(callID int32, fn func(*jsruntime.Engine)) bool {
	select {
	case <-i.stopCh:
		return false
	default:
	}
	select {
	case i.tasks <- actorTask{callID: callID, fn: fn}:
		return true
	case <-i.stopCh:
		return false
	}
}

func (i *Instance) emitEvent(callID int32, method string, args ...any) bool {
	payload, err := json.Marshal(args)
	if err != nil {
		return false
	}
	return i.postActor(callID, func(eng *jsruntime.Engine) {
		if err := eng.EmitEvent(method, payload); err != nil {
			if strings.Contains(strings.ToLower(err.Error()), "out of memory") {
				eng.GC()
			}
			i.logMsg("ERROR", fmt.Sprintf("emitEvent(%s): %v", method, err))
		}
	})
}

func (i *Instance) logMsg(level, msg string) {
	if i.logFunc != nil {
		i.logFunc(level, msg)
		return
	}
	if level == "ERROR" || level == "WARN" {
		log.Printf("[Ext %s %s] %s", i.id, level, msg)
	}
}

// --- Go-enforced NativeCallback allowlist (runs synchronously on QuickJS actor thread) ---

func (i *Instance) handleNativeOp(op, a1, a2 int32, s1, s2 string) []byte {
	switch op {
	case jsruntime.OpLog:
		i.logMsg(s1, s2)
		return nil
	case jsruntime.OpNowMs:
		ms := float64(time.Since(i.startTime).Nanoseconds()) / 1e6
		var out [8]byte
		binary.LittleEndian.PutUint64(out[:], math.Float64bits(ms))
		return out[:]
	case jsruntime.OpRandomB64:
		n := int(a1)
		if n <= 0 {
			n = 1
		}
		if n > 65536 {
			n = 65536
		}
		buf := make([]byte, n)
		_, _ = rand.Read(buf)
		return []byte(base64.StdEncoding.EncodeToString(buf))
	case jsruntime.OpSetTimer:
		i.startTimer(a1, time.Duration(a2)*time.Millisecond, s1 == "1")
		return nil
	case jsruntime.OpClearTimer:
		i.clearTimer(a1)
		return nil
	case jsruntime.OpDesktopCall:
		// Strict sub-dispatch allowlist: never forward arbitrary DesktopHost.* calls.
		return i.handleExtensionCall(a1, s1, s2)
	default:
		// All other native ops (raw fetch, WebSocket, binary FS, PS bridge, postToUI, etc.)
		// are unconditionally rejected.
		return nil
	}
}

func syncOK(val any) []byte {
	b, err := json.Marshal(struct {
		OK    bool `json:"ok"`
		Value any  `json:"value"`
	}{OK: true, Value: val})
	if err != nil {
		return syncErr(err.Error())
	}
	return b
}

func syncOKRaw(raw json.RawMessage) []byte {
	if len(raw) == 0 {
		raw = json.RawMessage("null")
	}
	b, err := json.Marshal(struct {
		OK    bool            `json:"ok"`
		Value json.RawMessage `json:"value"`
	}{OK: true, Value: raw})
	if err != nil {
		return syncErr(err.Error())
	}
	return b
}

func syncErr(msg string) []byte {
	b, _ := json.Marshal(struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}{OK: false, Error: msg})
	return b
}

type callEnvelope struct {
	CallID  int32           `json:"callId"`
	Payload json.RawMessage `json:"payload"`
}

func (i *Instance) handleExtensionCall(reqOrCallID int32, method, argsJSON string) []byte {
	switch method {
	case "ext.exports":
		if !i.loading.Load() {
			return syncErr("permission denied")
		}
		var names []string
		if err := json.Unmarshal([]byte(argsJSON), &names); err != nil {
			return syncErr(err.Error())
		}
		i.exportsMu.Lock()
		i.exports = make(map[string]struct{}, len(names))
		for _, n := range names {
			if n != "" {
				i.exports[n] = struct{}{}
			}
		}
		i.exportsMu.Unlock()
		return nil

	case "ext.invoke.done":
		var done struct {
			OK         bool   `json:"ok"`
			ResultJSON string `json:"resultJson"`
			Error      string `json:"error"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &done); err != nil {
			return nil
		}
		i.callsMu.RLock()
		call := i.calls[reqOrCallID]
		i.callsMu.RUnlock()
		if call == nil {
			return nil
		}
		if call.cancelled.Load() {
			// Discard any result/error produced after cancellation and end cleanup window immediately.
			call.markCleanupDone()
			return nil
		}
		var raw json.RawMessage
		if done.OK {
			if done.ResultJSON != "" {
				raw = json.RawMessage(done.ResultJSON)
			} else {
				raw = json.RawMessage("null")
			}
			if len(raw) >= 4<<20 {
				i.needGC.Store(true)
			}
		} else if strings.Contains(strings.ToLower(done.Error), "out of memory") {
			i.needGC.Store(true)
		}
		select {
		case call.doneCh <- invokeReply{ok: done.OK, resultJSON: raw, errMsg: done.Error}:
		default:
		}
		return nil

	case "ext.isCancelled":
		i.callsMu.RLock()
		call := i.calls[reqOrCallID]
		i.callsMu.RUnlock()
		if call == nil || call.cancelled.Load() || call.inFlightCtx.Err() != nil {
			return []byte("1")
		}
		return []byte("0")

	case "ext.toast":
		var p struct {
			Message string `json:"message"`
			Kind    string `json:"kind"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &p); err == nil {
			i.host.Toast(p.Message, p.Kind)
		}
		return nil

	case "ext.storage.get":
		var env callEnvelope
		var p struct {
			Key string `json:"key"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &env); err != nil || json.Unmarshal(env.Payload, &p) != nil {
			return syncErr("invalid storage.get args")
		}
		val, ok := i.host.StorageGet(p.Key)
		if !ok {
			return syncOK(nil)
		}
		return syncOK(val)

	case "ext.storage.set":
		var env callEnvelope
		var p struct {
			Key   string `json:"key"`
			Value string `json:"value"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &env); err != nil || json.Unmarshal(env.Payload, &p) != nil {
			return syncErr("invalid storage.set args")
		}
		i.host.StorageSet(p.Key, p.Value)
		return syncOK(nil)

	case "ext.storage.remove":
		var env callEnvelope
		var p struct {
			Key string `json:"key"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &env); err != nil || json.Unmarshal(env.Payload, &p) != nil {
			return syncErr("invalid storage.remove args")
		}
		i.host.StorageRemove(p.Key)
		return syncOK(nil)

	case "ext.secret.get":
		var env callEnvelope
		var p struct {
			Key string `json:"key"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &env); err != nil || json.Unmarshal(env.Payload, &p) != nil {
			return syncErr("invalid secret.get args")
		}
		if companion.IsReservedExtSecretKey(p.Key) {
			return syncErr(fmt.Sprintf("扩展无权直接读取受保护凭据 %q", strings.ToLower(strings.TrimSpace(p.Key))))
		}
		callCtx, _, ok := i.lookupFetchCtx(env.CallID)
		if !ok {
			return syncErr("调用已取消或结束")
		}
		reqID := reqOrCallID
		callID := env.CallID
		key := p.Key
		go func() {
			val, err := i.host.GetSecret(callCtx, key)
			if err != nil {
				i.emitEvent(callID, "resolveCall", reqID, false, err.Error())
				return
			}
			b, _ := json.Marshal(val)
			i.emitEvent(callID, "resolveCall", reqID, true, string(b))
		}()
		return nil

	case "ext.secret.set":
		var env callEnvelope
		var p struct {
			Key   string `json:"key"`
			Value string `json:"value"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &env); err != nil || json.Unmarshal(env.Payload, &p) != nil {
			return syncErr("invalid secret.set args")
		}
		if companion.IsReservedExtSecretKey(p.Key) {
			return syncErr(fmt.Sprintf("扩展无权直接写入受保护凭据 %q", strings.ToLower(strings.TrimSpace(p.Key))))
		}
		callCtx, ok := i.lookupActiveCallCtx(env.CallID)
		if !ok {
			return syncErr("调用已取消或结束")
		}
		reqID := reqOrCallID
		callID := env.CallID
		key, val := p.Key, p.Value
		go func() {
			if err := i.host.SetSecret(callCtx, key, val); err != nil {
				i.emitEvent(callID, "resolveCall", reqID, false, err.Error())
				return
			}
			i.emitEvent(callID, "resolveCall", reqID, true, "null")
		}()
		return nil

	case "ext.fetch":
		var env callEnvelope
		var req companion.ExtFetchRequest
		if err := json.Unmarshal([]byte(argsJSON), &env); err != nil || json.Unmarshal(env.Payload, &req) != nil {
			return syncErr("invalid fetch args")
		}
		fetchCtx, cleanupRem, ok := i.lookupFetchCtx(env.CallID)
		if !ok {
			return syncErr("调用已取消或结束")
		}
		if cleanupRem > 0 {
			remMs := int(cleanupRem.Milliseconds())
			if remMs < 1 {
				remMs = 1
			}
			if req.TimeoutMs <= 0 || req.TimeoutMs > remMs {
				req.TimeoutMs = remMs
			}
		}
		// Always enforce the owning extension ID from Go; ignore anything supplied by JS.
		req.ExtID = i.id
		reqID := reqOrCallID
		callID := env.CallID
		go func() {
			resp, err := i.host.Fetch(fetchCtx, req)
			select {
			case <-i.stopCh:
				return
			default:
			}
			if err != nil {
				var denied *companion.ExtDomainDeniedError
				if errors.As(err, &denied) {
					extID := denied.ExtID
					if extID == "" {
						extID = i.id
					}
					i.logMsg("WARN", fmt.Sprintf("扩展「%s」未声明访问域名 %q 的网络权限", extID, denied.Host))
				}
				i.emitEvent(callID, "resolveCall", reqID, false, err.Error())
				return
			}
			b, merr := json.Marshal(resp)
			if merr != nil {
				i.emitEvent(callID, "resolveCall", reqID, false, merr.Error())
				return
			}
			i.emitEvent(callID, "resolveCall", reqID, true, string(b))
		}()
		return nil

	case "ext.ps.sync":
		if !i.psCanRead || i.host.Photoshop() == nil {
			return syncErr("未获得 Photoshop 读取权限")
		}
		var env callEnvelope
		var p struct {
			Method string          `json:"method"`
			Args   json.RawMessage `json:"args"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &env); err != nil || json.Unmarshal(env.Payload, &p) != nil {
			return syncErr("invalid ps.sync args")
		}
		if p.Method != "getActiveDocument" {
			return syncErr("未授权的 Photoshop 同步方法：" + p.Method)
		}
		baseCtx, ok := i.lookupActiveCallCtx(env.CallID)
		if !ok {
			return syncErr("调用已取消或结束")
		}
		psCtx, cancel := context.WithTimeout(baseCtx, syncPsCallTimeout)
		defer cancel()
		res, err := i.host.Photoshop().Call(psCtx, p.Method, p.Args)
		if err != nil {
			return syncErr(err.Error())
		}
		return syncOKRaw(res)

	case "ext.ps.async":
		if !i.psAvailable || i.host.Photoshop() == nil {
			return syncErr("未获得 Photoshop 访问权限")
		}
		var env callEnvelope
		var p struct {
			Method string          `json:"method"`
			Args   json.RawMessage `json:"args"`
		}
		if err := json.Unmarshal([]byte(argsJSON), &env); err != nil || json.Unmarshal(env.Payload, &p) != nil {
			return syncErr("invalid ps.async args")
		}
		switch p.Method {
		case "getLayers", "exportLayer":
			if !i.psCanRead {
				return syncErr("缺少 Photoshop 读取权限：" + p.Method)
			}
		case "batchPlay":
			if !i.psCanBatchPlay {
				return syncErr("缺少 Photoshop batchPlay 权限")
			}
		case "placeImage":
			if !i.psCanWrite {
				return syncErr("缺少 Photoshop 写入权限：" + p.Method)
			}
		default:
			return syncErr("未授权的 Photoshop 方法：" + p.Method)
		}
		callCtx, ok := i.lookupActiveCallCtx(env.CallID)
		if !ok {
			return syncErr("调用已取消或结束")
		}
		psHost := i.host.Photoshop()
		reqID := reqOrCallID
		callID := env.CallID
		psMethod, psArgs := p.Method, p.Args
		go func() {
			res, err := psHost.Call(callCtx, psMethod, psArgs)
			if err != nil {
				i.emitEvent(callID, "resolveCall", reqID, false, err.Error())
				return
			}
			if len(res) == 0 {
				res = json.RawMessage("null")
			}
			i.emitEvent(callID, "resolveCall", reqID, true, string(res))
		}()
		return nil

	default:
		// Any unrecognized method (including DesktopHost.SecretGet, DesktopHost.Fs*, etc.)
		// is strictly denied here without touching Host.
		return syncErr("permission denied: " + method)
	}
}

func (i *Instance) lookupActiveCallCtx(callID int32) (context.Context, bool) {
	i.callsMu.RLock()
	call := i.calls[callID]
	i.callsMu.RUnlock()
	if call == nil || call.cancelled.Load() || call.inFlightCtx.Err() != nil {
		return nil, false
	}
	return call.inFlightCtx, true
}

func (i *Instance) lookupFetchCtx(callID int32) (context.Context, time.Duration, bool) {
	i.callsMu.RLock()
	call := i.calls[callID]
	i.callsMu.RUnlock()
	if call == nil {
		return nil, 0, false
	}
	if !call.cancelled.Load() {
		if call.inFlightCtx.Err() != nil {
			return nil, 0, false
		}
		return call.inFlightCtx, 0, true
	}
	call.cleanupMu.Lock()
	cleanupCtx := call.cleanupCtx
	deadline := call.cleanupDeadline
	call.cleanupMu.Unlock()
	if cleanupCtx == nil || cleanupCtx.Err() != nil {
		return nil, 0, false
	}
	rem := time.Until(deadline)
	if rem <= 0 {
		return nil, 0, false
	}
	return cleanupCtx, rem, true
}

func (i *Instance) startTimer(id int32, delay time.Duration, repeat bool) {
	ctx, cancel := context.WithCancel(context.Background())
	i.timerMu.Lock()
	if len(i.timers) >= maxTimersPerInstance {
		i.timerMu.Unlock()
		cancel()
		return
	}
	select {
	case <-i.stopCh:
		i.timerMu.Unlock()
		cancel()
		return
	default:
	}
	if old, ok := i.timers[id]; ok {
		old()
	}
	i.timers[id] = cancel
	i.timerWg.Add(1)
	i.timerMu.Unlock()

	go func() {
		defer i.timerWg.Done()
		defer func() {
			i.timerMu.Lock()
			delete(i.timers, id)
			i.timerMu.Unlock()
		}()
		if repeat {
			if delay < time.Millisecond {
				delay = time.Millisecond
			}
			tk := time.NewTicker(delay)
			defer tk.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-i.stopCh:
					return
				case <-tk.C:
					i.emitEvent(0, "fireTimer", id)
				}
			}
		}
		tm := time.NewTimer(delay)
		defer tm.Stop()
		select {
		case <-ctx.Done():
			return
		case <-i.stopCh:
			return
		case <-tm.C:
			i.emitEvent(0, "fireTimer", id)
		}
	}()
}

func (i *Instance) clearTimer(id int32) {
	i.timerMu.Lock()
	cancel := i.timers[id]
	delete(i.timers, id)
	i.timerMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func mergeConfigWithManifestDefaults(manifestRaw json.RawMessage, userCfg map[string]string) map[string]string {
	out := map[string]string{}
	var m struct {
		Settings []struct {
			ID      string  `json:"id"`
			Default *string `json:"default"`
			Secret  bool    `json:"secret"`
		} `json:"settings"`
	}
	if err := json.Unmarshal(manifestRaw, &m); err == nil {
		for _, field := range m.Settings {
			if !field.Secret && field.ID != "" && field.Default != nil {
				out[field.ID] = *field.Default
			}
		}
	}
	for k, v := range userCfg {
		out[k] = v
	}
	return out
}

func allowPhotoshopRead(perms []string) bool {
	for _, raw := range perms {
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "*", "read", "write", "batchplay", "layers", "document":
			return true
		}
	}
	return false
}

func allowPhotoshopBatchPlay(perms []string) bool {
	for _, raw := range perms {
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "*", "batchplay", "write", "layers", "document":
			return true
		}
	}
	return false
}

func allowPhotoshopWrite(perms []string) bool {
	for _, raw := range perms {
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "*", "write", "layers", "document":
			return true
		}
	}
	return false
}
