package companion

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/jsonstore"
)

const (
	maxExtEntryScriptBytes  = 2 << 20   // 2 MB max JS entry script
	maxExtFetchRespBytes    = 32 << 20  // 32 MB max image/JSON response
	MaxModelControlsCount   = 24        // max controls per extension model
	MaxModelControlsBytes   = 128 << 10 // 128 KiB max serialized controls payload per model
	bgModelRefreshTimeout   = 30 * time.Second
	preCancelTTL            = 60 * time.Second
	oauthRefreshLockTimeout = 25 * time.Second
	oauthRefreshHTTPTimeout = 20 * time.Second
)

var (
	extIDValidRe      = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)
	errExtAuthInvalid = errors.New("extension credentials missing or rejected")
)

type extRegistryEntry struct {
	Manifest   json.RawMessage `json:"manifest"`
	Enabled    bool            `json:"enabled"`
	InstallDir string          `json:"installDir"`
}

type extRegistryFile struct {
	Extensions []extRegistryEntry `json:"extensions"`
}

type extManifestMeta struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Entry   string `json:"entry"`
	Auth    struct {
		Type          string   `json:"type"`
		LoginURL      string   `json:"loginUrl"`
		CookieDomains []string `json:"cookieDomains"`
	} `json:"auth"`
	Settings []struct {
		ID      string          `json:"id"`
		Type    string          `json:"type"`
		Default json.RawMessage `json:"default"`
		Secret  bool            `json:"secret"`
	} `json:"settings"`
	Permissions struct {
		Network   []string `json:"network"`
		Photoshop []string `json:"photoshop"`
		WebLogin  bool     `json:"webLogin"`
		MCP       bool     `json:"mcp"`
	} `json:"permissions"`
	Contributes struct {
		Provider *struct {
			ID            string `json:"id"`
			Name          string `json:"name"`
			DynamicModels bool   `json:"dynamicModels"`
		} `json:"provider"`
		Models []ExtModelContrib `json:"models"`
	} `json:"contributes"`
}

// ExtModelContrib matches manifest.contributes.models[] and dynamic listModels output.
type ExtModelContrib struct {
	ID                string           `json:"id"`
	Name              string           `json:"name"`
	Kind              string           `json:"kind,omitempty"`
	DefaultHidden     bool             `json:"defaultHidden,omitempty"`
	Capabilities      any              `json:"capabilities,omitempty"`
	SupportedRatios   []string         `json:"supportedRatios,omitempty"`
	ResolutionOptions []string         `json:"resolutionOptions,omitempty"`
	QualityOptions    []string         `json:"qualityOptions,omitempty"`
	DefaultParams     map[string]any   `json:"defaultParams,omitempty"`
	Controls          []map[string]any `json:"controls,omitempty"`
}

// SanitizeModelControls keeps only non-empty control objects and enforces count
// and total serialized size caps. Field-level validation lives in TS; when either
// cap is exceeded the entire controls list is dropped so visibleWhen never sees a
// partial set.
func SanitizeModelControls(raw []map[string]any) []map[string]any {
	if len(raw) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, min(len(raw), MaxModelControlsCount))
	for _, item := range raw {
		if len(item) == 0 {
			continue
		}
		if len(out) >= MaxModelControlsCount {
			return nil
		}
		out = append(out, item)
	}
	if len(out) == 0 {
		return nil
	}
	if b, err := json.Marshal(out); err != nil || len(b) > MaxModelControlsBytes {
		return nil
	}
	return out
}

// ParseModelControlsJSON decodes a model's controls array, dropping non-object
// items and applying count/size caps without altering fields.
func ParseModelControlsJSON(raw json.RawMessage) []map[string]any {
	if len(raw) == 0 {
		return nil
	}
	var items []any
	if err := json.Unmarshal(raw, &items); err != nil || len(items) == 0 {
		return nil
	}
	objs := make([]map[string]any, 0, min(len(items), MaxModelControlsCount))
	for _, item := range items {
		m, ok := item.(map[string]any)
		if !ok || len(m) == 0 {
			continue
		}
		if len(objs) >= MaxModelControlsCount {
			return nil
		}
		objs = append(objs, m)
	}
	return SanitizeModelControls(objs)
}

// UnmarshalJSON ignores non-boolean defaultHidden and malformed controls instead of failing decoding.
func (m *ExtModelContrib) UnmarshalJSON(data []byte) error {
	type alias ExtModelContrib
	var aux struct {
		alias
		DefaultHidden json.RawMessage `json:"defaultHidden"`
		Controls      json.RawMessage `json:"controls"`
	}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	*m = ExtModelContrib(aux.alias)
	var b bool
	if err := json.Unmarshal(aux.DefaultHidden, &b); err == nil {
		m.DefaultHidden = b
	} else {
		m.DefaultHidden = false
	}
	m.Controls = ParseModelControlsJSON(aux.Controls)
	return nil
}

// ExtModelCacheSnapshot holds cached dynamic models read from disk.
type ExtModelCacheSnapshot struct {
	ExtVersion string
	FetchedAt  string
	Models     []ExtModelContrib
}

// ExtSpecSnapshot carries trusted Go-side data for running one extension in isolation.
type ExtSpecSnapshot struct {
	ID            string
	Version       string
	Manifest      json.RawMessage
	Code          string
	Config        map[string]string
	HasWebSession bool
	Enabled       bool
}

// ExtensionRunner is injected by cmd/companion (backed by exthost.Manager) so HostService
// executes extensions in isolated JS engines without creating an import cycle.
type ExtensionRunner interface {
	Invoke(ctx context.Context, spec ExtSpecSnapshot, fnNames []string, argsJSON json.RawMessage) (json.RawMessage, error)
	ReadModelCache(extID string) (*ExtModelCacheSnapshot, error)
	MergeModels(staticModels, dynamicModels []ExtModelContrib) []ExtModelContrib
	RefreshModels(ctx context.Context, spec ExtSpecSnapshot) (*ExtModelCacheSnapshot, error)
	DeleteModelCache(extID string) error
	Evict(extID string)
	Close() error
}

// ExtInvokeRequest executes one allowlisted function inside an isolated extension engine.
type ExtInvokeRequest struct {
	ExtID    string          `json:"extId"`
	FnName   string          `json:"fnName"`
	ArgsJSON json.RawMessage `json:"argsJson,omitempty"`
	CallID   string          `json:"callId,omitempty"`
}

// ExtURLSettingField describes a manifest setting of type "url" whose configured (or default)
// host is automatically allowlisted for exact-host network access (without subdomains or credentials).
type ExtURLSettingField struct {
	ID      string
	Default string
}

// ExtManifestPolicy holds the parsed host-enforced permission & credential rules from manifest.json.
type ExtManifestPolicy struct {
	ID            string
	Network       []string
	URLSettings   []ExtURLSettingField
	LoginURL      string
	CookieDomains []string
	Photoshop     []string
}

// ParseExtManifestPolicy parses permission and credential rules from a raw manifest.json payload.
func ParseExtManifestPolicy(manifestJSON json.RawMessage) (ExtManifestPolicy, error) {
	var meta extManifestMeta
	if err := json.Unmarshal(manifestJSON, &meta); err != nil {
		return ExtManifestPolicy{}, fmt.Errorf("解析扩展权限清单失败：%w", err)
	}
	var urlSettings []ExtURLSettingField
	for _, field := range meta.Settings {
		if field.Secret || !strings.EqualFold(strings.TrimSpace(field.Type), "url") {
			continue
		}
		fieldID := strings.TrimSpace(field.ID)
		if fieldID == "" {
			continue
		}
		var defaultVal string
		if len(field.Default) > 0 {
			_ = json.Unmarshal(field.Default, &defaultVal)
		}
		urlSettings = append(urlSettings, ExtURLSettingField{
			ID:      fieldID,
			Default: strings.TrimSpace(defaultVal),
		})
	}
	return ExtManifestPolicy{
		ID:            strings.ToLower(strings.TrimSpace(meta.ID)),
		Network:       append([]string(nil), meta.Permissions.Network...),
		URLSettings:   urlSettings,
		LoginURL:      strings.TrimSpace(meta.Auth.LoginURL),
		CookieDomains: append([]string(nil), meta.Auth.CookieDomains...),
		Photoshop:     append([]string(nil), meta.Permissions.Photoshop...),
	}, nil
}

