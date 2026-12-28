//go:build windows

package jsruntime

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"
)

const (
	opLog             = 1
	opNowMs           = 2
	opSetTimer        = 3
	opClearTimer      = 4
	opRandomB64       = 5
	opDesktopCall     = 6
	opPostToUI        = 7
	opFetchStart      = 8
	opFetchAbort      = 9
	opWsConnect       = 10
	opWsSend          = 11
	opWsClose         = 12
	opDecodeImage     = 13
	opNotifyBoot      = 14
	opNotifyFlushDone  = 15
	opEncodePng          = 16
	opInspectImage       = 17
	opPrePlacePipeline   = 18
	opEncodeJpeg         = 19
	opDecodePng          = 20
	opBoxDownscale       = 21
	opConvertSrgbPng     = 22
	opSha256Hex          = 23
	opOutpaintMirrorBlur = 24
	opUpscaleMask        = 25
	opFsReadBinary       = 26
	opFsWriteBinary      = 27
	opPsCapturePixels    = 28
	opRestoreCanvas      = 29
	opPsPlaceCompound    = 30
	opPsPutMask          = 31
)

type hostCallbackFunc func(op, a1, a2 int32, s1, s2 string) (out []byte)

type dllLib struct {
	path        string
	sha256Hex   string
	dll         *syscall.LazyDLL
	pAlloc      *syscall.LazyProc
	pFreeBuf    *syscall.LazyProc
	pNew        *syscall.LazyProc
	pFree       *syscall.LazyProc
	pGC         *syscall.LazyProc
	pSetGlobal  *syscall.LazyProc
	pDrain      *syscall.LazyProc
	pEval       *syscall.LazyProc
	pCompile    *syscall.LazyProc
	pEvalBC            *syscall.LazyProc
	pEmitEvent         *syscall.LazyProc
	pEmitFetchChunk   *syscall.LazyProc
	pResolveDecodeImg *syscall.LazyProc
	pResolvePrePlace  *syscall.LazyProc
	pResolveBinary    *syscall.LazyProc
	pReadBlob         *syscall.LazyProc
}

var (
	dllMu     sync.Mutex
	dllByPath = map[string]*dllLib{}

	cbMu       sync.RWMutex
	cbRegistry = map[uintptr]hostCallbackFunc{}
	cbNextID   atomic.Uintptr

	sharedNativeCBOnce sync.Once
	sharedNativeCBAddr uintptr
)

func getSharedNativeCallback() uintptr {
	sharedNativeCBOnce.Do(func() {
		sharedNativeCBAddr = syscall.NewCallback(nativeHostCallback)
	})
	return sharedNativeCBAddr
}

func registerCallback(fn hostCallbackFunc) uintptr {
	id := cbNextID.Add(1)
	cbMu.Lock()
	cbRegistry[id] = fn
	cbMu.Unlock()
	return id
}

func unregisterCallback(id uintptr) {
	cbMu.Lock()
	delete(cbRegistry, id)
	cbMu.Unlock()
}

func nativeHostCallback(
	userData uintptr,
	op, a1, a2 uintptr,
	s1Ptr, s1Len, s2Ptr, s2Len uintptr,
	outPtrPtr, outLenPtr uintptr,
) uintptr {
	cbMu.RLock()
	fn := cbRegistry[userData]
	cbMu.RUnlock()
	if fn == nil {
		return 0
	}
	var s1, s2 string
	if s1Ptr != 0 && s1Len > 0 {
		s1 = string(unsafe.Slice((*byte)(unsafe.Pointer(s1Ptr)), int(s1Len)))
	}
	if s2Ptr != 0 && s2Len > 0 {
		s2 = string(unsafe.Slice((*byte)(unsafe.Pointer(s2Ptr)), int(s2Len)))
	}
	out := fn(int32(op), int32(a1), int32(a2), s1, s2)
	if len(out) > 0 && outPtrPtr != 0 && outLenPtr != 0 {
		// Delegate allocation to the DLL that owns this engine via activeAllocLib?
		// Better: pack a tiny wrapper struct? No — we store *dllLib alongside fn!
		// Wait: nativeHostCallback is called by the DLL that owns userData; let's look up its alloc proc.
		if alloc := lookupAllocProc(userData); alloc != nil {
			bufPtr, _, _ := alloc.Call(uintptr(len(out)))
			if bufPtr != 0 {
				copy(unsafe.Slice((*byte)(unsafe.Pointer(bufPtr)), len(out)), out)
				*(*uintptr)(unsafe.Pointer(outPtrPtr)) = bufPtr
				*(*uintptr)(unsafe.Pointer(outLenPtr)) = uintptr(len(out))
			}
		}
	}
	return 0
}

