//go:build darwin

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
	"unsafe"

	"github.com/ebitengine/purego"
)

const (
	opLog                = 1
	opNowMs              = 2
	opSetTimer           = 3
	opClearTimer         = 4
	opRandomB64          = 5
	opDesktopCall        = 6
	opPostToUI           = 7
	opFetchStart         = 8
	opFetchAbort         = 9
	opWsConnect          = 10
	opWsSend             = 11
	opWsClose            = 12
	opDecodeImage        = 13
	opNotifyBoot         = 14
	opNotifyFlushDone    = 15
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

// dllLib binds C exports using typed Go pointer parameters (*byte, *uintptr) so Go's
// escape analysis heap-allocates out-parameters safely across goroutine stack growth.
type dllLib struct {
	path              string
	sha256Hex         string
	handle            uintptr
	pAlloc            func(n uintptr) uintptr
	pFreeBuf          func(p uintptr)
	pNew              func(memLimit, maxStack, cb, userData uintptr) uintptr
	pFree             func(eng uintptr)
	pGC               func(eng uintptr)
	pSetGlobal        func(eng uintptr, name, val *byte, valLen uintptr)
	pDrain            func(eng uintptr, errBuf *byte, errCap uintptr) int32
	pEval             func(eng uintptr, filename, code *byte, codeLen uintptr, errBuf *byte, errCap uintptr) int32
	pCompile          func(eng uintptr, filename, code *byte, codeLen uintptr, outBc, outLen *uintptr, errBuf *byte, errCap uintptr) int32
	pEvalBC           func(eng uintptr, bc *byte, bcLen uintptr, errBuf *byte, errCap uintptr) int32
	pEmitEvent        func(eng uintptr, method, args *byte, argsLen uintptr, errBuf *byte, errCap uintptr) int32
	pEmitFetchChunk   func(eng uintptr, reqID int32, chunk *byte, chunkLen uintptr, errBuf *byte, errCap uintptr) int32
	pResolveDecodeImg func(eng uintptr, reqID, ok, w, h, sw, sh int32, rgba *byte, rgbaLen uintptr, errBuf *byte, errCap uintptr) int32
	pResolvePrePlace  func(eng uintptr, reqID, ok int32, plan *byte, planLen uintptr, over *byte, overLen uintptr, mask *byte, maskLen uintptr, errBuf *byte, errCap uintptr) int32
	pResolveBinary    func(eng uintptr, reqID, ok int32, meta *byte, metaLen uintptr, raw *byte, rawLen uintptr, errBuf *byte, errCap uintptr) int32
	pReadBlob         func(eng uintptr, url *byte, urlLen uintptr, outBytes, outLen *uintptr, mimeBuf *byte, mimeCap uintptr) int32
}

var (
	dllMu     sync.Mutex
	dllByPath = map[string]*dllLib{}

	cbMu       sync.RWMutex
	cbRegistry = map[uintptr]hostCallbackFunc{}
	cbNextID   atomic.Uintptr

	allocMu       sync.RWMutex
	allocRegistry = map[uintptr]func(uintptr) uintptr{}

	sharedNativeCBOnce sync.Once
	sharedNativeCBAddr uintptr
)

func getSharedNativeCallback() uintptr {
	sharedNativeCBOnce.Do(func() {
		sharedNativeCBAddr = purego.NewCallback(nativeHostCallback)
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

func registerAllocFn(id uintptr, fn func(uintptr) uintptr) {
	allocMu.Lock()
	allocRegistry[id] = fn
	allocMu.Unlock()
}

func unregisterAllocFn(id uintptr) {
	allocMu.Lock()
	delete(allocRegistry, id)
	allocMu.Unlock()
}

func lookupAllocFn(id uintptr) func(uintptr) uintptr {
	allocMu.RLock()
	fn := allocRegistry[id]
	allocMu.RUnlock()
	return fn
}

func nativeHostCallback(
	userData uintptr,
	op, a1, a2 int32,
	s1Ptr, s1Len, s2Ptr, s2Len uintptr,
	outPtrPtr, outLenPtr uintptr,
) int32 {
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
	out := fn(op, a1, a2, s1, s2)
	if len(out) > 0 && outPtrPtr != 0 && outLenPtr != 0 {
		if alloc := lookupAllocFn(userData); alloc != nil {
			bufPtr := alloc(uintptr(len(out)))
			if bufPtr != 0 {
				copy(unsafe.Slice((*byte)(unsafe.Pointer(bufPtr)), len(out)), out)
				*(*uintptr)(unsafe.Pointer(outPtrPtr)) = bufPtr
				*(*uintptr)(unsafe.Pointer(outLenPtr)) = uintptr(len(out))
			}
		}
	}
	return 0
}

// resolveDLL finds or extracts libhenji_qjs.dylib and loads it via purego (CGO_ENABLED=0).
func resolveDLL(dllPath string, dllGzip []byte, cacheDir string) (*dllLib, error) {
	resolved, shaHex, err := locateOrExtractDylib(dllPath, dllGzip, cacheDir)
	if err != nil {
		return nil, err
	}

	dllMu.Lock()
	defer dllMu.Unlock()
	if existing, ok := dllByPath[resolved]; ok {
		return existing, nil
	}

	h, err := purego.Dlopen(resolved, purego.RTLD_NOW|purego.RTLD_LOCAL)
	if err != nil {
		return nil, fmt.Errorf("dlopen %s: %w", resolved, err)
	}

	requiredExports := []string{
		"hqjs_alloc",
		"hqjs_free_buf",
		"hqjs_new",
		"hqjs_free",
		"hqjs_gc",
		"hqjs_set_global_str",
		"hqjs_drain_jobs",
		"hqjs_eval",
		"hqjs_compile",
		"hqjs_eval_bytecode",
		"hqjs_emit_event",
		"hqjs_emit_fetch_chunk",
		"hqjs_resolve_decode_image",
		"hqjs_resolve_preplace",
		"hqjs_resolve_binary",
		"hqjs_read_blob",
	}
	for _, sym := range requiredExports {
		if _, symErr := purego.Dlsym(h, sym); symErr != nil {
			return nil, fmt.Errorf("missing export %s in %s: %w", sym, resolved, symErr)
		}
	}

	lib := &dllLib{
		path:      resolved,
		sha256Hex: shaHex,
		handle:    h,
	}
	purego.RegisterLibFunc(&lib.pAlloc, h, "hqjs_alloc")
	purego.RegisterLibFunc(&lib.pFreeBuf, h, "hqjs_free_buf")
	purego.RegisterLibFunc(&lib.pNew, h, "hqjs_new")
	purego.RegisterLibFunc(&lib.pFree, h, "hqjs_free")
	purego.RegisterLibFunc(&lib.pGC, h, "hqjs_gc")
	purego.RegisterLibFunc(&lib.pSetGlobal, h, "hqjs_set_global_str")
	purego.RegisterLibFunc(&lib.pDrain, h, "hqjs_drain_jobs")
	purego.RegisterLibFunc(&lib.pEval, h, "hqjs_eval")
	purego.RegisterLibFunc(&lib.pCompile, h, "hqjs_compile")
	purego.RegisterLibFunc(&lib.pEvalBC, h, "hqjs_eval_bytecode")
	purego.RegisterLibFunc(&lib.pEmitEvent, h, "hqjs_emit_event")
	purego.RegisterLibFunc(&lib.pEmitFetchChunk, h, "hqjs_emit_fetch_chunk")
	purego.RegisterLibFunc(&lib.pResolveDecodeImg, h, "hqjs_resolve_decode_image")
	purego.RegisterLibFunc(&lib.pResolvePrePlace, h, "hqjs_resolve_preplace")
	purego.RegisterLibFunc(&lib.pResolveBinary, h, "hqjs_resolve_binary")
	purego.RegisterLibFunc(&lib.pReadBlob, h, "hqjs_read_blob")

	dllByPath[resolved] = lib
	return lib, nil
}

func locateOrExtractDylib(explicitPath string, dllGzip []byte, cacheDir string) (string, string, error) {
	if explicitPath != "" {
		if raw, err := os.ReadFile(explicitPath); err == nil {
			sum := sha256.Sum256(raw)
			return explicitPath, hex.EncodeToString(sum[:]), nil
		}
	}

	// Dev override: libhenji_qjs.dylib placed beside the running executable takes precedence if present.
	if exe, err := os.Executable(); err == nil {
		beside := filepath.Join(filepath.Dir(exe), "libhenji_qjs.dylib")
		if raw, err := os.ReadFile(beside); err == nil {
			sum := sha256.Sum256(raw)
			return beside, hex.EncodeToString(sum[:]), nil
		}
	}

	// Production path: extract embedded gzipped dylib once into versioned local runtime cache
	// using atomic temp-file + rename so macOS vnode code-signature cache is never invalidated in-place.
	if len(dllGzip) > 0 {
		gzSum := sha256.Sum256(dllGzip)
		gzTag := hex.EncodeToString(gzSum[:6])
		rtDir := cacheDir
		if rtDir == "" {
			if usrCache, err := os.UserCacheDir(); err == nil && usrCache != "" {
				rtDir = filepath.Join(usrCache, "HenjiAI", "companion", "runtime")
			} else if cfg, err := os.UserConfigDir(); err == nil && cfg != "" {
				rtDir = filepath.Join(cfg, "HenjiAI", "companion", "runtime")
			} else {
				rtDir = os.TempDir()
			}
		}
		if err := os.MkdirAll(rtDir, 0o700); err != nil {
			return "", "", fmt.Errorf("create runtime cache dir: %w", err)
		}
		target := filepath.Join(rtDir, fmt.Sprintf("libhenji_qjs-%s.dylib", gzTag))
		if raw, err := os.ReadFile(target); err == nil && len(raw) > 0 {
			pruneStaleRuntimeFiles(rtDir, "libhenji_qjs-", ".dylib", filepath.Base(target))
			sum := sha256.Sum256(raw)
			return target, hex.EncodeToString(sum[:]), nil
		}
		gr, err := gzip.NewReader(bytes.NewReader(dllGzip))
		if err != nil {
			return "", "", fmt.Errorf("decompress embedded libhenji_qjs.dylib: %w", err)
		}
		raw, err := io.ReadAll(gr)
		_ = gr.Close()
		if err != nil {
			return "", "", fmt.Errorf("read embedded libhenji_qjs.dylib: %w", err)
		}
		tmp, err := os.CreateTemp(rtDir, "libhenji_qjs-*.tmp")
		if err != nil {
			return "", "", err
		}
		tmpPath := tmp.Name()
		if _, err := tmp.Write(raw); err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
			return "", "", err
		}
		if err := tmp.Chmod(0o755); err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
			return "", "", err
		}
		if err := tmp.Close(); err != nil {
			_ = os.Remove(tmpPath)
			return "", "", err
		}
		if err := os.Rename(tmpPath, target); err != nil {
			_ = os.Remove(tmpPath)
			if _, statErr := os.Stat(target); statErr != nil {
				return "", "", err
			}
		}
		pruneStaleRuntimeFiles(rtDir, "libhenji_qjs-", ".dylib", filepath.Base(target))
		sum := sha256.Sum256(raw)
		return target, hex.EncodeToString(sum[:]), nil
	}

	// Dev repo fallback relative to working directory.
	for _, rel := range []string{
		filepath.Join("build", "qjs", "libhenji_qjs.dylib"),
		filepath.Join("installer", "build", "qjs", "libhenji_qjs.dylib"),
		filepath.Join("..", "..", "build", "qjs", "libhenji_qjs.dylib"),
	} {
		if abs, err := filepath.Abs(rel); err == nil {
			if raw, err := os.ReadFile(abs); err == nil {
				sum := sha256.Sum256(raw)
				return abs, hex.EncodeToString(sum[:]), nil
			}
		}
	}
	return "", "", errors.New("libhenji_qjs.dylib not found (run `node scripts/build-qjs.mjs`)")
}

type nativeEngine struct {
	lib    *dllLib
	handle uintptr
	cbID   uintptr
}

func newNativeEngine(lib *dllLib, memLimit, maxStack uintptr, fn hostCallbackFunc) (*nativeEngine, error) {
	cbID := registerCallback(fn)
	registerAllocFn(cbID, lib.pAlloc)
	h := lib.pNew(memLimit, maxStack, getSharedNativeCallback(), cbID)
	if h == 0 {
		unregisterAllocFn(cbID)
		unregisterCallback(cbID)
		return nil, errors.New("hqjs_new failed")
	}
	return &nativeEngine{lib: lib, handle: h, cbID: cbID}, nil
}

func (e *nativeEngine) close() {
	if e.handle != 0 {
		e.lib.pFree(e.handle)
		e.handle = 0
	}
	if e.cbID != 0 {
		unregisterAllocFn(e.cbID)
		unregisterCallback(e.cbID)
		e.cbID = 0
	}
}

func (e *nativeEngine) gc() {
	if e.handle != 0 {
		e.lib.pGC(e.handle)
	}
}

func cstr(s string) []byte {
	b := make([]byte, len(s)+1)
	copy(b, s)
	return b
}

func nulTerm(b []byte) []byte {
	out := make([]byte, len(b)+1)
	copy(out, b)
	return out
}

func optBytePtr(b []byte) *byte {
	if len(b) == 0 {
		return nil
	}
	return &b[0]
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
	if len(val) > 0 {
		vb := []byte(val)
		e.lib.pSetGlobal(e.handle, &cn[0], &vb[0], uintptr(len(vb)))
		return
	}
	var zero byte
	e.lib.pSetGlobal(e.handle, &cn[0], &zero, 0)
}

func (e *nativeEngine) eval(filename string, code []byte) error {
	cf := cstr(filename)
	cc := nulTerm(code)
	errBuf := make([]byte, 4096)
	r := e.lib.pEval(e.handle, &cf[0], &cc[0], uintptr(len(code)), &errBuf[0], uintptr(len(errBuf)))
	if r != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) compile(filename string, code []byte) ([]byte, error) {
	cf := cstr(filename)
	cc := nulTerm(code)
	errBuf := make([]byte, 4096)
	outBox := new([2]uintptr) // heap-allocated pair [outPtr, outLen] immune to stack movement
	r := e.lib.pCompile(
		e.handle,
		&cf[0],
		&cc[0],
		uintptr(len(code)),
		&outBox[0],
		&outBox[1],
		&errBuf[0],
		uintptr(len(errBuf)),
	)
	if r != 0 {
		return nil, errFromBuf(errBuf)
	}
	outPtr, outLen := outBox[0], outBox[1]
	if outPtr == 0 {
		return nil, nil
	}
	defer e.lib.pFreeBuf(outPtr)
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
	r := e.lib.pEvalBC(e.handle, &bc[0], uintptr(len(bc)), &errBuf[0], uintptr(len(errBuf)))
	if r != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) emitEvent(method string, argsJSON []byte) error {
	cm := cstr(method)
	ca := nulTerm(argsJSON)
	errBuf := make([]byte, 4096)
	r := e.lib.pEmitEvent(e.handle, &cm[0], &ca[0], uintptr(len(argsJSON)), &errBuf[0], uintptr(len(errBuf)))
	if r != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) emitFetchChunk(reqID int32, chunk []byte) error {
	if len(chunk) == 0 {
		return nil
	}
	errBuf := make([]byte, 4096)
	r := e.lib.pEmitFetchChunk(e.handle, reqID, &chunk[0], uintptr(len(chunk)), &errBuf[0], uintptr(len(errBuf)))
	if r != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) resolveDecodeImage(reqID int32, ok bool, w, h, sw, sh int, rgba []byte) error {
	okFlag := int32(0)
	if ok {
		okFlag = 1
	}
	errBuf := make([]byte, 4096)
	r := e.lib.pResolveDecodeImg(
		e.handle,
		reqID,
		okFlag,
		int32(w),
		int32(h),
		int32(sw),
		int32(sh),
		optBytePtr(rgba),
		uintptr(len(rgba)),
		&errBuf[0],
		uintptr(len(errBuf)),
	)
	if r != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) resolvePrePlace(reqID int32, ok bool, planJSON, overrideBytes, maskBytes []byte) error {
	okFlag := int32(0)
	if ok {
		okFlag = 1
	}
	errBuf := make([]byte, 4096)
	r := e.lib.pResolvePrePlace(
		e.handle,
		reqID,
		okFlag,
		optBytePtr(planJSON),
		uintptr(len(planJSON)),
		optBytePtr(overrideBytes),
		uintptr(len(overrideBytes)),
		optBytePtr(maskBytes),
		uintptr(len(maskBytes)),
		&errBuf[0],
		uintptr(len(errBuf)),
	)
	if r != 0 {
		return errFromBuf(errBuf)
	}
	return nil
}

func (e *nativeEngine) resolveBinary(reqID int32, ok bool, metaStr string, rawBytes []byte) error {
	okFlag := int32(0)
	if ok {
		okFlag = 1
	}
	var metaBuf []byte
	if len(metaStr) > 0 {
		metaBuf = []byte(metaStr)
	}
	errBuf := make([]byte, 4096)
	r := e.lib.pResolveBinary(
		e.handle,
		reqID,
		okFlag,
		optBytePtr(metaBuf),
		uintptr(len(metaBuf)),
		optBytePtr(rawBytes),
		uintptr(len(rawBytes)),
		&errBuf[0],
		uintptr(len(errBuf)),
	)
	if r != 0 {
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
	outBox := new([2]uintptr)
	mimeBuf := make([]byte, 128)
	r := e.lib.pReadBlob(
		e.handle,
		&ub[0],
		uintptr(len(ub)),
		&outBox[0],
		&outBox[1],
		&mimeBuf[0],
		uintptr(len(mimeBuf)),
	)
	if r == 1 {
		return nil, "", errBlobNotFound
	}
	if r != 0 {
		return nil, "", errors.New("failed to read blob from JS runtime")
	}
	outPtr, outLen := outBox[0], outBox[1]
	var data []byte
	if outPtr != 0 {
		defer e.lib.pFreeBuf(outPtr)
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
