package ui

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
	"github.com/henjicc/henji-ai-ps/installer/internal/exthost"
)

const extInvokeTimeout = 30 * time.Second

type extProviderActionDetail struct {
	Label string
	Value string
}

type extProviderActionResult struct {
	Success bool
	Message string
	Details []extProviderActionDetail
}

type extRuntimeState struct {
	epoch          uint64
	modelsLoading  bool
	modelsCancel   context.CancelFunc
	cachedModels   []exthost.ModelContrib
	cacheLoaded    bool
	cacheVersion   string
	autoTriedVer   string
	actionBusy     bool
	activeActionID string
	actionCancel   context.CancelFunc
	actionDetails  []extProviderActionDetail
}

// InitExtHost initializes the shared exthost.Manager used by the Manager UI.
func (a *App) InitExtHost(dllPath string, dllGzip []byte) {
	if a.ExtHost != nil {
		_ = a.ExtHost.Close()
		a.ExtHost = nil
	}
	extDir := ""
	cacheDir := ""
	if a.SyncStore != nil {
		extDir = a.SyncStore.ExtensionsDir()
		if cfgDir := a.SyncStore.ConfigDir(); cfgDir != "" {
			cacheDir = filepath.Join(cfgDir, "runtime")
		}
	}
	a.ExtHost = exthost.NewManager(exthost.ManagerOptions{
		ExtDir:   extDir,
		DLLPath:  dllPath,
		DLLGzip:  dllGzip,
		CacheDir: cacheDir,
		GetSecret: func(_ context.Context, extID, key string) (string, error) {
			if a.SyncStore == nil {
				return "", nil
			}
			return a.SyncStore.GetExtensionSecretRaw(extID, key)
		},
		SetSecret: func(_ context.Context, extID, key, value string) error {
			if a.SyncStore == nil {
				return nil
			}
			return a.SyncStore.SaveExtensionSecret(extID, key, value)
		},
		Photoshop: nil,
		Toast: func(extID, message, kind string) {
			a.showExtensionToast(extID, message, kind)
		},
	})
}

// Close releases background extension runtime resources when the manager exits.
func (a *App) Close() {
	a.extStateMu.Lock()
	for _, st := range a.extStates {
		st.epoch++
		if st.modelsCancel != nil {
			st.modelsCancel()
			st.modelsCancel = nil
		}
		if st.actionCancel != nil {
			st.actionCancel()
			st.actionCancel = nil
		}
		st.modelsLoading = false
		st.actionBusy = false
	}
	a.extStateMu.Unlock()

	if a.ExtHost != nil {
		_ = a.ExtHost.Close()
		a.ExtHost = nil
	}
}

func (a *App) extStateLocked(extID string) *extRuntimeState {
	key := strings.ToLower(strings.TrimSpace(extID))
	if a.extStates == nil {
		a.extStates = map[string]*extRuntimeState{}
	}
	st, ok := a.extStates[key]
	if !ok {
		st = &extRuntimeState{}
		a.extStates[key] = st
	}
	return st
}

func (a *App) runOnUI(c *mui.Context, fn func()) {
	if fn == nil {
		return
	}
	ctx := c
	if ctx == nil {
		a.mu.Lock()
		ctx = a.dlUI
		a.mu.Unlock()
	}
	if ctx != nil {
		postUI(ctx, fn)
		return
	}
	fn()
}

func (a *App) uiToast(c *mui.Context, message, kind string) {
	msg := strings.TrimSpace(message)
	if msg == "" {
		return
	}
	ctx := c
	if ctx == nil {
		a.mu.Lock()
		ctx = a.dlUI
		a.mu.Unlock()
	}
	if ctx == nil {
		return
	}
	postUI(ctx, func() {
		switch strings.ToLower(strings.TrimSpace(kind)) {
		case "error", "warning", "success", "info":
			ctx.AddToast(mui.Toast{Title: msg, Type: strings.ToLower(strings.TrimSpace(kind))})
		default:
			ctx.Toast(msg)
		}
	})
}

func (a *App) showExtensionToast(extID, message, kind string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	if !a.isExtensionActive(cleanID) || !a.isViewingExtension(cleanID) {
		return
	}
	a.uiToast(nil, message, kind)
}