// ExtFetchPolicy defines the host-enforced policy for ExecuteExtFetch so both the companion
// HostService and standalone runtimes (e.g. Manager) enforce the exact same credential rules.
type ExtFetchPolicy struct {
	ExtID               string
	Enabled             bool
	ExtDir              string // shared extensions dir used for cross-process OAuth refresh locks
	Manifest            ExtManifestPolicy
	Config              map[string]string
	GetRawSecret        func(key string) (string, error)
	SetRawSecret        func(key, value string) error
	SetRawSecretContext func(ctx context.Context, key, value string) error
	Transport           http.RoundTripper
}

// LoadedExtensionPayload delivers only metadata and merged models to the main JS host;
// source code, config, and credentials stay exclusively inside Go / isolated extension runtimes.
type LoadedExtensionPayload struct {
	ID            string            `json:"id"`
	Manifest      json.RawMessage   `json:"manifest"`
	Models        []ExtModelContrib `json:"models,omitempty"`
	HasWebSession bool              `json:"hasWebSession"`
}

// ExtListLoadedResponse bundles loaded extension metadata with a change revision stamp.
type ExtListLoadedResponse struct {
	Revision   string                   `json:"revision"`
	Extensions []LoadedExtensionPayload `json:"extensions"`
}

// ExtFetchRequest is a permission-scoped HTTP request issued by a .hjps extension.
type ExtFetchRequest struct {
	ExtID             string            `json:"extId"`
	URL               string            `json:"url"`
	Method            string            `json:"method,omitempty"`
	Headers           map[string]string `json:"headers,omitempty"`
	BodyText          string            `json:"bodyText,omitempty"`
	BodyBase64        string            `json:"bodyBase64,omitempty"`
	TimeoutMs         int               `json:"timeoutMs,omitempty"`
	UseSessionCookies bool              `json:"useSessionCookies,omitempty"`
	UseOAuthToken     bool              `json:"useOAuthToken,omitempty"`
	ResponseType      string            `json:"responseType,omitempty"` // "text" | "base64" | "auto"
}

// ExtFetchResponse is the JSON wire response returned to the QuickJS extension sandbox.
type ExtFetchResponse struct {
	Status     int               `json:"status"`
	StatusText string            `json:"statusText"`
	Headers    map[string]string `json:"headers"`
	BodyText   string            `json:"bodyText,omitempty"`
	BodyBase64 string            `json:"bodyBase64,omitempty"`
	IsBinary   bool              `json:"isBinary,omitempty"`
}

type activeExtCall struct {
	extID  string
	cancel context.CancelFunc
}

type extBufferedToast struct {
	message string
	kind    string
}

type extHostState struct {
	mu             sync.Mutex
	runner         ExtensionRunner
	toastHandler   func(extID, message, kind string)
	activeCalls    map[string]activeExtCall
	preCancelled   map[string]time.Time
	seenExts       map[string]string // extID -> code/manifest/version stamp
	refreshTried   map[string]string // extID -> version|authFingerprint
	refreshCancels map[string]context.CancelFunc

	prefsStamp  string
	extCfgCache map[string]string // only ext_cfg_<id> entries from prefs.json

	toastMu       sync.Mutex
	toolCallDepth map[string]int
	toolToasts    map[string][]extBufferedToast
}

func (st *extHostState) init(runner ExtensionRunner, toastHandler func(extID, message, kind string)) {
	st.mu.Lock()
	st.runner = runner
	st.toastHandler = toastHandler
	st.activeCalls = map[string]activeExtCall{}
	st.preCancelled = map[string]time.Time{}
	st.seenExts = map[string]string{}
	st.refreshTried = map[string]string{}
	st.refreshCancels = map[string]context.CancelFunc{}
	st.extCfgCache = map[string]string{}
	st.mu.Unlock()

	st.toastMu.Lock()
	st.toolCallDepth = map[string]int{}
	st.toolToasts = map[string][]extBufferedToast{}
	st.toastMu.Unlock()
}

// ExtensionsDir returns <configParent>/extensions (<UserConfigDir>/HenjiAI/extensions).
func (s *HostService) ExtensionsDir() string {
	return s.extensionsDir()
}

func (s *HostService) extensionsDir() string {
	if s.configDir != "" {
		return filepath.Join(filepath.Dir(filepath.Clean(s.configDir)), "extensions")
	}
	userCfg, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(userCfg) == "" {
		return ""
	}
	return filepath.Join(userCfg, "HenjiAI", "extensions")
}

// SetExtensionRunner injects the isolated extension execution runner (backed by exthost.Manager).
func (s *HostService) SetExtensionRunner(runner ExtensionRunner) {
	s.extState.mu.Lock()
	s.extState.runner = runner
	s.extState.mu.Unlock()
}

func (s *HostService) getExtensionRunner() ExtensionRunner {
	s.extState.mu.Lock()
	r := s.extState.runner
	s.extState.mu.Unlock()
	return r
}

// SetExtensionToastHandler sets the host toast sink used by isolated extensions' ctx.toast().
func (s *HostService) SetExtensionToastHandler(fn func(extID, message, kind string)) {
	s.extState.mu.Lock()
	s.extState.toastHandler = fn
	s.extState.mu.Unlock()
}

// HandleExtensionToast routes ctx.toast() from an isolated extension to the companion UI.
// During runTool / runCommand calls it buffers toasts until return so identical tool messages
// are not displayed twice.
func (s *HostService) HandleExtensionToast(extID, message, kind string) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	msg := strings.TrimSpace(message)
	if msg == "" {
		return
	}
	s.extState.toastMu.Lock()
	if s.extState.toolCallDepth[cleanID] > 0 {
		s.extState.toolToasts[cleanID] = append(s.extState.toolToasts[cleanID], extBufferedToast{
			message: msg,
			kind:    kind,
		})
		s.extState.toastMu.Unlock()
		return
	}
	s.extState.toastMu.Unlock()

	s.dispatchExtToast(cleanID, msg, kind)
}

func (s *HostService) dispatchExtToast(extID, message, kind string) {
	s.extState.mu.Lock()
	fn := s.extState.toastHandler
	s.extState.mu.Unlock()
	if fn != nil {
		fn(extID, message, kind)
	}
}

func (s *HostService) beginToolToastScope(extID string) {
	s.extState.toastMu.Lock()
	s.extState.toolCallDepth[extID]++
	s.extState.toastMu.Unlock()
}

func (s *HostService) endToolToastScope(extID string, rawResult json.RawMessage, callErr error) {
	s.extState.toastMu.Lock()
	depth := s.extState.toolCallDepth[extID]
	if depth > 0 {
		depth--
	}
	if depth == 0 {
		delete(s.extState.toolCallDepth, extID)
	} else {
		s.extState.toolCallDepth[extID] = depth
	}
	var buffered []extBufferedToast
	if depth == 0 {
		buffered = s.extState.toolToasts[extID]
		delete(s.extState.toolToasts, extID)
	}
	s.extState.toastMu.Unlock()

	if len(buffered) == 0 {
		return
	}
	resultMsg := ""
	if callErr == nil {
		resultMsg = extractToolResultMessage(rawResult)
	}
	for _, t := range buffered {
		if resultMsg != "" && strings.TrimSpace(t.message) == resultMsg {
			continue
		}
		s.dispatchExtToast(extID, t.message, t.kind)
	}
}

func extractToolResultMessage(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var str string
	if err := json.Unmarshal(raw, &str); err == nil {
		return strings.TrimSpace(str)
	}
	var obj struct {
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &obj); err == nil {
		return strings.TrimSpace(obj.Message)
	}
	return ""
}

