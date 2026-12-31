package jsruntime

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"log"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
	"golang.org/x/net/websocket"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/registration"
)

const (
	defaultMemLimit = 384 << 20 // 384 MiB cap for large multi-image / layer-stack tasks
	maxWSBytes      = 32 << 20
)

// UIMessage represents one HostToWebViewMessage pushed from the headless TS host runtime.
type UIMessage struct {
	Kind    string          `json:"kind"`
	ID      string          `json:"id,omitempty"`
	OK      bool            `json:"ok,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   string          `json:"error,omitempty"`
	Tone    string          `json:"tone,omitempty"`
	Message string          `json:"message,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

// Config configures an embedded QuickJS-NG headless TS host runtime.
type Config struct {
	HostService *companion.HostService
	HTTPClient  *http.Client

	// BundleJS is the raw UTF-8 host-bundle.js source (used if non-empty).
	BundleJS []byte
	// BundleGzip is the gzipped host-bundle.js.gz payload (used when BundleJS is empty).
	BundleGzip []byte
	// Lib optionally provides a preloaded shared QuickJS-NG native library so the
	// main runtime and isolated extension instances share a single loaded DLL/dylib.
	Lib *NativeLib
	// DLLPath overrides the henji_qjs.dll path (optional; mainly for dev/tests).
	DLLPath string
	// DLLGzip is the embedded henji_qjs.dll.gz payload for single-EXE distribution.
	DLLGzip []byte
	// CacheDir stores extracted runtime DLL and compiled QuickJS bytecode (.qbc).
	CacheDir string

	// LogFunc receives JS console.* output (optional; defaults to standard log on WARN/ERROR).
	LogFunc func(level, msg string)
	// OnUIMessage receives pushed HostToWebViewMessages (theme, snapshot, toast, apply-task-params,
	// prompt-opt-stream, outpaint-state-changed). Invoked on a separate goroutine; never blocks QuickJS.
	OnUIMessage func(msg UIMessage)
}

type actorTask struct {
	fn func(*nativeEngine)
}

type wsSession struct {
	conn   *websocket.Conn
	sendCh chan wsOutbound
	cancel context.CancelFunc
}

type wsOutbound struct {
	data     []byte
	isBinary bool
}

var rawWSCodec = websocket.Codec{
	Marshal: func(v any) ([]byte, byte, error) {
		msg := v.(wsOutbound)
		if msg.isBinary {
			return msg.data, websocket.BinaryFrame, nil
		}
		return msg.data, websocket.TextFrame, nil
	},
	Unmarshal: func(data []byte, payloadType byte, v any) error {
		dst := v.(*wsOutbound)
		cp := make([]byte, len(data))
		copy(cp, data)
		*dst = wsOutbound{data: cp, isBinary: payloadType == websocket.BinaryFrame}
		return nil
	},
}

// Runtime runs the entire TypeScript business host inside an embedded QuickJS-NG engine
// with zero WebView2/Chromium processes and direct Go-native network, WebSocket, image,
// filesystem, secret, and Photoshop bridge I/O.
type Runtime struct {
	cfg        Config
	nativeLib  *NativeLib
	httpClient *http.Client
	historyDir string
	startTime  time.Time

	tasks   chan actorTask
	stopCh  chan struct{}
	doneCh  chan struct{}
	closeMu sync.Mutex
	closed  bool

	bootCh   chan error
	bootOnce sync.Once

	uiOutCh chan UIMessage

	timerMu sync.Mutex
	timers  map[int32]context.CancelFunc

	fetchMu sync.Mutex
	fetches map[int32]context.CancelFunc

	wsMu     sync.Mutex
	wsActive map[int32]*wsSession

	rpcSeq atomic.Uint64
	rpcMu  sync.Mutex
	rpcMap map[string]chan rpcReply

	flushSeq atomic.Int32
	flushMu  sync.Mutex
	flushMap map[int32]chan bool

	// Stats captured at startup for diagnostics and benchmarking.
	WarmBytecode bool
	BootDuration time.Duration
}

type rpcReply struct {
	ok     bool
	result json.RawMessage
	errMsg string
}

// Start boots the QuickJS-NG engine, loads host-bundle.js (with SHA-256 bytecode caching),
// waits for the TS host to complete startup, and initiates the "ready" handshake.
func Start(ctx context.Context, cfg Config) (*Runtime, error) {
	t0 := time.Now()
	if cfg.HostService == nil {
		return nil, errors.New("jsruntime: HostService is required")
	}
	bundleSrc := cfg.BundleJS
	if len(bundleSrc) == 0 && len(cfg.BundleGzip) > 0 {
		gr, err := gzip.NewReader(bytes.NewReader(cfg.BundleGzip))
		if err != nil {
			return nil, fmt.Errorf("jsruntime: gunzip bundle: %w", err)
		}
		bundleSrc, err = io.ReadAll(gr)
		_ = gr.Close()
		if err != nil {
			return nil, fmt.Errorf("jsruntime: read bundle: %w", err)
		}
	}
	if len(bundleSrc) == 0 {
		return nil, errors.New("jsruntime: empty host bundle")
	}

	cacheDir := cfg.CacheDir
	if cacheDir == "" {
		cacheDir = filepath.Join(cfg.HostService.ConfigDir(), "runtime")
	}
	var lib *dllLib
	var nativeLib *NativeLib
	if cfg.Lib != nil && cfg.Lib.lib != nil {
		lib = cfg.Lib.lib
		nativeLib = cfg.Lib
	} else {
		var err error
		lib, err = resolveDLL(cfg.DLLPath, cfg.DLLGzip, cacheDir)
		if err != nil {
			return nil, err
		}
		nativeLib = &NativeLib{lib: lib}
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = companion.NewSharedHTTPClient()
	}

	rt := &Runtime{
		cfg:        cfg,
		nativeLib:  nativeLib,
		httpClient: httpClient,
		historyDir: cfg.HostService.HistoryDir(),
		startTime:  time.Now(),
		tasks:      make(chan actorTask, 256),
		stopCh:     make(chan struct{}),
		doneCh:     make(chan struct{}),
		bootCh:     make(chan error, 1),
		uiOutCh:    make(chan UIMessage, 128),
		timers:     map[int32]context.CancelFunc{},
		fetches:    map[int32]context.CancelFunc{},
		wsActive:   map[int32]*wsSession{},
		rpcMap:     map[string]chan rpcReply{},
		flushMap:   map[int32]chan bool{},
	}

	initJSON, err := json.Marshal(cfg.HostService.Init())
	if err != nil {
		return nil, fmt.Errorf("jsruntime: marshal init info: %w", err)
	}

	go rt.uiDispatchLoop()

	evalErrCh := make(chan error, 1)
	go rt.actorLoop(lib, cacheDir, bundleSrc, string(initJSON), evalErrCh)

	select {
	case err := <-evalErrCh:
		if err != nil {
			_ = rt.Close()
			return nil, err
		}
	case <-ctx.Done():
		_ = rt.Close()
		return nil, ctx.Err()
	}

	select {
	case err := <-rt.bootCh:
		if err != nil {
			_ = rt.Close()
			return nil, fmt.Errorf("jsruntime: host boot failed: %w", err)
		}
	case <-ctx.Done():
		_ = rt.Close()
		return nil, ctx.Err()
	}

	rt.BootDuration = time.Since(t0)

	// Drop boot-only bundle/DLL byte slices and reclaim initial boot transient allocations.
	rt.cfg.BundleJS = nil
	rt.cfg.BundleGzip = nil
	rt.cfg.DLLGzip = nil
	rt.RunGC()
	go func() {
		runtime.GC()
		debug.FreeOSMemory()
	}()

	// Send initial WebView-protocol "ready" handshake so the TS host immediately pushes
	// initial theme + HostSnapshot to OnUIMessage.
	rt.sendUIMessage(map[string]any{
		"kind":    "ready",
		"panelId": "ai-gen-panel",
	})

	return rt, nil
}

func (r *Runtime) uiDispatchLoop() {
	for {
		select {
		case <-r.stopCh:
			return
		case msg := <-r.uiOutCh:
			if r.cfg.OnUIMessage != nil {
				r.cfg.OnUIMessage(msg)
			}
		}
	}
}

func (r *Runtime) actorLoop(lib *dllLib, cacheDir string, bundleSrc []byte, initJSON string, evalErrCh chan<- error) {
	// Lock OS thread so QuickJS stack-top checks stay on a consistent OS stack.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(r.doneCh)

	eng, err := newNativeEngine(lib, defaultMemLimit, 0, r.handleNativeOp)
	if err != nil {
		evalErrCh <- err
		return
	}
	defer eng.close()

	eng.setGlobalStr("__HENJI_INIT_JSON__", initJSON)

	if err := r.evalWithBytecodeCache(eng, lib.sha256Hex, cacheDir, bundleSrc); err != nil {
		evalErrCh <- err
		return
	}
	evalErrCh <- nil

	for {
		select {
		case <-r.stopCh:
			return
		case task := <-r.tasks:
			if task.fn != nil {
				task.fn(eng)
			}
		}
	}
}

func (r *Runtime) evalWithBytecodeCache(eng *nativeEngine, dllSHA, cacheDir string, bundleSrc []byte) error {
	bundleSum := sha256.Sum256(bundleSrc)
	bTag := hex.EncodeToString(bundleSum[:6])
	dTag := dllSHA
	if len(dTag) > 8 {
		dTag = dTag[:8]
	}
	bcPath := filepath.Join(cacheDir, fmt.Sprintf("host-bundle-%s-%s.qbc", bTag, dTag))

	if bc, err := os.ReadFile(bcPath); err == nil && len(bc) > 0 {
		if evalErr := eng.evalBytecode(bc); evalErr == nil {
			r.WarmBytecode = true
			return nil
		}
		_ = os.Remove(bcPath)
	}

	bc, err := eng.compile("host-bundle.js", bundleSrc)
	if err != nil {
		return fmt.Errorf("compile host-bundle.js: %w", err)
	}
	if err := eng.evalBytecode(bc); err != nil {
		return fmt.Errorf("eval compiled host-bundle.js: %w", err)
	}
	// Persist bytecode cache asynchronously so cold startup isn't delayed by disk I/O.
	go writeBytecodeCacheAtomic(bcPath, bc)
	return nil
}

func writeBytecodeCacheAtomic(path string, data []byte) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	tmp, err := os.CreateTemp(dir, "qbc-*.tmp")
	if err != nil {
		return
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return
	}
	pruneStaleRuntimeFiles(dir, "host-bundle-", ".qbc", filepath.Base(path))
}