func (a *App) bumpExtRuntimeRev(c *mui.Context) {
	if a.ExtRuntimeRev == nil {
		return
	}
	a.runOnUI(c, func() {
		a.ExtRuntimeRev.Set(a.ExtRuntimeRev.Peek() + 1)
	})
}

func (a *App) evictExtensionInstance(extID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	if cleanID == "" {
		return
	}
	if a.extEvictFn != nil {
		a.extEvictFn(cleanID)
		return
	}
	if a.ExtHost != nil {
		a.ExtHost.Evict(cleanID)
	}
}

func (a *App) invalidateExtensionState(c *mui.Context, extID string, clearCache bool) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	if cleanID == "" {
		return
	}
	a.extStateMu.Lock()
	st := a.extStateLocked(cleanID)
	st.epoch++
	if st.modelsCancel != nil {
		st.modelsCancel()
		st.modelsCancel = nil
	}
	if st.actionCancel != nil {
		st.actionCancel()
		st.actionCancel = nil
	}
	st.modelsLoading = false
	st.actionBusy = false
	st.activeActionID = ""
	st.actionDetails = nil
	if clearCache {
		st.cachedModels = nil
		st.cacheLoaded = false
		st.cacheVersion = ""
		st.autoTriedVer = ""
	}
	a.extStateMu.Unlock()
	a.bumpExtRuntimeRev(c)
}

func (a *App) findInstalledExtension(extID string) (companionsync.InstalledExtension, bool) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	for _, ext := range a.Extensions.Peek() {
		if strings.EqualFold(ext.Manifest.ID, cleanID) {
			return ext, true
		}
	}
	return companionsync.InstalledExtension{}, false
}

func (a *App) isExtensionActive(extID string) bool {
	ext, ok := a.findInstalledExtension(extID)
	return ok && ext.Enabled
}

func (a *App) isViewingExtension(extID string) bool {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	return strings.EqualFold(a.ServiceSection.Peek(), "ext:"+cleanID)
}

func isDynamicModelsManifest(m companionsync.ExtensionManifest) bool {
	return m.Contributes.Provider != nil && m.Contributes.Provider.DynamicModels
}

func (a *App) isExtensionLoggedIn(m companionsync.ExtensionManifest) bool {
	if a.SyncStore == nil {
		return false
	}
	if strings.EqualFold(m.Auth.Type, "webLogin") || m.Permissions.WebLogin {
		return a.SyncStore.HasExtensionWebSession(m.ID)
	}
	if strings.EqualFold(m.Auth.Type, "mcp-oauth") || (strings.EqualFold(m.Auth.Type, "oauth") && m.Permissions.MCP) {
		return a.SyncStore.HasExtensionOAuthSession(m.ID)
	}
	if strings.EqualFold(m.Auth.Type, "apiKey") {
		hasSecretField := false
		for _, field := range m.Settings {
			if field.Secret || strings.EqualFold(field.Type, "password") {
				hasSecretField = true
				if a.SyncStore.GetExtensionSecret(m.ID, field.ID) != "" {
					return true
				}
			}
		}
		if hasSecretField {
			return false
		}
		return a.SyncStore.GetExtensionSecret(m.ID, "apiKey") != ""
	}
	return true
}

func toExthostModels(src []companionsync.ExtensionModelContrib) []exthost.ModelContrib {
	if len(src) == 0 {
		return nil
	}
	out := make([]exthost.ModelContrib, 0, len(src))
	for _, m := range src {
		out = append(out, exthost.ModelContrib{
			ID:                m.ID,
			Name:              m.Name,
			Kind:              m.Kind,
			Capabilities:      m.Capabilities,
			SupportedRatios:   m.SupportedRatios,
			ResolutionOptions: m.ResolutionOptions,
			QualityOptions:    m.QualityOptions,
			DefaultParams:     m.DefaultParams,
		})
	}
	return out
}

func extensionModelKindLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case exthost.ModelKindUpscale:
		return "放大"
	case exthost.ModelKindOutpaint:
		return "扩图"
	case exthost.ModelKindErase:
		return "擦除"
	default:
		return ""
	}
}