// CancelAllExtensionCalls cancels every in-flight extension invocation and background model refresh.
func (s *HostService) CancelAllExtensionCalls() {
	s.extState.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(s.extState.activeCalls)+len(s.extState.refreshCancels))
	for id, call := range s.extState.activeCalls {
		cancels = append(cancels, call.cancel)
		delete(s.extState.activeCalls, id)
	}
	for id, cancel := range s.extState.refreshCancels {
		cancels = append(cancels, cancel)
		delete(s.extState.refreshCancels, id)
	}
	s.extState.mu.Unlock()

	for _, cancel := range cancels {
		cancel()
	}
}

func (s *HostService) cancelExtensionCallsByID(extID string) {
	s.extState.mu.Lock()
	var cancels []context.CancelFunc
	for id, call := range s.extState.activeCalls {
		if call.extID == extID {
			cancels = append(cancels, call.cancel)
			delete(s.extState.activeCalls, id)
		}
	}
	if cancel, ok := s.extState.refreshCancels[extID]; ok {
		cancels = append(cancels, cancel)
		delete(s.extState.refreshCancels, extID)
	}
	s.extState.mu.Unlock()

	for _, cancel := range cancels {
		cancel()
	}
}

func fileStatStamp(p string) string {
	if p == "" {
		return "0"
	}
	fi, err := os.Stat(p)
	if err != nil {
		return "0"
	}
	return fmt.Sprintf("%d:%d", fi.ModTime().UnixNano(), fi.Size())
}

// readExtConfigPrefsCached returns only ext_cfg_<id> entries from disk prefs.json,
// reparsing only when prefs.json stat changes.
func (s *HostService) readExtConfigPrefsCached() map[string]string {
	if s.configDir == "" {
		return nil
	}
	prefsPath := filepath.Join(s.configDir, "prefs.json")
	stamp := fileStatStamp(prefsPath)

	s.extState.mu.Lock()
	if stamp == s.extState.prefsStamp && s.extState.extCfgCache != nil {
		cp := make(map[string]string, len(s.extState.extCfgCache))
		for k, v := range s.extState.extCfgCache {
			cp[k] = v
		}
		s.extState.mu.Unlock()
		return cp
	}
	s.extState.mu.Unlock()

	extCfgs := map[string]string{}
	if stamp != "0" {
		all, rerr := jsonstore.ReadMap(prefsPath)
		if rerr != nil {
			// Keep previously cached extension configs when prefs.json is corrupted/unreadable.
			s.extState.mu.Lock()
			cp := make(map[string]string, len(s.extState.extCfgCache))
			for k, v := range s.extState.extCfgCache {
				cp[k] = v
			}
			s.extState.mu.Unlock()
			return cp
		}
		for k, v := range all {
			if strings.HasPrefix(k, "ext_cfg_") {
				extCfgs[k] = v
			}
		}
	}

	s.extState.mu.Lock()
	s.extState.prefsStamp = stamp
	s.extState.extCfgCache = extCfgs
	cp := make(map[string]string, len(extCfgs))
	for k, v := range extCfgs {
		cp[k] = v
	}
	s.extState.mu.Unlock()
	return cp
}

type resolvedExtDiskEntry struct {
	extID         string
	meta          extManifestMeta
	manifestRaw   json.RawMessage
	safeDir       string
	manifestPath  string
	entryPath     string
	manifestStamp string
	entryStamp    string
}

func (s *HostService) scanEnabledExtensionsOnDisk() ([]resolvedExtDiskEntry, string, error) {
	extRoot := s.extensionsDir()
	if extRoot == "" {
		return nil, "none", nil
	}
	regPath := filepath.Join(extRoot, "extensions.json")
	regStamp := fileStatStamp(regPath)
	if regStamp == "0" {
		return nil, "none", nil
	}
	regRaw, err := os.ReadFile(regPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, "none", nil
		}
		return nil, regStamp, err
	}
	var reg extRegistryFile
	if err := json.Unmarshal(regRaw, &reg); err != nil {
		return nil, regStamp, fmt.Errorf("解析 extensions.json 失败：%w", err)
	}
	absRoot, err := filepath.Abs(extRoot)
	if err != nil {
		return nil, regStamp, err
	}

	entries := make([]resolvedExtDiskEntry, 0, len(reg.Extensions))
	seen := make(map[string]struct{}, len(reg.Extensions))
	for _, item := range reg.Extensions {
		if !item.Enabled {
			continue
		}
		var meta extManifestMeta
		if err := json.Unmarshal(item.Manifest, &meta); err != nil {
			continue
		}
		extID := strings.ToLower(strings.TrimSpace(meta.ID))
		if !extIDValidRe.MatchString(extID) {
			continue
		}
		if _, dup := seen[extID]; dup {
			continue
		}

		// Strictly confine loaded files to <extensionsDir>/<extID>.
		safeDir := filepath.Join(absRoot, extID)
		manifestPath := filepath.Join(safeDir, "manifest.json")
		manifestRaw := item.Manifest
		if diskRaw, rErr := os.ReadFile(manifestPath); rErr == nil && len(diskRaw) > 0 {
			var diskMeta extManifestMeta
			if json.Unmarshal(diskRaw, &diskMeta) == nil && strings.EqualFold(strings.TrimSpace(diskMeta.ID), extID) {
				manifestRaw = diskRaw
				meta = diskMeta
			}
		}

		entryRel := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(meta.Entry)), "./")
		if entryRel == "" {
			entryRel = "connector.js"
		}
		if strings.HasPrefix(entryRel, "/") || strings.Contains(entryRel, "..") {
			continue
		}
		entryPath := filepath.Clean(filepath.Join(safeDir, filepath.FromSlash(entryRel)))
		rel, relErr := filepath.Rel(safeDir, entryPath)
		if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		fi, statErr := os.Stat(entryPath)
		if statErr != nil || fi.IsDir() || fi.Size() > maxExtEntryScriptBytes {
			continue
		}

		seen[extID] = struct{}{}
		entries = append(entries, resolvedExtDiskEntry{
			extID:         extID,
			meta:          meta,
			manifestRaw:   manifestRaw,
			safeDir:       safeDir,
			manifestPath:  manifestPath,
			entryPath:     entryPath,
			manifestStamp: fileStatStamp(manifestPath),
			entryStamp:    fmt.Sprintf("%d:%d", fi.ModTime().UnixNano(), fi.Size()),
		})
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].extID < entries[j].extID
	})
	return entries, regStamp, nil
}

