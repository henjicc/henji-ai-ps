package companion

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsonstore"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

const (
	secretServiceName = "com.henjicc.henji-ai-ps.companion"
	refreshDelay      = 100 * time.Millisecond
	refreshLimit      = 8 * time.Second
	actionLimit       = 120 * time.Second
	reconnectWait     = time.Second
)

// SecretBackend abstracts OS credential storage (mygo.Secrets in production, memory in tests).
type SecretBackend interface {
	Get(key string) ([]byte, error)
	Set(key string, value []byte) error
	Delete(key string) error
}

// DefaultConfigDir returns the canonical companion configuration directory
// (<os.UserConfigDir()>/HenjiAI/companion).
func DefaultConfigDir() string {
	userCfg, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(userCfg) == "" {
		return ""
	}
	return filepath.Join(userCfg, "HenjiAI", "companion")
}

// OpenSecretBackend opens the platform credential store shared with the companion runtime.
func OpenSecretBackend(configDir string) SecretBackend {
	return defaultSecretBackend(configDir)
}

type mygoSecretBackend struct {
	svc mygo.SecretsModule
}

func (b mygoSecretBackend) Get(key string) ([]byte, error)       { return b.svc.Get(key) }
func (b mygoSecretBackend) Set(key string, value []byte) error    { return b.svc.Set(key, value) }
func (b mygoSecretBackend) Delete(key string) error               { return b.svc.Delete(key) }

// DesktopActions abstracts native desktop dialogs/shell/clipboard so unit tests can run headless.
type DesktopActions interface {
	OpenFiles(allowMultiple bool, extensions []string) ([]string, error)
	OpenFolder() (string, error)
	SaveFile(suggestedName string, extensions []string) (string, error)
	ShowAlert(message string) error
	OpenExternal(rawURL string) error
	WriteClipboardText(text string) error
}

type mygoDesktopActions struct {
	win *mygo.Window
}

func (a *mygoDesktopActions) OpenFiles(allowMultiple bool, extensions []string) ([]string, error) {
	opts := mygo.OpenDialogOptions{Parent: a.win, Multiple: allowMultiple}
	if len(extensions) > 0 {
		opts.Filters = []mygo.FileFilter{{Name: "Files", Extensions: extensions}}
	}
	return mygo.Dialog.Open(opts)
}

func (a *mygoDesktopActions) OpenFolder() (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{Parent: a.win, Directory: true})
	if err != nil || len(paths) == 0 {
		return "", err
	}
	return paths[0], nil
}

func (a *mygoDesktopActions) SaveFile(suggestedName string, extensions []string) (string, error) {
	opts := mygo.SaveDialogOptions{Parent: a.win, DefaultPath: suggestedName}
	if len(extensions) > 0 {
		opts.Filters = []mygo.FileFilter{{Name: "Files", Extensions: extensions}}
	}
	return mygo.Dialog.Save(opts)
}

func (a *mygoDesktopActions) ShowAlert(message string) error {
	_, err := mygo.Dialog.Message(mygo.MessageOptions{Parent: a.win, Title: "痕迹 AI", Message: message})
	return err
}

func (a *mygoDesktopActions) OpenExternal(rawURL string) error {
	return mygo.Shell.OpenExternal(rawURL)
}

func (a *mygoDesktopActions) WriteClipboardText(text string) error {
	mygo.Clipboard.WriteText(text)
	return nil
}

// BridgeStatus is pushed to the companion frontend whenever Photoshop connection/state updates.
type BridgeStatus struct {
	Connected      bool   `json:"connected"`
	PSVersion      string `json:"psVersion,omitempty"`
	BridgeVersion  string `json:"bridgeVersion,omitempty"`
	BridgeOutdated bool   `json:"bridgeOutdated,omitempty"`
	Displaced      bool   `json:"displaced,omitempty"`
	Error          string `json:"error,omitempty"`
	Theme          string `json:"theme,omitempty"`
	Locale         string `json:"locale,omitempty"`
	DockEdge       string `json:"dockEdge,omitempty"`
	Collapsed      bool   `json:"collapsed,omitempty"`
}

// PsEventPayload carries a real-time Photoshop event pushed from HenjiBridge.8li.
type PsEventPayload struct {
	Event      string         `json:"event"`
	Descriptor map[string]any `json:"descriptor,omitempty"`
	State      any            `json:"state,omitempty"`
}

// InitInfo is returned once on boot to hydrate synchronous desktop shims before host code runs.
type InitInfo struct {
	Platform           string            `json:"platform"`
	Arch               string            `json:"arch"`
	Locale             string            `json:"locale"`
	HomeDir            string            `json:"homeDir"`
	DataDir            string            `json:"dataDir"`
	TempDir            string            `json:"tempDir"`
	SharedInstallerDir string            `json:"sharedInstallerDir"`
	Prefs              map[string]string `json:"prefs"`
	ProxyBaseURL       string            `json:"proxyBaseUrl"`
	ProxyToken         string            `json:"proxyToken"`
	BridgeStatus       BridgeStatus      `json:"bridgeStatus"`
	PSState            any               `json:"psState,omitempty"`
}

// FsEntryInfo describes a file or folder returned to the desktop localFileSystem shim.
type FsEntryInfo struct {
	Name       string `json:"name"`
	NativePath string `json:"nativePath"`
	IsFile     bool   `json:"isFile"`
	IsFolder   bool   `json:"isFolder"`
	Size       int64  `json:"size"`
}

// CapturePixelsResponse is the JSON-friendly wire result for PsCapturePixels.
type CapturePixelsResponse struct {
	Width        int                  `json:"width"`
	Height       int                  `json:"height"`
	Components   int                  `json:"components"`
	SourceBounds psbridge.PixelBounds `json:"sourceBounds"`
	DataBase64   string               `json:"dataBase64"`
	HasSelection bool                 `json:"hasSelection"`
}

// PlaceCompoundRequest drives one-step color-accurate Smart Object placement inside host.jsx.
type PlaceCompoundRequest struct {
	DocumentID         int        `json:"documentId"`
	ImageBase64        string     `json:"imageBase64"`
	ImagePath          string     `json:"imagePath,omitempty"`
	Extension          string     `json:"extension,omitempty"`
	Bounds             [4]float64 `json:"bounds"`
	FitMode            string     `json:"fitMode,omitempty"`
	LayerName          string     `json:"layerName,omitempty"`
	LayerColor         string     `json:"layerColor,omitempty"`
	HistoryName        string     `json:"historyName,omitempty"`
	MaskMode           string     `json:"maskMode,omitempty"`
	Feather            float64    `json:"feather,omitempty"`
	MaskBase64         string     `json:"maskBase64,omitempty"`
	MaskWidth          int        `json:"maskWidth,omitempty"`
	MaskHeight         int        `json:"maskHeight,omitempty"`
	MaskBounds         *[4]float64 `json:"maskBounds,omitempty"`
	ExpandPixels       float64    `json:"expandPixels,omitempty"`
	ContractPixels     float64    `json:"contractPixels,omitempty"`
	ReplaceLayerID     int        `json:"replaceLayerId,omitempty"`
	ArtboardID         int        `json:"artboardId,omitempty"`
	ClearSelection     *bool      `json:"clearSelection,omitempty"`
	RestorePreviousDoc bool       `json:"restorePreviousDoc,omitempty"`
}

// PlaceLayerStackItem describes one layer in an atomic multi-layer stack import.
type PlaceLayerStackItem struct {
	Name                 string      `json:"name"`
	LocalAssetFile       string      `json:"localAssetFile,omitempty"`
	ImageURL             string      `json:"imageUrl,omitempty"`
	ImagePath            string      `json:"imagePath,omitempty"`
	ImageBase64          string      `json:"imageBase64,omitempty"`
	Extension            string      `json:"extension,omitempty"`
	Bounds               [4]float64  `json:"bounds"`
	FitMode              string      `json:"fitMode,omitempty"`
	ExpectedNativeWidth  int         `json:"expectedNativeWidth,omitempty"`
	ExpectedNativeHeight int         `json:"expectedNativeHeight,omitempty"`
	BlendMode            string      `json:"blendMode,omitempty"`
	Opacity              *float64    `json:"opacity,omitempty"`
	Visible              *bool       `json:"visible,omitempty"`
	MaskBase64           string      `json:"maskBase64,omitempty"`
	MaskWidth            int         `json:"maskWidth,omitempty"`
	MaskHeight           int         `json:"maskHeight,omitempty"`
	MaskBounds           *[4]float64 `json:"maskBounds,omitempty"`
}

// PlaceLayerStackRequest drives one-step multi-layer group import inside host.jsx.
type PlaceLayerStackRequest struct {
	DocumentID         int                   `json:"documentId"`
	GroupName          string                `json:"groupName"`
	CheckDocSize       bool                  `json:"checkDocSize,omitempty"`
	ExpectedDocWidth   int                   `json:"expectedDocWidth,omitempty"`
	ExpectedDocHeight  int                   `json:"expectedDocHeight,omitempty"`
	ArtboardID         int                   `json:"artboardId,omitempty"`
	AllowedHttpOrigins []string              `json:"allowedHttpOrigins,omitempty"`
	Layers             []PlaceLayerStackItem `json:"layers"`
}

// PutMaskRequest writes an 8-bit grayscale mask into a Photoshop selection or layer mask.
type PutMaskRequest struct {
	DocumentID  int        `json:"documentId"`
	LayerID     int        `json:"layerId,omitempty"`
	MaskBase64  string     `json:"maskBase64"`
	Width       int        `json:"width"`
	Height      int        `json:"height"`
	Components  int        `json:"components,omitempty"`
	Bounds      [4]float64 `json:"bounds"`
	CommandName string     `json:"commandName,omitempty"`
}

var (
	StatusEvent  = mygo.NewEvent[BridgeStatus]("ps:status")
	PsEventBus   = mygo.NewEvent[PsEventPayload]("ps:event")
	errPSOffline = errors.New("未连接 Photoshop")
)

// Options configures a HostService instance.
type Options struct {
	ConfigDir          string
	DataDir            string
	TempDir            string
	SharedInstallerDir    string
	HomeDir               string
	BridgeSocketDir       string
	Locale                string
	LocaleFunc         func() string
	Proxy              *Proxy
	HTTPClient         *http.Client
	Secrets            SecretBackend
	Actions            DesktopActions
	EmitStatus            func(BridgeStatus)
	EmitPsEvent           func(PsEventPayload)
	ExtensionRunner       ExtensionRunner
	ExtensionToastHandler func(extID, message, kind string)
}

