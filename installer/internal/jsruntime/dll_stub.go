//go:build !windows && !darwin

package jsruntime

import "errors"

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
	sha256Hex string
}

type nativeEngine struct{}

var errBlobNotFound = errors.New("blob not found")

func resolveDLL(string, []byte, string) (*dllLib, error) {
	return nil, errors.New("jsruntime native library loader is currently implemented for Windows only")
}

func newNativeEngine(*dllLib, uintptr, uintptr, hostCallbackFunc) (*nativeEngine, error) {
	return nil, errors.New("unsupported platform")
}

func (e *nativeEngine) close()                                    {}
func (e *nativeEngine) gc()                                       {}
func (e *nativeEngine) setGlobalStr(string, string)               {}
func (e *nativeEngine) eval(string, []byte) error                 { return errors.New("unsupported") }
func (e *nativeEngine) compile(string, []byte) ([]byte, error)    { return nil, errors.New("unsupported") }
func (e *nativeEngine) evalBytecode([]byte) error                 { return errors.New("unsupported") }
func (e *nativeEngine) emitEvent(string, []byte) error                        { return errors.New("unsupported") }
func (e *nativeEngine) emitFetchChunk(int32, []byte) error                    { return errors.New("unsupported") }
func (e *nativeEngine) resolveDecodeImage(int32, bool, int, int, int, int, []byte) error { return errors.New("unsupported") }
func (e *nativeEngine) resolvePrePlace(int32, bool, []byte, []byte, []byte) error        { return errors.New("unsupported") }
func (e *nativeEngine) resolveBinary(int32, bool, string, []byte) error                  { return errors.New("unsupported") }
func (e *nativeEngine) readBlob(string) ([]byte, string, error)                          { return nil, "", errors.New("unsupported") }