func (s *HostService) extensionAuthFingerprint(extID string, meta extManifestMeta) string {
	keys := []string{"web_cookies", "oauth_token"}
	keySeen := map[string]struct{}{
		"web_cookies": {},
		"oauth_token": {},
	}
	hasDeclaredSecret := false
	for _, field := range meta.Settings {
		if field.Secret || strings.EqualFold(field.Type, "password") {
			hasDeclaredSecret = true
			k := strings.ToLower(strings.TrimSpace(field.ID))
			if k != "" {
				if _, ok := keySeen[k]; !ok {
					keySeen[k] = struct{}{}
					keys = append(keys, k)
				}
			}
		}
	}
	if strings.EqualFold(meta.Auth.Type, "apiKey") && !hasDeclaredSecret {
		if _, ok := keySeen["apikey"]; !ok {
			keys = append(keys, "apikey")
		}
	}
	sort.Strings(keys)

	h := sha256.New()
	for _, k := range keys {
		val, _ := s.extGetSecretRaw(extID, k)
		_, _ = fmt.Fprintf(h, "%s:%d:%s\n", k, len(val), val)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (s *HostService) isExtensionLoggedIn(extID string, meta extManifestMeta) bool {
	if strings.EqualFold(meta.Auth.Type, "webLogin") || meta.Permissions.WebLogin {
		sec, _ := s.extGetSecretRaw(extID, "web_cookies")
		return strings.TrimSpace(sec) != ""
	}
	if strings.EqualFold(meta.Auth.Type, "mcp-oauth") || (strings.EqualFold(meta.Auth.Type, "oauth") && meta.Permissions.MCP) {
		sec, _ := s.extGetSecretRaw(extID, "oauth_token")
		return strings.TrimSpace(sec) != ""
	}
	if strings.EqualFold(meta.Auth.Type, "apiKey") {
		hasSecretField := false
		for _, field := range meta.Settings {
			if field.Secret || strings.EqualFold(field.Type, "password") {
				hasSecretField = true
				sec, _ := s.extGetSecretRaw(extID, field.ID)
				if strings.TrimSpace(sec) != "" {
					return true
				}
			}
		}
		if hasSecretField {
			return false
		}
		sec, _ := s.extGetSecretRaw(extID, "apiKey")
		return strings.TrimSpace(sec) != ""
	}
	return true
}

func (s *HostService) computeExtRevision(entries []resolvedExtDiskEntry, regStamp string, extCfgs map[string]string) string {
	if regStamp == "none" {
		return "none"
	}
	extRoot := s.extensionsDir()
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "reg:%s\n", regStamp)
	for _, ent := range entries {
		cfgRaw := extCfgs["ext_cfg_"+ent.extID]
		authFP := s.extensionAuthFingerprint(ent.extID, ent.meta)
		cacheStamp := "0"
		if extRoot != "" {
			cacheStamp = fileStatStamp(filepath.Join(extRoot, "model-cache", ent.extID+".json"))
		}
		_, _ = fmt.Fprintf(
			h,
			"ext:%s|v:%s|m:%s|e:%s|c:%s|a:%s|mc:%s\n",
			ent.extID,
			strings.TrimSpace(ent.meta.Version),
			ent.manifestStamp,
			ent.entryStamp,
			cfgRaw,
			authFP,
			cacheStamp,
		)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// ExtRevision returns a hash reflecting ONLY extension-specific changes:
// extensions.json registry, enabled extension manifests and entry scripts, each enabled
// extension's ext_cfg_<id>, each enabled extension's login/secret state, and model-cache files.
// Unrelated prefs.json changes and non-extension secrets do not alter ExtRevision.
func (s *HostService) ExtRevision() string {
	entries, regStamp, err := s.scanEnabledExtensionsOnDisk()
	if err != nil {
		return "err:" + regStamp
	}
	if regStamp == "none" {
		return "none"
	}
	extCfgs := s.readExtConfigPrefsCached()
	return s.computeExtRevision(entries, regStamp, extCfgs)
}

func parseExtConfigMap(raw string) map[string]string {
	cfg := map[string]string{}
	if trimmed := strings.TrimSpace(raw); trimmed != "" {
		_ = json.Unmarshal([]byte(trimmed), &cfg)
	}
	return cfg
}

func (s *HostService) buildSpecFromDiskEntry(ent resolvedExtDiskEntry, extCfgs map[string]string) (ExtSpecSnapshot, error) {
	codeBytes, err := os.ReadFile(ent.entryPath)
	if err != nil {
		return ExtSpecSnapshot{}, fmt.Errorf("读取扩展脚本失败：%w", err)
	}
	cfg := parseExtConfigMap(extCfgs["ext_cfg_"+ent.extID])
	hasWebSession := false
	if sec, err := s.extGetSecretRaw(ent.extID, "web_cookies"); err == nil && strings.TrimSpace(sec) != "" {
		hasWebSession = true
	}
	return ExtSpecSnapshot{
		ID:            ent.extID,
		Version:       strings.TrimSpace(ent.meta.Version),
		Manifest:      ent.manifestRaw,
		Code:          string(codeBytes),
		Config:        cfg,
		HasWebSession: hasWebSession,
		Enabled:       true,
	}, nil
}

// ExtListLoaded returns metadata and merged static+dynamic models for every enabled extension.
// Source code and user config are never sent to the main JS runtime. Disabled, uninstalled, or
// upgraded extensions are evicted from the isolated runner while unchanged extensions stay warm.
func (s *HostService) ExtListLoaded() (*ExtListLoadedResponse, error) {
	entries, regStamp, err := s.scanEnabledExtensionsOnDisk()
	if err != nil {
		return &ExtListLoadedResponse{
			Revision:   "err:" + regStamp,
			Extensions: []LoadedExtensionPayload{},
		}, err
	}
	extCfgs := s.readExtConfigPrefsCached()
	rev := s.computeExtRevision(entries, regStamp, extCfgs)
	resp := &ExtListLoadedResponse{
		Revision:   rev,
		Extensions: make([]LoadedExtensionPayload, 0, len(entries)),
	}

	runner := s.getExtensionRunner()

	// Evict disabled/uninstalled extensions and upgraded extensions without disturbing unchanged ones.
	currentStamps := make(map[string]string, len(entries))
	for _, ent := range entries {
		currentStamps[ent.extID] = strings.TrimSpace(ent.meta.Version) + "|" + ent.manifestStamp + "|" + ent.entryStamp
	}
	var removedIDs, upgradedIDs []string
	s.extState.mu.Lock()
	for oldID, oldStamp := range s.extState.seenExts {
		curStamp, stillEnabled := currentStamps[oldID]
		if !stillEnabled {
			removedIDs = append(removedIDs, oldID)
			delete(s.extState.seenExts, oldID)
			delete(s.extState.refreshTried, oldID)
		} else if curStamp != oldStamp {
			upgradedIDs = append(upgradedIDs, oldID)
			s.extState.seenExts[oldID] = curStamp
		}
	}
	for id, stamp := range currentStamps {
		s.extState.seenExts[id] = stamp
	}
	s.extState.mu.Unlock()

	for _, id := range removedIDs {
		s.cancelExtensionCallsByID(id)
		if runner != nil {
			runner.Evict(id)
		}
	}
	for _, id := range upgradedIDs {
		if runner != nil {
			runner.Evict(id)
		}
	}

	for _, ent := range entries {
		hasWebSession := false
		if sec, err := s.extGetSecretRaw(ent.extID, "web_cookies"); err == nil && strings.TrimSpace(sec) != "" {
			hasWebSession = true
		}

		var cache *ExtModelCacheSnapshot
		if runner != nil {
			if c, cErr := runner.ReadModelCache(ent.extID); cErr == nil {
				cache = c
			}
		}

		var mergedModels []ExtModelContrib
		if runner != nil {
			var dyn []ExtModelContrib
			if cache != nil {
				dyn = cache.Models
			}
			mergedModels = runner.MergeModels(ent.meta.Contributes.Models, dyn)
		} else {
			mergedModels = append([]ExtModelContrib(nil), ent.meta.Contributes.Models...)
		}

		// Trigger at most one background refresh when dynamicModels is enabled, logged in,
		// and cache is missing or version-stale. Existing cached models remain usable immediately.
		isDynamic := ent.meta.Contributes.Provider != nil && ent.meta.Contributes.Provider.DynamicModels
		cacheStaleOrMissing := cache == nil ||
			len(cache.Models) == 0 ||
			strings.TrimSpace(cache.ExtVersion) != strings.TrimSpace(ent.meta.Version)
		if isDynamic && runner != nil && cacheStaleOrMissing && s.isExtensionLoggedIn(ent.extID, ent.meta) {
			authFP := s.extensionAuthFingerprint(ent.extID, ent.meta)
			attemptKey := strings.TrimSpace(ent.meta.Version) + "|" + authFP
			s.maybeScheduleBackgroundModelRefresh(runner, ent, extCfgs, attemptKey)
		}

		resp.Extensions = append(resp.Extensions, LoadedExtensionPayload{
			ID:            ent.extID,
			Manifest:      ent.manifestRaw,
			Models:        mergedModels,
			HasWebSession: hasWebSession,
		})
	}
	return resp, nil
}

func (s *HostService) maybeScheduleBackgroundModelRefresh(
	runner ExtensionRunner,
	ent resolvedExtDiskEntry,
	extCfgs map[string]string,
	attemptKey string,
) {
	s.extState.mu.Lock()
	if s.extState.refreshTried[ent.extID] == attemptKey {
		s.extState.mu.Unlock()
		return
	}
	if _, running := s.extState.refreshCancels[ent.extID]; running {
		s.extState.mu.Unlock()
		return
	}
	select {
	case <-s.stopCh:
		s.extState.mu.Unlock()
		return
	default:
	}

	spec, err := s.buildSpecFromDiskEntry(ent, extCfgs)
	if err != nil {
		s.extState.refreshTried[ent.extID] = attemptKey
		s.extState.mu.Unlock()
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), bgModelRefreshTimeout)
	s.extState.refreshTried[ent.extID] = attemptKey
	s.extState.refreshCancels[ent.extID] = cancel
	s.extState.mu.Unlock()

	go func() {
		defer func() {
			cancel()
			s.extState.mu.Lock()
			delete(s.extState.refreshCancels, ent.extID)
			s.extState.mu.Unlock()
		}()
		_, callErr := runner.RefreshModels(ctx, spec)
		if callErr == nil {
			// Guard against a late write landing after logout, disable, or uninstall.
			stillEnabled := false
			stillLoggedIn := false
			if latest, _, scanErr := s.scanEnabledExtensionsOnDisk(); scanErr == nil {
				for _, cur := range latest {
					if cur.extID == ent.extID {
						stillEnabled = true
						stillLoggedIn = s.isExtensionLoggedIn(cur.extID, cur.meta)
						break
					}
				}
			}
			if !stillEnabled || !stillLoggedIn {
				_ = runner.DeleteModelCache(ent.extID)
			}
		}
	}()
}

func resolveAllowedExtFnNames(rawFn string) ([]string, bool) {
	switch strings.TrimSpace(rawFn) {
	case "generateImage":
		return []string{"generateImage"}, true
	case "runTool":
		return []string{"runTool", "runCommand"}, true
	case "runCommand":
		return []string{"runCommand", "runTool"}, true
	case "listModels":
		return []string{"listModels"}, true
	default:
		return nil, false
	}
}

// ExtInvoke executes an allowlisted function inside an isolated extension engine.
// Extension code, config, and credentials are read directly by Go; the main JS host only
// supplies extension ID, function name, JSON args, and an optional cancellation call ID.
func (s *HostService) ExtInvoke(ctx context.Context, req ExtInvokeRequest) (json.RawMessage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	extID := strings.ToLower(strings.TrimSpace(req.ExtID))
	if !extIDValidRe.MatchString(extID) {
		return nil, fmt.Errorf("无效的扩展标识：%q", req.ExtID)
	}
	fnNames, allowed := resolveAllowedExtFnNames(req.FnName)
	if !allowed {
		return nil, fmt.Errorf("不允许调用扩展函数 %q", req.FnName)
	}

	runner := s.getExtensionRunner()
	if runner == nil {
		return nil, errors.New("扩展隔离运行时未就绪")
	}

	entries, _, err := s.scanEnabledExtensionsOnDisk()
	if err != nil {
		return nil, err
	}
	var matched *resolvedExtDiskEntry
	for i := range entries {
		if entries[i].extID == extID {
			matched = &entries[i]
			break
		}
	}
	if matched == nil {
		return nil, fmt.Errorf("扩展「%s」未启用或未安装", extID)
	}
	extCfgs := s.readExtConfigPrefsCached()
	spec, err := s.buildSpecFromDiskEntry(*matched, extCfgs)
	if err != nil {
		return nil, err
	}

	callID := strings.TrimSpace(req.CallID)
	callCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	if callID != "" {
		s.extState.mu.Lock()
		now := time.Now()
		for k, ts := range s.extState.preCancelled {
			if now.Sub(ts) > preCancelTTL {
				delete(s.extState.preCancelled, k)
			}
		}
		if _, wasPreCancelled := s.extState.preCancelled[callID]; wasPreCancelled {
			delete(s.extState.preCancelled, callID)
			s.extState.mu.Unlock()
			return nil, context.Canceled
		}
		if prev, exists := s.extState.activeCalls[callID]; exists {
			prev.cancel()
		}
		s.extState.activeCalls[callID] = activeExtCall{extID: extID, cancel: cancel}
		s.extState.mu.Unlock()

		defer func() {
			s.extState.mu.Lock()
			delete(s.extState.activeCalls, callID)
			s.extState.mu.Unlock()
		}()
	}

	isToolCall := req.FnName == "runTool" || req.FnName == "runCommand"
	if isToolCall {
		s.beginToolToastScope(extID)
	}
	out, invokeErr := runner.Invoke(callCtx, spec, fnNames, req.ArgsJSON)
	if isToolCall {
		s.endToolToastScope(extID, out, invokeErr)
	}
	return out, invokeErr
}

// ExtCancel cancels an in-flight isolated extension invocation identified by callID.
func (s *HostService) ExtCancel(callID string) bool {
	id := strings.TrimSpace(callID)
	if id == "" {
		return false
	}
	s.extState.mu.Lock()
	call, ok := s.extState.activeCalls[id]
	if ok {
		delete(s.extState.activeCalls, id)
	} else {
		if len(s.extState.preCancelled) > 256 {
			now := time.Now()
			for k, ts := range s.extState.preCancelled {
				if now.Sub(ts) > preCancelTTL {
					delete(s.extState.preCancelled, k)
				}
			}
		}
		s.extState.preCancelled[id] = time.Now()
	}
	s.extState.mu.Unlock()

	if ok {
		call.cancel()
		return true
	}
	return false
}

func validateExtSecretArgs(extID, key string) (string, string, error) {
	id := strings.ToLower(strings.TrimSpace(extID))
	k := strings.ToLower(strings.TrimSpace(key))
	if !extIDValidRe.MatchString(id) {
		return "", "", fmt.Errorf("无效的扩展标识：%q", extID)
	}
	if k == "" || len(k) > 64 || strings.ContainsAny(k, "/\\ \t\r\n") {
		return "", "", fmt.Errorf("无效的扩展密钥字段：%q", key)
	}
	return id, k, nil
}

// IsReservedExtSecretKey reports whether key is managed exclusively by the host
// and must not be directly read or written by extension code.
func IsReservedExtSecretKey(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "oauth_token", "web_cookies":
		return true
	default:
		return false
	}
}

// GetExtensionSecretRaw reads a raw secret scoped to `ext_secret_<extID>_<key>`.
// Intended exclusively for trusted Go host callbacks (e.g. exthost.Manager); never bound to JS.
func (s *HostService) GetExtensionSecretRaw(extID, key string) (string, error) {
	return s.extGetSecretRaw(extID, key)
}

// SetExtensionSecretRaw writes or deletes a raw secret scoped to `ext_secret_<extID>_<key>`.
// Intended exclusively for trusted Go host callbacks (e.g. exthost.Manager); never bound to JS.
func (s *HostService) SetExtensionSecretRaw(extID, key, value string) error {
	return s.extSetSecretRaw(extID, key, value)
}

func (s *HostService) extGetSecretRaw(extID, key string) (string, error) {
	id, k, err := validateExtSecretArgs(extID, key)
	if err != nil {
		return "", err
	}
	if s.secrets == nil {
		return "", nil
	}
	raw, err := s.secrets.Get("ext_secret_" + id + "_" + k)
	if err != nil {
		return "", nil
	}
	return string(raw), nil
}

func (s *HostService) extSetSecretRaw(extID, key, value string) error {
	id, k, err := validateExtSecretArgs(extID, key)
	if err != nil {
		return err
	}
	if s.secrets == nil {
		return nil
	}
	fullKey := "ext_secret_" + id + "_" + k
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		_ = s.secrets.Delete(fullKey)
		return nil
	}
	return s.secrets.Set(fullKey, []byte(trimmed))
}