func (a *App) ensureExtensionCacheLoaded(ext companionsync.InstalledExtension) (cached []exthost.ModelContrib, staleOrEmpty bool) {
	extID := strings.ToLower(strings.TrimSpace(ext.Manifest.ID))
	a.extStateMu.Lock()
	st := a.extStateLocked(extID)
	loaded := st.cacheLoaded
	startEpoch := st.epoch
	if loaded {
		cached = append([]exthost.ModelContrib(nil), st.cachedModels...)
		staleOrEmpty = len(st.cachedModels) == 0 || strings.TrimSpace(st.cacheVersion) != strings.TrimSpace(ext.Manifest.Version)
		a.extStateMu.Unlock()
		return cached, staleOrEmpty
	}
	a.extStateMu.Unlock()

	var diskCache *exthost.ModelCache
	if a.SyncStore != nil && a.SyncStore.ExtensionsDir() != "" {
		if c, err := exthost.ReadModelCache(a.SyncStore.ExtensionsDir(), extID); err == nil {
			diskCache = c
		}
	}

	a.extStateMu.Lock()
	st = a.extStateLocked(extID)
	if st.epoch == startEpoch && !st.cacheLoaded {
		st.cacheLoaded = true
		if diskCache != nil {
			st.cachedModels = append([]exthost.ModelContrib(nil), diskCache.Models...)
			st.cacheVersion = strings.TrimSpace(diskCache.ExtVersion)
		} else {
			st.cachedModels = nil
			st.cacheVersion = ""
		}
	}
	cached = append([]exthost.ModelContrib(nil), st.cachedModels...)
	staleOrEmpty = len(st.cachedModels) == 0 || strings.TrimSpace(st.cacheVersion) != strings.TrimSpace(ext.Manifest.Version)
	a.extStateMu.Unlock()
	return cached, staleOrEmpty
}

func (a *App) mergedExtensionModels(ext companionsync.InstalledExtension) []exthost.ModelContrib {
	cached, _ := a.ensureExtensionCacheLoaded(ext)
	return exthost.MergeModels(toExthostModels(ext.Manifest.Contributes.Models), cached)
}

func (a *App) buildExtensionSpec(ext companionsync.InstalledExtension) (exthost.ExtensionSpec, error) {
	if strings.TrimSpace(ext.InstallDir) == "" {
		return exthost.ExtensionSpec{}, errors.New("扩展目录不可用")
	}
	absRoot, err := filepath.Abs(ext.InstallDir)
	if err != nil {
		return exthost.ExtensionSpec{}, err
	}

	var manifestRaw json.RawMessage
	if diskRaw, rErr := os.ReadFile(filepath.Join(absRoot, "manifest.json")); rErr == nil && len(diskRaw) > 0 {
		manifestRaw = diskRaw
	} else {
		manifestRaw, _ = json.Marshal(ext.Manifest)
	}

	entry := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(ext.Manifest.Entry)), "./")
	if entry == "" {
		entry = "connector.js"
	}
	entryPath := filepath.Clean(filepath.Join(absRoot, filepath.FromSlash(entry)))
	rel, err := filepath.Rel(absRoot, entryPath)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return exthost.ExtensionSpec{}, fmt.Errorf("入口脚本路径无效：%s", entry)
	}
	codeBytes, err := os.ReadFile(entryPath)
	if err != nil {
		return exthost.ExtensionSpec{}, fmt.Errorf("读取扩展脚本失败：%w", err)
	}

	var cfg map[string]string
	var hasWebSession bool
	if a.SyncStore != nil {
		cfg = a.SyncStore.GetExtensionConfig(ext.Manifest.ID)
		hasWebSession = a.SyncStore.HasExtensionWebSession(ext.Manifest.ID)
	}
	return exthost.ExtensionSpec{
		ID:            ext.Manifest.ID,
		Version:       ext.Manifest.Version,
		Manifest:      manifestRaw,
		Code:          string(codeBytes),
		Config:        cfg,
		HasWebSession: hasWebSession,
		Enabled:       ext.Enabled,
	}, nil
}

func (a *App) onEnterExtensionDetail(c *mui.Context, extID string) {
	ext, ok := a.findInstalledExtension(extID)
	if !ok || !ext.Enabled {
		return
	}
	_, staleOrEmpty := a.ensureExtensionCacheLoaded(ext)
	if !isDynamicModelsManifest(ext.Manifest) {
		return
	}
	if !staleOrEmpty || !a.isExtensionLoggedIn(ext.Manifest) {
		return
	}

	cleanID := strings.ToLower(strings.TrimSpace(ext.Manifest.ID))
	a.extStateMu.Lock()
	st := a.extStateLocked(cleanID)
	if st.modelsLoading || st.autoTriedVer == ext.Manifest.Version {
		a.extStateMu.Unlock()
		return
	}
	st.autoTriedVer = ext.Manifest.Version
	a.extStateMu.Unlock()

	a.refreshExtensionModelsAsync(c, cleanID)
}