func pruneStaleRuntimeFiles(dir, prefix, suffix, keepName string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if name == keepName {
			continue
		}
		if strings.HasPrefix(name, prefix) && (strings.HasSuffix(name, suffix) || strings.HasSuffix(name, ".tmp")) {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
}

func (r *Runtime) postActor(fn func(*nativeEngine)) bool {
	select {
	case <-r.stopCh:
		return false
	default:
	}
	select {
	case r.tasks <- actorTask{fn: fn}:
		return true
	case <-r.stopCh:
		return false
	}
}

func (r *Runtime) emitEvent(method string, args ...any) {
	payload, err := json.Marshal(args)
	if err != nil {
		return
	}
	r.postActor(func(eng *nativeEngine) {
		if err := eng.emitEvent(method, payload); err != nil {
			r.logMsg("ERROR", fmt.Sprintf("emitEvent(%s) failed: %v", method, err))
		}
	})
}

func (r *Runtime) emitFetchChunk(reqID int32, chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	r.postActor(func(eng *nativeEngine) {
		if err := eng.emitFetchChunk(reqID, chunk); err != nil {
			r.logMsg("ERROR", fmt.Sprintf("emitFetchChunk(%d) failed: %v", reqID, err))
		}
	})
}

func (r *Runtime) resolveDecodeImage(reqID int32, ok bool, w, h, sw, sh int, rgba []byte) {
	r.postActor(func(eng *nativeEngine) {
		if err := eng.resolveDecodeImage(reqID, ok, w, h, sw, sh, rgba); err != nil {
			r.logMsg("ERROR", fmt.Sprintf("resolveDecodeImage(%d) failed: %v", reqID, err))
		}
	})
}

func (r *Runtime) resolvePrePlace(reqID int32, ok bool, planJSON, overrideBytes, maskBytes []byte) {
	r.postActor(func(eng *nativeEngine) {
		if err := eng.resolvePrePlace(reqID, ok, planJSON, overrideBytes, maskBytes); err != nil {
			r.logMsg("ERROR", fmt.Sprintf("resolvePrePlace(%d) failed: %v", reqID, err))
		}
	})
}

func (r *Runtime) resolveBinary(reqID int32, ok bool, metaOrErr string, rawBytes []byte) {
	r.postActor(func(eng *nativeEngine) {
		if err := eng.resolveBinary(reqID, ok, metaOrErr, rawBytes); err != nil {
			r.logMsg("ERROR", fmt.Sprintf("resolveBinary(%d) failed: %v", reqID, err))
		}
	})
}

func (r *Runtime) logMsg(level, msg string) {
	if r.cfg.LogFunc != nil {
		r.cfg.LogFunc(level, msg)
		return
	}
	if level == "ERROR" || level == "WARN" {
		log.Printf("[JS %s] %s", level, msg)
	}
}

// --- Native callback handler (runs synchronously on QuickJS actor thread) ---

func (r *Runtime) handleNativeOp(op, a1, a2 int32, s1, s2 string) []byte {
	switch op {
	case opLog:
		r.logMsg(s1, s2)
		return nil
	case opNowMs:
		ms := float64(time.Since(r.startTime).Nanoseconds()) / 1e6
		var out [8]byte
		binary.LittleEndian.PutUint64(out[:], math.Float64bits(ms))
		return out[:]
	case opRandomB64:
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
	case opSetTimer:
		r.startTimer(a1, time.Duration(a2)*time.Millisecond, s1 == "1")
		return nil
	case opClearTimer:
		r.clearTimer(a1)
		return nil
	case opDesktopCall:
		reqID := a1
		method := s1
		argsJSON := []byte(s2)
		go r.runDesktopCall(reqID, method, argsJSON)
		return nil
	case opPostToUI:
		r.handlePostToUI([]byte(s1))
		return nil
	case opFetchStart:
		reqID := a1
		specRaw := []byte(s1)
		var bodyRaw []byte
		if len(s2) > 0 {
			bodyRaw = []byte(s2)
		}
		go r.runFetch(reqID, specRaw, bodyRaw)
		return nil
	case opFetchAbort:
		r.abortFetch(a1)
		return nil
	case opWsConnect:
		wsID := a1
		targetURL := s1
		protosJSON := s2
		go r.runWsConnect(wsID, targetURL, protosJSON)
		return nil
	case opWsSend:
		r.sendWs(a1, s1, a2 != 0)
		return nil
	case opWsClose:
		r.closeWs(a1)
		return nil
	case opDecodeImage:
		reqID := a1
		rawBytes := []byte(s1)
		mimeType := s2
		maxEdge := int(a2)
		go r.runDecodeImage(reqID, rawBytes, mimeType, maxEdge)
		return nil
	case opEncodePng:
		if len(s2) < 16 || len(s1) == 0 {
			return nil
		}
		w := int(int32(binary.LittleEndian.Uint32([]byte(s2[0:4]))))
		h := int(int32(binary.LittleEndian.Uint32([]byte(s2[4:8]))))
		ch := int(int32(binary.LittleEndian.Uint32([]byte(s2[8:12]))))
		lvl := int(int32(binary.LittleEndian.Uint32([]byte(s2[12:16]))))
		t0 := time.Now()
		encoded := registration.EncodePNGFast([]byte(s1), w, h, ch, lvl)
		if dur := time.Since(t0).Milliseconds(); dur >= 30 {
			r.logMsg("INFO", fmt.Sprintf("[native] encodePng %dx%dx%d lvl=%d -> %dB in %dms", w, h, ch, lvl, len(encoded), dur))
		}
		return encoded
	case opInspectImage:
		if len(s1) == 0 {
			return nil
		}
		t0 := time.Now()
		info := registration.InspectImageBytes([]byte(s1), s2)
		if dur := time.Since(t0).Milliseconds(); dur >= 20 {
			r.logMsg("INFO", fmt.Sprintf("[native] inspectImage fmt=%s %dx%d alpha=%v in %dms", info.Format, info.Width, info.Height, info.HasMeaningfulAlpha, dur))
		}
		b, _ := json.Marshal(info)
		return b
	case opPrePlacePipeline:
		reqID := a1
		packed := []byte(s1)
		go r.runPrePlacement(reqID, packed)
		return nil
	case opEncodeJpeg:
		if len(s2) < 16 || len(s1) == 0 {
			return nil
		}
		w := int(int32(binary.LittleEndian.Uint32([]byte(s2[0:4]))))
		h := int(int32(binary.LittleEndian.Uint32([]byte(s2[4:8]))))
		ch := int(int32(binary.LittleEndian.Uint32([]byte(s2[8:12]))))
		q := int(int32(binary.LittleEndian.Uint32([]byte(s2[12:16]))))
		t0 := time.Now()
		encoded := registration.EncodeJPEGFast([]byte(s1), w, h, ch, q)
		if dur := time.Since(t0).Milliseconds(); dur >= 30 {
			r.logMsg("INFO", fmt.Sprintf("[native] encodeJpeg %dx%dx%d q=%d -> %dB in %dms", w, h, ch, q, len(encoded), dur))
		}
		return encoded
	case opDecodePng:
		if len(s1) == 0 {
			return nil
		}
		t0 := time.Now()
		rgba, dw, dh, sw, sh, ok := registration.DecodePNGToRGBA([]byte(s1), int(a1))
		if !ok || len(rgba) == 0 {
			return nil
		}
		if dur := time.Since(t0).Milliseconds(); dur >= 30 {
			r.logMsg("INFO", fmt.Sprintf("[native] decodePng %dx%d -> %dx%d in %dms", sw, sh, dw, dh, dur))
		}
		out := make([]byte, 16+len(rgba))
		binary.LittleEndian.PutUint32(out[0:4], uint32(dw))
		binary.LittleEndian.PutUint32(out[4:8], uint32(dh))
		binary.LittleEndian.PutUint32(out[8:12], uint32(sw))
		binary.LittleEndian.PutUint32(out[12:16], uint32(sh))
		copy(out[16:], rgba)
		return out
	case opBoxDownscale:
		if len(s2) < 16 || len(s1) == 0 {
			return nil
		}
		sw := int(int32(binary.LittleEndian.Uint32([]byte(s2[0:4]))))
		sh := int(int32(binary.LittleEndian.Uint32([]byte(s2[4:8]))))
		dw := int(int32(binary.LittleEndian.Uint32([]byte(s2[8:12]))))
		dh := int(int32(binary.LittleEndian.Uint32([]byte(s2[12:16]))))
		return registration.BoxDownscaleRGBA([]byte(s1), sw, sh, dw, dh)
	case opConvertSrgbPng:
		if len(s1) == 0 || s2 == "" {
			return nil
		}
		t0 := time.Now()
		converted := registration.ConvertSRGBPNGForTargetProfile([]byte(s1), s2)
		if dur := time.Since(t0).Milliseconds(); dur >= 30 {
			r.logMsg("INFO", fmt.Sprintf("[native] convertSrgbPng profile=%q %dB -> %dB in %dms", s2, len(s1), len(converted), dur))
		}
		return converted
	case opSha256Hex:
		sum := sha256.Sum256([]byte(s1))
		return []byte(hex.EncodeToString(sum[:]))
	case opOutpaintMirrorBlur:
		if len(s2) < 24 || len(s1) == 0 {
			return nil
		}
		w := int(int32(binary.LittleEndian.Uint32([]byte(s2[0:4]))))
		h := int(int32(binary.LittleEndian.Uint32([]byte(s2[4:8]))))
		vL := int(int32(binary.LittleEndian.Uint32([]byte(s2[8:12]))))
		vT := int(int32(binary.LittleEndian.Uint32([]byte(s2[12:16]))))
		vR := int(int32(binary.LittleEndian.Uint32([]byte(s2[16:20]))))
		vB := int(int32(binary.LittleEndian.Uint32([]byte(s2[20:24]))))
		t0 := time.Now()
		out := registration.OutpaintMirrorBlur([]byte(s1), w, h, vL, vT, vR, vB)
		if dur := time.Since(t0).Milliseconds(); dur >= 20 {
			r.logMsg("INFO", fmt.Sprintf("[native] outpaintMirrorBlur %dx%d in %dms", w, h, dur))
		}
		return out
	case opUpscaleMask:
		if len(s2) < 16 || len(s1) == 0 {
			return nil
		}
		sw := int(int32(binary.LittleEndian.Uint32([]byte(s2[0:4]))))
		sh := int(int32(binary.LittleEndian.Uint32([]byte(s2[4:8]))))
		dw := int(int32(binary.LittleEndian.Uint32([]byte(s2[8:12]))))
		dh := int(int32(binary.LittleEndian.Uint32([]byte(s2[12:16]))))
		return registration.UpscaleGrayscaleMask([]byte(s1), sw, sh, dw, dh)
	case opFsReadBinary:
		reqID := a1
		p := s1
		go r.runFsReadBinary(reqID, p)
		return nil
	case opFsWriteBinary:
		reqID := a1
		p := s1
		raw := []byte(s2)
		appendMode := a2 != 0
		go r.runFsWriteBinary(reqID, p, raw, appendMode)
		return nil
	case opPsCapturePixels:
		reqID := a1
		reqRaw := []byte(s1)
		go r.runPsCapturePixels(reqID, reqRaw)
		return nil
	case opRestoreCanvas:
		if len(s1) == 0 || len(s2) == 0 {
			return nil
		}
		var meta registration.RestoreCanvasMeta
		if err := json.Unmarshal([]byte(s2), &meta); err != nil {
			return nil
		}
		pixels, ch := registration.RestoreCanvasPixels([]byte(s1), meta)
		if len(pixels) == 0 || (ch != 3 && ch != 4) {
			return nil
		}
		out := make([]byte, 1+len(pixels))
		out[0] = byte(ch)
		copy(out[1:], pixels)
		return out
	case opPsPlaceCompound:
		reqID := a1
		packed := []byte(s1)
		go r.runPsPlaceCompound(reqID, packed)
		return nil
	case opPsPutMask:
		reqID := a1
		isLayerMask := a2 != 0
		reqRaw := []byte(s1)
		maskRaw := []byte(s2)
		go r.runPsPutMask(reqID, isLayerMask, reqRaw, maskRaw)
		return nil
	case opNotifyBoot:
		ok := a1 != 0
		errMsg := s1
		r.bootOnce.Do(func() {
			if ok {
				r.bootCh <- nil
			} else {
				r.bootCh <- errors.New(errMsg)
			}
		})
		return nil
	case opNotifyFlushDone:
		reqID := a1
		ok := a2 != 0
		r.flushMu.Lock()
		ch := r.flushMap[reqID]
		delete(r.flushMap, reqID)
		r.flushMu.Unlock()
		if ch != nil {
			ch <- ok
		}
		return nil
	default:
		return nil
	}
}

func (r *Runtime) handlePostToUI(raw []byte) {
	var msg UIMessage
	if err := json.Unmarshal(raw, &msg); err != nil {
		r.logMsg("ERROR", fmt.Sprintf("decode UI message: %v", err))
		return
	}
	if msg.Kind == "rpc-res" {
		r.rpcMu.Lock()
		ch := r.rpcMap[msg.ID]
		delete(r.rpcMap, msg.ID)
		r.rpcMu.Unlock()
		if ch != nil {
			ch <- rpcReply{ok: msg.OK, result: msg.Result, errMsg: msg.Error}
		}
		return
	}
	// Non-blocking enqueue to UI dispatch goroutine (never stall QuickJS actor).
	select {
	case r.uiOutCh <- msg:
	default:
		// If consumer is transiently behind on snapshots, drop oldest snapshot and keep newest.
		if msg.Kind == "snapshot" {
			select {
			case <-r.uiOutCh:
			default:
			}
			select {
			case r.uiOutCh <- msg:
			default:
			}
		} else {
			go func(m UIMessage) {
				select {
				case r.uiOutCh <- m:
				case <-r.stopCh:
				}
			}(msg)
		}
	}
}

// --- Timers ---

func (r *Runtime) startTimer(id int32, delay time.Duration, repeat bool) {
	ctx, cancel := context.WithCancel(context.Background())
	r.timerMu.Lock()
	if old, ok := r.timers[id]; ok {
		old()
	}
	r.timers[id] = cancel
	r.timerMu.Unlock()

	go func() {
		defer func() {
			r.timerMu.Lock()
			delete(r.timers, id)
			r.timerMu.Unlock()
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
				case <-r.stopCh:
					return
				case <-tk.C:
					r.emitEvent("fireTimer", id)
				}
			}
		}
		tm := time.NewTimer(delay)
		defer tm.Stop()
		select {
		case <-ctx.Done():
			return
		case <-r.stopCh:
			return
		case <-tm.C:
			r.emitEvent("fireTimer", id)
		}
	}()
}