func syntheticUnauthorizedResponse(message string) *ExtFetchResponse {
	body, _ := json.Marshal(map[string]string{
		"error":   "unauthorized",
		"message": message,
	})
	return &ExtFetchResponse{
		Status:     http.StatusUnauthorized,
		StatusText: "401 Unauthorized",
		Headers:    map[string]string{"content-type": "application/json"},
		BodyText:   string(body),
		IsBinary:   false,
	}
}

func oauthRefreshLockPath(extDir, extID string) string {
	base := strings.TrimSpace(extDir)
	if base != "" {
		return filepath.Join(base, ".locks", "oauth-"+extID)
	}
	return filepath.Join(os.TempDir(), "henji-oauth-locks", "oauth-"+extID)
}

func readExtFetchResponse(httpResp *http.Response, responseType string) (*ExtFetchResponse, error) {
	defer httpResp.Body.Close()
	rawBody, err := io.ReadAll(io.LimitReader(httpResp.Body, maxExtFetchRespBytes+1))
	if err != nil {
		return nil, err
	}
	if len(rawBody) > maxExtFetchRespBytes {
		return nil, errors.New("扩展接口返回体积超过 32 MB 上限")
	}

	headers := make(map[string]string, len(httpResp.Header))
	for k, vals := range httpResp.Header {
		if len(vals) > 0 {
			headers[strings.ToLower(k)] = strings.Join(vals, ", ")
		}
	}

	ct := strings.ToLower(httpResp.Header.Get("Content-Type"))
	wantBinary := responseType == "base64" ||
		(responseType != "text" && (strings.HasPrefix(ct, "image/") || strings.HasPrefix(ct, "application/octet-stream")))

	out := &ExtFetchResponse{
		Status:     httpResp.StatusCode,
		StatusText: httpResp.Status,
		Headers:    headers,
		IsBinary:   wantBinary,
	}
	if wantBinary {
		out.BodyBase64 = base64.StdEncoding.EncodeToString(rawBody)
	} else {
		out.BodyText = string(rawBody)
	}
	return out, nil
}