func (a *App) onExtensionLoginSuccess(c *mui.Context, extID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.evictExtensionInstance(cleanID)

	a.extStateMu.Lock()
	st := a.extStateLocked(cleanID)
	st.autoTriedVer = ""
	a.extStateMu.Unlock()

	ext, ok := a.findInstalledExtension(cleanID)
	if ok && ext.Enabled && isDynamicModelsManifest(ext.Manifest) {
		a.refreshExtensionModelsAsync(c, cleanID)
	}
}

func (a *App) refreshExtensionModelsAsync(c *mui.Context, extID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	ext, ok := a.findInstalledExtension(cleanID)
	if !ok || !ext.Enabled {
		return
	}
	spec, err := a.buildExtensionSpec(ext)
	if err != nil {
		if a.isViewingExtension(cleanID) {
			a.uiToast(c, "刷新模型失败："+err.Error(), "error")
		}
		return
	}

	refreshFn := a.extRefreshFn
	if refreshFn == nil {
		if a.ExtHost == nil {
			if a.isViewingExtension(cleanID) {
				a.uiToast(c, "刷新模型失败：扩展引擎未就绪", "error")
			}
			return
		}
		refreshFn = a.ExtHost.RefreshModels
	}

	ctx, cancel := context.WithTimeout(context.Background(), extInvokeTimeout)
	a.extStateMu.Lock()
	st := a.extStateLocked(cleanID)
	if st.modelsLoading {
		a.extStateMu.Unlock()
		cancel()
		return
	}
	startEpoch := st.epoch
	st.modelsLoading = true
	st.modelsCancel = cancel
	a.extStateMu.Unlock()
	a.bumpExtRuntimeRev(c)

	extDir := ""
	if a.SyncStore != nil {
		extDir = a.SyncStore.ExtensionsDir()
	}

	go func() {
		defer cancel()
		cache, callErr := refreshFn(ctx, spec)

		a.runOnUI(c, func() {
			a.extStateMu.Lock()
			st := a.extStateLocked(cleanID)
			staleEpoch := st.epoch != startEpoch
			if !staleEpoch {
				st.modelsLoading = false
				st.modelsCancel = nil
			}
			active := a.isExtensionActive(cleanID)
			if staleEpoch || !active {
				a.extStateMu.Unlock()
				// If a late RefreshModels wrote a cache file after logout/uninstall, remove it.
				if callErr == nil && extDir != "" {
					if cur, exists := a.findInstalledExtension(cleanID); !exists || !a.isExtensionLoggedIn(cur.Manifest) {
						_ = exthost.DeleteModelCache(extDir, cleanID)
					}
				}
				if !staleEpoch {
					a.bumpExtRuntimeRev(c)
				}
				return
			}
			if callErr == nil && cache != nil {
				st.cachedModels = append([]exthost.ModelContrib(nil), cache.Models...)
				st.cacheLoaded = true
				st.cacheVersion = strings.TrimSpace(cache.ExtVersion)
			}
			a.extStateMu.Unlock()

			a.bumpExtRuntimeRev(c)
			if callErr != nil && !errors.Is(callErr, context.Canceled) && a.isViewingExtension(cleanID) {
				msg := callErr.Error()
				if errors.Is(callErr, context.DeadlineExceeded) {
					msg = "请求超时"
				}
				a.uiToast(c, "刷新模型失败："+msg, "error")
			}
		})
	}()
}