// HostService exposes all desktop OS & Photoshop bridge capabilities to the companion WebView.
type HostService struct {
	configDir          string
	dataDir            string
	tempDir            string
	sharedInstallerDir string
	homeDir            string
	bridgeSocketDir    string
	locale             string
	localeFunc         func() string
	proxy              *Proxy
	httpClient         *http.Client
	secrets            SecretBackend
	actions            DesktopActions
	emitStatus         func(BridgeStatus)
	emitPsEvent        func(PsEventPayload)

	prefsMu             sync.Mutex
	prefs               map[string]string
	jsSyncedPrefs       map[string]string
	prefsDiskStamp      string
	prefsExternalDirty  bool
	secretRevsDiskStamp string
	jsSyncedSecretRevs  map[string]string
	secretKeysMu        sync.Mutex
	secretKeys          map[string]bool

	grantsMu      sync.RWMutex
	grantedPaths  map[string]bool // granted files or folders from native dialogs
	folderTokens  map[string]string

	extState extHostState

	// emitMu serializes bridge status/event callbacks and ReplayBridgeState.
	// Always acquire emitMu before psMu.
	emitMu sync.Mutex

	psMu        sync.Mutex
	host        *psbridge.Host
	win         *mygo.Window
	follower    *follow.Follower
	onPsExit    func()
	dockEdge    string
	collapsed   bool
	status      BridgeStatus
	hasStatus   bool
	lastState   any
	stateSeq    uint64
	reconnectCh chan struct{}
	stopCh      chan struct{}
	stopOnce    sync.Once
	loopWg      sync.WaitGroup
}

// NewHostService creates a HostService with defaults rooted under os.UserConfigDir()/HenjiAI/companion.
func NewHostService(opts Options) (*HostService, error) {
	homeDir := opts.HomeDir
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	userCfg, err := os.UserConfigDir()
	if err != nil && opts.ConfigDir == "" {
		return nil, err
	}
	configDir := opts.ConfigDir
	if configDir == "" {
		configDir = filepath.Join(userCfg, "HenjiAI", "companion")
	}
	dataDir := opts.DataDir
	if dataDir == "" {
		dataDir = filepath.Join(configDir, "data")
	}
	sharedDir := opts.SharedInstallerDir
	if sharedDir == "" {
		sharedDir = filepath.Join(userCfg, "HenjiAI-PS-Installer")
	}
	tempDir := opts.TempDir
	if tempDir == "" {
		tempDir, err = os.MkdirTemp("", "henji-companion-work-")
		if err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, err
	}

	secrets := opts.Secrets
	if secrets == nil {
		secrets = defaultSecretBackend(configDir)
	}
	emitStatus := opts.EmitStatus
	if emitStatus == nil {
		emitStatus = func(s BridgeStatus) { _ = StatusEvent.Broadcast(s) }
	}
	emitPsEvent := opts.EmitPsEvent
	if emitPsEvent == nil {
		emitPsEvent = func(ev PsEventPayload) { _ = PsEventBus.Broadcast(ev) }
	}
	locale := opts.Locale
	if locale == "" {
		locale = "zh-CN"
	}

	s := &HostService{
		configDir:          configDir,
		dataDir:            dataDir,
		tempDir:            tempDir,
		sharedInstallerDir: sharedDir,
		homeDir:            homeDir,
		bridgeSocketDir:    opts.BridgeSocketDir,
		locale:             locale,
		localeFunc:         opts.LocaleFunc,
		proxy:              opts.Proxy,
		httpClient:         opts.HTTPClient,
		secrets:            secrets,
		actions:            opts.Actions,
		emitStatus:         emitStatus,
		emitPsEvent:        emitPsEvent,
		prefs:              map[string]string{},
		jsSyncedPrefs:      map[string]string{},
		jsSyncedSecretRevs: map[string]string{},
		secretKeys:         map[string]bool{},
		grantedPaths:       map[string]bool{},
		folderTokens:       map[string]string{},
		reconnectCh:        make(chan struct{}, 1),
		stopCh:             make(chan struct{}),
	}
	s.extState.init(opts.ExtensionRunner, opts.ExtensionToastHandler)
	prefsPath := filepath.Join(configDir, "prefs.json")
	if loadedPrefs, rerr := jsonstore.ReadMap(prefsPath); rerr == nil {
		s.prefs = loadedPrefs
		s.jsSyncedPrefs = cloneStringMap(loadedPrefs)
	}
	s.prefsDiskStamp, _ = jsonstore.FileStamp(prefsPath)
	secretRevsPath := filepath.Join(configDir, "secret-revs.json")
	if loadedRevs, rerr := jsonstore.ReadMap(secretRevsPath); rerr == nil {
		s.jsSyncedSecretRevs = loadedRevs
	}
	s.secretRevsDiskStamp, _ = jsonstore.FileStamp(secretRevsPath)
	if loadedKeys, rerr := jsonstore.ReadStringSet(filepath.Join(configDir, "secret-keys.json")); rerr == nil {
		s.secretKeys = loadedKeys
	}
	s.loadJSON(filepath.Join(configDir, "folder-tokens.json"), &s.folderTokens)
	for _, p := range s.folderTokens {
		s.grantedPaths[normPath(p)] = true
	}
	if s.proxy != nil {
		s.proxy.SetHistoryDir(filepath.Join(s.dataDir, "task-history-v3"))
	}
	return s, nil
}

// ConfigDir returns the companion configuration directory path.
func (s *HostService) ConfigDir() string { return s.configDir }

// DataDir returns the companion data directory path.
func (s *HostService) DataDir() string { return s.dataDir }

// HistoryDir returns the sandboxed task-history asset directory path.
func (s *HostService) HistoryDir() string {
	return filepath.Clean(filepath.Join(s.dataDir, "task-history-v3"))
}

// AttachWindow binds the MyGo window to native dialog actions and focus management.
func (s *HostService) AttachWindow(win *mygo.Window) {
	s.psMu.Lock()
	s.win = win
	if s.actions == nil {
		s.actions = &mygoDesktopActions{win: win}
	} else if ma, ok := s.actions.(*mygoDesktopActions); ok {
		ma.win = win
	}
	s.psMu.Unlock()
}

func (s *HostService) desktopActions() DesktopActions {
	s.psMu.Lock()
	a := s.actions
	s.psMu.Unlock()
	return a
}

// AttachFollower binds the native window follower so RPCs can focus Photoshop cleanly.
func (s *HostService) AttachFollower(f *follow.Follower) {
	s.psMu.Lock()
	s.follower = f
	s.psMu.Unlock()
}

// SetOnPhotoshopExit registers a callback fired when a previously connected Photoshop
// exits and the user enabled "Close when Photoshop exits".
func (s *HostService) SetOnPhotoshopExit(fn func()) {
	s.psMu.Lock()
	s.onPsExit = fn
	s.psMu.Unlock()
}

// ExitWithPhotoshop reports whether the companion should close automatically when Photoshop exits.
func (s *HostService) ExitWithPhotoshop() bool {
	s.prefsMu.Lock()
	v := s.prefs["companion.exitWithPhotoshop"]
	s.prefsMu.Unlock()
	return v == "1" || strings.EqualFold(v, "true")
}

// SetExitWithPhotoshop persists the "Close when Photoshop exits" preference.
func (s *HostService) SetExitWithPhotoshop(enabled bool) {
	val := "0"
	if enabled {
		val = "1"
	}
	_ = s.PrefSet("companion.exitWithPhotoshop", val)
}

// FocusPhotoshop returns keyboard focus to Photoshop's main window when connected.
func (s *HostService) FocusPhotoshop() {
	s.psMu.Lock()
	f := s.follower
	s.psMu.Unlock()
	if f != nil {
		f.FocusHost()
	}
}

// ActivateTextInput activates the companion window only when it is not yet foreground,
// returning true when an activation transition occurred so JS knows whether to re-focus DOM.
func (s *HostService) ActivateTextInput() bool {
	s.psMu.Lock()
	f := s.follower
	w := s.win
	s.psMu.Unlock()
	if f == nil {
		return false
	}
	changed := f.ActivateForTextInput()
	if changed && w != nil {
		w.Focus()
	}
	return changed
}

// RestorePhotoshopFocus re-enables non-activating mode and returns foreground activation to
// Photoshop if the companion is currently foreground, keeping PS selection marching ants visible.
func (s *HostService) RestorePhotoshopFocus() {
	s.psMu.Lock()
	f := s.follower
	s.psMu.Unlock()
	if f != nil {
		f.RestoreHostFocus()
	}
}

// ToggleDock snaps the companion window to Photoshop's nearest edge when floating, or detaches when docked.
func (s *HostService) ToggleDock() {
	s.psMu.Lock()
	f := s.follower
	s.psMu.Unlock()
	if f != nil {
		f.ToggleDock()
	}
}

// IsCollapsed reports whether the companion window is currently shrunk into floating ball mode.
func (s *HostService) IsCollapsed() bool {
	s.psMu.Lock()
	c := s.collapsed
	s.psMu.Unlock()
	return c
}

// SetCollapsed toggles between the full panel and a compact circular floating ball.
func (s *HostService) SetCollapsed(collapsed bool) bool {
	s.psMu.Lock()
	f := s.follower
	w := s.win
	s.psMu.Unlock()
	if f == nil {
		return false
	}
	const ballDip = 52
	var actual bool
	if collapsed {
		if w != nil {
			w.SetMinimumSize(ballDip, ballDip)
		}
		// Collapse via follower FIRST so applyCollapsedPopupStyle snapshots WS_THICKFRAME
		// before SetResizable(false) strips it.
		actual = f.SetCollapsed(true, ballDip)
		if actual && w != nil {
			w.SetResizable(false)
			w.SetHasShadow(false)
		} else if !actual && w != nil {
			w.SetResizable(true)
			w.SetHasShadow(true)
			w.SetMinimumSize(300, 460)
		}
	} else {
		actual = f.SetCollapsed(false, ballDip)
		if !actual && w != nil {
			w.SetResizable(true)
			w.SetHasShadow(true)
			w.SetMinimumSize(300, 460)
		}
	}
	s.emitMu.Lock()
	s.psMu.Lock()
	s.collapsed = actual
	st := s.status
	st.Collapsed = actual
	st.DockEdge = s.dockEdge
	s.status = st
	s.psMu.Unlock()
	s.emitStatus(st)
	s.emitMu.Unlock()
	return actual
}

// BeginBallDrag starts dragging the collapsed floating ball without stealing Photoshop focus.
func (s *HostService) BeginBallDrag() {
	s.psMu.Lock()
	f := s.follower
	s.psMu.Unlock()
	if f != nil {
		f.BeginBallDrag()
	}
}

// UpdateBallDrag updates the collapsed floating ball position to follow the cursor.
func (s *HostService) UpdateBallDrag() {
	s.psMu.Lock()
	f := s.follower
	s.psMu.Unlock()
	if f != nil {
		f.UpdateBallDrag()
	}
}

// EndBallDrag completes dragging the floating ball and clamps it onto visible monitors.
func (s *HostService) EndBallDrag() {
	s.psMu.Lock()
	f := s.follower
	s.psMu.Unlock()
	if f != nil {
		f.EndBallDrag()
	}
}