var (
	allocMu       sync.RWMutex
	allocRegistry = map[uintptr]*syscall.LazyProc{}
)

func registerAllocProc(id uintptr, p *syscall.LazyProc) {
	allocMu.Lock()
	allocRegistry[id] = p
	allocMu.Unlock()
}

func unregisterAllocProc(id uintptr) {
	allocMu.Lock()
	delete(allocRegistry, id)
	allocMu.Unlock()
}

func lookupAllocProc(id uintptr) *syscall.LazyProc {
	allocMu.RLock()
	p := allocRegistry[id]
	allocMu.RUnlock()
	return p
}

// resolveDLL finds or extracts henji_qjs.dll and loads it via syscall.NewLazyDLL (CGO_ENABLED=0).
func resolveDLL(dllPath string, dllGzip []byte, cacheDir string) (*dllLib, error) {
	resolved, shaHex, err := locateOrExtractDLL(dllPath, dllGzip, cacheDir)
	if err != nil {
		return nil, err
	}

	dllMu.Lock()
	defer dllMu.Unlock()
	if existing, ok := dllByPath[resolved]; ok {
		return existing, nil
	}

	d := syscall.NewLazyDLL(resolved)
	if err := d.Load(); err != nil {
		return nil, fmt.Errorf("load %s: %w", resolved, err)
	}
	lib := &dllLib{
		path:       resolved,
		sha256Hex:  shaHex,
		dll:        d,
		pAlloc:     d.NewProc("hqjs_alloc"),
		pFreeBuf:   d.NewProc("hqjs_free_buf"),
		pNew:       d.NewProc("hqjs_new"),
		pFree:      d.NewProc("hqjs_free"),
		pGC:        d.NewProc("hqjs_gc"),
		pSetGlobal: d.NewProc("hqjs_set_global_str"),
		pDrain:     d.NewProc("hqjs_drain_jobs"),
		pEval:      d.NewProc("hqjs_eval"),
		pCompile:   d.NewProc("hqjs_compile"),
		pEvalBC:           d.NewProc("hqjs_eval_bytecode"),
		pEmitEvent:        d.NewProc("hqjs_emit_event"),
		pEmitFetchChunk:   d.NewProc("hqjs_emit_fetch_chunk"),
		pResolveDecodeImg: d.NewProc("hqjs_resolve_decode_image"),
		pResolvePrePlace:  d.NewProc("hqjs_resolve_preplace"),
		pResolveBinary:    d.NewProc("hqjs_resolve_binary"),
		pReadBlob:         d.NewProc("hqjs_read_blob"),
	}
	for _, p := range []*syscall.LazyProc{
		lib.pAlloc, lib.pFreeBuf, lib.pNew, lib.pFree, lib.pGC,
		lib.pSetGlobal, lib.pDrain, lib.pEval, lib.pCompile,
		lib.pEvalBC, lib.pEmitEvent, lib.pEmitFetchChunk,
		lib.pResolveDecodeImg, lib.pResolvePrePlace, lib.pResolveBinary, lib.pReadBlob,
	} {
		if err := p.Find(); err != nil {
			return nil, fmt.Errorf("missing export %s in %s: %w", p.Name, resolved, err)
		}
	}
	dllByPath[resolved] = lib
	return lib, nil
}