func (a *App) runExtensionProviderAction(c *mui.Context, extID, actionID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	cleanAction := strings.TrimSpace(actionID)
	if cleanID == "" || cleanAction == "" {
		return
	}
	ext, ok := a.findInstalledExtension(cleanID)
	if !ok || !ext.Enabled {
		return
	}
	spec, err := a.buildExtensionSpec(ext)
	if err != nil {
		if a.isViewingExtension(cleanID) {
			a.uiToast(c, err.Error(), "error")
		}
		return
	}

	invokeFn := a.extInvokeFn
	if invokeFn == nil {
		if a.ExtHost == nil {
			if a.isViewingExtension(cleanID) {
				a.uiToast(c, "扩展引擎未就绪", "error")
			}
			return
		}
		invokeFn = a.ExtHost.Invoke
	}

	argsJSON, err := json.Marshal([]any{cleanAction})
	if err != nil {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), extInvokeTimeout)
	a.extStateMu.Lock()
	st := a.extStateLocked(cleanID)
	if st.actionBusy {
		a.extStateMu.Unlock()
		cancel()
		return
	}
	startEpoch := st.epoch
	st.actionBusy = true
	st.activeActionID = cleanAction
	st.actionCancel = cancel
	a.extStateMu.Unlock()
	a.bumpExtRuntimeRev(c)

	go func() {
		defer cancel()
		raw, callErr := invokeFn(ctx, spec, "runProviderAction", argsJSON)
		var parsed extProviderActionResult
		if callErr == nil {
			parsed, callErr = parseProviderActionResult(raw)
		}

		a.runOnUI(c, func() {
			a.extStateMu.Lock()
			st := a.extStateLocked(cleanID)
			staleEpoch := st.epoch != startEpoch
			if !staleEpoch {
				st.actionBusy = false
				st.activeActionID = ""
				st.actionCancel = nil
			}
			active := a.isExtensionActive(cleanID)
			viewing := a.isViewingExtension(cleanID)
			if staleEpoch || !active {
				a.extStateMu.Unlock()
				if !staleEpoch {
					a.bumpExtRuntimeRev(c)
				}
				return
			}
			if callErr == nil && parsed.Success && len(parsed.Details) > 0 {
				st.actionDetails = append([]extProviderActionDetail(nil), parsed.Details...)
			}
			a.extStateMu.Unlock()

			a.bumpExtRuntimeRev(c)
			if !viewing {
				return
			}
			if callErr != nil {
				if errors.Is(callErr, context.Canceled) {
					return
				}
				if errors.Is(callErr, context.DeadlineExceeded) {
					a.uiToast(c, "操作超时", "error")
					return
				}
				a.uiToast(c, callErr.Error(), "error")
				return
			}
			if !parsed.Success {
				msg := strings.TrimSpace(parsed.Message)
				if msg == "" {
					msg = "操作失败"
				}
				a.uiToast(c, msg, "error")
				return
			}
			if msg := strings.TrimSpace(parsed.Message); msg != "" {
				a.uiToast(c, msg, "info")
			}
		})
	}()
}

func parseProviderActionResult(raw json.RawMessage) (extProviderActionResult, error) {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return extProviderActionResult{}, errors.New("返回结果为空")
	}
	var payload struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
		Details []struct {
			Label string `json:"label"`
			Value any    `json:"value"`
		} `json:"details"`
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	if err := dec.Decode(&payload); err != nil {
		return extProviderActionResult{}, fmt.Errorf("返回格式无效：%w", err)
	}
	out := extProviderActionResult{
		Success: payload.Success,
		Message: strings.TrimSpace(payload.Message),
	}
	for _, d := range payload.Details {
		label := strings.TrimSpace(d.Label)
		val := formatProviderActionValue(d.Value)
		if label == "" && val == "" {
			continue
		}
		out.Details = append(out.Details, extProviderActionDetail{
			Label: label,
			Value: val,
		})
	}
	return out, nil
}

func formatProviderActionValue(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(val)
	case json.Number:
		return val.String()
	case float64:
		return strconv.FormatFloat(val, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(val)
	default:
		return strings.TrimSpace(fmt.Sprint(val))
	}
}

func (a *App) logoutExtension(c *mui.Context, m companionsync.ExtensionManifest, authKind string) {
	if a.SyncStore == nil {
		return
	}
	if authKind == "oauth" {
		_ = a.SyncStore.ClearExtensionOAuthSession(m.ID)
	} else {
		_ = a.SyncStore.ClearExtensionWebSession(m.ID)
	}
	a.invalidateExtensionState(c, m.ID, true)
	a.evictExtensionInstance(m.ID)
	if dir := a.SyncStore.ExtensionsDir(); dir != "" {
		_ = exthost.DeleteModelCache(dir, m.ID)
	}
	a.ExtWebLoginRev.Set(a.ExtWebLoginRev.Peek() + 1)
	if authKind == "oauth" {
		a.uiToast(c, "已清除授权", "info")
	} else {
		a.uiToast(c, "已退出登录", "info")
	}
}