func (r *Runtime) clearTimer(id int32) {
	r.timerMu.Lock()
	cancel := r.timers[id]
	delete(r.timers, id)
	r.timerMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// --- DesktopHost in-process dispatch ---

func (r *Runtime) runDesktopCall(reqID int32, method string, argsJSON []byte) {
	timeout := 180 * time.Second
	if method == "DesktopHost.ExtInvoke" {
		timeout = 10 * time.Minute
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	go func() {
		select {
		case <-r.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()
	res, err := r.cfg.HostService.DispatchDesktopCall(ctx, method, argsJSON)
	if err != nil {
		r.emitEvent("resolveDesktopCall", reqID, false, err.Error())
		return
	}
	if res == nil {
		r.emitEvent("resolveDesktopCall", reqID, true, "")
		return
	}
	b, merr := json.Marshal(res)
	if merr != nil {
		r.emitEvent("resolveDesktopCall", reqID, false, merr.Error())
		return
	}
	r.emitEvent("resolveDesktopCall", reqID, true, string(b))
}

// --- Native streaming fetch (+ henji-asset://history/ local read) ---

type fetchSpec struct {
	URL        string            `json:"url"`
	Method     string            `json:"method"`
	Headers    map[string]string `json:"headers"`
	BodyBase64 string            `json:"bodyBase64"`
}

func (r *Runtime) abortFetch(reqID int32) {
	r.fetchMu.Lock()
	cancel := r.fetches[reqID]
	delete(r.fetches, reqID)
	r.fetchMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (r *Runtime) runFetch(reqID int32, specRaw []byte, bodyRaw []byte) {
	var spec fetchSpec
	if err := json.Unmarshal(specRaw, &spec); err != nil {
		r.emitEvent("onFetchEnd", reqID, "invalid fetch spec: "+err.Error(), "NETWORK_ERROR")
		return
	}

	if strings.HasPrefix(spec.URL, "henji-asset://history/") {
		r.runLocalHistoryAssetFetch(reqID, spec.URL)
		return
	}

	u, err := url.Parse(strings.TrimSpace(spec.URL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		r.emitEvent("onFetchEnd", reqID, "unsupported URL: "+spec.URL, "NETWORK_ERROR")
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	r.fetchMu.Lock()
	r.fetches[reqID] = cancel
	r.fetchMu.Unlock()
	defer func() {
		r.fetchMu.Lock()
		delete(r.fetches, reqID)
		r.fetchMu.Unlock()
		cancel()
	}()
	go func() {
		select {
		case <-r.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()

	var bodyReader io.Reader
	if len(bodyRaw) > 0 {
		bodyReader = bytes.NewReader(bodyRaw)
	} else if spec.BodyBase64 != "" {
		rawBody, derr := base64.StdEncoding.DecodeString(spec.BodyBase64)
		if derr != nil {
			r.emitEvent("onFetchEnd", reqID, "invalid request body: "+derr.Error(), "NETWORK_ERROR")
			return
		}
		bodyReader = bytes.NewReader(rawBody)
	}
	method := spec.Method
	if method == "" {
		method = http.MethodGet
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), bodyReader)
	if err != nil {
		r.emitEvent("onFetchEnd", reqID, err.Error(), "NETWORK_ERROR")
		return
	}
	for k, v := range spec.Headers {
		lk := strings.ToLower(k)
		if lk == "host" || lk == "content-length" || lk == "connection" || lk == "transfer-encoding" {
			continue
		}
		req.Header.Set(k, v)
	}

	resp, err := r.httpClient.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		r.emitEvent("onFetchEnd", reqID, err.Error(), companion.ClassifyNetErrorCode(err))
		return
	}
	defer resp.Body.Close()

	hdrs := make(map[string]string, len(resp.Header))
	for k, vals := range resp.Header {
		hdrs[strings.ToLower(k)] = strings.Join(vals, ", ")
	}
	hdrJSON, _ := json.Marshal(hdrs)
	finalURL := u.String()
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL = resp.Request.URL.String()
	}
	r.emitEvent("onFetchHead", reqID, resp.StatusCode, resp.Status, finalURL, string(hdrJSON))

	// Stream response body in raw binary chunks (zero base64). Keep 32KB chunks for SSE/NDJSON
	// so streaming tokens arrive immediately, and 256KB chunks for binary image downloads.
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	chunkSize := 256 * 1024
	if strings.Contains(ct, "text/event-stream") || strings.Contains(ct, "ndjson") {
		chunkSize = 32 * 1024
	}
	buf := make([]byte, chunkSize)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			owned := make([]byte, n)
			copy(owned, buf[:n])
			r.emitFetchChunk(reqID, owned)
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				r.emitEvent("onFetchEnd", reqID, "", "")
			} else if ctx.Err() == nil {
				r.emitEvent("onFetchEnd", reqID, rerr.Error(), companion.ClassifyNetErrorCode(rerr))
			}
			return
		}
	}
}

func (r *Runtime) runLocalHistoryAssetFetch(reqID int32, rawURL string) {
	u, err := url.Parse(rawURL)
	if err != nil || strings.ToLower(u.Host) != "history" {
		r.emitEvent("onFetchEnd", reqID, "invalid local asset url", "NETWORK_ERROR")
		return
	}
	fileName := strings.TrimPrefix(u.Path, "/")
	if !companion.IsSafeSingleFileName(fileName) {
		r.emitEvent("onFetchEnd", reqID, "invalid local asset file name", "NETWORK_ERROR")
		return
	}
	fullPath := filepath.Join(r.historyDir, fileName)
	absHist, _ := filepath.Abs(r.historyDir)
	absFull, _ := filepath.Abs(fullPath)
	rel, relErr := filepath.Rel(absHist, absFull)
	if relErr != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		r.emitEvent("onFetchEnd", reqID, "local asset outside history dir", "NETWORK_ERROR")
		return
	}
	raw, err := os.ReadFile(absFull)
	if err != nil {
		hdrJSON, _ := json.Marshal(map[string]string{"content-type": "text/plain"})
		r.emitEvent("onFetchHead", reqID, 404, "404 Not Found", rawURL, string(hdrJSON))
		r.emitEvent("onFetchEnd", reqID, "", "")
		return
	}
	q := u.Query()
	expW, _ := strconv.Atoi(q.Get("expectedW"))
	expH, _ := strconv.Atoi(q.Get("expectedH"))
	if expW > 0 && expH > 0 {
		if cfg, _, cfgErr := image.DecodeConfig(bytes.NewReader(raw)); cfgErr == nil {
			if cfg.Width != expW || cfg.Height != expH {
				hdrJSON, _ := json.Marshal(map[string]string{"content-type": "text/plain"})
				r.emitEvent("onFetchHead", reqID, 409, "409 Conflict", rawURL, string(hdrJSON))
				r.emitEvent("onFetchEnd", reqID, "", "")
				return
			}
		}
	}
	ct := companion.SniffImageContentType(raw)
	hdrJSON, _ := json.Marshal(map[string]string{"content-type": ct})
	r.emitEvent("onFetchHead", reqID, 200, "200 OK", rawURL, string(hdrJSON))
	if len(raw) > 0 {
		r.emitFetchChunk(reqID, raw)
	}
	r.emitEvent("onFetchEnd", reqID, "", "")
}

// --- Native WebSocket ---

func (r *Runtime) runWsConnect(wsID int32, rawURL, protosJSON string) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (u.Scheme != "ws" && u.Scheme != "wss") || u.Host == "" {
		r.emitEvent("onWsError", wsID, "invalid websocket url")
		r.emitEvent("onWsClose", wsID, 1006, "invalid url")
		return
	}
	originScheme := "http"
	if u.Scheme == "wss" {
		originScheme = "https"
	}
	wsCfg, err := websocket.NewConfig(u.String(), fmt.Sprintf("%s://%s", originScheme, u.Host))
	if err != nil {
		r.emitEvent("onWsError", wsID, err.Error())
		r.emitEvent("onWsClose", wsID, 1006, err.Error())
		return
	}
	var protos []string
	if protosJSON != "" {
		_ = json.Unmarshal([]byte(protosJSON), &protos)
		wsCfg.Protocol = protos
	}

	ctx, cancel := context.WithCancel(context.Background())
	dialCtx, dialCancel := context.WithTimeout(ctx, 15*time.Second)
	conn, err := wsCfg.DialContext(dialCtx)
	dialCancel()
	if err != nil {
		cancel()
		r.emitEvent("onWsError", wsID, err.Error())
		r.emitEvent("onWsClose", wsID, 1006, err.Error())
		return
	}
	conn.MaxPayloadBytes = maxWSBytes

	sess := &wsSession{
		conn:   conn,
		sendCh: make(chan wsOutbound, 64),
		cancel: cancel,
	}
	r.wsMu.Lock()
	r.wsActive[wsID] = sess
	r.wsMu.Unlock()

	negotiated := ""
	if len(conn.Config().Protocol) > 0 {
		negotiated = conn.Config().Protocol[0]
	}
	r.emitEvent("onWsOpen", wsID, negotiated)

	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-r.stopCh:
				_ = conn.Close()
				return
			case out := <-sess.sendCh:
				if err := rawWSCodec.Send(conn, out); err != nil {
					_ = conn.Close()
					return
				}
			}
		}
	}()

	for {
		var msg wsOutbound
		if err := rawWSCodec.Receive(conn, &msg); err != nil {
			r.wsMu.Lock()
			delete(r.wsActive, wsID)
			r.wsMu.Unlock()
			cancel()
			_ = conn.Close()
			if errors.Is(err, io.EOF) {
				r.emitEvent("onWsClose", wsID, 1000, "")
			} else {
				r.emitEvent("onWsClose", wsID, 1006, err.Error())
			}
			return
		}
		if msg.isBinary {
			r.emitEvent("onWsMessage", wsID, base64.StdEncoding.EncodeToString(msg.data), true)
		} else {
			r.emitEvent("onWsMessage", wsID, string(msg.data), false)
		}
	}
}

