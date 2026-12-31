package companion

import (
	"context"

	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

// DesktopAPI exposes strictly the JSON-serializable RPC surface bound via mygo.BindAs("DesktopHost", ...).
// Keeping Go-only lifecycle methods (AttachWindow, RunBridgeLoop, Cleanup, etc.) off this type prevents
// mygo.BindAs reflection panics and narrows the WebView attack surface.
type DesktopAPI struct {
	s *HostService
}

// API returns the JS-callable RPC facade for mygo.BindAs.
func (s *HostService) API() *DesktopAPI { return &DesktopAPI{s: s} }

func (a *DesktopAPI) Init() InitInfo                               { return a.s.Init() }
func (a *DesktopAPI) FocusPhotoshop()                              { a.s.FocusPhotoshop() }
func (a *DesktopAPI) ActivateTextInput() bool                        { return a.s.ActivateTextInput() }
func (a *DesktopAPI) RestorePhotoshopFocus()                       { a.s.RestorePhotoshopFocus() }
func (a *DesktopAPI) ToggleDock()                                  { a.s.ToggleDock() }
func (a *DesktopAPI) SetCollapsed(collapsed bool) bool             { return a.s.SetCollapsed(collapsed) }
func (a *DesktopAPI) BeginBallDrag()                               { a.s.BeginBallDrag() }
func (a *DesktopAPI) UpdateBallDrag()                              { a.s.UpdateBallDrag() }
func (a *DesktopAPI) EndBallDrag()                                 { a.s.EndBallDrag() }
func (a *DesktopAPI) ReconnectBridge()                             { a.s.ReconnectBridge() }
func (a *DesktopAPI) PrefSet(key, value string) error              { return a.s.PrefSet(key, value) }
func (a *DesktopAPI) PrefRemove(key string) error                  { return a.s.PrefRemove(key) }
func (a *DesktopAPI) PrefClear() error                             { return a.s.PrefClear() }
func (a *DesktopAPI) SecretGet(key string) (string, error)         { return a.s.SecretGet(key) }
func (a *DesktopAPI) SecretSet(key, valueBase64 string) error      { return a.s.SecretSet(key, valueBase64) }
func (a *DesktopAPI) SecretRemove(key string) error                { return a.s.SecretRemove(key) }
func (a *DesktopAPI) SecretClear() error                           { return a.s.SecretClear() }
func (a *DesktopAPI) FsResolveEntry(p string) (*FsEntryInfo, error) { return a.s.FsResolveEntry(p) }
func (a *DesktopAPI) FsList(dirPath string) ([]FsEntryInfo, error) { return a.s.FsList(dirPath) }
func (a *DesktopAPI) FsStat(path string) (*FsEntryInfo, error)     { return a.s.FsStat(path) }
func (a *DesktopAPI) FsReadText(path string) (string, error)       { return a.s.FsReadText(path) }
func (a *DesktopAPI) FsReadBinary(path string) (string, error)     { return a.s.FsReadBinary(path) }
func (a *DesktopAPI) FsWriteText(path, content string, appendMode bool) error {
	return a.s.FsWriteText(path, content, appendMode)
}
func (a *DesktopAPI) FsWriteBinary(path, dataBase64 string, appendMode bool) error {
	return a.s.FsWriteBinary(path, dataBase64, appendMode)
}
func (a *DesktopAPI) FsCreateFile(dirPath, name string, overwrite bool) (*FsEntryInfo, error) {
	return a.s.FsCreateFile(dirPath, name, overwrite)
}
func (a *DesktopAPI) FsMkdir(dirPath, name string) (*FsEntryInfo, error) {
	return a.s.FsMkdir(dirPath, name)
}
func (a *DesktopAPI) FsDelete(path string) error                  { return a.s.FsDelete(path) }
func (a *DesktopAPI) FolderCreateToken(dirPath string) (string, error) {
	return a.s.FolderCreateToken(dirPath)
}
func (a *DesktopAPI) FolderResolveToken(token string) (*FsEntryInfo, error) {
	return a.s.FolderResolveToken(token)
}
func (a *DesktopAPI) DialogOpenFiles(allowMultiple bool, extensions []string) ([]FsEntryInfo, error) {
	return a.s.DialogOpenFiles(allowMultiple, extensions)
}
func (a *DesktopAPI) DialogOpenFolder() (*FsEntryInfo, error) { return a.s.DialogOpenFolder() }
func (a *DesktopAPI) DialogSaveFile(suggestedName string, extensions []string) (*FsEntryInfo, error) {
	return a.s.DialogSaveFile(suggestedName, extensions)
}
func (a *DesktopAPI) ShowAlert(message string) error         { return a.s.ShowAlert(message) }
func (a *DesktopAPI) OpenExternal(rawURL string) error       { return a.s.OpenExternal(rawURL) }
func (a *DesktopAPI) ClipboardWriteText(text string) error   { return a.s.ClipboardWriteText(text) }
func (a *DesktopAPI) PsFullState(ctx context.Context) (any, error) {
	return a.s.PsFullState(ctx)
}
func (a *DesktopAPI) PsBatchPlay(ctx context.Context, descriptors []any, withState bool) (any, error) {
	return a.s.PsBatchPlay(ctx, descriptors, withState)
}
func (a *DesktopAPI) PsDomOp(ctx context.Context, args map[string]any) (any, error) {
	return a.s.PsDomOp(ctx, args)
}
func (a *DesktopAPI) PsCapturePixels(ctx context.Context, req psbridge.CaptureRegionRequest) (*CapturePixelsResponse, error) {
	return a.s.PsCapturePixels(ctx, req)
}
func (a *DesktopAPI) PsCaptureLayerThumbnails(ctx context.Context, req psbridge.LayerThumbnailsRequest) (*psbridge.LayerThumbnailsResult, error) {
	return a.s.PsCaptureLayerThumbnails(ctx, req)
}
func (a *DesktopAPI) PsExportLayerDataUrl(ctx context.Context, req psbridge.ExportLayerDataURLRequest) (*psbridge.ExportDataURLResult, error) {
	return a.s.PsExportLayerDataUrl(ctx, req)
}
func (a *DesktopAPI) PsExportArtboardDataUrl(ctx context.Context, req psbridge.ExportArtboardDataURLRequest) (*psbridge.ExportDataURLResult, error) {
	return a.s.PsExportArtboardDataUrl(ctx, req)
}
func (a *DesktopAPI) PsPlaceCompound(ctx context.Context, req PlaceCompoundRequest) (any, error) {
	return a.s.PsPlaceCompound(ctx, req)
}
func (a *DesktopAPI) PsPlaceLayerStack(ctx context.Context, req PlaceLayerStackRequest) (any, error) {
	return a.s.PsPlaceLayerStack(ctx, req)
}
func (a *DesktopAPI) PsPutSelection(ctx context.Context, req PutMaskRequest) (any, error) {
	return a.s.PsPutSelection(ctx, req)
}
func (a *DesktopAPI) PsPutLayerMask(ctx context.Context, req PutMaskRequest) (any, error) {
	return a.s.PsPutLayerMask(ctx, req)
}
func (a *DesktopAPI) ExtRevision() string { return a.s.ExtRevision() }
func (a *DesktopAPI) ExtListLoaded() (*ExtListLoadedResponse, error) {
	return a.s.ExtListLoaded()
}
func (a *DesktopAPI) ExtGetSecret(extID, key string) (string, error) {
	return a.s.ExtGetSecret(extID, key)
}
func (a *DesktopAPI) ExtSetSecret(extID, key, val string) error {
	return a.s.ExtSetSecret(extID, key, val)
}
func (a *DesktopAPI) ExtFetch(ctx context.Context, req ExtFetchRequest) (*ExtFetchResponse, error) {
	return a.s.ExtFetch(ctx, req)
}