// ExtDomainDeniedError reports that an extension HTTP request or redirect targeted a host
// not declared in its manifest network permissions or URL settings.
type ExtDomainDeniedError struct {
	ExtID string
	Host  string
	msg   string
}

func (e *ExtDomainDeniedError) Error() string {
	return e.msg
}

// ExecuteExtFetch executes a permission- and credential-scoped HTTP request for an extension.
// Both the companion HostService and standalone extension runtimes reuse this function so
// network allowlist, OAuth same-origin, cookieDomains, and redirect stripping rules stay identical.
func ExecuteExtFetch(ctx context.Context, policy ExtFetchPolicy, req ExtFetchRequest) (*ExtFetchResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	extID := strings.ToLower(strings.TrimSpace(policy.ExtID))
	if extID == "" {
		extID = strings.ToLower(strings.TrimSpace(req.ExtID))
	}
	if !extIDValidRe.MatchString(extID) {
		return nil, fmt.Errorf("无效的扩展标识：%q", extID)
	}
	if !policy.Enabled {
		return nil, fmt.Errorf("扩展「%s」已停用，无法发起网络请求", extID)
	}

	parsed, err := url.Parse(strings.TrimSpace(req.URL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("扩展请求地址无效：%q", req.URL)
	}

	allowedDomains := policy.Manifest.Network
	urlSettingHosts := collectURLSettingAllowedHosts(policy.Manifest.URLSettings, policy.Config)
	if !isHostAllowedForExtFetch(parsed.Hostname(), allowedDomains, urlSettingHosts) {
		host := parsed.Hostname()
		return nil, &ExtDomainDeniedError{
			ExtID: extID,
			Host:  host,
			msg:   fmt.Sprintf("扩展「%s」未声明访问域名 %q 的网络权限", extID, host),
		}
	}

	targetOrigin, okTarget := originFromURL(parsed)
	if !okTarget {
		return nil, fmt.Errorf("扩展请求地址无效：%q", req.URL)
	}

	allowedOAuthOrigins := collectAllowedOAuthOrigins(policy.Manifest.LoginURL, policy.Config)
	if req.UseOAuthToken {
		if !isOriginInList(targetOrigin, allowedOAuthOrigins) {
			return nil, fmt.Errorf("扩展「%s」禁止向非授权来源 %q 发送 OAuth 令牌", extID, targetOrigin.String())
		}
	}

	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodGet
	}

	var bodyBytes []byte
	hasBody := false
	if req.BodyBase64 != "" {
		raw, decErr := base64.StdEncoding.DecodeString(req.BodyBase64)
		if decErr != nil {
			return nil, fmt.Errorf("解码请求体失败：%w", decErr)
		}
		bodyBytes = raw
		hasBody = true
	} else if req.BodyText != "" {
		bodyBytes = []byte(req.BodyText)
		hasBody = true
	}

	timeout := 90 * time.Second
	if req.TimeoutMs > 0 && req.TimeoutMs <= 300_000 {
		timeout = time.Duration(req.TimeoutMs) * time.Millisecond
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if dl, ok := ctx.Deadline(); ok {
		rem := time.Until(dl)
		if rem <= 0 {
			return nil, context.DeadlineExceeded
		}
		if timeout > rem {
			timeout = rem
		}
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var sessionCookieHeader string
	if req.UseSessionCookies {
		rawCookies, hasSession := readExtWebCookiesRaw(policy.GetRawSecret)
		if !hasSession {
			return syntheticUnauthorizedResponse("缺少可用的网页登录会话"), nil
		}
		if isHostInCookieDomains(parsed.Hostname(), policy.Manifest.CookieDomains) {
			cookieHeader := buildExtCookieHeaderFromRaw(rawCookies, parsed.Hostname(), parsed.Scheme == "https")
			if cookieHeader == "" {
				return syntheticUnauthorizedResponse("网页登录会话无效或无匹配 Cookie"), nil
			}
			sessionCookieHeader = cookieHeader
		}
	}

	lockPath := oauthRefreshLockPath(policy.ExtDir, extID)
	var oauthToken string
	if req.UseOAuthToken {
		tok, tokErr := resolveExtOAuthAccessToken(
			reqCtx,
			extID,
			lockPath,
			policy.GetRawSecret,
			policy.SetRawSecret,
			policy.SetRawSecretContext,
			policy.Transport,
			false,
			"",
		)
		if tokErr != nil {
			if errors.Is(tokErr, errExtAuthInvalid) {
				return syntheticUnauthorizedResponse("OAuth 授权缺失或已失效"), nil
			}
			return nil, tokErr
		}
		oauthToken = tok
	}

	client := &http.Client{
		Timeout:   timeout,
		Transport: policy.Transport,
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if len(via) >= 6 {
				return errors.New("重定向次数过多")
			}
			if !isHostAllowedForExtFetch(r.URL.Hostname(), allowedDomains, urlSettingHosts) {
				host := r.URL.Hostname()
				return &ExtDomainDeniedError{
					ExtID: extID,
					Host:  host,
					msg:   fmt.Sprintf("拒绝重定向至未授权域名：%q", host),
				}
			}
			nextOrigin, okNext := originFromURL(r.URL)
			if !okNext || nextOrigin != targetOrigin {
				// Never carry credentials across origins (scheme, host, or port change).
				r.Header.Del("Authorization")
				r.Header.Del("Cookie")
			}
			return nil
		},
	}

	doAttempt := func(bearerToken string) (*http.Response, error) {
		var bodyReader io.Reader
		if hasBody {
			bodyReader = bytes.NewReader(bodyBytes)
		}
		httpReq, reqErr := http.NewRequestWithContext(reqCtx, method, parsed.String(), bodyReader)
		if reqErr != nil {
			return nil, reqErr
		}
		if hasBody {
			payload := bodyBytes
			httpReq.GetBody = func() (io.ReadCloser, error) {
				return io.NopCloser(bytes.NewReader(payload)), nil
			}
		}
		for k, v := range req.Headers {
			if strings.TrimSpace(k) != "" {
				httpReq.Header.Set(k, v)
			}
		}
		if sessionCookieHeader != "" {
			if existing := strings.TrimSpace(httpReq.Header.Get("Cookie")); existing != "" {
				httpReq.Header.Set("Cookie", existing+"; "+sessionCookieHeader)
			} else {
				httpReq.Header.Set("Cookie", sessionCookieHeader)
			}
		}
		if bearerToken != "" {
			httpReq.Header.Set("Authorization", "Bearer "+bearerToken)
		}
		return client.Do(httpReq)
	}

	httpResp, err := doAttempt(oauthToken)
	if err != nil {
		return nil, sanitizeOAuthError(err, oauthToken)
	}

	if httpResp.StatusCode == http.StatusUnauthorized && req.UseOAuthToken {
		var respURL *url.URL
		if httpResp.Request != nil {
			respURL = httpResp.Request.URL
		}
		if respOrig, okRespOrig := originFromURL(respURL); okRespOrig && respOrig == targetOrigin {
			firstOut, firstErr := readExtFetchResponse(httpResp, req.ResponseType)
			if firstErr != nil {
				return nil, firstErr
			}
			refreshedTok, refreshErr := resolveExtOAuthAccessToken(
				reqCtx,
				extID,
				lockPath,
				policy.GetRawSecret,
				policy.SetRawSecret,
				policy.SetRawSecretContext,
				policy.Transport,
				true,
				oauthToken,
			)
			if refreshErr != nil {
				if errors.Is(refreshErr, errExtAuthInvalid) {
					return firstOut, nil
				}
				return nil, refreshErr
			}
			if refreshedTok == "" || refreshedTok == oauthToken {
				return firstOut, nil
			}
			retryResp, retryErr := doAttempt(refreshedTok)
			if retryErr != nil {
				return nil, sanitizeOAuthError(retryErr, refreshedTok)
			}
			return readExtFetchResponse(retryResp, req.ResponseType)
		}
	}

	return readExtFetchResponse(httpResp, req.ResponseType)
}

type httpOrigin struct {
	scheme string
	host   string
	port   string
}

func (o httpOrigin) String() string {
	return o.scheme + "://" + net.JoinHostPort(o.host, o.port)
}

func originFromURL(u *url.URL) (httpOrigin, bool) {
	if u == nil {
		return httpOrigin{}, false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return httpOrigin{}, false
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return httpOrigin{}, false
	}
	port := strings.TrimSpace(u.Port())
	if port == "" {
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return httpOrigin{scheme: scheme, host: host, port: port}, true
}

func collectAllowedOAuthOrigins(loginURL string, cfg map[string]string) []httpOrigin {
	candidates := []string{loginURL}
	if cfg != nil {
		if mcpURL := strings.TrimSpace(cfg["mcpUrl"]); mcpURL != "" {
			candidates = append(candidates, mcpURL)
		}
	}
	var out []httpOrigin
	for _, raw := range candidates {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		u, err := url.Parse(raw)
		if err != nil {
			continue
		}
		orig, ok := originFromURL(u)
		if !ok || isOriginInList(orig, out) {
			continue
		}
		out = append(out, orig)
	}
	return out
}

func isOriginInList(target httpOrigin, list []httpOrigin) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func isHostInCookieDomains(host string, cookieDomains []string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || len(cookieDomains) == 0 {
		return false
	}
	for _, raw := range cookieDomains {
		d := strings.ToLower(strings.TrimSpace(raw))
		if d == "" || d == "*" {
			continue
		}
		if strings.Contains(d, "://") {
			if u, err := url.Parse(d); err == nil && u.Hostname() != "" {
				d = strings.ToLower(u.Hostname())
			}
		}
		d = strings.TrimPrefix(d, "*.")
		d = strings.TrimPrefix(d, ".")
		if d == "" || d == "*" {
			continue
		}
		if d == "localhost" && (h == "localhost" || h == "127.0.0.1" || h == "::1") {
			return true
		}
		if h == d || strings.HasSuffix(h, "."+d) {
			return true
		}
		if ip := net.ParseIP(d); ip != nil && ip.Equal(net.ParseIP(h)) {
			return true
		}
	}
	return false
}

func collectURLSettingAllowedHosts(urlFields []ExtURLSettingField, cfg map[string]string) []string {
	if len(urlFields) == 0 {
		return nil
	}
	var hosts []string
	seen := make(map[string]struct{}, len(urlFields))
	for _, field := range urlFields {
		rawVal := ""
		if cfg != nil {
			rawVal = strings.TrimSpace(cfg[field.ID])
		}
		if rawVal == "" {
			rawVal = strings.TrimSpace(field.Default)
		}
		if rawVal == "" {
			continue
		}
		u, err := url.Parse(rawVal)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
			continue
		}
		h := strings.ToLower(strings.TrimSpace(u.Hostname()))
		if h == "" || strings.Contains(h, "*") {
			continue
		}
		if _, dup := seen[h]; dup {
			continue
		}
		seen[h] = struct{}{}
		hosts = append(hosts, h)
	}
	return hosts
}

func isExactAllowedHost(host string, exactHosts []string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || len(exactHosts) == 0 {
		return false
	}
	targetIP := net.ParseIP(h)
	for _, allowed := range exactHosts {
		a := strings.ToLower(strings.TrimSpace(allowed))
		if a == "" || strings.Contains(a, "*") {
			continue
		}
		if h == a {
			return true
		}
		if targetIP != nil {
			if allowedIP := net.ParseIP(a); allowedIP != nil && allowedIP.Equal(targetIP) {
				return true
			}
		}
	}
	return false
}

// isHostAllowedForExtFetch is the single authority for extension network host allowlist checks
// (used for both initial request targets and redirect hops). Manifest permissions.network keeps
// its existing matching rules; user-configured type="url" settings allow only exact host matches.
func isHostAllowedForExtFetch(host string, manifestPatterns []string, exactURLSettingHosts []string) bool {
	if isHostAllowedByExtensionManifest(host, manifestPatterns) {
		return true
	}
	return isExactAllowedHost(host, exactURLSettingHosts)
}

func isHostAllowedByExtensionManifest(host string, patterns []string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" {
		return false
	}
	for _, raw := range patterns {
		p := strings.ToLower(strings.TrimSpace(raw))
		if p == "" {
			continue
		}
		if p == "*" {
			return true
		}
		if p == "localhost" && (h == "localhost" || h == "127.0.0.1" || h == "::1") {
			return true
		}
		if strings.Contains(p, "://") {
			if u, err := url.Parse(p); err == nil && u.Hostname() != "" {
				p = strings.ToLower(u.Hostname())
			}
		}
		if strings.HasPrefix(p, "*.") {
			suffix := strings.TrimPrefix(p, "*.")
			if h == suffix || strings.HasSuffix(h, "."+suffix) {
				return true
			}
			continue
		}
		if h == p {
			return true
		}
		if ip := net.ParseIP(p); ip != nil && ip.Equal(net.ParseIP(h)) {
			return true
		}
	}
	return false
}