func (r *Runtime) sendWs(wsID int32, payload string, isBinary bool) {
	r.wsMu.Lock()
	sess := r.wsActive[wsID]
	r.wsMu.Unlock()
	if sess == nil {
		return
	}
	var data []byte
	if isBinary {
		var err error
		data, err = base64.StdEncoding.DecodeString(payload)
		if err != nil {
			return
		}
	} else {
		data = []byte(payload)
	}
	select {
	case sess.sendCh <- wsOutbound{data: data, isBinary: isBinary}:
	default:
	}
}

func (r *Runtime) closeWs(wsID int32) {
	r.wsMu.Lock()
	sess := r.wsActive[wsID]
	delete(r.wsActive, wsID)
	r.wsMu.Unlock()
	if sess != nil {
		sess.cancel()
		_ = sess.conn.Close()
	}
}

// --- Native image decoder (replaces browser Canvas decodeImageFrameInWebView) ---

func (r *Runtime) runDecodeImage(reqID int32, raw []byte, _ string, maxEdge int) {
	t0 := time.Now()
	if len(raw) == 0 {
		r.resolveDecodeImage(reqID, false, 0, 0, 0, 0, nil)
		return
	}
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		// Backward-compatible fallback if a caller passed base64 text.
		if decoded, derr := base64.StdEncoding.DecodeString(string(raw)); derr == nil && len(decoded) > 0 {
			src, _, err = image.Decode(bytes.NewReader(decoded))
		}
	}
	if err != nil {
		r.resolveDecodeImage(reqID, false, 0, 0, 0, 0, nil)
		return
	}
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		r.resolveDecodeImage(reqID, false, 0, 0, 0, 0, nil)
		return
	}
	dw, dh := sw, sh
	if maxEdge > 0 && (sw > maxEdge || sh > maxEdge) {
		if sw >= sh {
			dw = maxEdge
			dh = max(1, (sh*maxEdge+sw/2)/sw)
		} else {
			dh = maxEdge
			dw = max(1, (sw*maxEdge+sh/2)/sh)
		}
	}
	dst := image.NewNRGBA(image.Rect(0, 0, dw, dh))
	if dw == sw && dh == sh {
		xdraw.Copy(dst, image.Point{}, src, sb, xdraw.Src, nil)
	} else {
		xdraw.BiLinear.Scale(dst, dst.Bounds(), src, sb, xdraw.Src, nil)
	}
	if dur := time.Since(t0).Milliseconds(); dur >= 30 {
		r.logMsg("INFO", fmt.Sprintf("[native] decodeImage %dx%d -> %dx%d (raw=%dB) in %dms", sw, sh, dw, dh, len(raw), dur))
	}
	r.resolveDecodeImage(reqID, true, dw, dh, sw, sh, dst.Pix)
}