func locateOrExtractDLL(explicitPath string, dllGzip []byte, cacheDir string) (string, string, error) {
	if explicitPath != "" {
		if raw, err := os.ReadFile(explicitPath); err == nil {
			sum := sha256.Sum256(raw)
			return explicitPath, hex.EncodeToString(sum[:]), nil
		}
	}

	// Dev override: henji_qjs.dll placed beside the running executable takes precedence if present.
	if exe, err := os.Executable(); err == nil {
		beside := filepath.Join(filepath.Dir(exe), "henji_qjs.dll")
		if raw, err := os.ReadFile(beside); err == nil {
			sum := sha256.Sum256(raw)
			return beside, hex.EncodeToString(sum[:]), nil
		}
	}

	// Production path: extract embedded gzipped DLL once into versioned local runtime cache.
	if len(dllGzip) > 0 {
		gzSum := sha256.Sum256(dllGzip)
		gzTag := hex.EncodeToString(gzSum[:6])
		rtDir := cacheDir
		if rtDir == "" {
			if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" {
				rtDir = filepath.Join(localApp, "HenjiAI", "companion", "runtime")
			} else if cfg, err := os.UserConfigDir(); err == nil {
				rtDir = filepath.Join(cfg, "HenjiAI", "companion", "runtime")
			} else {
				rtDir = os.TempDir()
			}
		}
		if err := os.MkdirAll(rtDir, 0o700); err != nil {
			return "", "", fmt.Errorf("create runtime cache dir: %w", err)
		}
		target := filepath.Join(rtDir, fmt.Sprintf("henji_qjs-%s.dll", gzTag))
		if raw, err := os.ReadFile(target); err == nil && len(raw) > 0 {
			pruneStaleRuntimeFiles(rtDir, "henji_qjs-", ".dll", filepath.Base(target))
			sum := sha256.Sum256(raw)
			return target, hex.EncodeToString(sum[:]), nil
		}
		gr, err := gzip.NewReader(bytes.NewReader(dllGzip))
		if err != nil {
			return "", "", fmt.Errorf("decompress embedded henji_qjs.dll: %w", err)
		}
		raw, err := io.ReadAll(gr)
		_ = gr.Close()
		if err != nil {
			return "", "", fmt.Errorf("read embedded henji_qjs.dll: %w", err)
		}
		tmp, err := os.CreateTemp(rtDir, "henji_qjs-*.tmp")
		if err != nil {
			return "", "", err
		}
		tmpPath := tmp.Name()
		if _, err := tmp.Write(raw); err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
			return "", "", err
		}
		if err := tmp.Close(); err != nil {
			_ = os.Remove(tmpPath)
			return "", "", err
		}
		if err := os.Rename(tmpPath, target); err != nil {
			// Another instance may have extracted the exact same file concurrently.
			_ = os.Remove(tmpPath)
			if _, statErr := os.Stat(target); statErr != nil {
				return "", "", err
			}
		}
		pruneStaleRuntimeFiles(rtDir, "henji_qjs-", ".dll", filepath.Base(target))
		sum := sha256.Sum256(raw)
		return target, hex.EncodeToString(sum[:]), nil
	}

	// Dev repo fallback relative to working directory.
	for _, rel := range []string{
		filepath.Join("build", "qjs", "henji_qjs.dll"),
		filepath.Join("installer", "build", "qjs", "henji_qjs.dll"),
		filepath.Join("..", "..", "build", "qjs", "henji_qjs.dll"),
	} {
		if abs, err := filepath.Abs(rel); err == nil {
			if raw, err := os.ReadFile(abs); err == nil {
				sum := sha256.Sum256(raw)
				return abs, hex.EncodeToString(sum[:]), nil
			}
		}
	}
	return "", "", errors.New("henji_qjs.dll not found (run `node scripts/build-qjs.mjs`)")
}

type nativeEngine struct {
	lib    *dllLib
	handle uintptr
	cbID   uintptr
}

func newNativeEngine(lib *dllLib, memLimit, maxStack uintptr, fn hostCallbackFunc) (*nativeEngine, error) {
	cbID := registerCallback(fn)
	registerAllocProc(cbID, lib.pAlloc)
	h, _, _ := lib.pNew.Call(memLimit, maxStack, getSharedNativeCallback(), cbID)
	if h == 0 {
		unregisterAllocProc(cbID)
		unregisterCallback(cbID)
		return nil, errors.New("hqjs_new failed")
	}
	return &nativeEngine{lib: lib, handle: h, cbID: cbID}, nil
}

func (e *nativeEngine) close() {
	if e.handle != 0 {
		e.lib.pFree.Call(e.handle)
		e.handle = 0
	}
	if e.cbID != 0 {
		unregisterAllocProc(e.cbID)
		unregisterCallback(e.cbID)
		e.cbID = 0
	}
}

func (e *nativeEngine) gc() {
	if e.handle != 0 {
		e.lib.pGC.Call(e.handle)
	}
}

