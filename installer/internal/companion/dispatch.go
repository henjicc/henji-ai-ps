package companion

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

func argAt[T any](raw []json.RawMessage, idx int) (T, error) {
	var zero T
	if idx >= len(raw) || len(raw[idx]) == 0 || string(raw[idx]) == "null" {
		return zero, nil
	}
	var out T
	if err := json.Unmarshal(raw[idx], &out); err != nil {
		return zero, fmt.Errorf("arg %d: %w", idx, err)
	}
	return out, nil
}

// DispatchDesktopCall invokes a DesktopHost.* method directly in-process from the
// embedded JS runtime, replacing MyGo's WebView IPC reflection layer.
func (s *HostService) DispatchDesktopCall(ctx context.Context, method string, argsJSON []byte) (any, error) {
	var rawArgs []json.RawMessage
	if len(argsJSON) > 0 {
		if err := json.Unmarshal(argsJSON, &rawArgs); err != nil {
			return nil, fmt.Errorf("%s: decode args: %w", method, err)
		}
	}

	switch method {
	case "DesktopHost.Init":
		return s.Init(), nil
	case "DesktopHost.FocusPhotoshop":
		s.FocusPhotoshop()
		return nil, nil
	case "DesktopHost.ActivateTextInput":
		return s.ActivateTextInput(), nil
	case "DesktopHost.RestorePhotoshopFocus":
		s.RestorePhotoshopFocus()
		return nil, nil
	case "DesktopHost.ToggleDock":
		s.ToggleDock()
		return nil, nil
	case "DesktopHost.SetCollapsed":
		v, err := argAt[bool](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.SetCollapsed(v), nil
	case "DesktopHost.BeginBallDrag":
		s.BeginBallDrag()
		return nil, nil
	case "DesktopHost.UpdateBallDrag":
		s.UpdateBallDrag()
		return nil, nil
	case "DesktopHost.EndBallDrag":
		s.EndBallDrag()
		return nil, nil
	case "DesktopHost.ReconnectBridge":
		s.ReconnectBridge()
		return nil, nil
	case "DesktopHost.PrefSet":
		k, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		v, err := argAt[string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		return nil, s.PrefSet(k, v)
	case "DesktopHost.PrefRemove":
		k, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return nil, s.PrefRemove(k)
	case "DesktopHost.PrefClear":
		return nil, s.PrefClear()
	case "DesktopHost.SecretGet":
		k, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.SecretGet(k)
	case "DesktopHost.SecretSet":
		k, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		v, err := argAt[string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		return nil, s.SecretSet(k, v)
	case "DesktopHost.SecretRemove":
		k, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return nil, s.SecretRemove(k)
	case "DesktopHost.SecretClear":
		return nil, s.SecretClear()
	case "DesktopHost.FsResolveEntry":
		p, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.FsResolveEntry(p)
	case "DesktopHost.FsList":
		p, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.FsList(p)
	case "DesktopHost.FsStat":
		p, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.FsStat(p)
	case "DesktopHost.FsReadText":
		p, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.FsReadText(p)
	case "DesktopHost.FsReadBinary":
		p, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.FsReadBinary(p)
	case "DesktopHost.FsWriteText":
		p, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		c, err := argAt[string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		app, err := argAt[bool](rawArgs, 2)
		if err != nil {
			return nil, err
		}
		return nil, s.FsWriteText(p, c, app)
	case "DesktopHost.FsWriteBinary":
		p, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		b64, err := argAt[string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		app, err := argAt[bool](rawArgs, 2)
		if err != nil {
			return nil, err
		}
		return nil, s.FsWriteBinary(p, b64, app)
	case "DesktopHost.FsCreateFile":
		dir, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		name, err := argAt[string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		overwrite, err := argAt[bool](rawArgs, 2)
		if err != nil {
			return nil, err
		}
		return s.FsCreateFile(dir, name, overwrite)
	case "DesktopHost.FsMkdir":
		dir, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		name, err := argAt[string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		return s.FsMkdir(dir, name)
	case "DesktopHost.FsDelete":
		p, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return nil, s.FsDelete(p)
	case "DesktopHost.FolderCreateToken":
		dir, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.FolderCreateToken(dir)
	case "DesktopHost.FolderResolveToken":
		tok, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.FolderResolveToken(tok)
	case "DesktopHost.DialogOpenFiles":
		multi, err := argAt[bool](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		exts, err := argAt[[]string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		return s.DialogOpenFiles(multi, exts)
	case "DesktopHost.DialogOpenFolder":
		return s.DialogOpenFolder()
	case "DesktopHost.DialogSaveFile":
		name, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		exts, err := argAt[[]string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		return s.DialogSaveFile(name, exts)
	case "DesktopHost.ShowAlert":
		msg, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return nil, s.ShowAlert(msg)
	case "DesktopHost.OpenExternal":
		rawURL, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return nil, s.OpenExternal(rawURL)
	case "DesktopHost.ClipboardWriteText":
		txt, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return nil, s.ClipboardWriteText(txt)
	case "DesktopHost.PsFullState":
		return s.PsFullState(ctx)
	case "DesktopHost.PsBatchPlay":
		descs, err := argAt[[]any](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		withState, err := argAt[bool](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		return s.PsBatchPlay(ctx, descs, withState)
	case "DesktopHost.PsDomOp":
		args, err := argAt[map[string]any](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsDomOp(ctx, args)
	case "DesktopHost.PsCapturePixels":
		req, err := argAt[psbridge.CaptureRegionRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsCapturePixels(ctx, req)
	case "DesktopHost.PsCaptureLayerThumbnails":
		req, err := argAt[psbridge.LayerThumbnailsRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsCaptureLayerThumbnails(ctx, req)
	case "DesktopHost.PsExportLayerDataUrl":
		req, err := argAt[psbridge.ExportLayerDataURLRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsExportLayerDataUrl(ctx, req)
	case "DesktopHost.PsExportArtboardDataUrl":
		req, err := argAt[psbridge.ExportArtboardDataURLRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsExportArtboardDataUrl(ctx, req)
	case "DesktopHost.PsPlaceCompound":
		req, err := argAt[PlaceCompoundRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsPlaceCompound(ctx, req)
	case "DesktopHost.PsPlaceLayerStack":
		req, err := argAt[PlaceLayerStackRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsPlaceLayerStack(ctx, req)
	case "DesktopHost.PsPutSelection":
		req, err := argAt[PutMaskRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsPutSelection(ctx, req)
	case "DesktopHost.PsPutLayerMask":
		req, err := argAt[PutMaskRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.PsPutLayerMask(ctx, req)
	case "DesktopHost.ExtRevision":
		return s.ExtRevision(), nil
	case "DesktopHost.ExtListLoaded":
		return s.ExtListLoaded()
	case "DesktopHost.ExtGetSecret":
		extID, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		key, err := argAt[string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		return s.ExtGetSecret(extID, key)
	case "DesktopHost.ExtSetSecret":
		extID, err := argAt[string](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		key, err := argAt[string](rawArgs, 1)
		if err != nil {
			return nil, err
		}
		val, err := argAt[string](rawArgs, 2)
		if err != nil {
			return nil, err
		}
		return nil, s.ExtSetSecret(extID, key, val)
	case "DesktopHost.ExtFetch":
		req, err := argAt[ExtFetchRequest](rawArgs, 0)
		if err != nil {
			return nil, err
		}
		return s.ExtFetch(ctx, req)
	default:
		return nil, fmt.Errorf("unknown desktop method: %s", method)
	}
}