// --- Native multi-core Go pre-placement CV pipeline (replaces slow QuickJS registration) ---

func unpackBinary4(packed []byte) (a, b, c, d []byte, ok bool) {
	pos := 0
	readPart := func() ([]byte, bool) {
		if pos+4 > len(packed) {
			return nil, false
		}
		n := int(binary.LittleEndian.Uint32(packed[pos : pos+4]))
		pos += 4
		if n < 0 || pos+n > len(packed) {
			return nil, false
		}
		s := packed[pos : pos+n]
		pos += n
		return s, true
	}
	var ok1, ok2, ok3, ok4 bool
	a, ok1 = readPart()
	b, ok2 = readPart()
	c, ok3 = readPart()
	d, ok4 = readPart()
	return a, b, c, d, ok1 && ok2 && ok3 && ok4
}

func (r *Runtime) runPrePlacement(reqID int32, packed []byte) {
	metaRaw, imgBytes, refData, refMask, ok := unpackBinary4(packed)
	if !ok {
		r.resolvePrePlace(reqID, false, nil, nil, nil)
		return
	}
	var meta registration.PrePlacementMeta
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		r.logMsg("ERROR", fmt.Sprintf("[native] runPrePlacement unmarshal meta failed: %v", err))
		r.resolvePrePlace(reqID, false, nil, nil, nil)
		return
	}
	plan, overrideBytes, autoMaskBytes := registration.RunPrePlacementPipeline(meta, imgBytes, refData, refMask)
	r.logMsg("INFO", fmt.Sprintf(
		"[native] prePlacement outpaint=%v mode=%s preBaked=%v autoMask=%dB total=%dms (decode=%d render=%d global=%d cm=%d local=%d rb=%d flow=%d mask=%d photo=%d spatial=%d bake=%d) override=%dB",
		meta.OutpaintMode, plan.Mode, plan.PreBakedSmartObject, len(autoMaskBytes), plan.Timing.PrecomputeTotalMs,
		plan.Timing.DecodeMs, plan.Timing.RenderMs, plan.Timing.GlobalMs, plan.Timing.ChangeMaskMs,
		plan.Timing.LocalDeformMs, plan.Timing.RollbackMs, plan.Timing.OpticalFlowMs, plan.Timing.AutoMaskMs,
		plan.Timing.PhotometricMs, plan.Timing.SpatialMs, plan.Timing.BakeMs, len(overrideBytes),
	))
	planJSON, err := json.Marshal(plan)
	if err != nil {
		r.resolvePrePlace(reqID, false, nil, nil, nil)
		return
	}
	r.resolvePrePlace(reqID, true, planJSON, overrideBytes, autoMaskBytes)
	// Return transient multi-MB alignment buffers promptly to OS after heavy CV pipeline.
	r.RunGC()
}