func (a *App) setExtensionEnabled(c *mui.Context, extID string, enabled bool) {
	if a.SyncStore == nil {
		return
	}
	if err := a.SyncStore.SetExtensionEnabled(extID, enabled); err != nil {
		a.uiToast(c, "操作失败："+err.Error(), "error")
		return
	}
	if !enabled {
		a.invalidateExtensionState(c, extID, false)
		a.evictExtensionInstance(extID)
	}
	a.Extensions.Set(a.SyncStore.ListExtensions())
	if enabled {
		a.onEnterExtensionDetail(c, extID)
	}
}

func (a *App) clearExtensionFieldSignals(extID string) {
	prefix := strings.ToLower(strings.TrimSpace(extID)) + ":"
	for k := range a.ExtFieldDrafts {
		if strings.HasPrefix(strings.ToLower(k), prefix) {
			delete(a.ExtFieldDrafts, k)
		}
	}
	for k := range a.ExtFieldReveal {
		if strings.HasPrefix(strings.ToLower(k), prefix) {
			delete(a.ExtFieldReveal, k)
		}
	}
}

func (a *App) uninstallExtension(c *mui.Context, target companionsync.InstalledExtension) error {
	cleanID := strings.ToLower(strings.TrimSpace(target.Manifest.ID))
	a.invalidateExtensionState(c, cleanID, true)
	a.evictExtensionInstance(cleanID)
	a.clearExtensionFieldSignals(cleanID)

	if a.SyncStore != nil {
		if err := a.SyncStore.UninstallExtension(target.Manifest.ID); err != nil {
			return err
		}
		if dir := a.SyncStore.ExtensionsDir(); dir != "" {
			_ = exthost.DeleteExtensionFiles(dir, target.Manifest.ID)
		}
	}

	a.extStateMu.Lock()
	delete(a.extStates, cleanID)
	a.extStateMu.Unlock()

	a.RefreshServices()
	a.selectServiceSection("prov:apimart")
	return nil
}

func (a *App) confirmInstallExtension(c *mui.Context, prev *companionsync.ExtensionArchivePreview) (*companionsync.InstalledExtension, error) {
	if a.SyncStore == nil || prev == nil {
		return nil, errors.New("当前环境不支持安装扩展")
	}
	inst, err := a.SyncStore.InstallArchive(prev.ArchivePath)
	if err != nil {
		return nil, err
	}
	// Evict any previously loaded instance so upgraded code/manifest takes effect immediately.
	a.evictExtensionInstance(inst.Manifest.ID)
	a.invalidateExtensionState(c, inst.Manifest.ID, true)
	a.clearExtensionFieldSignals(inst.Manifest.ID)

	a.RefreshServices()
	a.ActiveTab.Set("services")
	a.selectServiceSection("ext:" + inst.Manifest.ID)
	a.onEnterExtensionDetail(c, inst.Manifest.ID)
	return inst, nil
}

func (a *App) setAllExtensionModels(c *mui.Context, extID string, models []exthost.ModelContrib, enabled bool) {
	if len(models) == 0 {
		return
	}
	fullIDs := make([]string, 0, len(models))
	for _, m := range models {
		fullIDs = append(fullIDs, companionsync.ExtensionModelFullID(extID, m.ID))
	}
	if a.SyncStore != nil {
		if err := a.SyncStore.SetImageModelsEnabled(fullIDs, enabled); err != nil {
			a.uiToast(c, "保存失败："+err.Error(), "error")
			return
		}
		a.ServiceHiddenImages.Set(a.SyncStore.HiddenImageModels())
		return
	}
	prev := a.ServiceHiddenImages.Peek()
	next := make(map[string]bool, len(prev)+len(fullIDs))
	for k, v := range prev {
		next[k] = v
	}
	for _, id := range fullIDs {
		if enabled {
			delete(next, id)
		} else {
			next[id] = true
		}
	}
	a.ServiceHiddenImages.Set(next)
}

func (a *App) extensionRuntimeSnapshot(extID string) (modelsLoading, actionBusy bool, activeActionID string, details []extProviderActionDetail) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.extStateMu.Lock()
	defer a.extStateMu.Unlock()
	st, ok := a.extStates[cleanID]
	if !ok {
		return false, false, "", nil
	}
	details = append([]extProviderActionDetail(nil), st.actionDetails...)
	return st.modelsLoading, st.actionBusy, st.activeActionID, details
}