func cstr(s string) []byte {
	b := make([]byte, len(s)+1)
	copy(b, s)
	return b
}

func errFromBuf(buf []byte) error {
	n := bytes.IndexByte(buf, 0)
	if n < 0 {
		n = len(buf)
	}
	msg := string(buf[:n])
	if msg == "" {
		return errors.New("quickjs execution error")
	}
	return errors.New(msg)
}

func (e *nativeEngine) setGlobalStr(name, val string) {
	cn := cstr(name)
	var vp uintptr
	if len(val) > 0 {
		vb := []byte(val)
		vp = uintptr(unsafe.Pointer(&vb[0]))
		e.lib.pSetGlobal.Call(e.handle, uintptr(unsafe.Pointer(&cn[0])), vp, uintptr(len(vb)))
		return
	}
	var zero byte
	e.lib.pSetGlobal.Call(e.handle, uintptr(unsafe.Pointer(&cn[0])), uintptr(unsafe.Pointer(&zero)), 0)
}

func nulTerm(b []byte) []byte {
	out := make([]byte, len(b)+1)
	copy(out, b)
	return out
}

func (e *nativeEngine) eval(filename string, code []byte) error {
	cf := cstr(filename)
	cc := nulTerm(code)
	errBuf := make([]byte, 4096)
	r, _, _ := e.lib.pEval.Call(
		e.handle,
		uintptr(unsafe.Pointer(&cf[0])),
		uintptr(unsafe.Pointer(&cc[0])),
		uintptr(len(code)),
		uintptr(unsafe.Pointer(&errBuf[0])),
		uintptr(len(errBuf)),
	)
	if int32(r) != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) compile(filename string, code []byte) ([]byte, error) {
	cf := cstr(filename)
	cc := nulTerm(code)
	errBuf := make([]byte, 4096)
	var outPtr uintptr
	var outLen uintptr
	r, _, _ := e.lib.pCompile.Call(
		e.handle,
		uintptr(unsafe.Pointer(&cf[0])),
		uintptr(unsafe.Pointer(&cc[0])),
		uintptr(len(code)),
		uintptr(unsafe.Pointer(&outPtr)),
		uintptr(unsafe.Pointer(&outLen)),
		uintptr(unsafe.Pointer(&errBuf[0])),
		uintptr(len(errBuf)),
	)
	if int32(r) != 0 {
		return nil, errFromBuf(errBuf)
	}
	if outPtr == 0 {
		return nil, nil
	}
	defer e.lib.pFreeBuf.Call(outPtr)
	bc := make([]byte, int(outLen))
	if outLen > 0 {
		copy(bc, unsafe.Slice((*byte)(unsafe.Pointer(outPtr)), int(outLen)))
	}
	return bc, nil
}

