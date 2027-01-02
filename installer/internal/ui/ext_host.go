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
	Success     bool
	Message     string
	AuthExpired bool
	Details     []extProviderActionDetail
}

type extRuntimeState struct {
	epoch              uint64
	authExpired        bool
	modelsLoading      bool
	modelsCancel       context.CancelFunc
	cachedModels       []exthost.ModelContrib
	cacheLoaded        bool
	cacheVersion       string
	autoTriedVer       string
	actionBusy         bool
	activeActionID     string
	actionCancel       context.CancelFunc
	actionDetails      []extProviderActionDetail
	actionMessage      string
	actionAutoTriedVer string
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

// Close flushes pending extension settings and releases background extension runtime resources
// when the manager exits.
func (a *App) Close() {
	a.stopWhatsNewPhaseLoop()
	a.flushRunningHubAPIKey(nil)
	a.FlushAllExtensionSettings()
	a.cancelExtensionLogin(nil)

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

func (a *App) bumpExtWebLoginRev(c *mui.Context) {
	if a.ExtWebLoginRev == nil {
		return
	}
	a.runOnUI(c, func() {
		a.ExtWebLoginRev.Set(a.ExtWebLoginRev.Peek() + 1)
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
	st.actionMessage = ""
	if clearCache {
		st.authExpired = false
		st.cachedModels = nil
		st.cacheLoaded = false
		st.cacheVersion = ""
		st.autoTriedVer = ""
		st.actionAutoTriedVer = ""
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

// extensionAuthKind classifies interactive account login types ("webLogin", "oauth", or "").
func extensionAuthKind(m companionsync.ExtensionManifest) string {
	if strings.EqualFold(m.Auth.Type, "webLogin") || m.Permissions.WebLogin {
		return "webLogin"
	}
	if strings.EqualFold(m.Auth.Type, "mcp-oauth") || (strings.EqualFold(m.Auth.Type, "oauth") && m.Permissions.MCP) {
		return "oauth"
	}
	return ""
}

func extensionNeedsLogin(m companionsync.ExtensionManifest) bool {
	return extensionAuthKind(m) != "" || strings.EqualFold(m.Auth.Type, "apiKey")
}

// extensionUsable reports whether an extension's sidebar status dot should show green.
func extensionUsable(enabled, needsLogin, loggedIn bool) bool {
	return enabled && (!needsLogin || loggedIn)
}

func (a *App) isExtensionUsable(ext companionsync.InstalledExtension) bool {
	needsLogin := extensionNeedsLogin(ext.Manifest)
	loggedIn := !needsLogin || a.isExtensionLoggedIn(ext.Manifest)
	return extensionUsable(ext.Enabled, needsLogin, loggedIn)
}

func (a *App) isExtensionAuthExpired(extID string) bool {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.extStateMu.Lock()
	defer a.extStateMu.Unlock()
	st, ok := a.extStates[cleanID]
	return ok && st.authExpired
}

func (a *App) hasStoredExtensionAuth(m companionsync.ExtensionManifest) bool {
	if !extensionNeedsLogin(m) {
		return true
	}
	if a.SyncStore == nil {
		return false
	}
	switch extensionAuthKind(m) {
	case "webLogin":
		return a.SyncStore.HasExtensionWebSession(m.ID)
	case "oauth":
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

func (a *App) isExtensionLoggedIn(m companionsync.ExtensionManifest) bool {
	if !extensionNeedsLogin(m) {
		return true
	}
	if extensionAuthKind(m) != "" && a.isExtensionAuthExpired(m.ID) {
		return false
	}
	return a.hasStoredExtensionAuth(m)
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
			DefaultHidden:     m.DefaultHidden,
			Capabilities:      m.Capabilities,
			SupportedRatios:   m.SupportedRatios,
			ResolutionOptions: m.ResolutionOptions,
			QualityOptions:    m.QualityOptions,
			DefaultParams:     m.DefaultParams,
			Controls:          m.Controls,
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
	cleanID := strings.ToLower(strings.TrimSpace(ext.Manifest.ID))
	loggedIn := a.isExtensionLoggedIn(ext.Manifest)

	_, staleOrEmpty := a.ensureExtensionCacheLoaded(ext)
	if isDynamicModelsManifest(ext.Manifest) && staleOrEmpty && loggedIn {
		a.extStateMu.Lock()
		st := a.extStateLocked(cleanID)
		shouldRefresh := !st.modelsLoading && st.autoTriedVer != ext.Manifest.Version
		if shouldRefresh {
			st.autoTriedVer = ext.Manifest.Version
		}
		a.extStateMu.Unlock()
		if shouldRefresh {
			a.refreshExtensionModelsAsync(c, cleanID)
		}
	}

	if len(ext.Manifest.Contributes.ProviderActions) > 0 && loggedIn {
		a.extStateMu.Lock()
		st := a.extStateLocked(cleanID)
		shouldQuery := !st.actionBusy && st.actionAutoTriedVer != ext.Manifest.Version
		if shouldQuery {
			st.actionAutoTriedVer = ext.Manifest.Version
		}
		a.extStateMu.Unlock()
		if shouldQuery {
			a.runExtensionProviderActions(c, cleanID, true)
		}
	}
}

func (a *App) onExtensionLoginSuccess(c *mui.Context, extID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.evictExtensionInstance(cleanID)

	a.extStateMu.Lock()
	st := a.extStateLocked(cleanID)
	st.authExpired = false
	st.autoTriedVer = ""
	st.actionAutoTriedVer = ""
	a.extStateMu.Unlock()
	a.bumpExtWebLoginRev(c)

	ext, ok := a.findInstalledExtension(cleanID)
	if !ok || !ext.Enabled {
		return
	}
	if isDynamicModelsManifest(ext.Manifest) {
		a.refreshExtensionModelsAsync(c, cleanID)
	}
	if len(ext.Manifest.Contributes.ProviderActions) > 0 {
		a.runExtensionProviderActions(c, cleanID, true)
	}
}

func (a *App) refreshExtensionModelsAsync(c *mui.Context, extID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.flushExtensionSettings(c, cleanID)
	ext, ok := a.findInstalledExtension(cleanID)
	if !ok || !ext.Enabled {
		return
	}
	spec, err := a.buildExtensionSpec(ext)
	if err != nil {
		if a.isViewingExtension(cleanID) {
			a.uiToast(c, "刷新模型失败："+friendlyActionError(err), "error")
		}
		return
	}

	refreshFn := a.extRefreshFn
	if refreshFn == nil {
		if a.ExtHost == nil {
			if a.isViewingExtension(cleanID) {
				a.uiToast(c, "暂时无法刷新模型，请稍后重试", "error")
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
				// If a late RefreshModels wrote a cache file after explicit logout/uninstall, remove it.
				if callErr == nil && extDir != "" {
					if cur, exists := a.findInstalledExtension(cleanID); !exists || !a.hasStoredExtensionAuth(cur.Manifest) {
						_ = exthost.DeleteModelCache(extDir, cleanID)
					}
				}
				if !staleEpoch {
					a.bumpExtRuntimeRev(c)
				}
				return
			}
			recoveredAuth := false
			if callErr == nil {
				if cache != nil {
					st.cachedModels = append([]exthost.ModelContrib(nil), cache.Models...)
					st.cacheLoaded = true
					st.cacheVersion = strings.TrimSpace(cache.ExtVersion)
				}
				if st.authExpired {
					st.authExpired = false
					recoveredAuth = true
				}
			}
			a.extStateMu.Unlock()

			if recoveredAuth {
				a.bumpExtWebLoginRev(c)
			}
			a.bumpExtRuntimeRev(c)
			if callErr != nil && !errors.Is(callErr, context.Canceled) && a.isViewingExtension(cleanID) {
				a.uiToast(c, "刷新模型失败："+friendlyActionError(callErr), "error")
			}
		})
	}()
}

func (a *App) runExtensionProviderAction(c *mui.Context, extID, actionID string) {
	cleanAction := strings.TrimSpace(actionID)
	if cleanAction == "" {
		return
	}
	a.runExtensionProviderActionList(c, extID, []string{cleanAction}, false)
}

func (a *App) runExtensionProviderActions(c *mui.Context, extID string, silent bool) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	ext, ok := a.findInstalledExtension(cleanID)
	if !ok || !ext.Enabled || len(ext.Manifest.Contributes.ProviderActions) == 0 {
		return
	}
	ids := make([]string, 0, len(ext.Manifest.Contributes.ProviderActions))
	for _, act := range ext.Manifest.Contributes.ProviderActions {
		if id := strings.TrimSpace(act.ID); id != "" {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return
	}
	a.runExtensionProviderActionList(c, cleanID, ids, silent)
}

func (a *App) runExtensionProviderActionList(c *mui.Context, extID string, actionIDs []string, silent bool) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	if cleanID == "" || len(actionIDs) == 0 {
		return
	}
	a.flushExtensionSettings(c, cleanID)
	ext, ok := a.findInstalledExtension(cleanID)
	if !ok || !ext.Enabled {
		return
	}
	spec, err := a.buildExtensionSpec(ext)
	if err != nil {
		if !silent && a.isViewingExtension(cleanID) {
			a.uiToast(c, friendlyActionError(err), "error")
		}
		return
	}

	invokeFn := a.extInvokeFn
	if invokeFn == nil {
		if a.ExtHost == nil {
			if !silent && a.isViewingExtension(cleanID) {
				a.uiToast(c, "暂时无法刷新，请稍后重试", "error")
			}
			return
		}
		invokeFn = a.ExtHost.Invoke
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
	st.activeActionID = actionIDs[0]
	st.actionCancel = cancel
	a.extStateMu.Unlock()
	a.bumpExtRuntimeRev(c)

	go func() {
		defer cancel()
		var (
			mergedDetails []extProviderActionDetail
			lastMsg       string
			firstErr      error
			firstFailMsg  string
			anySuccess    bool
			authExpired   bool
		)
		for _, actID := range actionIDs {
			argsJSON, mErr := json.Marshal([]any{actID})
			if mErr != nil {
				continue
			}
			raw, callErr := invokeFn(ctx, spec, "runProviderAction", argsJSON)
			if callErr != nil {
				if firstErr == nil {
					firstErr = callErr
				}
				if errors.Is(callErr, context.Canceled) || errors.Is(callErr, context.DeadlineExceeded) {
					break
				}
				continue
			}
			parsed, pErr := parseProviderActionResult(raw)
			if pErr != nil {
				if firstErr == nil {
					firstErr = pErr
				}
				continue
			}
			if parsed.AuthExpired {
				authExpired = true
				continue
			}
			if !parsed.Success {
				if firstFailMsg == "" {
					firstFailMsg = strings.TrimSpace(parsed.Message)
				}
				continue
			}
			anySuccess = true
			if len(parsed.Details) > 0 {
				mergedDetails = append(mergedDetails, parsed.Details...)
			}
			if msg := strings.TrimSpace(parsed.Message); msg != "" {
				lastMsg = msg
			}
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
			recoveredAuth := false
			if anySuccess && !authExpired {
				if len(mergedDetails) > 0 {
					st.actionDetails = mergedDetails
				}
				st.actionMessage = lastMsg
				if st.authExpired {
					st.authExpired = false
					recoveredAuth = true
				}
			}
			a.extStateMu.Unlock()

			if authExpired && extensionAuthKind(ext.Manifest) != "" {
				a.handleExtensionAuthExpired(c, ext.Manifest)
				if !silent && viewing {
					a.uiToast(c, "登录已失效，请重新登录", "error")
				}
				return
			}

			if recoveredAuth {
				a.bumpExtWebLoginRev(c)
			}
			a.bumpExtRuntimeRev(c)
			if silent || !viewing || anySuccess {
				return
			}
			if firstErr != nil {
				if errors.Is(firstErr, context.Canceled) {
					return
				}
				a.uiToast(c, friendlyActionError(firstErr), "error")
				return
			}
			if firstFailMsg != "" {
				a.uiToast(c, sanitizeUserMessage(firstFailMsg, "刷新失败，请重试"), "error")
			} else {
				a.uiToast(c, "刷新失败，请重试", "error")
			}
		})
	}()
}

func parseProviderActionResult(raw json.RawMessage) (extProviderActionResult, error) {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return extProviderActionResult{}, errors.New("返回结果为空")
	}
	var payload struct {
		Success     bool   `json:"success"`
		Message     string `json:"message"`
		AuthExpired bool   `json:"authExpired"`
		Details     []struct {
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
		Success:     payload.Success,
		Message:     strings.TrimSpace(payload.Message),
		AuthExpired: payload.AuthExpired,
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

// handleExtensionAuthExpired switches the extension UI to logged-out state in memory only.
// Stored credentials and cached models are preserved until explicit logout or uninstall.
func (a *App) handleExtensionAuthExpired(c *mui.Context, m companionsync.ExtensionManifest) {
	cleanID := strings.ToLower(strings.TrimSpace(m.ID))
	if cleanID == "" {
		return
	}
	a.extStateMu.Lock()
	st := a.extStateLocked(cleanID)
	st.authExpired = true
	st.actionDetails = nil
	st.actionMessage = ""
	a.extStateMu.Unlock()
	a.bumpExtRuntimeRev(c)
	a.bumpExtWebLoginRev(c)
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
	a.uiToast(c, "已退出登录", "info")
}

func (a *App) beginExtensionLogin(extID string, cancel func()) bool {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.extLoginMu.Lock()
	if a.ExtWebLoginBusy != nil && a.ExtWebLoginBusy.Peek() {
		a.extLoginMu.Unlock()
		return false
	}
	a.extLoginCancel = cancel
	a.extLoginMu.Unlock()
	if a.ExtLoginExtID != nil {
		a.ExtLoginExtID.Set(cleanID)
	}
	if a.ExtWebLoginBusy != nil {
		a.ExtWebLoginBusy.Set(true)
	}
	return true
}

func (a *App) finishExtensionLogin(c *mui.Context, extID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.extLoginMu.Lock()
	if a.ExtLoginExtID == nil || a.ExtLoginExtID.Peek() == cleanID {
		a.extLoginCancel = nil
	}
	a.extLoginMu.Unlock()
	a.runOnUI(c, func() {
		if a.ExtLoginExtID != nil && (a.ExtLoginExtID.Peek() == cleanID || cleanID == "") {
			a.ExtLoginExtID.Set("")
		}
		if a.ExtWebLoginBusy != nil {
			a.ExtWebLoginBusy.Set(false)
		}
		if a.ExtWebLoginRev != nil {
			a.ExtWebLoginRev.Set(a.ExtWebLoginRev.Peek() + 1)
		}
	})
}

func (a *App) cancelExtensionLogin(c *mui.Context) {
	a.extLoginMu.Lock()
	cancel := a.extLoginCancel
	a.extLoginCancel = nil
	a.extLoginMu.Unlock()
	if cancel != nil {
		cancel()
	}
	a.runOnUI(c, func() {
		if a.ExtLoginExtID != nil {
			a.ExtLoginExtID.Set("")
		}
		if a.ExtWebLoginBusy != nil {
			a.ExtWebLoginBusy.Set(false)
		}
	})
}

func (a *App) extSaveDebounceDuration() time.Duration {
	if a.extSaveDebounce > 0 {
		return a.extSaveDebounce
	}
	return 300 * time.Millisecond
}

func (a *App) scheduleExtensionSettingsSave(c *mui.Context, m companionsync.ExtensionManifest) {
	cleanID := strings.ToLower(strings.TrimSpace(m.ID))
	if cleanID == "" {
		return
	}
	delay := a.extSaveDebounceDuration()
	a.extSettingsMu.Lock()
	if a.extSettingsTimers == nil {
		a.extSettingsTimers = map[string]*time.Timer{}
	}
	if a.extSettingsDirty == nil {
		a.extSettingsDirty = map[string]bool{}
	}
	a.extSettingsDirty[cleanID] = true
	if prev := a.extSettingsTimers[cleanID]; prev != nil {
		prev.Stop()
	}
	a.extSettingsTimers[cleanID] = time.AfterFunc(delay, func() {
		a.flushExtensionSettings(c, cleanID)
	})
	a.extSettingsMu.Unlock()
}

func (a *App) cancelPendingExtensionSettingsSave(extID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.extSettingsMu.Lock()
	if t := a.extSettingsTimers[cleanID]; t != nil {
		t.Stop()
		delete(a.extSettingsTimers, cleanID)
	}
	delete(a.extSettingsDirty, cleanID)
	a.extSettingsMu.Unlock()
}

func (a *App) flushExtensionSettings(c *mui.Context, extID string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	if cleanID == "" {
		return
	}
	a.extSettingsMu.Lock()
	if t := a.extSettingsTimers[cleanID]; t != nil {
		t.Stop()
		delete(a.extSettingsTimers, cleanID)
	}
	dirty := a.extSettingsDirty[cleanID]
	delete(a.extSettingsDirty, cleanID)
	a.extSettingsMu.Unlock()
	if !dirty {
		return
	}
	ext, ok := a.findInstalledExtension(cleanID)
	if !ok {
		return
	}
	a.persistExtensionSettings(c, ext.Manifest)
}

// FlushAllExtensionSettings synchronously writes any debounced extension setting edits
// before switching pages or closing the window so the last keystroke is never lost.
func (a *App) FlushAllExtensionSettings() {
	a.extSettingsMu.Lock()
	dirtyIDs := make([]string, 0, len(a.extSettingsDirty))
	for id, t := range a.extSettingsTimers {
		if t != nil {
			t.Stop()
		}
		delete(a.extSettingsTimers, id)
	}
	for id, dirty := range a.extSettingsDirty {
		if dirty {
			dirtyIDs = append(dirtyIDs, id)
		}
		delete(a.extSettingsDirty, id)
	}
	a.extSettingsMu.Unlock()

	for _, id := range dirtyIDs {
		if ext, ok := a.findInstalledExtension(id); ok {
			a.persistExtensionSettings(nil, ext.Manifest)
		}
	}
}

func (a *App) persistExtensionSettings(c *mui.Context, m companionsync.ExtensionManifest) {
	if a.SyncStore == nil || len(m.Settings) == 0 {
		return
	}
	wasLoggedIn := a.isExtensionLoggedIn(m)
	cfg := a.SyncStore.GetExtensionConfig(m.ID)
	for _, field := range m.Settings {
		val := strings.TrimSpace(a.extDraftSignal(m.ID, field).Peek())
		if field.Secret || strings.EqualFold(field.Type, "password") {
			if err := a.SyncStore.SaveExtensionSecret(m.ID, field.ID, val); err != nil {
				a.uiToast(c, "保存失败，请重试", "error")
				return
			}
		} else {
			cfg[field.ID] = val
		}
	}
	if err := a.SyncStore.SaveExtensionConfig(m.ID, cfg); err != nil {
		a.uiToast(c, "保存失败，请重试", "error")
		return
	}
	a.evictExtensionInstance(m.ID)
	nowLoggedIn := a.isExtensionLoggedIn(m)
	a.runOnUI(c, func() {
		if a.ExtWebLoginRev != nil {
			a.ExtWebLoginRev.Set(a.ExtWebLoginRev.Peek() + 1)
		}
	})
	if strings.EqualFold(m.Auth.Type, "apiKey") && !wasLoggedIn && nowLoggedIn {
		a.onExtensionLoginSuccess(c, m.ID)
	}
}

func (a *App) setExtensionEnabled(c *mui.Context, extID string, enabled bool) {
	if a.SyncStore == nil {
		return
	}
	if enabled {
		a.flushExtensionSettings(c, extID)
	}
	if err := a.SyncStore.SetExtensionEnabled(extID, enabled); err != nil {
		a.uiToast(c, "操作失败，请重试", "error")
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
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	prefix := cleanID + ":"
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
	delete(a.ExtAdvancedOpen, cleanID)
}

func (a *App) uninstallExtension(c *mui.Context, target companionsync.InstalledExtension) error {
	cleanID := strings.ToLower(strings.TrimSpace(target.Manifest.ID))
	a.cancelPendingExtensionSettingsSave(cleanID)
	if a.ExtLoginExtID != nil && a.ExtLoginExtID.Peek() == cleanID {
		a.cancelExtensionLogin(c)
	}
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

func (a *App) setExtensionModelsVisibility(
	c *mui.Context,
	targets []companionsync.ExtensionModelVisibilityTarget,
	enabled bool,
) {
	if len(targets) == 0 {
		return
	}
	if a.SyncStore != nil {
		if err := a.SyncStore.SetExtensionModelsEnabled(targets, enabled); err != nil {
			a.uiToast(c, "保存失败："+err.Error(), "error")
			return
		}
		a.ServiceHiddenImages.Set(a.SyncStore.HiddenImageModels())
		a.ServiceShownExtModels.Set(a.SyncStore.ShownExtensionModels())
		return
	}
	prevHidden := a.ServiceHiddenImages.Peek()
	nextHidden := make(map[string]bool, len(prevHidden)+len(targets))
	for k, v := range prevHidden {
		if v {
			nextHidden[k] = true
		}
	}
	prevShown := a.ServiceShownExtModels.Peek()
	nextShown := make(map[string]bool, len(prevShown)+len(targets))
	for k, v := range prevShown {
		if v {
			nextShown[k] = true
		}
	}
	if !companionsync.ApplyExtensionModelsVisibility(nextHidden, nextShown, targets, enabled) {
		return
	}
	a.ServiceHiddenImages.Set(nextHidden)
	a.ServiceShownExtModels.Set(nextShown)
}

func (a *App) toggleExtensionModel(c *mui.Context, fullID string, defaultHidden bool, enabled bool) {
	a.setExtensionModelsVisibility(c, []companionsync.ExtensionModelVisibilityTarget{{
		FullID:        fullID,
		DefaultHidden: defaultHidden,
	}}, enabled)
}

func (a *App) setAllExtensionModels(c *mui.Context, extID string, models []exthost.ModelContrib, enabled bool) {
	if len(models) == 0 {
		return
	}
	includeLegacy := a.ServiceOtherModelsOpen.Peek()
	targets := make([]companionsync.ExtensionModelVisibilityTarget, 0, len(models))
	for _, m := range models {
		if !includeLegacy && m.DefaultHidden {
			continue
		}
		targets = append(targets, companionsync.ExtensionModelVisibilityTarget{
			FullID:        companionsync.ExtensionModelFullID(extID, m.ID),
			DefaultHidden: m.DefaultHidden,
		})
	}
	a.setExtensionModelsVisibility(c, targets, enabled)
}

func (a *App) extensionRuntimeSnapshot(extID string) (modelsLoading, actionBusy bool, activeActionID string, details []extProviderActionDetail) {
	modelsLoading, actionBusy, activeActionID, details, _ = a.extensionRuntimeSnapshotFull(extID)
	return
}

func (a *App) extensionRuntimeSnapshotFull(extID string) (modelsLoading, actionBusy bool, activeActionID string, details []extProviderActionDetail, actionMessage string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	a.extStateMu.Lock()
	defer a.extStateMu.Unlock()
	st, ok := a.extStates[cleanID]
	if !ok {
		return false, false, "", nil, ""
	}
	details = append([]extProviderActionDetail(nil), st.actionDetails...)
	return st.modelsLoading, st.actionBusy, st.activeActionID, details, st.actionMessage
}

func containsInternalJargon(text string) bool {
	lower := strings.ToLower(text)
	for _, kw := range []string{"mcp", "oauth", "cookie", "cdp", "rfc ", "pkce", "token", "授权", "会话"} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func sanitizeUserMessage(raw, fallback string) string {
	msg := strings.TrimSpace(raw)
	if msg == "" || containsInternalJargon(msg) {
		return fallback
	}
	return msg
}

func friendlyActionError(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "连接超时，请稍后重试"
	}
	if errors.Is(err, context.Canceled) {
		return ""
	}
	return sanitizeUserMessage(err.Error(), "请求失败，请稍后重试")
}

func friendlyLoginError(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.Canceled) {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "登录超时，请重试"
	}
	return sanitizeUserMessage(err.Error(), "登录未完成，请重试")
}