// SetDockEdge updates the live docked edge indicator and notifies the frontend titlebar.
func (s *HostService) SetDockEdge(edge string) {
	s.emitMu.Lock()
	s.psMu.Lock()
	s.dockEdge = edge
	st := s.status
	st.DockEdge = edge
	s.status = st
	s.psMu.Unlock()
	s.emitStatus(st)
	s.emitMu.Unlock()
}

// ReconnectBridge wakes the bridge loop immediately after takeover (henjiReplaced) or disconnect.
func (s *HostService) ReconnectBridge() {
	select {
	case s.reconnectCh <- struct{}{}:
	default:
	}
}

// LoadWindowState reads persisted companion window size, position, and dock preference.
func (s *HostService) LoadWindowState() follow.WindowState {
	var st follow.WindowState
	s.loadJSON(filepath.Join(s.configDir, "window-state.json"), &st)
	return st
}

// SaveWindowState persists companion window size, position, and dock preference atomically.
func (s *HostService) SaveWindowState(st follow.WindowState) {
	_ = writeJSONAtomic(filepath.Join(s.configDir, "window-state.json"), st)
}

// SetHost injects an active psbridge.Host directly (primarily for testing).
func (s *HostService) SetHost(host *psbridge.Host) {
	s.psMu.Lock()
	s.host = host
	s.psMu.Unlock()
}

// Cleanup stops background loops, closes any active bridge socket, and removes the session temp dir.
func (s *HostService) Cleanup() {
	s.stopOnce.Do(func() {
		if s.stopCh != nil {
			close(s.stopCh)
		}
	})
	s.CancelAllExtensionCalls()
	s.psMu.Lock()
	host := s.host
	s.host = nil
	s.psMu.Unlock()
	if host != nil && host.Client != nil {
		host.Client.Close()
	}
	s.loopWg.Wait()
	if s.tempDir != "" {
		_ = os.RemoveAll(s.tempDir)
	}
}

func (s *HostService) loadJSON(path string, dst any) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	_ = json.Unmarshal(raw, dst)
}

func writeJSONAtomic(path string, v any) error {
	return jsonstore.WriteJSONAtomic(path, v)
}

func cloneStringMap(src map[string]string) map[string]string {
	cp := make(map[string]string, len(src))
	for k, v := range src {
		cp[k] = v
	}
	return cp
}

func stringMapsEqual(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if bv, ok := b[k]; !ok || bv != v {
			return false
		}
	}
	return true
}

// Init returns initial desktop environment metadata, preferences, proxy config, and Photoshop status.
func (s *HostService) Init() InitInfo {
	s.prefsMu.Lock()
	prefsPath := filepath.Join(s.configDir, "prefs.json")
	if stamp, err := jsonstore.FileStamp(prefsPath); err == nil && (stamp != s.prefsDiskStamp || s.prefsExternalDirty) {
		if disk, rerr := jsonstore.ReadMap(prefsPath); rerr == nil {
			s.prefs = disk
			s.prefsDiskStamp = stamp
		}
	}
	prefsCopy := cloneStringMap(s.prefs)
	s.jsSyncedPrefs = cloneStringMap(s.prefs)
	s.prefsExternalDirty = false
	secretRevsPath := s.secretRevsPath()
	if revStamp, err := jsonstore.FileStamp(secretRevsPath); err == nil {
		if diskRevs, rerr := jsonstore.ReadMap(secretRevsPath); rerr == nil {
			s.jsSyncedSecretRevs = cloneStringMap(diskRevs)
		}
		s.secretRevsDiskStamp = revStamp
	}
	s.prefsMu.Unlock()

	s.psMu.Lock()
	st := s.status
	st.DockEdge = s.dockEdge
	st.Collapsed = s.collapsed
	psState := s.lastState
	s.psMu.Unlock()

	locale := st.Locale
	if locale == "" && s.localeFunc != nil {
		locale = strings.TrimSpace(s.localeFunc())
	}
	if locale == "" {
		locale = s.locale
	}

	var proxyURL, proxyToken string
	if s.proxy != nil {
		proxyURL = s.proxy.BaseURL()
		proxyToken = s.proxy.Token()
	}
	return InitInfo{
		Platform:           nodePlatform(runtime.GOOS),
		Arch:               nodeArch(runtime.GOARCH),
		Locale:             locale,
		HomeDir:            s.homeDir,
		DataDir:            s.dataDir,
		TempDir:            s.tempDir,
		SharedInstallerDir: s.sharedInstallerDir,
		Prefs:              prefsCopy,
		ProxyBaseURL:       proxyURL,
		ProxyToken:         proxyToken,
		BridgeStatus:       st,
		PSState:            psState,
	}
}

func nodePlatform(goos string) string {
	switch goos {
	case "windows":
		return "win32"
	case "darwin":
		return "darwin"
	default:
		return goos
	}
}

func nodeArch(goarch string) string {
	switch goarch {
	case "amd64":
		return "x64"
	case "arm64":
		return "arm64"
	default:
		return goarch
	}
}

// --- Preferences (uxp.storage.localStorage) ---

// PrefSyncDiff carries external prefs.json and secret revision changes detected since
// the main JS runtime last synced. Secret values never travel through this struct—only key names.
type PrefSyncDiff struct {
	Changed            bool              `json:"changed"`
	Set                map[string]string `json:"set,omitempty"`
	Removed            []string          `json:"removed,omitempty"`
	InvalidatedSecrets []string          `json:"invalidatedSecrets,omitempty"`
}

func (s *HostService) prefsPath() string {
	return filepath.Join(s.configDir, "prefs.json")
}

func (s *HostService) secretKeysPath() string {
	return filepath.Join(s.configDir, "secret-keys.json")
}

func (s *HostService) secretRevsPath() string {
	return filepath.Join(s.configDir, "secret-revs.json")
}

func (s *HostService) PrefSet(key, value string) error {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()
	latest, stamp, err := jsonstore.UpdateMap(s.prefsPath(), jsonstore.DefaultLockTimeout, func(disk map[string]string) (bool, error) {
		if cur, ok := disk[key]; ok && cur == value {
			return false, nil
		}
		disk[key] = value
		return true, nil
	})
	if err != nil {
		return err
	}
	s.jsSyncedPrefs[key] = value
	s.prefs = latest
	s.prefsDiskStamp = stamp
	s.prefsExternalDirty = !stringMapsEqual(s.prefs, s.jsSyncedPrefs)
	return nil
}

func (s *HostService) PrefRemove(key string) error {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()
	latest, stamp, err := jsonstore.UpdateMap(s.prefsPath(), jsonstore.DefaultLockTimeout, func(disk map[string]string) (bool, error) {
		if _, ok := disk[key]; !ok {
			return false, nil
		}
		delete(disk, key)
		return true, nil
	})
	if err != nil {
		return err
	}
	delete(s.jsSyncedPrefs, key)
	s.prefs = latest
	s.prefsDiskStamp = stamp
	s.prefsExternalDirty = !stringMapsEqual(s.prefs, s.jsSyncedPrefs)
	return nil
}

func (s *HostService) PrefClear() error {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()
	stamp, _, err := jsonstore.ResetMap(s.prefsPath(), jsonstore.DefaultLockTimeout)
	if err != nil {
		return err
	}
	s.prefs = map[string]string{}
	s.jsSyncedPrefs = map[string]string{}
	s.prefsDiskStamp = stamp
	s.prefsExternalDirty = false
	return nil
}

// PrefPollChanges checks whether another process updated prefs.json or secret-revs.json and
// returns only the keys that differ from the main JS runtime's last synced snapshot.
// Self-writes update prefsDiskStamp and jsSyncedPrefs synchronously so they never trigger a feedback loop.
// Secret values never pass through PrefPollChanges—only changed secret key names are reported.
func (s *HostService) PrefPollChanges() PrefSyncDiff {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()

	var setMap map[string]string
	var removed []string

	if stamp, err := jsonstore.FileStamp(s.prefsPath()); err == nil && (s.prefsExternalDirty || stamp != s.prefsDiskStamp) {
		disk, rerr := jsonstore.ReadMap(s.prefsPath())
		if rerr != nil {
			// Never wipe or overwrite a corrupted/unreadable prefs.json; wait until next stat change.
			s.prefsDiskStamp = stamp
			s.prefsExternalDirty = false
		} else {
			setMap = map[string]string{}
			for k, v := range disk {
				if prev, ok := s.jsSyncedPrefs[k]; !ok || prev != v {
					setMap[k] = v
				}
			}
			for k := range s.jsSyncedPrefs {
				if _, ok := disk[k]; !ok {
					removed = append(removed, k)
				}
			}
			sort.Strings(removed)

			s.prefs = cloneStringMap(disk)
			s.jsSyncedPrefs = cloneStringMap(disk)
			s.prefsDiskStamp = stamp
			s.prefsExternalDirty = false
		}
	}

	var invalidatedSecrets []string
	if revStamp, err := jsonstore.FileStamp(s.secretRevsPath()); err == nil && revStamp != s.secretRevsDiskStamp {
		diskRevs, rerr := jsonstore.ReadMap(s.secretRevsPath())
		if rerr != nil {
			s.secretRevsDiskStamp = revStamp
		} else {
			for k, v := range diskRevs {
				if prev, ok := s.jsSyncedSecretRevs[k]; !ok || prev != v {
					invalidatedSecrets = append(invalidatedSecrets, k)
				}
			}
			for k := range s.jsSyncedSecretRevs {
				if _, ok := diskRevs[k]; !ok {
					invalidatedSecrets = append(invalidatedSecrets, k)
				}
			}
			sort.Strings(invalidatedSecrets)
			s.jsSyncedSecretRevs = cloneStringMap(diskRevs)
			s.secretRevsDiskStamp = revStamp
		}
	}

	if len(setMap) == 0 {
		setMap = nil
	}
	if len(setMap) == 0 && len(removed) == 0 && len(invalidatedSecrets) == 0 {
		return PrefSyncDiff{}
	}
	return PrefSyncDiff{
		Changed:            true,
		Set:                setMap,
		Removed:            removed,
		InvalidatedSecrets: invalidatedSecrets,
	}
}

// --- Secrets (uxp.storage.secureStorage backed by mygo.Secrets) ---

func (s *HostService) SecretGet(key string) (string, error) {
	if strings.TrimSpace(key) == "" {
		return "", nil
	}
	val, err := s.secrets.Get(key)
	if err != nil {
		if errors.Is(err, mygo.ErrSecretNotFound) {
			return "", nil
		}
		return "", err
	}
	return base64.StdEncoding.EncodeToString(val), nil
}

func (s *HostService) SecretSet(key, valueBase64 string) error {
	if strings.TrimSpace(key) == "" {
		return errors.New("empty secret key")
	}
	raw, err := base64.StdEncoding.DecodeString(valueBase64)
	if err != nil {
		return err
	}
	s.secretKeysMu.Lock()
	defer s.secretKeysMu.Unlock()
	if err := s.secrets.Set(key, raw); err != nil {
		return err
	}
	list, err := jsonstore.UpdateStringSet(s.secretKeysPath(), jsonstore.DefaultLockTimeout, func(keys map[string]bool) (bool, error) {
		if keys[key] {
			return false, nil
		}
		keys[key] = true
		return true, nil
	})
	if err != nil {
		return err
	}
	s.replaceSecretKeysLocked(list)
	return nil
}