func readExtWebCookiesRaw(getRawSecret func(key string) (string, error)) (string, bool) {
	if getRawSecret == nil {
		return "", false
	}
	raw, err := getRawSecret("web_cookies")
	if err == nil && strings.TrimSpace(raw) != "" {
		return strings.TrimSpace(raw), true
	}
	raw, err = getRawSecret("cookie")
	if err == nil && strings.TrimSpace(raw) != "" {
		return strings.TrimSpace(raw), true
	}
	return "", false
}

func buildExtCookieHeaderFromRaw(trimmed, host string, isHTTPS bool) string {
	if trimmed == "" {
		return ""
	}
	if !strings.HasPrefix(trimmed, "[") {
		return trimmed
	}
	var cookies []struct {
		Name   string `json:"name"`
		Value  string `json:"value"`
		Domain string `json:"domain"`
		Secure bool   `json:"secure"`
	}
	if err := json.Unmarshal([]byte(trimmed), &cookies); err != nil {
		return ""
	}
	h := strings.ToLower(strings.TrimSpace(host))
	var pairs []string
	for _, ck := range cookies {
		if ck.Name == "" || (ck.Secure && !isHTTPS) {
			continue
		}
		cd := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ck.Domain), "."))
		if cd == "" || h == cd || strings.HasSuffix(h, "."+cd) {
			pairs = append(pairs, ck.Name+"="+ck.Value)
		}
	}
	return strings.Join(pairs, "; ")
}