func (e *nativeEngine) evalBytecode(bc []byte) error {
	if len(bc) == 0 {
		return errors.New("empty bytecode")
	}
	errBuf := make([]byte, 4096)
	r, _, _ := e.lib.pEvalBC.Call(
		e.handle,
		uintptr(unsafe.Pointer(&bc[0])),
		uintptr(len(bc)),
		uintptr(unsafe.Pointer(&errBuf[0])),
		uintptr(len(errBuf)),
	)
	if int32(r) != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) emitEvent(method string, argsJSON []byte) error {
	cm := cstr(method)
	ca := nulTerm(argsJSON)
	errBuf := make([]byte, 4096)
	r, _, _ := e.lib.pEmitEvent.Call(
		e.handle,
		uintptr(unsafe.Pointer(&cm[0])),
		uintptr(unsafe.Pointer(&ca[0])),
		uintptr(len(argsJSON)),
		uintptr(unsafe.Pointer(&errBuf[0])),
		uintptr(len(errBuf)),
	)
	if int32(r) != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) emitFetchChunk(reqID int32, chunk []byte) error {
	if len(chunk) == 0 {
		return nil
	}
	errBuf := make([]byte, 4096)
	r, _, _ := e.lib.pEmitFetchChunk.Call(
		e.handle,
		uintptr(uint32(reqID)),
		uintptr(unsafe.Pointer(&chunk[0])),
		uintptr(len(chunk)),
		uintptr(unsafe.Pointer(&errBuf[0])),
		uintptr(len(errBuf)),
	)
	if int32(r) != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) resolveDecodeImage(reqID int32, ok bool, w, h, sw, sh int, rgba []byte) error {
	okFlag := uintptr(0)
	if ok {
		okFlag = 1
	}
	var ptr uintptr
	if len(rgba) > 0 {
		ptr = uintptr(unsafe.Pointer(&rgba[0]))
	}
	errBuf := make([]byte, 4096)
	r, _, _ := e.lib.pResolveDecodeImg.Call(
		e.handle,
		uintptr(uint32(reqID)),
		okFlag,
		uintptr(uint32(w)),
		uintptr(uint32(h)),
		uintptr(uint32(sw)),
		uintptr(uint32(sh)),
		ptr,
		uintptr(len(rgba)),
		uintptr(unsafe.Pointer(&errBuf[0])),
		uintptr(len(errBuf)),
	)
	if int32(r) != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) resolvePrePlace(reqID int32, ok bool, planJSON, overrideBytes, maskBytes []byte) error {
	okFlag := uintptr(0)
	if ok {
		okFlag = 1
	}
	var pPtr, oPtr, mPtr uintptr
	if len(planJSON) > 0 {
		pPtr = uintptr(unsafe.Pointer(&planJSON[0]))
	}
	if len(overrideBytes) > 0 {
		oPtr = uintptr(unsafe.Pointer(&overrideBytes[0]))
	}
	if len(maskBytes) > 0 {
		mPtr = uintptr(unsafe.Pointer(&maskBytes[0]))
	}
	errBuf := make([]byte, 4096)
	r, _, _ := e.lib.pResolvePrePlace.Call(
		e.handle,
		uintptr(uint32(reqID)),
		okFlag,
		pPtr,
		uintptr(len(planJSON)),
		oPtr,
		uintptr(len(overrideBytes)),
		mPtr,
		uintptr(len(maskBytes)),
		uintptr(unsafe.Pointer(&errBuf[0])),
		uintptr(len(errBuf)),
	)
	if int32(r) != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) resolveBinary(reqID int32, ok bool, metaStr string, rawBytes []byte) error {
	okFlag := uintptr(0)
	if ok {
		okFlag = 1
	}
	var metaPtr, rawPtr uintptr
	var metaBuf []byte
	if len(metaStr) > 0 {
		metaBuf = []byte(metaStr)
		metaPtr = uintptr(unsafe.Pointer(&metaBuf[0]))
	}
	if len(rawBytes) > 0 {
		rawPtr = uintptr(unsafe.Pointer(&rawBytes[0]))
	}
	errBuf := make([]byte, 4096)
	r, _, _ := e.lib.pResolveBinary.Call(
		e.handle,
		uintptr(uint32(reqID)),
		okFlag,
		metaPtr,
		uintptr(len(metaBuf)),
		rawPtr,
		uintptr(len(rawBytes)),
		uintptr(unsafe.Pointer(&errBuf[0])),
		uintptr(len(errBuf)),
	)
	if int32(r) != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

var errBlobNotFound = errors.New("blob not found")

func (e *nativeEngine) readBlob(url string) ([]byte, string, error) {
	if len(url) == 0 {
		return nil, "", errBlobNotFound
	}
	ub := []byte(url)
	var outPtr uintptr
	var outLen uintptr
	mimeBuf := make([]byte, 128)
	r, _, _ := e.lib.pReadBlob.Call(
		e.handle,
		uintptr(unsafe.Pointer(&ub[0])),
		uintptr(len(ub)),
		uintptr(unsafe.Pointer(&outPtr)),
		uintptr(unsafe.Pointer(&outLen)),
		uintptr(unsafe.Pointer(&mimeBuf[0])),
		uintptr(len(mimeBuf)),
	)
	code := int32(r)
	if code == 1 {
		return nil, "", errBlobNotFound
	}
	if code != 0 {
		return nil, "", errors.New("failed to read blob from JS runtime")
	}
	var data []byte
	if outPtr != 0 {
		defer e.lib.pFreeBuf.Call(outPtr)
		data = make([]byte, int(outLen))
		if outLen > 0 {
			copy(data, unsafe.Slice((*byte)(unsafe.Pointer(outPtr)), int(outLen)))
		}
	}
	mn := bytes.IndexByte(mimeBuf, 0)
	if mn < 0 {
		mn = len(mimeBuf)
	}
	return data, string(mimeBuf[:mn]), nil
}