func unpackBinary3(packed []byte) (a, b, c []byte, ok bool) {
	pos := 0
	readPart := func() ([]byte, bool) {
		if pos+4 > len(packed) {
			return nil, false
		}
		n := int(binary.LittleEndian.Uint32(packed[pos : pos+4]))
		pos += 4
		if n < 0 || pos+n > len(packed) {
			return nil, false
		}
		s := packed[pos : pos+n]
		pos += n
		return s, true
	}
	var ok1, ok2, ok3 bool
	a, ok1 = readPart()
	b, ok2 = readPart()
	c, ok3 = readPart()
	return a, b, c, ok1 && ok2 && ok3
}

func (r *Runtime) runPsPlaceCompound(reqID int32, packed []byte) {
	metaRaw, imgBytes, maskBytes, ok := unpackBinary3(packed)
	if !ok {
		r.resolveBinary(reqID, false, "invalid placeCompound payload", nil)
		return
	}
	var req companion.PlaceCompoundRequest
	if err := json.Unmarshal(metaRaw, &req); err != nil {
		r.resolveBinary(reqID, false, "invalid placeCompound meta: "+err.Error(), nil)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	go func() {
		select {
		case <-r.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()
	res, err := r.cfg.HostService.PsPlaceCompoundRaw(ctx, req, imgBytes, maskBytes)
	if err != nil {
		r.resolveBinary(reqID, false, err.Error(), nil)
		return
	}
	resJSON, merr := json.Marshal(res)
	if merr != nil {
		r.resolveBinary(reqID, false, merr.Error(), nil)
		return
	}
	r.resolveBinary(reqID, true, string(resJSON), nil)
	r.RunGC()
}

func (r *Runtime) runPsPutMask(reqID int32, isLayerMask bool, reqRaw, maskBytes []byte) {
	var req companion.PutMaskRequest
	if err := json.Unmarshal(reqRaw, &req); err != nil {
		r.resolveBinary(reqID, false, "invalid putMask meta: "+err.Error(), nil)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	go func() {
		select {
		case <-r.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()
	var (
		res any
		err error
	)
	if isLayerMask {
		res, err = r.cfg.HostService.PsPutLayerMaskRaw(ctx, req, maskBytes)
	} else {
		res, err = r.cfg.HostService.PsPutSelectionRaw(ctx, req, maskBytes)
	}
	if err != nil {
		r.resolveBinary(reqID, false, err.Error(), nil)
		return
	}
	resJSON, merr := json.Marshal(res)
	if merr != nil {
		r.resolveBinary(reqID, false, merr.Error(), nil)
		return
	}
	r.resolveBinary(reqID, true, string(resJSON), nil)
}

func (r *Runtime) runFsReadBinary(reqID int32, path string) {
	raw, err := r.cfg.HostService.FsReadBinaryBytes(path)
	if err != nil {
		r.resolveBinary(reqID, false, err.Error(), nil)
		return
	}
	r.resolveBinary(reqID, true, "", raw)
}

func (r *Runtime) runFsWriteBinary(reqID int32, path string, raw []byte, appendMode bool) {
	if err := r.cfg.HostService.FsWriteBinaryBytes(path, raw, appendMode); err != nil {
		r.resolveBinary(reqID, false, err.Error(), nil)
		return
	}
	r.resolveBinary(reqID, true, "", nil)
}

func (r *Runtime) runPsCapturePixels(reqID int32, reqRaw []byte) {
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	go func() {
		select {
		case <-r.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()
	var req psbridge.CaptureRegionRequest
	if err := json.Unmarshal(reqRaw, &req); err != nil {
		r.resolveBinary(reqID, false, "invalid capture request: "+err.Error(), nil)
		return
	}
	meta, pix, err := r.cfg.HostService.PsCapturePixelsRaw(ctx, req)
	if err != nil {
		r.resolveBinary(reqID, false, err.Error(), nil)
		return
	}
	metaJSON, merr := json.Marshal(meta)
	if merr != nil {
		r.resolveBinary(reqID, false, merr.Error(), nil)
		return
	}
	r.resolveBinary(reqID, true, string(metaJSON), pix)
}

// --- Public API for MyGo Native UI ---

func (r *Runtime) sendUIMessage(msg any) {
	raw, err := json.Marshal(msg)
	if err != nil {
		return
	}
	r.emitEvent("onUIMessage", string(raw))
}

// Call invokes any typed host RPC from src/webview-bridge/host/rpc/* and decodes the result into out.
func (r *Runtime) Call(ctx context.Context, method string, args any, out any) error {
	id := fmt.Sprintf("go_%d", r.rpcSeq.Add(1))
	ch := make(chan rpcReply, 1)
	r.rpcMu.Lock()
	r.rpcMap[id] = ch
	r.rpcMu.Unlock()

	r.sendUIMessage(map[string]any{
		"kind":    "rpc-req",
		"panelId": "ai-gen-panel",
		"id":      id,
		"method":  method,
		"args":    args,
	})

	select {
	case rep := <-ch:
		if !rep.ok {
			return errors.New(rep.errMsg)
		}
		if out != nil && len(rep.result) > 0 && string(rep.result) != "null" {
			if err := json.Unmarshal(rep.result, out); err != nil {
				return fmt.Errorf("rpc %s unmarshal result: %w", method, err)
			}
		}
		return nil
	case <-ctx.Done():
		r.rpcMu.Lock()
		delete(r.rpcMap, id)
		r.rpcMu.Unlock()
		return ctx.Err()
	case <-r.stopCh:
		return errors.New("jsruntime closed")
	}
}

// ReadBlob reads raw binary bytes directly out of QuickJS's in-memory Blob store (`blob:henji/<id>`)
// with zero base64 encoding overhead.
func (r *Runtime) ReadBlob(ctx context.Context, blobURL string) ([]byte, string, error) {
	type res struct {
		data []byte
		mime string
		err  error
	}
	ch := make(chan res, 1)
	ok := r.postActor(func(eng *nativeEngine) {
		data, mime, err := eng.readBlob(blobURL)
		ch <- res{data: data, mime: mime, err: err}
	})
	if !ok {
		return nil, "", errors.New("jsruntime closed")
	}
	select {
	case v := <-ch:
		return v.data, v.mime, v.err
	case <-ctx.Done():
		return nil, "", ctx.Err()
	case <-r.stopCh:
		return nil, "", errors.New("jsruntime closed")
	}
}

// EmitPsStatus delivers a Photoshop bridge status update into the headless TS host.
func (r *Runtime) EmitPsStatus(status companion.BridgeStatus) {
	raw, err := json.Marshal(status)
	if err != nil {
		return
	}
	r.emitEvent("onPsStatus", string(raw))
}

// EmitPsEvent delivers a real-time Photoshop event into the headless TS host.
func (r *Runtime) EmitPsEvent(ev companion.PsEventPayload) {
	raw, err := json.Marshal(ev)
	if err != nil {
		return
	}
	r.emitEvent("onPsEvent", string(raw))
}

// FlushPersistence flushes pending task history & prefs before companion shutdown.
func (r *Runtime) FlushPersistence(ctx context.Context) error {
	reqID := r.flushSeq.Add(1)
	ch := make(chan bool, 1)
	r.flushMu.Lock()
	r.flushMap[reqID] = ch
	r.flushMu.Unlock()
	r.emitEvent("flushPersistence", reqID)
	select {
	case <-ch:
		return nil
	case <-ctx.Done():
		r.flushMu.Lock()
		delete(r.flushMap, reqID)
		r.flushMu.Unlock()
		return ctx.Err()
	case <-r.stopCh:
		return nil
	}
}

// NativeLib returns the loaded QuickJS-NG shared library handle so callers can reuse it
// for isolated extension runtimes without loading the native library twice.
func (r *Runtime) NativeLib() *NativeLib {
	if r == nil {
		return nil
	}
	return r.nativeLib
}

// RunGC triggers QuickJS garbage collection on the actor goroutine.
func (r *Runtime) RunGC() {
	r.postActor(func(eng *nativeEngine) {
		eng.gc()
	})
}

// EvalForTest evaluates a snippet of JS inside the actor goroutine (for unit tests).
func (r *Runtime) EvalForTest(ctx context.Context, code string) error {
	ch := make(chan error, 1)
	ok := r.postActor(func(eng *nativeEngine) {
		ch <- eng.eval("<test>", []byte(code))
	})
	if !ok {
		return errors.New("jsruntime closed")
	}
	select {
	case err := <-ch:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close shuts down timers, fetches, WebSockets, and frees the QuickJS-NG engine cleanly.
func (r *Runtime) Close() error {
	r.closeMu.Lock()
	if r.closed {
		r.closeMu.Unlock()
		return nil
	}
	r.closed = true
	close(r.stopCh)
	r.closeMu.Unlock()

	r.timerMu.Lock()
	for id, c := range r.timers {
		c()
		delete(r.timers, id)
	}
	r.timerMu.Unlock()

	r.fetchMu.Lock()
	for id, c := range r.fetches {
		c()
		delete(r.fetches, id)
	}
	r.fetchMu.Unlock()

	r.wsMu.Lock()
	for id, sess := range r.wsActive {
		sess.cancel()
		_ = sess.conn.Close()
		delete(r.wsActive, id)
	}
	r.wsMu.Unlock()

	<-r.doneCh
	return nil
}