type extOAuthSession struct {
	AccessToken   string `json:"accessToken"`
	RefreshToken  string `json:"refreshToken"`
	TokenType     string `json:"tokenType"`
	ExpiresAt     int64  `json:"expiresAt"`
	ClientID      string `json:"clientId"`
	TokenEndpoint string `json:"tokenEndpoint"`
	Scope         string `json:"scope"`
}

func sanitizeOAuthError(err error, secrets ...string) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	redacted := false
	for _, sec := range secrets {
		s := strings.TrimSpace(sec)
		if len(s) >= 4 && strings.Contains(msg, s) {
			msg = strings.ReplaceAll(msg, s, "[REDACTED]")
			redacted = true
		}
	}
	if !redacted {
		return err
	}
	return errors.New(msg)
}

func isOAuthSessionFresh(sess extOAuthSession, now int64) bool {
	return strings.TrimSpace(sess.AccessToken) != "" && (sess.ExpiresAt == 0 || sess.ExpiresAt-60 > now)
}

func resolveExtOAuthAccessToken(
	ctx context.Context,
	extID string,
	lockPath string,
	getRawSecret func(key string) (string, error),
	setRawSecret func(key, value string) error,
	setRawSecretCtx func(ctx context.Context, key, value string) error,
	transport http.RoundTripper,
	forceRefresh bool,
	failedAccessToken string,
) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if getRawSecret == nil {
		return "", fmt.Errorf("扩展「%s」尚未完成 OAuth 授权登录：%w", extID, errExtAuthInvalid)
	}

	if !forceRefresh {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		raw, err := getRawSecret("oauth_token")
		if err != nil {
			return "", fmt.Errorf("读取扩展「%s」OAuth 凭据失败：%w", extID, sanitizeOAuthError(err))
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return "", fmt.Errorf("扩展「%s」尚未完成 OAuth 授权登录：%w", extID, errExtAuthInvalid)
		}
		var sess extOAuthSession
		if err := json.Unmarshal([]byte(trimmed), &sess); err != nil {
			return trimmed, nil
		}
		if isOAuthSessionFresh(sess, time.Now().Unix()) {
			return strings.TrimSpace(sess.AccessToken), nil
		}
	}

	var resolvedToken string
	err := jsonstore.WithLockContext(ctx, lockPath, oauthRefreshLockTimeout, func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		raw, err := getRawSecret("oauth_token")
		if err != nil {
			return fmt.Errorf("读取扩展「%s」OAuth 凭据失败：%w", extID, sanitizeOAuthError(err))
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return fmt.Errorf("扩展「%s」尚未完成 OAuth 授权登录：%w", extID, errExtAuthInvalid)
		}
		var sess extOAuthSession
		if err := json.Unmarshal([]byte(trimmed), &sess); err != nil {
			if forceRefresh {
				return fmt.Errorf("扩展「%s」OAuth 授权已失效：%w", extID, errExtAuthInvalid)
			}
			resolvedToken = trimmed
			return nil
		}

		now := time.Now().Unix()
		curAccess := strings.TrimSpace(sess.AccessToken)
		if !forceRefresh && isOAuthSessionFresh(sess, now) {
			resolvedToken = curAccess
			return nil
		}
		if forceRefresh && curAccess != "" && curAccess != strings.TrimSpace(failedAccessToken) && (sess.ExpiresAt == 0 || sess.ExpiresAt > now) {
			resolvedToken = curAccess
			return nil
		}

		if strings.TrimSpace(sess.RefreshToken) == "" || strings.TrimSpace(sess.TokenEndpoint) == "" || strings.TrimSpace(sess.ClientID) == "" {
			if !forceRefresh && curAccess != "" && (sess.ExpiresAt == 0 || sess.ExpiresAt > now) {
				resolvedToken = curAccess
				return nil
			}
			return fmt.Errorf("扩展「%s」OAuth 授权已过期：%w", extID, errExtAuthInvalid)
		}

		if err := ctx.Err(); err != nil {
			return err
		}

		form := url.Values{}
		form.Set("grant_type", "refresh_token")
		form.Set("refresh_token", sess.RefreshToken)
		form.Set("client_id", sess.ClientID)

		// Once we hold the lock and start refreshing with the server, detach from caller
		// cancellation/deadline so rotating refresh tokens are always persisted before returning.
		refreshCtx, refreshCancel := context.WithTimeout(context.WithoutCancel(ctx), oauthRefreshHTTPTimeout)
		defer refreshCancel()

		httpReq, err := http.NewRequestWithContext(refreshCtx, http.MethodPost, sess.TokenEndpoint, strings.NewReader(form.Encode()))
		if err != nil {
			return fmt.Errorf("构建 OAuth 刷新请求失败：%w", sanitizeOAuthError(err, sess.AccessToken, sess.RefreshToken))
		}
		httpReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		client := &http.Client{Timeout: oauthRefreshHTTPTimeout, Transport: transport}
		resp, err := client.Do(httpReq)
		if err != nil {
			return fmt.Errorf("刷新 OAuth 授权失败：%w", sanitizeOAuthError(err, sess.AccessToken, sess.RefreshToken))
		}
		defer resp.Body.Close()
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if readErr != nil {
			return fmt.Errorf("读取 OAuth 刷新响应失败：%w", sanitizeOAuthError(readErr, sess.AccessToken, sess.RefreshToken))
		}
		if resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnauthorized {
			return fmt.Errorf("OAuth 授权已失效（HTTP %d）：%w", resp.StatusCode, errExtAuthInvalid)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return fmt.Errorf("刷新 OAuth 授权失败（HTTP %d）", resp.StatusCode)
		}

		var refreshed struct {
			AccessToken  string `json:"access_token"`
			RefreshToken string `json:"refresh_token"`
			ExpiresIn    int64  `json:"expires_in"`
		}
		if err := json.Unmarshal(body, &refreshed); err != nil || strings.TrimSpace(refreshed.AccessToken) == "" {
			return errors.New("刷新 OAuth 授权未返回有效令牌")
		}
		newAccess := strings.TrimSpace(refreshed.AccessToken)
		newRefresh := strings.TrimSpace(refreshed.RefreshToken)
		oldRefresh := sess.RefreshToken
		sess.AccessToken = newAccess
		if newRefresh != "" {
			sess.RefreshToken = newRefresh
		}
		if refreshed.ExpiresIn > 0 {
			sess.ExpiresAt = time.Now().Unix() + refreshed.ExpiresIn
		}
		if setRawSecretCtx == nil && setRawSecret == nil {
			return errors.New("保存刷新后的 OAuth 授权失败：凭据存储不可用")
		}
		updated, mErr := json.Marshal(sess)
		if mErr != nil {
			return errors.New("保存刷新后的 OAuth 授权失败：编码失败")
		}
		var saveErr error
		if setRawSecretCtx != nil {
			saveCtx := refreshCtx
			if dl, ok := refreshCtx.Deadline(); !ok || time.Until(dl) < 3*time.Second {
				var saveCancel context.CancelFunc
				saveCtx, saveCancel = context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
				defer saveCancel()
			}
			saveErr = setRawSecretCtx(saveCtx, "oauth_token", string(updated))
		} else {
			saveErr = setRawSecret("oauth_token", string(updated))
		}
		if saveErr != nil {
			return fmt.Errorf("保存刷新后的 OAuth 授权失败：%w", sanitizeOAuthError(saveErr, newAccess, newRefresh, oldRefresh, curAccess))
		}
		resolvedToken = newAccess
		return nil
	})
	if ctxErr := ctx.Err(); ctxErr != nil {
		return "", ctxErr
	}
	if err != nil {
		return "", err
	}
	return resolvedToken, nil
}
