package jsruntime

import "errors"

// Native QuickJS-NG host callback operation codes (must match csrc/henji_qjs.c).
const (
	OpLog                int32 = 1
	OpNowMs              int32 = 2
	OpSetTimer           int32 = 3
	OpClearTimer         int32 = 4
	OpRandomB64          int32 = 5
	OpDesktopCall        int32 = 6
	OpPostToUI           int32 = 7
	OpFetchStart         int32 = 8
	OpFetchAbort         int32 = 9
	OpWsConnect          int32 = 10
	OpWsSend             int32 = 11
	OpWsClose            int32 = 12
	OpDecodeImage        int32 = 13
	OpNotifyBoot         int32 = 14
	OpNotifyFlushDone    int32 = 15
	OpEncodePng          int32 = 16
	OpInspectImage       int32 = 17
	OpPrePlacePipeline   int32 = 18
	OpEncodeJpeg         int32 = 19
	OpDecodePng          int32 = 20
	OpBoxDownscale       int32 = 21
	OpConvertSrgbPng     int32 = 22
	OpSha256Hex          int32 = 23
	OpOutpaintMirrorBlur int32 = 24
	OpUpscaleMask        int32 = 25
	OpFsReadBinary       int32 = 26
	OpFsWriteBinary      int32 = 27
	OpPsCapturePixels    int32 = 28
	OpRestoreCanvas      int32 = 29
	OpPsPlaceCompound    int32 = 30
	OpPsPutMask          int32 = 31

	opLog                = OpLog
	opNowMs              = OpNowMs
	opSetTimer           = OpSetTimer
	opClearTimer         = OpClearTimer
	opRandomB64          = OpRandomB64
	opDesktopCall        = OpDesktopCall
	opPostToUI           = OpPostToUI
	opFetchStart         = OpFetchStart
	opFetchAbort         = OpFetchAbort
	opWsConnect          = OpWsConnect
	opWsSend             = OpWsSend
	opWsClose            = OpWsClose
	opDecodeImage        = OpDecodeImage
	opNotifyBoot         = OpNotifyBoot
	opNotifyFlushDone    = OpNotifyFlushDone
	opEncodePng          = OpEncodePng
	opInspectImage       = OpInspectImage
	opPrePlacePipeline   = OpPrePlacePipeline
	opEncodeJpeg         = OpEncodeJpeg
	opDecodePng          = OpDecodePng
	opBoxDownscale       = OpBoxDownscale
	opConvertSrgbPng     = OpConvertSrgbPng
	opSha256Hex          = OpSha256Hex
	opOutpaintMirrorBlur = OpOutpaintMirrorBlur
	opUpscaleMask        = OpUpscaleMask
	opFsReadBinary       = OpFsReadBinary
	opFsWriteBinary      = OpFsWriteBinary
	opPsCapturePixels    = OpPsCapturePixels
	opRestoreCanvas      = OpRestoreCanvas
	opPsPlaceCompound    = OpPsPlaceCompound
	opPsPutMask          = OpPsPutMask
)

// NativeCallback handles synchronous native op dispatches from a QuickJS-NG engine instance.
// It always runs on the engine's OS-locked actor thread.
type NativeCallback func(op, a1, a2 int32, s1, s2 string) []byte

type hostCallbackFunc = NativeCallback

// NativeLib is a loaded shared QuickJS-NG native library handle that can create
// multiple isolated Engine instances.
type NativeLib struct {
	lib *dllLib
}

// LoadNativeLib locates or extracts henji_qjs.dll / libhenji_qjs.dylib and loads its exports.
func LoadNativeLib(dllPath string, dllGzip []byte, cacheDir string) (*NativeLib, error) {
	lib, err := resolveDLL(dllPath, dllGzip, cacheDir)
	if err != nil {
		return nil, err
	}
	return &NativeLib{lib: lib}, nil
}

// Engine is an isolated QuickJS-NG runtime + context pair bound to its own NativeCallback.
// Callers MUST invoke all methods on a single runtime.LockOSThread() actor goroutine.
type Engine struct {
	eng *nativeEngine
}

// NewEngine creates an independent QuickJS-NG engine with its own heap, memory/stack caps,
// and Go callback handler.
func NewEngine(lib *NativeLib, memLimit, maxStack uintptr, cb NativeCallback) (*Engine, error) {
	if lib == nil || lib.lib == nil {
		return nil, errors.New("jsruntime: NativeLib is required")
	}
	if cb == nil {
		return nil, errors.New("jsruntime: NativeCallback is required")
	}
	eng, err := newNativeEngine(lib.lib, memLimit, maxStack, cb)
	if err != nil {
		return nil, err
	}
	return &Engine{eng: eng}, nil
}

func (e *Engine) Close() {
	if e != nil && e.eng != nil {
		e.eng.close()
	}
}

func (e *Engine) GC() {
	if e != nil && e.eng != nil {
		e.eng.gc()
	}
}

// SetInterrupt sets or clears the thread-safe QuickJS interrupt flag.
// Safe to call concurrently from goroutines other than the actor thread.
func (e *Engine) SetInterrupt(interrupted bool) {
	if e != nil && e.eng != nil {
		e.eng.setInterrupt(interrupted)
	}
}

func (e *Engine) SetGlobalStr(name, val string) {
	if e != nil && e.eng != nil {
		e.eng.setGlobalStr(name, val)
	}
}

func (e *Engine) Eval(filename string, code []byte) error {
	if e == nil || e.eng == nil {
		return errors.New("jsruntime: engine closed")
	}
	return e.eng.eval(filename, code)
}

func (e *Engine) EmitEvent(method string, argsJSON []byte) error {
	if e == nil || e.eng == nil {
		return errors.New("jsruntime: engine closed")
	}
	return e.eng.emitEvent(method, argsJSON)
}
