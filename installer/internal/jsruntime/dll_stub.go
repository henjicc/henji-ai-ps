//go:build !windows && !darwin

package jsruntime

import "errors"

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
func (e *nativeEngine) setInterrupt(bool)                         {}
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