func (s *HostService) SecretRemove(key string) error {
	if strings.TrimSpace(key) == "" {
		return nil
	}
	s.secretKeysMu.Lock()
	defer s.secretKeysMu.Unlock()
	err := s.secrets.Delete(key)
	if err != nil && !errors.Is(err, mygo.ErrSecretNotFound) {
		return err
	}
	list, uerr := jsonstore.UpdateStringSet(s.secretKeysPath(), jsonstore.DefaultLockTimeout, func(keys map[string]bool) (bool, error) {
		if !keys[key] {
			return false, nil
		}
		delete(keys, key)
		return true, nil
	})
	if uerr != nil {
		return uerr
	}
	s.replaceSecretKeysLocked(list)
	return nil
}

func (s *HostService) SecretClear() error {
	s.secretKeysMu.Lock()
	defer s.secretKeysMu.Unlock()

	diskKeys, rerr := jsonstore.ReadStringSet(s.secretKeysPath())
	if rerr != nil {
		return rerr
	}
	allKeys := make(map[string]bool, len(s.secretKeys)+len(diskKeys))
	for k := range s.secretKeys {
		allKeys[k] = true
	}
	for k := range diskKeys {
		allKeys[k] = true
	}
	// Ensure both RunningHub site keys are always cleared even if omitted from secret-keys.json.
	for _, k := range []string{
		"api_key_runninghub",
		"api_key_runninghub-intl",
		"llm_api_key_runninghub",
		"llm_api_key_runninghub-intl",
	} {
		allKeys[k] = true
	}

	var firstErr error
	deleted := map[string]bool{}
	for k := range allKeys {
		err := s.secrets.Delete(k)
		if err != nil && !errors.Is(err, mygo.ErrSecretNotFound) {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		deleted[k] = true
	}

	list, uerr := jsonstore.UpdateStringSet(s.secretKeysPath(), jsonstore.DefaultLockTimeout, func(keys map[string]bool) (bool, error) {
		changed := false
		for k := range deleted {
			if keys[k] {
				delete(keys, k)
				changed = true
			}
		}
		return changed, nil
	})
	if uerr != nil {
		if firstErr == nil {
			firstErr = uerr
		}
		return firstErr
	}
	s.replaceSecretKeysLocked(list)
	return firstErr
}

func (s *HostService) replaceSecretKeysLocked(list []string) {
	next := make(map[string]bool, len(list))
	for _, k := range list {
		if strings.TrimSpace(k) != "" {
			next[k] = true
		}
	}
	s.secretKeys = next
}

// --- Sandboxed Filesystem (uxp.storage.localFileSystem) ---

func normPath(p string) string {
	clean := filepath.Clean(strings.TrimSpace(p))
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

func isWithinDir(baseDir, candidate string) bool {
	nb := normPath(baseDir)
	nc := normPath(candidate)
	if nb == nc {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(nb, sep) {
		nb += sep
	}
	return strings.HasPrefix(nc, nb)
}

func (s *HostService) assertPathAllowed(rawPath string, write bool) (string, error) {
	p := strings.TrimSpace(rawPath)
	if p == "" {
		return "", errors.New("path is empty")
	}
	abs, err := filepath.Abs(filepath.Clean(p))
	if err != nil {
		return "", err
	}
	if isWithinDir(s.dataDir, abs) || isWithinDir(s.tempDir, abs) || isWithinDir(s.sharedInstallerDir, abs) {
		return abs, nil
	}
	// Allow parent of sharedInstallerDir ONLY when creating HenjiAI-PS-Installer itself.
	if !write && normPath(filepath.Dir(s.sharedInstallerDir)) == normPath(abs) {
		return abs, nil
	}
	s.grantsMu.RLock()
	defer s.grantsMu.RUnlock()
	for g := range s.grantedPaths {
		if isWithinDir(g, abs) {
			return abs, nil
		}
	}
	return "", fmt.Errorf("访问路径超出沙箱范围：%s", abs)
}

func (s *HostService) grantPath(p string) {
	if strings.TrimSpace(p) == "" {
		return
	}
	s.grantsMu.Lock()
	s.grantedPaths[normPath(p)] = true
	s.grantsMu.Unlock()
}

func fileURLToNativePath(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if !strings.HasPrefix(strings.ToLower(s), "file:") {
		return s, nil
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", err
	}
	p, err := url.PathUnescape(u.Path)
	if err != nil {
		return "", err
	}
	if runtime.GOOS == "windows" && len(p) >= 3 && p[0] == '/' && p[2] == ':' {
		p = p[1:]
	}
	return filepath.FromSlash(p), nil
}

func entryInfoFromStat(abs string, info os.FileInfo) FsEntryInfo {
	return FsEntryInfo{
		Name:       filepath.Base(abs),
		NativePath: abs,
		IsFile:     !info.IsDir(),
		IsFolder:   info.IsDir(),
		Size:       info.Size(),
	}
}

func (s *HostService) FsResolveEntry(pathOrURL string) (*FsEntryInfo, error) {
	native, err := fileURLToNativePath(pathOrURL)
	if err != nil {
		return nil, err
	}
	abs, err := s.assertPathAllowed(native, false)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(abs)
	if err != nil {
		return nil, err
	}
	out := entryInfoFromStat(abs, info)
	return &out, nil
}

func (s *HostService) FsList(dirPath string) ([]FsEntryInfo, error) {
	abs, err := s.assertPathAllowed(dirPath, false)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(abs)
	if err != nil {
		return nil, err
	}
	out := make([]FsEntryInfo, 0, len(entries))
	for _, e := range entries {
		info, err := e.Info()
		if err != nil {
			continue
		}
		out = append(out, entryInfoFromStat(filepath.Join(abs, e.Name()), info))
	}
	return out, nil
}

func (s *HostService) FsStat(path string) (*FsEntryInfo, error) {
	abs, err := s.assertPathAllowed(path, false)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(abs)
	if err != nil {
		return nil, err
	}
	out := entryInfoFromStat(abs, info)
	return &out, nil
}

func (s *HostService) FsReadText(path string) (string, error) {
	abs, err := s.assertPathAllowed(path, false)
	if err != nil {
		return "", err
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

func (s *HostService) FsReadBinaryBytes(path string) ([]byte, error) {
	abs, err := s.assertPathAllowed(path, false)
	if err != nil {
		return nil, err
	}
	return os.ReadFile(abs)
}

func (s *HostService) FsReadBinary(path string) (string, error) {
	raw, err := s.FsReadBinaryBytes(path)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}

func (s *HostService) FsWriteText(path, content string, appendMode bool) error {
	abs, err := s.assertPathAllowed(path, true)
	if err != nil {
		return err
	}
	return writeFileBytes(abs, []byte(content), appendMode)
}

func (s *HostService) FsWriteBinaryBytes(path string, raw []byte, appendMode bool) error {
	abs, err := s.assertPathAllowed(path, true)
	if err != nil {
		return err
	}
	return writeFileBytes(abs, raw, appendMode)
}

func (s *HostService) FsWriteBinary(path, dataBase64 string, appendMode bool) error {
	abs, err := s.assertPathAllowed(path, true)
	if err != nil {
		return err
	}
	raw, err := base64.StdEncoding.DecodeString(dataBase64)
	if err != nil {
		return err
	}
	return writeFileBytes(abs, raw, appendMode)
}

func writeFileBytes(abs string, data []byte, appendMode bool) error {
	dir := filepath.Dir(abs)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if appendMode {
		f, err := os.OpenFile(abs, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return err
		}
		_, werr := f.Write(data)
		cerr := f.Close()
		if werr != nil {
			return werr
		}
		return cerr
	}
	// Atomic temp-file + rename so interrupted writes (e.g. window close timeout)
	// can never leave a 0-byte or half-written history.json on disk.
	tmp, err := os.CreateTemp(dir, ".henji-write-*")
	if err != nil {
		return os.WriteFile(abs, data, 0o600)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, abs); err != nil {
		_ = os.Remove(tmpPath)
		return os.WriteFile(abs, data, 0o600)
	}
	return nil
}

func (s *HostService) FsCreateFile(dirPath, name string, overwrite bool) (*FsEntryInfo, error) {
	if name == "" || strings.ContainsAny(name, `/\`) || name == "." || name == ".." {
		return nil, fmt.Errorf("invalid file name %q", name)
	}
	target := filepath.Join(dirPath, name)
	abs, err := s.assertPathAllowed(target, true)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return nil, err
	}
	flags := os.O_CREATE | os.O_WRONLY
	if overwrite {
		flags |= os.O_TRUNC
	} else {
		flags |= os.O_EXCL
	}
	f, err := os.OpenFile(abs, flags, 0o600)
	if err != nil {
		return nil, err
	}
	_ = f.Close()
	info, err := os.Stat(abs)
	if err != nil {
		return nil, err
	}
	out := entryInfoFromStat(abs, info)
	return &out, nil
}

func (s *HostService) FsMkdir(dirPath, name string) (*FsEntryInfo, error) {
	if name == "" || strings.ContainsAny(name, `/\`) || name == "." || name == ".." {
		return nil, fmt.Errorf("invalid folder name %q", name)
	}
	target := filepath.Join(dirPath, name)
	abs, err := s.assertPathAllowed(target, true)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return nil, err
	}
	info, err := os.Stat(abs)
	if err != nil {
		return nil, err
	}
	out := entryInfoFromStat(abs, info)
	return &out, nil
}

func (s *HostService) FsDelete(path string) error {
	abs, err := s.assertPathAllowed(path, true)
	if err != nil {
		return err
	}
	// Never allow deleting the sandbox roots themselves.
	if normPath(abs) == normPath(s.dataDir) || normPath(abs) == normPath(s.tempDir) || normPath(abs) == normPath(s.sharedInstallerDir) {
		return errors.New("refused to delete sandbox root")
	}
	return os.RemoveAll(abs)
}

func (s *HostService) FolderCreateToken(dirPath string) (string, error) {
	abs, err := s.assertPathAllowed(dirPath, false)
	if err != nil {
		return "", err
	}
	targetNorm := normPath(abs)
	s.grantsMu.Lock()
	for existingTok, existingPath := range s.folderTokens {
		if normPath(existingPath) == targetNorm {
			s.grantedPaths[targetNorm] = true
			s.grantsMu.Unlock()
			return existingTok, nil
		}
	}
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		s.grantsMu.Unlock()
		return "", err
	}
	token := hex.EncodeToString(raw[:])
	s.folderTokens[token] = abs
	s.grantedPaths[targetNorm] = true
	_ = writeJSONAtomic(filepath.Join(s.configDir, "folder-tokens.json"), s.folderTokens)
	s.grantsMu.Unlock()
	return token, nil
}

func (s *HostService) FolderResolveToken(token string) (*FsEntryInfo, error) {
	s.grantsMu.RLock()
	p, ok := s.folderTokens[strings.TrimSpace(token)]
	s.grantsMu.RUnlock()
	if !ok {
		return nil, os.ErrNotExist
	}
	info, err := os.Stat(p)
	if err != nil {
		return nil, err
	}
	out := entryInfoFromStat(p, info)
	return &out, nil
}

// --- Native Dialogs, Shell, Clipboard ---

func (s *HostService) DialogOpenFiles(allowMultiple bool, extensions []string) ([]FsEntryInfo, error) {
	actions := s.desktopActions()
	if actions == nil {
		return nil, errors.New("desktop dialogs unavailable")
	}
	defer s.RestorePhotoshopFocus()
	paths, err := actions.OpenFiles(allowMultiple, extensions)
	if err != nil || len(paths) == 0 {
		return nil, err
	}
	out := make([]FsEntryInfo, 0, len(paths))
	for _, p := range paths {
		s.grantPath(p)
		if info, serr := os.Stat(p); serr == nil {
			out = append(out, entryInfoFromStat(p, info))
		}
	}
	return out, nil
}

func (s *HostService) DialogOpenFolder() (*FsEntryInfo, error) {
	actions := s.desktopActions()
	if actions == nil {
		return nil, errors.New("desktop dialogs unavailable")
	}
	defer s.RestorePhotoshopFocus()
	p, err := actions.OpenFolder()
	if err != nil || p == "" {
		return nil, err
	}
	s.grantPath(p)
	info, err := os.Stat(p)
	if err != nil {
		return nil, err
	}
	out := entryInfoFromStat(p, info)
	return &out, nil
}

func (s *HostService) DialogSaveFile(suggestedName string, extensions []string) (*FsEntryInfo, error) {
	actions := s.desktopActions()
	if actions == nil {
		return nil, errors.New("desktop dialogs unavailable")
	}
	defer s.RestorePhotoshopFocus()
	p, err := actions.SaveFile(suggestedName, extensions)
	if err != nil || p == "" {
		return nil, err
	}
	s.grantPath(p)
	return &FsEntryInfo{
		Name:       filepath.Base(p),
		NativePath: p,
		IsFile:     true,
		IsFolder:   false,
	}, nil
}

func (s *HostService) ShowAlert(message string) error {
	actions := s.desktopActions()
	if actions == nil {
		return nil
	}
	return actions.ShowAlert(message)
}

func (s *HostService) OpenExternal(rawURL string) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n\x00") {
		return errors.New("invalid url")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || strings.ToLower(parsed.Scheme) != "https" || parsed.User != nil {
		return errors.New("only https urls are allowed")
	}
	actions := s.desktopActions()
	if actions == nil {
		return nil
	}
	return actions.OpenExternal(parsed.String())
}

func (s *HostService) ClipboardWriteText(text string) error {
	actions := s.desktopActions()
	if actions == nil {
		return errors.New("clipboard unavailable")
	}
	return actions.WriteClipboardText(text)
}

// --- Photoshop Bridge RPCs ---

func (s *HostService) activeHost() (*psbridge.Host, error) {
	s.psMu.Lock()
	defer s.psMu.Unlock()
	if s.host == nil {
		return nil, errPSOffline
	}
	return s.host, nil
}

func (s *HostService) PsFullState(ctx context.Context) (any, error) {
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, refreshLimit)
	defer cancel()
	raw, err := host.RawCall(ctx, "fullState", nil)
	if err != nil {
		return nil, err
	}
	s.psMu.Lock()
	s.lastState = raw
	s.psMu.Unlock()
	return raw, nil
}

func intFromAny(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	default:
		return 0
	}
}

func (s *HostService) activeDocumentIDFromLastState() int {
	s.psMu.Lock()
	raw := s.lastState
	s.psMu.Unlock()
	m, ok := raw.(map[string]any)
	if !ok {
		return 0
	}
	return intFromAny(m["activeDocumentId"])
}

func isSvgOrEmptyPath(p string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(p)))
	return ext == "" || ext == ".svg"
}

func isWebpFile(p string, raw []byte) bool {
	if strings.EqualFold(filepath.Ext(p), ".webp") {
		return true
	}
	return len(raw) >= 12 && string(raw[:4]) == "RIFF" && string(raw[8:12]) == "WEBP"
}

func (s *HostService) docProfileFromLastState(docID int) string {
	s.psMu.Lock()
	defer s.psMu.Unlock()
	m, ok := s.lastState.(map[string]any)
	if !ok {
		return ""
	}
	docs, ok := m["documents"].([]any)
	if !ok {
		return ""
	}
	targetID := docID
	if targetID <= 0 {
		targetID = intFromAny(m["activeDocumentId"])
	}
	for _, rawDoc := range docs {
		dm, ok := rawDoc.(map[string]any)
		if !ok {
			continue
		}
		if intFromAny(dm["id"]) == targetID {
			if p, ok := dm["colorProfileName"].(string); ok {
				return p
			}
		}
	}
	return ""
}

func (s *HostService) docDimensionsFromLastState(docID int) (int, int) {
	s.psMu.Lock()
	defer s.psMu.Unlock()
	m, ok := s.lastState.(map[string]any)
	if !ok {
		return 0, 0
	}
	docs, ok := m["documents"].([]any)
	if !ok {
		return 0, 0
	}
	targetID := docID
	if targetID <= 0 {
		targetID = intFromAny(m["activeDocumentId"])
	}
	for _, rawDoc := range docs {
		dm, ok := rawDoc.(map[string]any)
		if !ok {
			continue
		}
		if intFromAny(dm["id"]) == targetID {
			return intFromAny(dm["width"]), intFromAny(dm["height"])
		}
	}
	return 0, 0
}

// preprocessBatchPlayDescriptors converts raster files referenced by placeEvent /
// placedLayerReplaceContents into document-ICC-matched PNGs so every placement path
// (including auto-alignment, artboards, ComfyUI, upscale, and WebP outputs on PS 2021)
// is color-accurate and PS 2021 compatible.
func (s *HostService) preprocessBatchPlayDescriptors(ctx context.Context, host *psbridge.Host, descriptors []any) ([]any, func()) {
	var cleanups []string
	cleanup := func() {
		for _, dir := range cleanups {
			_ = os.RemoveAll(dir)
		}
	}
	docID := s.activeDocumentIDFromLastState()
	docProfile := s.docProfileFromLastState(docID)
	out := make([]any, len(descriptors))
	copy(out, descriptors)

	for i, item := range out {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		verb, _ := m["_obj"].(string)
		if verb != "placeEvent" && verb != "placedLayerReplaceContents" {
			continue
		}
		nullVal, ok := m["null"].(map[string]any)
		if !ok {
			continue
		}
		rawPath, _ := nullVal["_path"].(string)
		if isSvgOrEmptyPath(rawPath) {
			continue
		}
		abs, err := s.assertPathAllowed(rawPath, false)
		if err != nil {
			continue
		}
		rawImg, err := os.ReadFile(abs)
		if err != nil || len(rawImg) == 0 {
			continue
		}
		dir, err := os.MkdirTemp(s.tempDir, "bp-color-")
		if err != nil {
			continue
		}
		dstPath := filepath.Join(dir, "placed.png")
		if _, _, err := host.PrepareColorAccuratePNGWithProfile(ctx, docID, docProfile, rawImg, dstPath); err != nil {
			_ = os.RemoveAll(dir)
			continue
		}
		cleanups = append(cleanups, dir)
		cloned := make(map[string]any, len(m))
		for k, v := range m {
			cloned[k] = v
		}
		clonedNull := make(map[string]any, len(nullVal))
		for k, v := range nullVal {
			clonedNull[k] = v
		}
		clonedNull["_path"] = filepath.ToSlash(dstPath)
		cloned["null"] = clonedNull
		out[i] = cloned
	}
	return out, cleanup
}

func (s *HostService) PsBatchPlay(ctx context.Context, descriptors []any, withState bool) (any, error) {
	return s.PsBatchPlayWithOptions(ctx, descriptors, withState, "")
}

func (s *HostService) PsBatchPlayWithOptions(ctx context.Context, descriptors []any, withState bool, historyName string) (any, error) {
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	prepared, cleanup := s.preprocessBatchPlayDescriptors(ctx, host, descriptors)
	defer cleanup()
	payload := map[string]any{
		"descriptors": prepared,
		"withState":   withState,
	}
	if name := strings.TrimSpace(historyName); name != "" {
		payload["historyName"] = name
	}
	res, err := host.RawCall(ctx, "batchPlay", payload)
	if err == nil && withState {
		if m, ok := res.(map[string]any); ok && m["state"] != nil {
			s.psMu.Lock()
			s.stateSeq++
			s.lastState = m["state"]
			s.psMu.Unlock()
		}
	}
	return res, err
}

// PsGetLayers fetches detailed layer metadata for the active document on demand (for extension ctx.ps.getLayers).
func (s *HostService) PsGetLayers(ctx context.Context) (any, error) {
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, refreshLimit)
	defer cancel()
	return host.RawCall(ctx, "getLayers", nil)
}

func (s *HostService) PsDomOp(ctx context.Context, args map[string]any) (any, error) {
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	callArgs := args
	if op, _ := args["op"].(string); op == "openDocument" {
		if p, _ := args["path"].(string); p != "" {
			if abs, aerr := s.assertPathAllowed(p, false); aerr == nil {
				if raw, rerr := os.ReadFile(abs); rerr == nil && isWebpFile(abs, raw) {
					if dir, derr := os.MkdirTemp(s.tempDir, "open-webp-"); derr == nil {
						defer os.RemoveAll(dir)
						dst := filepath.Join(dir, "image.png")
						if _, _, perr := host.PrepareColorAccuratePNG(ctx, 0, raw, dst); perr == nil {
							cloned := make(map[string]any, len(args))
							for k, v := range args {
								cloned[k] = v
							}
							cloned["path"] = filepath.ToSlash(dst)
							callArgs = cloned
						}
					}
				}
			}
		}
	}
	res, err := host.RawCall(ctx, "domOp", callArgs)
	if err == nil {
		if m, ok := res.(map[string]any); ok && m["state"] != nil {
			s.psMu.Lock()
			s.stateSeq++
			s.lastState = m["state"]
			s.psMu.Unlock()
		}
	}
	return res, err
}

func (s *HostService) PsCapturePixelsRaw(ctx context.Context, req psbridge.CaptureRegionRequest) (*CapturePixelsResponse, []byte, error) {
	t0 := time.Now()
	host, err := s.activeHost()
	if err != nil {
		return nil, nil, err
	}
	if req.DocumentWidth <= 0 || req.DocumentHeight <= 0 {
		if w, h := s.docDimensionsFromLastState(req.DocumentID); w > 0 && h > 0 {
			req.DocumentWidth, req.DocumentHeight = w, h
		}
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	got, err := host.CaptureRegion(ctx, req)
	if err != nil {
		applog.Warn("psbridge", "PsCapturePixels doc=%d failed in %dms: %v", req.DocumentID, time.Since(t0).Milliseconds(), err)
		return nil, nil, err
	}
	applog.Info("psbridge", "PsCapturePixels doc=%d %dx%dx%d (%d bytes) in %dms", req.DocumentID, got.Width, got.Height, got.Components, len(got.Data), time.Since(t0).Milliseconds())
	return &CapturePixelsResponse{
		Width:        got.Width,
		Height:       got.Height,
		Components:   got.Components,
		SourceBounds: got.SourceBounds,
		HasSelection: got.HasSelection,
	}, got.Data, nil
}

func (s *HostService) PsCapturePixels(ctx context.Context, req psbridge.CaptureRegionRequest) (*CapturePixelsResponse, error) {
	meta, raw, err := s.PsCapturePixelsRaw(ctx, req)
	if err != nil {
		return nil, err
	}
	meta.DataBase64 = base64.StdEncoding.EncodeToString(raw)
	return meta, nil
}

func (s *HostService) PsCaptureLayerThumbnails(ctx context.Context, req psbridge.LayerThumbnailsRequest) (*psbridge.LayerThumbnailsResult, error) {
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	return host.CaptureLayerThumbnails(ctx, req)
}

func (s *HostService) PsExportLayerDataUrl(ctx context.Context, req psbridge.ExportLayerDataURLRequest) (*psbridge.ExportDataURLResult, error) {
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	return host.ExportLayerDataURL(ctx, req)
}

func (s *HostService) PsExportArtboardDataUrl(ctx context.Context, req psbridge.ExportArtboardDataURLRequest) (*psbridge.ExportDataURLResult, error) {
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	return host.ExportArtboardDataURL(ctx, req)
}

func (s *HostService) PsPlaceCompound(ctx context.Context, req PlaceCompoundRequest) (any, error) {
	var rawImg []byte
	var err error
	if req.ImageBase64 != "" {
		rawImg, err = base64.StdEncoding.DecodeString(req.ImageBase64)
		if err != nil {
			return nil, fmt.Errorf("解码待置入图片失败：%w", err)
		}
	}
	var rawMask []byte
	if req.MaskBase64 != "" && req.MaskWidth > 0 && req.MaskHeight > 0 {
		rawMask, err = base64.StdEncoding.DecodeString(req.MaskBase64)
		if err != nil {
			return nil, err
		}
	}
	return s.PsPlaceCompoundRaw(ctx, req, rawImg, rawMask)
}

// PsPlaceCompoundRaw executes one-step color-accurate Smart Object placement using
// raw binary image & mask bytes directly (zero Base64 serialization overhead).
func (s *HostService) PsPlaceCompoundRaw(ctx context.Context, req PlaceCompoundRequest, rawImg, rawMask []byte) (any, error) {
	t0 := time.Now()
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()

	dir, err := os.MkdirTemp(s.tempDir, "place-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)

	if len(rawImg) == 0 {
		if req.ImagePath != "" {
			abs, perr := s.assertPathAllowed(req.ImagePath, false)
			if perr != nil {
				return nil, perr
			}
			rawImg, err = os.ReadFile(abs)
			if err != nil {
				return nil, err
			}
		} else {
			return nil, errors.New("缺少待置入图像数据")
		}
	}

	tPrep := time.Now()
	ext := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(req.Extension), "."))
	var placePath string
	var imgW, imgH int
	if ext == "svg" {
		placePath = filepath.Join(dir, "layer.svg")
		if err := os.WriteFile(placePath, rawImg, 0o600); err != nil {
			return nil, err
		}
		imgW = max(1, int(req.Bounds[2]-req.Bounds[0]))
		imgH = max(1, int(req.Bounds[3]-req.Bounds[1]))
	} else {
		placePath = filepath.Join(dir, "layer.png")
		docProfile := s.docProfileFromLastState(req.DocumentID)
		imgW, imgH, err = host.PrepareColorAccuratePNGWithProfile(ctx, req.DocumentID, docProfile, rawImg, placePath)
		if err != nil {
			return nil, err
		}
	}
	prepMs := time.Since(tPrep).Milliseconds()

	jsxArgs := map[string]any{
		"documentId":         req.DocumentID,
		"path":               filepath.ToSlash(placePath),
		"size":               [2]int{imgW, imgH},
		"bounds":             req.Bounds,
		"fitMode":            req.FitMode,
		"layerName":          req.LayerName,
		"layerColor":         req.LayerColor,
		"historyName":        req.HistoryName,
		"maskMode":           req.MaskMode,
		"feather":            req.Feather,
		"expandPixels":       req.ExpandPixels,
		"contractPixels":     req.ContractPixels,
		"replaceLayerId":     req.ReplaceLayerID,
		"artboardId":         req.ArtboardID,
		"restorePreviousDoc": req.RestorePreviousDoc,
	}
	if req.ClearSelection != nil {
		jsxArgs["clearSelection"] = *req.ClearSelection
	}
	if len(rawMask) > 0 && req.MaskWidth > 0 && req.MaskHeight > 0 {
		maskPath := filepath.Join(dir, "mask.png")
		if werr := psbridge.WriteGrayscaleMaskPNG(maskPath, rawMask, req.MaskWidth, req.MaskHeight); werr != nil {
			return nil, werr
		}
		jsxArgs["maskPath"] = filepath.ToSlash(maskPath)
		jsxArgs["maskSize"] = [2]int{req.MaskWidth, req.MaskHeight}
		if req.MaskBounds != nil {
			jsxArgs["maskBounds"] = *req.MaskBounds
		}
	}
	tJsx := time.Now()
	res, err := host.RawCall(ctx, "placeCompound", jsxArgs)
	jsxMs := time.Since(tJsx).Milliseconds()
	totalMs := time.Since(t0).Milliseconds()
	if err != nil {
		applog.Warn("psbridge", "PsPlaceCompound doc=%d %dx%d raw=%dB prep=%dms jsx=%dms total=%dms err=%v", req.DocumentID, imgW, imgH, len(rawImg), prepMs, jsxMs, totalMs, err)
	} else {
		applog.Info("psbridge", "PsPlaceCompound doc=%d %dx%d raw=%dB prep=%dms jsx=%dms total=%dms", req.DocumentID, imgW, imgH, len(rawImg), prepMs, jsxMs, totalMs)
	}
	return res, err
}

func isAllowedLayerDownloadURL(rawURL string, allowedHTTPOrigins []string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "https" {
		return true
	}
	if scheme != "http" {
		return false
	}
	origin := strings.ToLower(u.Scheme + "://" + u.Host)
	for _, allowed := range allowedHTTPOrigins {
		au, aerr := url.Parse(strings.TrimSpace(allowed))
		if aerr != nil || strings.ToLower(au.Scheme) != "http" || au.Host == "" {
			continue
		}
		if strings.ToLower(au.Scheme+"://"+au.Host) == origin {
			return true
		}
	}
	return false
}

func (s *HostService) downloadLayerBytes(ctx context.Context, rawURL string, allowedHTTPOrigins []string) ([]byte, error) {
	if !isAllowedLayerDownloadURL(rawURL, allowedHTTPOrigins) {
		return nil, errors.New("Invalid layer image URL")
	}
	baseClient := http.DefaultClient
	if s.proxy != nil && s.proxy.Client() != nil {
		baseClient = s.proxy.Client()
	} else if s.httpClient != nil {
		baseClient = s.httpClient
	}
	client := &http.Client{
		Transport: baseClient.Transport,
		Timeout:   baseClient.Timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("too many redirects")
			}
			if !isAllowedLayerDownloadURL(req.URL.String(), allowedHTTPOrigins) {
				return errors.New("Invalid layer image redirect URL")
			}
			return nil
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL := resp.Request.URL.String()
		if finalURL != rawURL && !isAllowedLayerDownloadURL(finalURL, allowedHTTPOrigins) {
			return nil, errors.New("Invalid layer image URL")
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("download layer failed (HTTP %d)", resp.StatusCode)
	}
	const maxLayerBytes = 80 << 20
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxLayerBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) == 0 {
		return nil, errors.New("Empty layer image")
	}
	if len(raw) > maxLayerBytes {
		return nil, errors.New("Layer image exceeds size limit")
	}
	return raw, nil
}

// PsPlaceLayerStack prepares all layer images in parallel (direct disk read for local
// history cache, concurrent Go HTTP downloads for remote URLs, fast zero-reencode sRGB PNGs)
// and imports the entire layer group into Photoshop in a single atomic suspendHistory call.
func (s *HostService) PsPlaceLayerStack(ctx context.Context, req PlaceLayerStackRequest) (any, error) {
	if len(req.Layers) == 0 {
		return nil, errors.New("Invalid layer stack")
	}
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()

	tStart := time.Now()
	dir, err := os.MkdirTemp(s.tempDir, "layerstack-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)

	historyDir := filepath.Clean(filepath.Join(s.dataDir, "task-history-v3"))
	docProfile := s.docProfileFromLastState(req.DocumentID)
	prepared := make([]map[string]any, len(req.Layers))

	prepCtx, prepCancel := context.WithCancel(ctx)
	defer prepCancel()

	prepareOne := func(idx int, item PlaceLayerStackItem) (map[string]any, error) {
		var rawImg []byte
		var rerr error
		switch {
		case strings.TrimSpace(item.LocalAssetFile) != "":
			fileName := strings.TrimSpace(item.LocalAssetFile)
			if !isSafeSingleFileName(fileName) {
				return nil, errors.New("Invalid local asset file name")
			}
			fullPath := filepath.Join(historyDir, fileName)
			if !isWithinDir(historyDir, fullPath) {
				return nil, errors.New("Local asset path outside history dir")
			}
			rawImg, rerr = os.ReadFile(fullPath)
			if rerr != nil {
				if item.ImageURL != "" {
					rawImg, rerr = s.downloadLayerBytes(prepCtx, item.ImageURL, req.AllowedHttpOrigins)
				}
			}
		case strings.TrimSpace(item.ImagePath) != "":
			abs, perr := s.assertPathAllowed(item.ImagePath, false)
			if perr != nil {
				return nil, perr
			}
			rawImg, rerr = os.ReadFile(abs)
		case item.ImageBase64 != "":
			rawImg, rerr = base64.StdEncoding.DecodeString(item.ImageBase64)
		case strings.TrimSpace(item.ImageURL) != "":
			rawImg, rerr = s.downloadLayerBytes(prepCtx, item.ImageURL, req.AllowedHttpOrigins)
		default:
			return nil, fmt.Errorf("图层 %d 缺少图像数据", idx)
		}
		if rerr != nil {
			return nil, rerr
		}

		ext := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(item.Extension), "."))
		isSvg := ext == "svg" || sniffImageContentType(rawImg) == "image/svg+xml"
		var placePath string
		var imgW, imgH int
		if isSvg {
			placePath = filepath.Join(dir, fmt.Sprintf("layer_%03d.svg", idx))
			if werr := os.WriteFile(placePath, rawImg, 0o600); werr != nil {
				return nil, werr
			}
			imgW = max(1, int(item.Bounds[2]-item.Bounds[0]))
			imgH = max(1, int(item.Bounds[3]-item.Bounds[1]))
		} else {
			placePath = filepath.Join(dir, fmt.Sprintf("layer_%03d.png", idx))
			var perr error
			imgW, imgH, perr = host.PrepareColorAccuratePNGWithProfile(prepCtx, req.DocumentID, docProfile, rawImg, placePath)
			if perr != nil {
				return nil, perr
			}
			if item.ExpectedNativeWidth > 0 && item.ExpectedNativeHeight > 0 &&
				(imgW != item.ExpectedNativeWidth || imgH != item.ExpectedNativeHeight) {
				// Self-heal stale/corrupt local cache files by falling back to original remote URL once.
				if strings.TrimSpace(item.LocalAssetFile) != "" && strings.TrimSpace(item.ImageURL) != "" {
					badFile := filepath.Join(historyDir, strings.TrimSpace(item.LocalAssetFile))
					if isWithinDir(historyDir, badFile) {
						_ = os.Remove(badFile)
					}
					if remoteRaw, rerr2 := s.downloadLayerBytes(prepCtx, item.ImageURL, req.AllowedHttpOrigins); rerr2 == nil {
						if rw, rh, perr2 := host.PrepareColorAccuratePNGWithProfile(prepCtx, req.DocumentID, docProfile, remoteRaw, placePath); perr2 == nil {
							imgW, imgH = rw, rh
						}
					}
				}
				if imgW != item.ExpectedNativeWidth || imgH != item.ExpectedNativeHeight {
					return nil, fmt.Errorf("图层 %d 的实际尺寸与返回数据不一致", idx)
				}
			}
		}

		entry := map[string]any{
			"path":                 filepath.ToSlash(placePath),
			"size":                 [2]int{imgW, imgH},
			"bounds":               item.Bounds,
			"fitMode":              item.FitMode,
			"name":                 item.Name,
			"blendMode":            item.BlendMode,
			"expectedNativeWidth":  item.ExpectedNativeWidth,
			"expectedNativeHeight": item.ExpectedNativeHeight,
		}
		if item.Opacity != nil {
			entry["opacity"] = *item.Opacity
		}
		if item.Visible != nil {
			entry["visible"] = *item.Visible
		}
		if item.MaskBase64 != "" && item.MaskWidth > 0 && item.MaskHeight > 0 {
			maskBytes, derr := base64.StdEncoding.DecodeString(item.MaskBase64)
			if derr != nil {
				return nil, derr
			}
			maskPath := filepath.Join(dir, fmt.Sprintf("mask_%03d.png", idx))
			if werr := psbridge.WriteGrayscaleMaskPNG(maskPath, maskBytes, item.MaskWidth, item.MaskHeight); werr != nil {
				return nil, werr
			}
			entry["maskPath"] = filepath.ToSlash(maskPath)
			entry["maskSize"] = [2]int{item.MaskWidth, item.MaskHeight}
			if item.MaskBounds != nil {
				entry["maskBounds"] = *item.MaskBounds
			}
		}
		return entry, nil
	}

	// Prime wide-gamut ICC cache once before fanning out so parallel layers never duplicate capturePixels probes.
	startIdx := 0
	lowerProf := strings.ToLower(strings.TrimSpace(docProfile))
	if len(req.Layers) > 1 && !(strings.HasPrefix(lowerProf, "srgb ") || lowerProf == "srgb") {
		entry0, e0 := prepareOne(0, req.Layers[0])
		if e0 != nil {
			return nil, e0
		}
		prepared[0] = entry0
		startIdx = 1
	}

	var (
		wg       sync.WaitGroup
		errMu    sync.Mutex
		firstErr error
	)
	sem := make(chan struct{}, 4)
	for i := startIdx; i < len(req.Layers); i++ {
		wg.Add(1)
		go func(idx int, item PlaceLayerStackItem) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-prepCtx.Done():
				return
			}
			entry, perr := prepareOne(idx, item)
			if perr != nil {
				errMu.Lock()
				if firstErr == nil {
					firstErr = perr
					prepCancel()
				}
				errMu.Unlock()
				return
			}
			prepared[idx] = entry
		}(i, req.Layers[i])
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}

	prepareMs := time.Since(tStart).Milliseconds()
	tPs := time.Now()
	jsxArgs := map[string]any{
		"documentId":        req.DocumentID,
		"groupName":         req.GroupName,
		"checkDocSize":      req.CheckDocSize,
		"expectedDocWidth":  req.ExpectedDocWidth,
		"expectedDocHeight": req.ExpectedDocHeight,
		"artboardId":        req.ArtboardID,
		"layers":            prepared,
	}
	rawRes, err := host.RawCall(ctx, "placeLayerStack", jsxArgs)
	if err != nil {
		return nil, err
	}
	psMs := time.Since(tPs).Milliseconds()
	if m, ok := rawRes.(map[string]any); ok {
		m["prepareMs"] = prepareMs
		m["psMs"] = psMs
	}
	return rawRes, nil
}

func (s *HostService) PsPutSelection(ctx context.Context, req PutMaskRequest) (any, error) {
	raw, err := base64.StdEncoding.DecodeString(req.MaskBase64)
	if err != nil {
		return nil, err
	}
	return s.PsPutSelectionRaw(ctx, req, raw)
}

func (s *HostService) PsPutSelectionRaw(ctx context.Context, req PutMaskRequest, raw []byte) (any, error) {
	return s.psPutMaskOpRaw(ctx, "putSelectionFromFile", req, raw)
}

func (s *HostService) PsPutLayerMask(ctx context.Context, req PutMaskRequest) (any, error) {
	raw, err := base64.StdEncoding.DecodeString(req.MaskBase64)
	if err != nil {
		return nil, err
	}
	return s.PsPutLayerMaskRaw(ctx, req, raw)
}

func (s *HostService) PsPutLayerMaskRaw(ctx context.Context, req PutMaskRequest, raw []byte) (any, error) {
	return s.psPutMaskOpRaw(ctx, "putLayerMaskFromFile", req, raw)
}

func (s *HostService) psPutMaskOpRaw(ctx context.Context, op string, req PutMaskRequest, raw []byte) (any, error) {
	host, err := s.activeHost()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	gray, err := psbridge.NormalizeGrayBuffer(raw, req.Width, req.Height, req.Components)
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(s.tempDir, "mask-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	maskPath := filepath.Join(dir, "mask.png")
	if err := psbridge.WriteGrayscaleMaskPNG(maskPath, gray, req.Width, req.Height); err != nil {
		return nil, err
	}
	return host.RawCall(ctx, "domOp", map[string]any{
		"op":          op,
		"documentId":  req.DocumentID,
		"layerId":     req.LayerID,
		"maskPath":    filepath.ToSlash(maskPath),
		"maskSize":    [2]int{req.Width, req.Height},
		"bounds":      req.Bounds,
		"commandName": req.CommandName,
	})
}

// RunBridgeLoop discovers Photoshop bridges, attaches the window follower, and relays PS events.
func (s *HostService) RunBridgeLoop(follower *follow.Follower, onOpen func()) {
	s.loopWg.Add(1)
	defer s.loopWg.Done()
	dir := s.bridgeSocketDir
	if dir == "" {
		var err error
		dir, err = psbridge.SocketDir()
		if err != nil {
			return
		}
	}
	everConnected := false
	for {
		select {
		case <-s.stopCh:
			return
		default:
		}
		client, err := psbridge.Discover(dir)
		if err != nil {
			var ve *psbridge.BridgeVersionError
			if errors.As(err, &ve) {
				s.publishStatus(BridgeStatus{
					BridgeVersion:  ve.FoundVersion,
					BridgeOutdated: !ve.TooNew,
					Error:          ve.Error(),
				})
			} else {
				s.publishStatus(BridgeStatus{})
			}
			select {
			case <-time.After(reconnectWait):
			case <-s.reconnectCh:
			case <-s.stopCh:
				return
			}
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), actionLimit)
		go func() {
			select {
			case <-s.stopCh:
				cancel()
			case <-ctx.Done():
			}
		}()
		host, err := psbridge.NewHost(ctx, client)
		cancel()
		if err != nil {
			client.Close()
			select {
			case <-time.After(reconnectWait):
			case <-s.reconnectCh:
			case <-s.stopCh:
				return
			}
			continue
		}
		everConnected = true
		applog.Info("psbridge", "connected to Photoshop pid=%d bridge=%s shield=%v", client.PID, client.BridgeVersion, client.SupportsActivationShield())
		s.psMu.Lock()
		s.host = host
		s.psMu.Unlock()
		if follower != nil {
			follower.SetTarget(client.PID)
			if client.SupportsActivationShield() {
				_ = client.RegisterCompanion(uint32(os.Getpid()), follower.SelfThreadID(), follower.SelfHWND())
				cRef := client
				follower.SetActivationHooks(
					func() { _ = cRef.ArmActivationShield() },
					func(fgTid uint32) { _ = cRef.ReleaseActivationShield(fgTid) },
				)
				follower.SetWorkspaceRequester(func() { _ = cRef.QueryWorkspace() })
			} else {
				follower.SetActivationHooks(nil, nil)
				follower.SetWorkspaceRequester(nil)
			}
		}
		displaced := s.watchHost(host, onOpen)
		if follower != nil {
			follower.SetWorkspaceRequester(nil)
			follower.SetActivationHooks(nil, nil)
			follower.SetTarget(0)
		}
		s.emitMu.Lock()
		s.psMu.Lock()
		if s.host == host {
			s.host = nil
		}
		s.lastState = nil
		s.stateSeq++
		onExit := s.onPsExit
		s.psMu.Unlock()
		if displaced {
			// Another client took over the bridge socket (e.g. another companion or live test).
			// Pause automatic reconnect until the user explicitly requests ReconnectBridge() so
			// two clients never fight over the single-client bridge socket.
			s.publishStatusLocked(BridgeStatus{
				Displaced: true,
				Error:     "Photoshop 连接已被另一个窗口接管",
			})
			s.emitMu.Unlock()
			select {
			case <-s.reconnectCh:
			case <-s.stopCh:
				return
			}
			continue
		}
		s.publishStatusLocked(BridgeStatus{})
		s.emitMu.Unlock()
		if everConnected && s.ExitWithPhotoshop() && onExit != nil {
			// Brief grace period in case another Photoshop instance is already open.
			select {
			case <-time.After(1200 * time.Millisecond):
			case <-s.stopCh:
				return
			}
			if nextClient, derr := psbridge.Discover(dir); derr == nil {
				nextClient.Close()
				continue
			}
			onExit()
			return
		}
		select {
		case <-time.After(reconnectWait):
		case <-s.reconnectCh:
		case <-s.stopCh:
			return
		}
	}
}

func isSelectionOnlyEvent(name string) bool {
	switch name {
	case "addTo", "subtractFrom", "intersectWith", "expand", "contract",
		"feather", "smooth", "border", "grow", "similar", "inverse",
		"deselect", "selectAll", "selectNoLayers", "exchange", "reset":
		return true
	default:
		return false
	}
}

// bridgeEventPriority ranks Photoshop events so trailing UI chatter (e.g.
// hostFocusChanged, toolModalStateChanged, MRUFileListChanged) within a debounce
// burst never overwrites a document lifecycle or canvas/selection mutation event.
func bridgeEventPriority(name string) int {
	switch name {
	case "connect", "open", "close", "select", "make", "newDocument":
		return 3
	case "set", "delete", "move", "addTo", "subtractFrom", "intersectWith",
		"transform", "inverse", "expand", "contract", "feather", "smooth",
		"border", "grow", "similar", "show", "hide", "historyStateChanged",
		"crop", "imageSize", "canvasSize", "paste", "placeEvent",
		"flattenImage", "mergeLayersNew", "mergeVisible", "editArtboardEvent":
		return 2
	default:
		return 1
	}
}

func mergeCachedLayersIntoState(nextRaw, prevRaw any) {
	nm, ok1 := nextRaw.(map[string]any)
	pm, ok2 := prevRaw.(map[string]any)
	if !ok1 || !ok2 {
		return
	}
	prevDocs, ok := pm["documents"].([]any)
	if !ok {
		return
	}
	layersByDoc := map[int]any{}
	for _, rawDoc := range prevDocs {
		dm, ok := rawDoc.(map[string]any)
		if !ok {
			continue
		}
		if id := intFromAny(dm["id"]); id > 0 && dm["layers"] != nil {
			layersByDoc[id] = dm["layers"]
		}
	}
	nextDocs, ok := nm["documents"].([]any)
	if !ok {
		return
	}
	for _, rawDoc := range nextDocs {
		dm, ok := rawDoc.(map[string]any)
		if !ok {
			continue
		}
		id := intFromAny(dm["id"])
		if cached, exists := layersByDoc[id]; exists {
			if cur, isSlice := dm["layers"].([]any); !isSlice || len(cur) == 0 {
				dm["layers"] = cached
			}
		}
	}
}

func parseBridgeEvent(raw string) (string, map[string]any) {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "{") {
		var envelope struct {
			Event      string         `json:"event"`
			Descriptor map[string]any `json:"descriptor"`
		}
		if err := json.Unmarshal([]byte(trimmed), &envelope); err == nil && envelope.Event != "" {
			return envelope.Event, envelope.Descriptor
		}
	}
	return trimmed, nil
}

func parseWorkspaceRectField(m map[string]any, key string) (follow.Rect, bool) {
	arr, ok := m[key].([]any)
	if !ok || len(arr) != 4 {
		return follow.Rect{}, false
	}
	var vals [4]int32
	for i := 0; i < 4; i++ {
		f, ok := arr[i].(float64)
		if !ok {
			return follow.Rect{}, false
		}
		vals[i] = int32(math.Round(f))
	}
	r := follow.Rect{Left: vals[0], Top: vals[1], Right: vals[2], Bottom: vals[3]}
	return r, !r.Empty()
}

func parseWorkspaceDescriptor(desc map[string]any) (follow.Rect, follow.Rect, bool) {
	if desc == nil {
		return follow.Rect{}, follow.Rect{}, false
	}
	h, ok1 := parseWorkspaceRectField(desc, "host")
	ws, ok2 := parseWorkspaceRectField(desc, "workspace")
	return h, ws, ok1 && ok2
}

type refreshJob struct {
	eventName  string
	descriptor map[string]any
	skipLayers bool
	immediate  bool
}

func (s *HostService) watchHost(host *psbridge.Host, onOpen func()) bool {
	// Run fullState refreshes on a dedicated coalescing worker so watchHost never stalls
	// up to 8s waiting on a busy Photoshop, never drops henjiOpen/henjiReplaced/crop events,
	// and responds immediately to Shutdown.
	var refreshMu sync.Mutex
	var queued *refreshJob
	var immediateQueue []refreshJob
	wake := make(chan struct{}, 1)
	workerDone := make(chan struct{})
	workerStop := make(chan struct{})
	go func() {
		defer close(workerDone)
		for {
			select {
			case <-workerStop:
				return
			case <-s.stopCh:
				return
			case <-host.Done():
				return
			case <-wake:
				for {
					refreshMu.Lock()
					var job refreshJob
					hasJob := false
					if len(immediateQueue) > 0 {
						job = immediateQueue[0]
						immediateQueue = immediateQueue[1:]
						hasJob = true
					} else if queued != nil {
						job = *queued
						queued = nil
						hasJob = true
					}
					refreshMu.Unlock()
					if !hasJob {
						break
					}
					s.refreshAndEmit(host, job.eventName, job.descriptor, job.skipLayers)
				}
			}
		}
	}()
	defer func() {
		close(workerStop)
		<-workerDone
	}()

	enqueueRefresh := func(job refreshJob) {
		refreshMu.Lock()
		if job.immediate {
			immediateQueue = append(immediateQueue, job)
		} else if queued == nil || bridgeEventPriority(job.eventName) >= bridgeEventPriority(queued.eventName) {
			j := job
			if queued != nil && !queued.skipLayers {
				j.skipLayers = false
			}
			queued = &j
		} else if !job.skipLayers {
			queued.skipLayers = false
		}
		refreshMu.Unlock()
		select {
		case wake <- struct{}{}:
		default:
		}
	}

	timer := time.NewTimer(0)
	defer timer.Stop()
	pendingEvent := "connect"
	pendingRank := bridgeEventPriority(pendingEvent)
	sawNonSelectionOnly := true
	timerActive := true
	var pendingDesc map[string]any
	displaced := false
	for {
		select {
		case <-s.stopCh:
			return displaced
		case <-host.Done():
			return displaced
		case raw := <-host.Events:
			name, desc := parseBridgeEvent(raw)
			if name == "henjiOpen" {
				if onOpen != nil {
					onOpen()
				}
				continue
			}
			if name == "henjiReplaced" {
				displaced = true
				continue
			}
			if name == "henjiWorkspace" {
				if hostRect, wsRect, ok := parseWorkspaceDescriptor(desc); ok {
					s.psMu.Lock()
					f := s.follower
					s.psMu.Unlock()
					if f != nil {
						f.SetWorkspaceHint(hostRect, wsRect)
					}
				}
				continue
			}
			if name == "crop" && desc != nil {
				// Emit crop commit immediately with its exact descriptor so debouncing never drops it.
				enqueueRefresh(refreshJob{eventName: name, descriptor: desc, skipLayers: false, immediate: true})
				continue
			}
			rank := bridgeEventPriority(name)
			if !timerActive || rank >= pendingRank {
				pendingEvent = name
				pendingRank = rank
				pendingDesc = desc
			}
			if !isSelectionOnlyEvent(name) {
				sawNonSelectionOnly = true
			}
			if timerActive && !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(refreshDelay)
			timerActive = true
		case <-timer.C:
			eventToEmit := pendingEvent
			descToEmit := pendingDesc
			skipLayers := !sawNonSelectionOnly && isSelectionOnlyEvent(eventToEmit)
			pendingEvent = ""
			pendingRank = 0
			pendingDesc = nil
			sawNonSelectionOnly = false
			timerActive = false
			if eventToEmit != "" {
				enqueueRefresh(refreshJob{eventName: eventToEmit, descriptor: descToEmit, skipLayers: skipLayers})
			}
		}
	}
}

func (s *HostService) refreshAndEmit(host *psbridge.Host, eventName string, descriptor map[string]any, skipLayers bool) {
	s.psMu.Lock()
	startSeq := s.stateSeq
	s.psMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), refreshLimit)
	defer cancel()
	var callArgs any
	if skipLayers {
		callArgs = map[string]any{"includeLayers": false}
	}
	raw, err := host.RawCall(ctx, "fullState", callArgs)
	if err != nil {
		return
	}
	var version, theme, locale string
	if m, ok := raw.(map[string]any); ok {
		if v, ok := m["version"].(string); ok {
			version = v
		}
		if t, ok := m["theme"].(string); ok {
			theme = t
		}
		if l, ok := m["locale"].(string); ok {
			locale = l
		}
	}
	s.emitMu.Lock()
	defer s.emitMu.Unlock()
	s.psMu.Lock()
	if s.host != nil && s.host != host {
		s.psMu.Unlock()
		return
	}
	// If an explicit mutating RPC (PsDomOp / PsBatchPlay) already committed newer state
	// while this background refresh was in flight, avoid overwriting lastState with stale data.
	stale := s.stateSeq != startSeq
	if !stale {
		if skipLayers && s.lastState != nil {
			mergeCachedLayersIntoState(raw, s.lastState)
		}
		s.stateSeq++
		s.lastState = raw
	}
	s.psMu.Unlock()
	s.publishStatusLocked(BridgeStatus{
		Connected:     true,
		PSVersion:     version,
		BridgeVersion: host.BridgeVersion,
		Theme:         theme,
		Locale:        locale,
	})
	if !stale || eventName == "crop" {
		s.emitPsEvent(PsEventPayload{Event: eventName, Descriptor: descriptor, State: raw})
	}
}

// ReplayBridgeState serializes attach against live bridge status/event emissions,
// then replays the current bridge status and cached Photoshop document state
// (as a "connect" event when connected) so a newly attached runtime cannot miss
// or reorder bridge events regardless of startup order.
func (s *HostService) ReplayBridgeState(
	attach func(),
	emitStatus func(BridgeStatus),
	emitPsEvent func(PsEventPayload),
) {
	s.emitMu.Lock()
	defer s.emitMu.Unlock()
	if attach != nil {
		attach()
	}
	s.psMu.Lock()
	st := s.status
	st.DockEdge = s.dockEdge
	st.Collapsed = s.collapsed
	psState := s.lastState
	s.psMu.Unlock()

	if emitStatus != nil {
		emitStatus(st)
	}
	if emitPsEvent != nil && st.Connected && psState != nil {
		emitPsEvent(PsEventPayload{
			Event: "connect",
			State: psState,
		})
	}
}

func (s *HostService) publishStatus(st BridgeStatus) {
	s.emitMu.Lock()
	defer s.emitMu.Unlock()
	s.publishStatusLocked(st)
}

func (s *HostService) publishStatusLocked(st BridgeStatus) {
	s.psMu.Lock()
	st.DockEdge = s.dockEdge
	st.Collapsed = s.collapsed
	if s.hasStatus && s.status == st {
		s.psMu.Unlock()
		return
	}
	s.hasStatus = true
	s.status = st
	s.psMu.Unlock()
	s.emitStatus(st)
}
