package ui

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/bridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfyext"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
	"github.com/henjicc/henji-ai-ps/installer/internal/datareset"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
	"github.com/henjicc/henji-ai-ps/installer/internal/exthost"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

const (
	AppTitle = "痕迹AI - PS版"
)

// AppVersion defaults to the repository version and can be overridden via -ldflags on release builds.
var AppVersion = "0.4.2"

type DownloadItem struct {
	ID           string
	ModelID      string
	ModelSpec    manifest.ModelSpec
	Filename     string
	Subdir       string
	DestPath     string
	SizeBytes    int64
	BytesDone    int64
	TotalBytes   int64
	SpeedBps     float64
	ActiveMirror string
	Status       downloader.Status
	Error        string
}

type TopNotice struct {
	Kind        string // "success" | "warning" | "info" | "error"
	Message     string
	ActionKind  string // "" | "restart_ps"
	Persistent  bool   // true: stays until user acts or closes; false: auto-dismisses after AutoHideDur
	AutoHideDur time.Duration
}

type WorkflowReadiness struct {
	ReadyReq   int
	TotalReq   int
	FuzzyReq   int
	MissingReq int
	// MissingBytes is what is left to download for the required weights.
	MissingBytes int64
}

type App struct {
	Win                     *mygo.Window
	DevCfg                  devsource.Config
	Payload                 psdeploy.PayloadSource
	Prefs                   userprefs.Prefs
	NoPrefs                 bool
	ReleaseSingleInstance   func()
	ReacquireSingleInstance func()

	ActiveTab      *mui.Signal[string] // "home" (one-shot first-run) | "ps" | "comfy" | "services" (alias: "models")
	ComfySection   *mui.Signal[string] // "connect" | "wf:<id>"
	QueueOpen      *mui.Signal[bool]
	DevDialogOpen  *mui.Signal[bool]
	ComfyGuideOpen *mui.Signal[bool]
	DropHot        *mui.Signal[bool]

	// Services & Extensions tab (synced with PS companion prefs.json + OS Credential Manager)
	SyncStore              *companionsync.Store
	ExtHost                *exthost.Manager
	ServiceSection         *mui.Signal[string] // "prov:<id>" | "ext:<id>"
	ServiceSubTab          *mui.Signal[string] // "image" | "llm"
	ServiceOtherModelsOpen *mui.Signal[bool]
	ServiceRunningHubSite  *mui.Signal[string] // "cn" | "intl"
	ServiceAPIKeyDraft     *mui.Signal[string]
	ServiceAPIKeyReveal    *mui.Signal[bool]
	ServiceProvidersSnap   *mui.Signal[map[string]companionsync.ProviderSnapshot]
	ServiceHiddenImages    *mui.Signal[map[string]bool]
	ServiceShownExtModels  *mui.Signal[map[string]bool]
	ServiceDisabledLLMs    *mui.Signal[map[string]bool]
	Extensions             *mui.Signal[[]companionsync.InstalledExtension]
	ExtRuntimeRev          *mui.Signal[int]
	ExtInstallOpen         *mui.Signal[bool]
	ExtInstallPreview      *mui.Signal[*companionsync.ExtensionArchivePreview]
	ExtInstallError        *mui.Signal[string]
	ExtSkillDialogOpen     *mui.Signal[bool]
	ExtUninstallOpen       *mui.Signal[bool]
	ExtUninstallTarget     *mui.Signal[companionsync.InstalledExtension]
	ExtFieldDrafts         map[string]*mui.Signal[string]
	ExtFieldReveal         map[string]*mui.Signal[bool]
	ExtAdvancedOpen        map[string]*mui.Signal[bool]
	ExtWebLoginBusy        *mui.Signal[bool]
	ExtLoginExtID          *mui.Signal[string]
	ExtWebLoginRev         *mui.Signal[int]
	lastLoadedServiceProv  string
	runningHubMemKeys      map[string]string
	runningHubLoadedKey    string
	suppressServiceKeySave bool
	extLoginMu             sync.Mutex
	extLoginCancel         func()
	extSettingsMu          sync.Mutex
	extSettingsTimers      map[string]*time.Timer
	extSettingsDirty       map[string]bool
	extSaveDebounce        time.Duration
	extStateMu             sync.Mutex
	extStates              map[string]*extRuntimeState
	extRefreshFn           func(ctx context.Context, spec exthost.ExtensionSpec) (*exthost.ModelCache, error)
	extInvokeFn            func(ctx context.Context, spec exthost.ExtensionSpec, fnName string, argsJSON json.RawMessage) (json.RawMessage, error)
	extEvictFn             func(extID string)
	pendingExtMu           sync.Mutex
	pendingExtPath         string
	pendingExtOnce         sync.Once

	// Start page: one-pass setup choices
	HomeUseAPI     *mui.Signal[bool]
	HomeUseComfy   *mui.Signal[bool]
	HomeWorkflowID *mui.Signal[string] // "" = 先不下载模型
	HomeEditing    *mui.Signal[bool]
	HomeBusy       *mui.Signal[bool]
	HomeError      *mui.Signal[string]
	homePendingWf  string // 下载完成后自动同步到 PS 的工作流

	// Module A: Photoshop Plugin
	PsInstances      *mui.Signal[[]psdetect.PSInstance]
	PsUnsupported    *mui.Signal[[]psdetect.PSInstance]
	PsPreflight      *mui.Signal[psdetect.PreflightEnv]
	CleanCcx         *mui.Signal[bool]
	PsBusy           *mui.Signal[bool]
	PsStatusMessage  *mui.Signal[string]
	PsInstallDone    *mui.Signal[bool]
	PsRestartNotice  *mui.Signal[string]
	PsPendingRestart *mui.Signal[bool]
	PsRestarting     *mui.Signal[bool]
	UninstallOpen    *mui.Signal[bool]
	UninstallTarget  *mui.Signal[psdetect.PSInstance]

	// Module B: ComfyUI Connection & Extension
	ComfyInstance      *mui.Signal[*comfydetect.ComfyInstance]
	ComfyDiscovered    *mui.Signal[[]comfydetect.ComfyCandidate]
	ComfyEndpoint      *mui.Signal[string]
	ComfyLauncherPick  *mui.Signal[string]
	ComfyMountedDirs   *mui.Signal[[]comfyext.MountedModelDir]
	ComfyBusy          *mui.Signal[bool]
	ComfyScanning      *mui.Signal[bool]
	ComfyLaunching     *mui.Signal[bool]
	ComfyStatusMsg     *mui.Signal[string]
	ComfyRestartNotice *mui.Signal[string]
	AllowOverwriteGit  *mui.Signal[bool]
	ComfyPickerOpen    *mui.Signal[bool]
	ComfyPickerTitle   *mui.Signal[string]
	ComfyPickerItems   *mui.Signal[[]comfydetect.ComfyCandidate]

	// Module C: Workflows & Model Manager
	ManifestData          manifest.Manifest
	MirrorChoice          *mui.Signal[string]
	SelectedWfID          *mui.Signal[string]
	SlotMatches           *mui.Signal[[]matcher.SlotMatchResult]
	WorkflowReadiness     *mui.Signal[map[string]WorkflowReadiness]
	PublishedWfs          *mui.Signal[map[string]bool]
	LocalWfStatus         *mui.Signal[map[string]bridge.LocalWorkflowStatus]
	FuzzyConfirmed        map[string]map[string]string
	FuzzyDraft            map[string]*mui.Signal[string]
	ModelsBusy            *mui.Signal[bool]
	Downloads             *mui.Signal[[]DownloadItem]
	SyncConflictOpen      *mui.Signal[bool]
	SyncConflictWf        *mui.Signal[manifest.WorkflowSpec]
	SyncConflictMatches   *mui.Signal[[]matcher.SlotMatchResult]
	OfflineOpenDialogOpen *mui.Signal[bool]
	OfflineOpenWf         *mui.Signal[manifest.WorkflowSpec]
	OfflineOpenMatches    *mui.Signal[[]matcher.SlotMatchResult]

	// Updater state (signed manifest via domestic domain + mirror fallback)
	AfterUpdate              bool
	UpdatedFrom              string
	PluginUpdate             *mui.Signal[*updater.CheckResult]
	NodeUpdate               *mui.Signal[*updater.CheckResult]
	UpdateDialogOpen         *mui.Signal[bool]
	WhatsNewOpen             *mui.Signal[bool]
	WhatsNewKind             *mui.Signal[whatsNewKind]
	WhatsNewRev              *mui.Signal[int]
	WhatsNewSlide            *mui.Signal[int]
	WhatsNewPhase            *mui.Signal[int]
	whatsNewAnimStop         func()
	whatsNewAnimToken        uint64
	whatsNewSeenCaptured     bool
	whatsNewPriorSeenVersion string
	UpdateToastOpen          *mui.Signal[bool]
	DismissedPluginVer       string
	DismissedNodeVer         string
	UpdateChecking           *mui.Signal[bool]
	UpdateDownloading        *mui.Signal[bool]
	UpdateProgressPct        *mui.Signal[int]
	UpdateStatusText         *mui.Signal[string]
	UpdateError              *mui.Signal[string]

	// Data reset modal state
	ResetDialogOpen        *mui.Signal[bool]
	ResetOptManager        *mui.Signal[bool]
	ResetOptPluginSettings *mui.Signal[bool]
	ResetOptPluginAPIKeys  *mui.Signal[bool]
	ResetBusy              *mui.Signal[bool]
	ResetError             *mui.Signal[string]

	customPSDirs              []string
	discoverPS                func() []psdetect.PSInstance
	inspectPreflight          func() psdetect.PreflightEnv
	executePSPlan             func(plan psdeploy.OpPlan, payload psdeploy.PayloadSource, requireAdmin bool) ([]psdeploy.OpResult, error)
	deployCompanion           func(payload psdeploy.PayloadSource) (string, error)
	removeCompanion           func() error
	installedCompanionVersion func() string
	migrateFromUXP            func() (companion.MigrationSummary, error)
	requestQuitPS             func(inst psdetect.PSInstance) error
	launchPSInstance          func(inst psdetect.PSInstance) error
	openFolder                func(dir string) error
	openURL                   func(url string)
	discoverComfy             func(string) []comfydetect.ComfyInstance
	probeComfy                func(ctx context.Context, inputPath string) comfydetect.ProbeResult
	inspectComfy              func(rootDir, explicitEndpoint, preferredLauncher string) comfydetect.ComfyInstance
	launchComfyFn             func(comfydetect.LauncherCandidate) error
	downloadModel             func(ctx context.Context, req downloader.Request) error
	checkPluginUpdate         func(ctx context.Context, currentVersion string) (*updater.CheckResult, error)
	checkNodeUpdate           func(ctx context.Context, installedVersion string) (*updater.CheckResult, error)
	executeReset              func(opts datareset.Options) (datareset.Result, error)
	materializeComfySkill     func() (string, error)
	writeClipboard            func(c *mui.Context, text string, done func(error))

	skipAutoScan        bool
	silentUpdateOnce    sync.Once
	dlMgr               *downloader.Manager
	dlUI                *mui.Context
	dlSyncPending       atomic.Bool
	comfyProbeSeq       atomic.Uint64
	comfySkillCopying   atomic.Bool
	cachedModelIndexKey string
	cachedModelIndex    map[string][]matcher.LocalWeight
	mu                  sync.Mutex
}

var mirrorLabels = []string{
	"魔搭 ModelScope",
	"HF-Mirror 国内镜像",
	"Hugging Face 官方",
}

func mirrorIDFromLabel(label string) string {
	switch label {
	case "HF-Mirror 国内镜像":
		return "hf-mirror"
	case "Hugging Face 官方":
		return "huggingface"
	default:
		return "modelscope"
	}
}

func NewApp(devCfg devsource.Config, payload psdeploy.PayloadSource, skipAutoScan bool) *App {
	m, _ := manifest.Load(devCfg)
	firstWfID := ""
	if len(m.Workflows) > 0 {
		firstWfID = m.Workflows[0].ID
	}

	var prefs userprefs.Prefs
	var syncStore *companionsync.Store
	if !skipAutoScan {
		prefs = userprefs.Load()
		syncStore = companionsync.NewDefaultStore()
	}

	app := &App{
		DevCfg:                 devCfg,
		Payload:                payload,
		Prefs:                  prefs,
		NoPrefs:                skipAutoScan,
		SyncStore:              syncStore,
		ActiveTab:              mui.NewSignal("ps"),
		ComfySection:           mui.NewSignal("connect"),
		ServiceSection:         mui.NewSignal("prov:apimart"),
		ServiceSubTab:          mui.NewSignal("image"),
		ServiceOtherModelsOpen: mui.NewSignal(false),
		ServiceRunningHubSite:  mui.NewSignal(companionsync.RunningHubSiteCN),
		ServiceAPIKeyDraft:     mui.NewSignal(""),
		ServiceAPIKeyReveal:    mui.NewSignal(false),
		runningHubMemKeys:      map[string]string{},
		ServiceProvidersSnap:   mui.NewSignalFunc[map[string]companionsync.ProviderSnapshot](map[string]companionsync.ProviderSnapshot{}, nil),
		ServiceHiddenImages:    mui.NewSignalFunc[map[string]bool](map[string]bool{}, nil),
		ServiceShownExtModels:  mui.NewSignalFunc[map[string]bool](map[string]bool{}, nil),
		ServiceDisabledLLMs:    mui.NewSignalFunc[map[string]bool](map[string]bool{}, nil),
		Extensions:             mui.NewSignalFunc[[]companionsync.InstalledExtension](nil, nil),
		ExtRuntimeRev:          mui.NewSignal(0),
		ExtInstallOpen:         mui.NewSignal(false),
		ExtInstallPreview:      mui.NewSignal[*companionsync.ExtensionArchivePreview](nil),
		ExtInstallError:        mui.NewSignal(""),
		ExtSkillDialogOpen:     mui.NewSignal(false),
		ExtUninstallOpen:       mui.NewSignal(false),
		ExtUninstallTarget:     mui.NewSignalFunc[companionsync.InstalledExtension](companionsync.InstalledExtension{}, nil),
		ExtFieldDrafts:         map[string]*mui.Signal[string]{},
		ExtFieldReveal:         map[string]*mui.Signal[bool]{},
		ExtAdvancedOpen:        map[string]*mui.Signal[bool]{},
		ExtWebLoginBusy:        mui.NewSignal(false),
		ExtLoginExtID:          mui.NewSignal(""),
		ExtWebLoginRev:         mui.NewSignal(0),
		extSettingsTimers:      map[string]*time.Timer{},
		extSettingsDirty:       map[string]bool{},
		extSaveDebounce:        300 * time.Millisecond,
		extStates:              map[string]*extRuntimeState{},
		HomeUseAPI:             mui.NewSignal(true),
		HomeUseComfy:           mui.NewSignal(false),
		HomeWorkflowID:         mui.NewSignal(""),
		HomeEditing:            mui.NewSignal(false),
		HomeBusy:               mui.NewSignal(false),
		HomeError:              mui.NewSignal(""),
		QueueOpen:              mui.NewSignal(false),
		DevDialogOpen:          mui.NewSignal(false),
		ComfyGuideOpen:         mui.NewSignal(false),
		DropHot:                mui.NewSignal(false),
		PsInstances:            mui.NewSignalFunc[[]psdetect.PSInstance](nil, nil),
		PsUnsupported:          mui.NewSignalFunc[[]psdetect.PSInstance](nil, nil),
		PsPreflight:            mui.NewSignal(psdetect.PreflightEnv{WebView2Available: true}),
		CleanCcx:               mui.NewSignal(true),
		PsBusy:                 mui.NewSignal(false),
		PsStatusMessage:        mui.NewSignal(""),
		PsInstallDone:          mui.NewSignal(false),
		PsRestartNotice:        mui.NewSignal(""),
		PsPendingRestart:       mui.NewSignal(false),
		PsRestarting:           mui.NewSignal(false),
		UninstallOpen:          mui.NewSignal(false),
		UninstallTarget:        mui.NewSignal(psdetect.PSInstance{}),
		ComfyInstance:          mui.NewSignalFunc[*comfydetect.ComfyInstance](nil, nil),
		ComfyDiscovered:        mui.NewSignalFunc[[]comfydetect.ComfyCandidate](nil, nil),
		ComfyEndpoint:          mui.NewSignal(comfydetect.DefaultEndpoint),
		ComfyLauncherPick:      mui.NewSignal(""),
		ComfyMountedDirs:       mui.NewSignalFunc[[]comfyext.MountedModelDir](nil, nil),
		ComfyBusy:              mui.NewSignal(false),
		ComfyScanning:          mui.NewSignal(false),
		ComfyLaunching:         mui.NewSignal(false),
		ComfyStatusMsg:         mui.NewSignal(""),
		ComfyRestartNotice:     mui.NewSignal(""),
		AllowOverwriteGit:      mui.NewSignal(false),
		ComfyPickerOpen:        mui.NewSignal(false),
		ComfyPickerTitle:       mui.NewSignal("选择 ComfyUI"),
		ComfyPickerItems:       mui.NewSignalFunc[[]comfydetect.ComfyCandidate](nil, nil),
		ManifestData:           m,
		MirrorChoice:           mui.NewSignal(mirrorLabels[0]),
		SelectedWfID:           mui.NewSignal(firstWfID),
		SlotMatches:            mui.NewSignalFunc[[]matcher.SlotMatchResult](nil, nil),
		WorkflowReadiness:      mui.NewSignalFunc[map[string]WorkflowReadiness](map[string]WorkflowReadiness{}, nil),
		PublishedWfs:           mui.NewSignalFunc[map[string]bool](map[string]bool{}, nil),
		LocalWfStatus:          mui.NewSignalFunc[map[string]bridge.LocalWorkflowStatus](map[string]bridge.LocalWorkflowStatus{}, nil),
		FuzzyConfirmed:         prefs.ConfirmedModelsCopy(),
		FuzzyDraft:             map[string]*mui.Signal[string]{},
		ModelsBusy:             mui.NewSignal(false),
		Downloads:              mui.NewSignalFunc[[]DownloadItem](nil, nil),
		SyncConflictOpen:       mui.NewSignal(false),
		SyncConflictWf:         mui.NewSignalFunc[manifest.WorkflowSpec](manifest.WorkflowSpec{}, nil),
		SyncConflictMatches:    mui.NewSignalFunc[[]matcher.SlotMatchResult](nil, nil),
		OfflineOpenDialogOpen:  mui.NewSignal(false),
		OfflineOpenWf:          mui.NewSignalFunc[manifest.WorkflowSpec](manifest.WorkflowSpec{}, nil),
		OfflineOpenMatches:     mui.NewSignalFunc[[]matcher.SlotMatchResult](nil, nil),
		PluginUpdate:           mui.NewSignal[*updater.CheckResult](nil),
		NodeUpdate:             mui.NewSignal[*updater.CheckResult](nil),
		UpdateDialogOpen:       mui.NewSignal(false),
		WhatsNewOpen:           mui.NewSignal(false),
		WhatsNewKind:           mui.NewSignal(whatsNewKindIntro),
		WhatsNewRev:            mui.NewSignal(0),
		WhatsNewSlide:          mui.NewSignal(0),
		WhatsNewPhase:          mui.NewSignal(0),
		UpdateToastOpen:        mui.NewSignal(false),
		UpdateChecking:         mui.NewSignal(false),
		UpdateDownloading:      mui.NewSignal(false),
		UpdateProgressPct:      mui.NewSignal(0),
		UpdateStatusText:       mui.NewSignal(""),
		UpdateError:            mui.NewSignal(""),
		ResetDialogOpen:        mui.NewSignal(false),
		ResetOptManager:        mui.NewSignal(false),
		ResetOptPluginSettings: mui.NewSignal(false),
		ResetOptPluginAPIKeys:  mui.NewSignal(false),
		ResetBusy:              mui.NewSignal(false),
		ResetError:             mui.NewSignal(""),
		customPSDirs:           prefs.CustomPSDirsCopy(),
		skipAutoScan:           skipAutoScan,
	}

	app.initDownloadManager()

	if !skipAutoScan {
		app.RefreshPS()
		app.AutoDetectComfy()
		app.RefreshServices()
		// First-run onboarding only appears when no compatible Photoshop has the plugin installed yet.
		if !app.hasAnyInstalledPS() {
			app.ActiveTab.Set("home")
		} else {
			app.ActiveTab.Set("ps")
		}
		if app.ShouldShowWhatsNewOnStartup() {
			app.OpenWhatsNew()
		}
	} else {
		app.RefreshWorkflowMatches()
		app.RefreshServices()
	}
	return app
}

func (a *App) hasAnyInstalledPS() bool {
	for _, inst := range a.PsInstances.Peek() {
		if isPSPluginInstalled(inst) {
			return true
		}
	}
	return false
}

// BuildRestartNotice builds a precise single-component or combined post-update restart notice.
// Updating only PS never mentions ComfyUI; updating only ComfyUI-Henjicc never mentions Photoshop.
func BuildRestartNotice(psUpdated, psRunning, comfyUpdated, comfyRunning bool) string {
	switch {
	case psUpdated && comfyUpdated:
		switch {
		case psRunning && comfyRunning:
			return "PS 插件与 ComfyUI-Henjicc 节点已更新，重启 Photoshop 与 ComfyUI 后生效"
		case psRunning && !comfyRunning:
			return "PS 插件与 ComfyUI-Henjicc 节点已更新，重启 Photoshop 并启动 ComfyUI 后生效"
		case !psRunning && comfyRunning:
			return "PS 插件与 ComfyUI-Henjicc 节点已更新，重启 ComfyUI 并启动 Photoshop 后生效"
		default:
			return "PS 插件与 ComfyUI-Henjicc 节点已安装，启动 Photoshop 与 ComfyUI 后即可使用"
		}
	case psUpdated:
		if psRunning {
			return "PS 插件已更新，重启 Photoshop 后生效（文件 → 自动 → 痕迹 AI）"
		}
		return "PS 插件已安装，启动 Photoshop 后即可使用（文件 → 自动 → 痕迹 AI）"
	case comfyUpdated:
		if comfyRunning {
			return "ComfyUI-Henjicc 节点已更新，重启 ComfyUI 后生效"
		}
		return "ComfyUI-Henjicc 节点已安装，启动 ComfyUI 后生效"
	default:
		return ""
	}
}

// SetPostUpdateState marks that this launch arrived right after an in-place OTA update.
func (a *App) SetPostUpdateState(fromVersion string) {
	a.AfterUpdate = true
	a.UpdatedFrom = strings.TrimSpace(fromVersion)
	a.OpenWhatsNew()
}

func cleanPSDir(dir string) string {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return ""
	}
	if abs, err := filepath.Abs(trimmed); err == nil {
		return abs
	}
	return filepath.Clean(trimmed)
}

func normalizePSPathKey(p string) string {
	return strings.ToLower(cleanPSDir(p))
}

func samePathFold(a, b string) bool {
	na := normalizePSPathKey(a)
	nb := normalizePSPathKey(b)
	return na != "" && na == nb
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func sortPSInstances(list []psdetect.PSInstance) {
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].Compatible != list[j].Compatible {
			return list[i].Compatible
		}
		if list[i].Major != list[j].Major {
			return list[i].Major > list[j].Major
		}
		if list[i].Minor != list[j].Minor {
			return list[i].Minor > list[j].Minor
		}
		return strings.ToLower(list[i].ExePath) < strings.ToLower(list[j].ExePath)
	})
}

func (a *App) rememberCustomPSDir(dir string) {
	cleaned := cleanPSDir(dir)
	if cleaned == "" {
		return
	}
	key := strings.ToLower(cleaned)
	existsMem := false
	for _, existing := range a.customPSDirs {
		if normalizePSPathKey(existing) == key {
			existsMem = true
			break
		}
	}
	if !existsMem {
		a.customPSDirs = append(a.customPSDirs, cleaned)
	}
	addedPref := a.Prefs.AddCustomPSDir(cleaned)
	if addedPref && !a.NoPrefs {
		_ = userprefs.Save(a.Prefs)
	}
}

func (a *App) collectCustomPSDirs(prevList []psdetect.PSInstance) []string {
	seen := make(map[string]bool)
	var out []string
	add := func(dir string) {
		cleaned := cleanPSDir(dir)
		if cleaned == "" {
			return
		}
		key := strings.ToLower(cleaned)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, cleaned)
	}
	for _, d := range a.customPSDirs {
		add(d)
	}
	for _, d := range a.Prefs.CustomPSDirs {
		add(d)
	}
	for _, inst := range prevList {
		add(inst.InstallDir)
	}
	return out
}

func (a *App) RefreshPS() {
	type prevPSState struct {
		selected    bool
		needsAction bool
		kind        string
		edition     string
	}

	prevList := a.PsInstances.Peek()
	prevByID := make(map[string]prevPSState, len(prevList))
	prevByDir := make(map[string]prevPSState, len(prevList))
	for _, prev := range prevList {
		st := prevPSState{
			selected:    prev.Selected,
			needsAction: a.psNeedsInstallOrUpdate(prev),
			kind:        prev.Kind,
			edition:     prev.SelectedEdition,
		}
		if idKey := strings.ToLower(strings.TrimSpace(prev.ID)); idKey != "" {
			prevByID[idKey] = st
		}
		if dirKey := normalizePSPathKey(prev.InstallDir); dirKey != "" {
			prevByDir[dirKey] = st
		}
	}

	discoverFn := a.discoverPS
	if discoverFn == nil {
		discoverFn = psdetect.DiscoverAll
	}
	preflightFn := a.inspectPreflight
	if preflightFn == nil {
		preflightFn = psdetect.InspectPreflight
	}

	discovered := discoverFn()
	customCandidates := a.collectCustomPSDirs(prevList)
	merged := make([]psdetect.PSInstance, 0, len(discovered)+len(customCandidates))
	seenID := make(map[string]bool, len(discovered)+len(customCandidates))
	seenDir := make(map[string]bool, len(discovered)+len(customCandidates))

	applyPrevState := func(inst *psdetect.PSInstance) {
		idKey := strings.ToLower(strings.TrimSpace(inst.ID))
		dirKey := normalizePSPathKey(inst.InstallDir)

		prev, hasPrev := prevByID[idKey]
		if !hasPrev && dirKey != "" {
			prev, hasPrev = prevByDir[dirKey]
		}
		if hasPrev && inst.SupportsUXP && (prev.edition == psdetect.EditionUXP || prev.edition == psdetect.EditionCompanion) {
			inst.SelectedEdition = prev.edition
		}
		nowNeedsAction := a.psNeedsInstallOrUpdate(*inst)

		if !inst.Compatible {
			inst.Selected = false
		} else if hasPrev {
			if prev.needsAction == nowNeedsAction {
				inst.Selected = prev.selected && nowNeedsAction
			} else {
				inst.Selected = nowNeedsAction
			}
			if prev.kind == "便携版 (PortableApps)" && inst.Kind == "绿色 / 自定义版" {
				inst.Kind = prev.kind
			}
		} else {
			inst.Selected = nowNeedsAction
		}
	}

	addMerged := func(inst psdetect.PSInstance) {
		idKey := strings.ToLower(strings.TrimSpace(inst.ID))
		dirKey := normalizePSPathKey(inst.InstallDir)
		if (idKey != "" && seenID[idKey]) || (dirKey != "" && seenDir[dirKey]) {
			return
		}
		applyPrevState(&inst)
		if idKey != "" {
			seenID[idKey] = true
		}
		if dirKey != "" {
			seenDir[dirKey] = true
		}
		merged = append(merged, inst)
	}

	for _, inst := range discovered {
		addMerged(inst)
	}

	// Re-probe all custom, persisted, and previously-visible PS directories so
	// manually selected portable installations stay in place across install/uninstall/refresh.
	for _, dir := range customCandidates {
		if dirKey := normalizePSPathKey(dir); dirKey != "" && seenDir[dirKey] {
			continue
		}
		inst, err := psdetect.AddFromPath(dir)
		if err != nil {
			continue
		}
		addMerged(inst)
	}

	sortPSInstances(merged)
	supported, unsupported := psdetect.SplitCompatible(merged)

	env := preflightFn()
	a.PsInstances.Set(supported)
	a.PsUnsupported.Set(unsupported)
	a.PsPreflight.Set(env)
	if a.PsPendingRestart != nil && a.PsPendingRestart.Peek() {
		anyInstalledRunning := false
		for _, inst := range supported {
			if isPSPluginInstalled(inst) && inst.Running {
				anyInstalledRunning = true
				break
			}
		}
		if !anyInstalledRunning {
			a.PsPendingRestart.Set(false)
		}
	}
}

func (a *App) AutoDetectComfy() {
	if cur := a.ComfyInstance.Peek(); cur != nil && strings.TrimSpace(cur.RootDir) != "" {
		a.RefreshComfy()
		return
	}
	if prefRoot := strings.TrimSpace(a.Prefs.ComfyRoot); prefRoot != "" {
		if resolved, ok := comfydetect.ResolveComfyRoot(prefRoot); ok {
			a.refreshComfyWithSyncAdoption(resolved, a.Prefs.EndpointFor(resolved), a.Prefs.LauncherFor(resolved))
			return
		}
	}
	discoverFn := a.discoverComfy
	if discoverFn == nil {
		discoverFn = comfydetect.DiscoverCommon
	}
	found := discoverFn(a.Prefs.ComfyRoot)
	a.recordDiscoveredComfy(found)
	if len(found) > 0 {
		root := found[0].RootDir
		if found[0].Running {
			if syncEP, _, hasSync := a.pendingPSLoopbackSync(); hasSync {
				if foundNorm, ok := userprefs.NormalizeSyncEndpoint(found[0].Endpoint); ok && foundNorm != syncEP {
					a.refreshComfyRoot(root, a.Prefs.EndpointFor(root), a.Prefs.LauncherFor(root), false)
					return
				}
			}
		}
		a.refreshComfyWithSyncAdoption(root, a.Prefs.EndpointFor(root), a.Prefs.LauncherFor(root))
		return
	}
	a.RefreshWorkflowMatches()
}

func (a *App) recordDiscoveredComfy(found []comfydetect.ComfyInstance) {
	if len(found) == 0 {
		a.ComfyDiscovered.Set(nil)
		return
	}
	cands := make([]comfydetect.ComfyCandidate, 0, len(found))
	for _, inst := range found {
		cands = append(cands, comfydetect.CandidateFromInstance(inst))
	}
	a.ComfyDiscovered.Set(cands)
}

// RefreshComfy re-inspects the currently connected ComfyUI directory in place,
// preserving the selected root and preferences without ever resetting ComfyInstance to nil.
func (a *App) RefreshComfy() *comfydetect.ComfyInstance {
	cur := a.ComfyInstance.Peek()
	if cur == nil || strings.TrimSpace(cur.RootDir) == "" {
		a.AutoDetectComfy()
		return a.ComfyInstance.Peek()
	}
	root := cur.RootDir
	return a.refreshComfyWithSyncAdoption(
		root,
		a.Prefs.EndpointFor(root),
		firstNonEmpty(a.Prefs.LauncherFor(root), cur.SelectedLauncher),
	)
}

func (a *App) pendingPSLoopbackSync() (endpoint string, updatedAt int64, ok bool) {
	if a.NoPrefs {
		return "", 0, false
	}
	st, loaded := userprefs.LoadComfySync()
	if !loaded {
		return "", 0, false
	}
	if st.UpdatedBy != userprefs.ComfySyncByPSPlugin ||
		st.EndpointUpdatedAt <= a.Prefs.ComfySyncSeenAt ||
		!userprefs.IsLoopbackEndpoint(st.Endpoint) {
		return "", 0, false
	}
	return st.Endpoint, st.EndpointUpdatedAt, true
}

// refreshComfyWithSyncAdoption adopts a newer loopback endpoint written by the PS plugin
// when no live local ComfyUI is actively running on a conflicting port. Never writes
// comfyui-sync.json during automatic startup detection or refresh.
func (a *App) refreshComfyWithSyncAdoption(rootDir, savedEndpoint, preferredLauncher string) *comfydetect.ComfyInstance {
	syncEP, syncTS, hasSync := a.pendingPSLoopbackSync()
	if !hasSync {
		return a.refreshComfyRoot(rootDir, savedEndpoint, preferredLauncher, false)
	}

	rootDir = strings.TrimSpace(rootDir)
	if rootDir == "" {
		return nil
	}
	inspectFn := a.inspectComfy
	if inspectFn == nil {
		inspectFn = comfydetect.InspectWithPreference
	}

	if cur := a.ComfyInstance.Peek(); cur != nil && samePathFold(cur.RootDir, rootDir) && cur.Running {
		if curNorm, ok := userprefs.NormalizeSyncEndpoint(cur.Endpoint); ok && curNorm != syncEP {
			probe := inspectFn(rootDir, firstNonEmpty(savedEndpoint, cur.Endpoint), preferredLauncher)
			probeNorm, _ := userprefs.NormalizeSyncEndpoint(probe.Endpoint)
			if probe.Running && probeNorm != "" && probeNorm != syncEP {
				a.SetComfyInstance(&probe, false)
				return &probe
			}
		}
	}

	refreshed := inspectFn(rootDir, syncEP, preferredLauncher)
	refreshedNorm, _ := userprefs.NormalizeSyncEndpoint(refreshed.Endpoint)
	if refreshed.Running && refreshedNorm != "" && refreshedNorm != syncEP {
		a.SetComfyInstance(&refreshed, false)
		return &refreshed
	}

	if refreshedNorm == syncEP || (!refreshed.Running && refreshedNorm == "") {
		if refreshed.Endpoint == "" {
			refreshed.Endpoint = syncEP
		}
		a.Prefs.SetEndpointFor(refreshed.RootDir, syncEP)
		a.Prefs.ComfySyncSeenAt = syncTS
		if !a.NoPrefs {
			_ = userprefs.Save(a.Prefs)
		}
	}
	a.SetComfyInstance(&refreshed, false)
	return &refreshed
}

func (a *App) syncComfyEndpointToShared(ep string, autoEnable bool) {
	if a.NoPrefs {
		return
	}
	norm, ok := userprefs.NormalizeSyncEndpoint(ep)
	if !ok {
		if autoEnable {
			_ = userprefs.UpdateComfySyncFromInstaller("", true)
		}
		return
	}
	_ = userprefs.UpdateComfySyncFromInstaller(norm, autoEnable)
}

func (a *App) persistAndSyncComfyEndpoint(rootDir, fallbackEndpoint string, autoEnable bool) {
	if a.NoPrefs {
		return
	}
	ep := firstNonEmpty(a.ComfyEndpoint.Peek(), fallbackEndpoint)
	if norm, ok := userprefs.NormalizeSyncEndpoint(ep); ok {
		ep = norm
	} else {
		ep = strings.TrimSpace(ep)
	}
	if rootDir != "" && ep != "" {
		a.Prefs.SetEndpointFor(rootDir, ep)
		_ = userprefs.Save(a.Prefs)
	}
	a.syncComfyEndpointToShared(ep, autoEnable)
}

func (a *App) refreshComfyRoot(rootDir, explicitEndpoint, preferredLauncher string, persist bool) *comfydetect.ComfyInstance {
	rootDir = strings.TrimSpace(rootDir)
	if rootDir == "" {
		return nil
	}
	inspectFn := a.inspectComfy
	if inspectFn == nil {
		inspectFn = comfydetect.InspectWithPreference
	}
	refreshed := inspectFn(rootDir, explicitEndpoint, preferredLauncher)
	a.SetComfyInstance(&refreshed, persist)
	return &refreshed
}

// refreshComfyRootAsync probes a ComfyUI root on a background goroutine with sequence gating
// so HTTP / filesystem checks never block the UI thread.
func (a *App) refreshComfyRootAsync(c *mui.Context, rootDir, explicitEndpoint, preferredLauncher string, persist bool, onDone func(*comfydetect.ComfyInstance)) {
	rootDir = strings.TrimSpace(rootDir)
	if rootDir == "" {
		if onDone != nil {
			onDone(nil)
		}
		return
	}
	seq := a.comfyProbeSeq.Add(1)
	a.ComfyScanning.Set(true)
	inspectFn := a.inspectComfy
	if inspectFn == nil {
		inspectFn = comfydetect.InspectWithPreference
	}
	go func() {
		refreshed := inspectFn(rootDir, explicitEndpoint, preferredLauncher)
		postUI(c, func() {
			if a.comfyProbeSeq.Load() != seq {
				return
			}
			a.ComfyScanning.Set(false)
			a.SetComfyInstance(&refreshed, persist)
			if onDone != nil {
				onDone(&refreshed)
			}
		})
	}()
}

// refreshComfyAsync refreshes the active ComfyUI instance (or auto-detects if none) off the UI thread.
func (a *App) refreshComfyAsync(c *mui.Context, onDone func(*comfydetect.ComfyInstance)) {
	cur := a.ComfyInstance.Peek()
	if cur == nil || strings.TrimSpace(cur.RootDir) == "" {
		a.rescanComfyAuto(c)
		if onDone != nil {
			onDone(nil)
		}
		return
	}
	root := cur.RootDir
	savedEP := a.Prefs.EndpointFor(root)
	preferredLauncher := firstNonEmpty(a.Prefs.LauncherFor(root), cur.SelectedLauncher)
	syncEP, syncTS, hasSync := a.pendingPSLoopbackSync()
	if !hasSync {
		a.refreshComfyRootAsync(c, root, savedEP, preferredLauncher, false, onDone)
		return
	}
	seq := a.comfyProbeSeq.Add(1)
	a.ComfyScanning.Set(true)
	inspectFn := a.inspectComfy
	if inspectFn == nil {
		inspectFn = comfydetect.InspectWithPreference
	}
	curRunning := cur.Running
	curEndpoint := cur.Endpoint
	go func() {
		var result comfydetect.ComfyInstance
		adoptSync := false
		if curRunning {
			if curNorm, ok := userprefs.NormalizeSyncEndpoint(curEndpoint); ok && curNorm != syncEP {
				probe := inspectFn(root, firstNonEmpty(savedEP, curEndpoint), preferredLauncher)
				probeNorm, _ := userprefs.NormalizeSyncEndpoint(probe.Endpoint)
				if probe.Running && probeNorm != "" && probeNorm != syncEP {
					result = probe
					goto finish
				}
			}
		}
		result = inspectFn(root, syncEP, preferredLauncher)
		if refreshedNorm, _ := userprefs.NormalizeSyncEndpoint(result.Endpoint); !(result.Running && refreshedNorm != "" && refreshedNorm != syncEP) {
			if refreshedNorm == syncEP || (!result.Running && refreshedNorm == "") {
				if result.Endpoint == "" {
					result.Endpoint = syncEP
				}
				adoptSync = true
			}
		}
	finish:
		postUI(c, func() {
			if a.comfyProbeSeq.Load() != seq {
				return
			}
			a.ComfyScanning.Set(false)
			if adoptSync {
				a.Prefs.SetEndpointFor(result.RootDir, syncEP)
				a.Prefs.ComfySyncSeenAt = syncTS
				if !a.NoPrefs {
					_ = userprefs.Save(a.Prefs)
				}
			}
			a.SetComfyInstance(&result, false)
			if onDone != nil {
				onDone(&result)
			}
		})
	}()
}

func (a *App) SetComfyInstance(inst *comfydetect.ComfyInstance, persist bool) {
	prev := a.ComfyInstance.Peek()
	if prev != nil && (inst == nil || !samePathFold(prev.RootDir, inst.RootDir)) {
		a.ComfyRestartNotice.Set("")
	}
	a.ComfyInstance.Set(inst)
	if inst != nil {
		if inst.Endpoint != "" {
			a.ComfyEndpoint.Set(inst.Endpoint)
		}
		a.ComfyLauncherPick.Set(launcherLabelForPath(inst.Launchers, inst.SelectedLauncher))
		dirs, err := comfyext.ListMountedModelDirs(inst.ExtraPathsFile)
		if err != nil {
			dirs = nil
		}
		dirs = comfyext.MergeReadOnlyModelDirs(dirs, inst.SharedModelsDirs, "桌面共享")
		a.ComfyMountedDirs.Set(dirs)
		a.PublishedWfs.Set(bridge.ListPublishedIDs(inst.WorkflowStoreDir))
		if persist {
			a.Prefs.ComfyRoot = inst.RootDir
			if inst.SelectedLauncher != "" {
				a.Prefs.SetLauncherFor(inst.RootDir, inst.SelectedLauncher)
			}
			if !a.NoPrefs {
				_ = userprefs.Save(a.Prefs)
			}
		}
	} else {
		a.ComfyLauncherPick.Set("")
		a.ComfyMountedDirs.Set(nil)
		a.PublishedWfs.Set(map[string]bool{})
		a.LocalWfStatus.Set(map[string]bridge.LocalWorkflowStatus{})
	}
	a.invalidateModelIndexCache()
	a.RefreshWorkflowMatches()
}

func launcherLabelForPath(launchers []comfydetect.LauncherCandidate, target string) string {
	for _, l := range launchers {
		if strings.EqualFold(filepath.Clean(l.Path), filepath.Clean(target)) {
			return l.Label
		}
	}
	if len(launchers) > 0 {
		return launchers[0].Label
	}
	return ""
}

func (a *App) invalidateModelIndexCache() {
	a.cachedModelIndexKey = ""
	a.cachedModelIndex = nil
}

func modelIndexCacheKey(inst *comfydetect.ComfyInstance) string {
	if inst == nil {
		return ""
	}
	return strings.ToLower(strings.Join([]string{
		filepath.Clean(inst.ModelsDir),
		filepath.Clean(inst.ExtraPathsFile),
		strings.Join(inst.SharedModelsDirs, "\x00"),
	}, "\x01"))
}

// SelectWorkflow switches the active workflow and recomputes slot matches using
// the cached local model index so sidebar navigation never blocks on disk walks.
func (a *App) SelectWorkflow(id string) {
	a.SelectedWfID.Set(id)
	a.refreshWorkflowMatches(false)
}

func (a *App) RefreshWorkflowMatches() {
	a.refreshWorkflowMatches(true)
}

func (a *App) refreshWorkflowMatches(rescanDisk bool) {
	if len(a.ManifestData.Workflows) == 0 {
		a.SlotMatches.Set(nil)
		a.WorkflowReadiness.Set(map[string]WorkflowReadiness{})
		a.LocalWfStatus.Set(map[string]bridge.LocalWorkflowStatus{})
		return
	}
	var localIndex map[string][]matcher.LocalWeight
	inst := a.ComfyInstance.Peek()
	if inst != nil {
		key := modelIndexCacheKey(inst)
		if !rescanDisk && a.cachedModelIndex != nil && a.cachedModelIndexKey == key {
			localIndex = a.cachedModelIndex
		} else {
			localIndex = matcher.IndexLocalModelsWithExtra(inst.ModelsDir, inst.ExtraPathsFile, inst.SharedModelsDirs)
			a.cachedModelIndexKey = key
			a.cachedModelIndex = localIndex
		}
		a.PublishedWfs.Set(bridge.ListPublishedIDs(inst.WorkflowStoreDir))
	} else {
		a.invalidateModelIndexCache()
	}

	selected := a.currentWorkflow()
	selectedID := ""
	if selected != nil {
		selectedID = selected.ID
	}

	readinessMap := make(map[string]WorkflowReadiness, len(a.ManifestData.Workflows))
	localStatusMap := make(map[string]bridge.LocalWorkflowStatus, len(a.ManifestData.Workflows))
	var selectedMatches []matcher.SlotMatchResult

	for _, wf := range a.ManifestData.Workflows {
		matches := matcher.MatchWorkflow(wf, a.ManifestData, localIndex, a.FuzzyConfirmed[wf.ID])
		var r WorkflowReadiness
		for _, sm := range matches {
			if sm.Slot.Optional {
				continue
			}
			r.TotalReq++
			switch sm.Tier {
			case matcher.TierMatched:
				r.ReadyReq++
			case matcher.TierFuzzy:
				r.FuzzyReq++
			case matcher.TierMissing:
				r.MissingReq++
				r.MissingBytes += sm.Model.SizeBytes
			}
		}
		readinessMap[wf.ID] = r
		if inst != nil {
			localStatusMap[wf.ID] = bridge.InspectLocalWorkflow(inst.WorkflowStoreDir, wf)
		}
		if wf.ID == selectedID {
			selectedMatches = matches
		}
	}

	a.WorkflowReadiness.Set(readinessMap)
	a.LocalWfStatus.Set(localStatusMap)
	a.SlotMatches.Set(selectedMatches)
}

func (a *App) currentWorkflow() *manifest.WorkflowSpec {
	id := a.SelectedWfID.Peek()
	for i := range a.ManifestData.Workflows {
		if a.ManifestData.Workflows[i].ID == id {
			return &a.ManifestData.Workflows[i]
		}
	}
	if len(a.ManifestData.Workflows) > 0 {
		return &a.ManifestData.Workflows[0]
	}
	return nil
}

// View builds the root window: a draggable tab bar over the selected page.
func (a *App) View() {
	c := mui.Current()
	a.bindDownloadUIContext(c)
	c.SetTheme(BuildDarkTheme())
	applyGlobalMotion(c)

	if !a.skipAutoScan {
		a.silentUpdateOnce.Do(func() {
			a.scheduleSilentUpdateCheck(c)
		})
	}

	root := mui.Column().
		Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(ColCanvas)).
		OnFileDragOver(func(over bool) { a.DropHot.Set(over) }).
		OnFileDrop(func(files []string) {
			a.DropHot.Set(false)
			a.handleDroppedFiles(c, files)
		})

	root.Children(func() {
		a.renderTopBar(c)
		mui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
			mui.DynamicOn(a.ActiveTab.Get, func(tab string) {
				mui.Column().Style(stTabContent).Children(func() {
					switch tab {
					case "comfy", "models":
						a.renderComfyModule(c)
					case "services":
						a.renderServicesModule(c)
					case "ps":
						a.renderPSModule(c)
					default:
						a.renderHomeModule(c)
					}
				})
			})
		})
	})

	a.renderUninstallDialog(c)
	a.renderDownloadQueueDialog(c)
	a.renderSyncConflictDialog(c)
	a.renderOfflineOpenDialog(c)
	a.renderComfyGuideDialog(c)
	a.renderComfyPickerDialog(c)
	a.renderDevSourceDialog(c)
	a.renderUpdateDialog(c)
	a.renderWhatsNewDialog(c)
	a.renderResetDialog(c)
	a.renderExtInstallDialog(c)
	a.renderExtUninstallDialog(c)
	a.renderExtSkillDialog(c)
	a.renderUpdateFloatingCard(c)
	renderToastViewport()

	a.pendingExtOnce.Do(func() {
		a.pendingExtMu.Lock()
		p := a.pendingExtPath
		a.pendingExtPath = ""
		a.pendingExtMu.Unlock()
		if p != "" {
			c.Post(func() {
				a.openExternalHJPSOnUI(c, p)
			})
		}
	})
}

func (a *App) renderTopBar(c *mui.Context) {
	bar := c.TitleBar()
	mui.Box().DragWindow().Style(s.Dynamic(func() s.Attr {
		b := bar.Get()
		return s.Of(
			s.Width(s.Fill),
			s.Height(max(b.Height, TopBarHeight)),
			s.Background(ColHeaderFooter),
			s.BorderWidth(0, 0, 1, 0),
			s.BorderColor(ColDivider),
		)
	})).Children(func() {
		// Layer 1: Left brand + Right utility icons (full width)
		mui.Row().DragWindow().Style(s.Dynamic(func() s.Attr {
			b := bar.Get()
			padLeft := max(b.Left+8, 18)
			if runtime.GOOS == "darwin" {
				padLeft = max(b.Left+12, 20)
			}
			return s.Of(
				s.Width(s.Fill),
				s.Height(s.Fill),
				s.Padding(0, b.Right+10, 0, padLeft),
				s.Align(s.Center),
				s.Justify(s.SpaceBetween),
				s.Gap(8),
			)
		})).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(8), s.NoShrink(true)).Children(func() {
				if runtime.GOOS != "darwin" {
					if svgBrandMark != nil {
						mui.Icon(svgBrandMark).Style(s.Width(15), s.Height(17), s.TextColor(ColBrand))
					}
					mui.Text(AppTitle).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true))
				}
			})

			mui.Row().Style(s.Align(s.Center), s.Gap(4), s.NoShrink(true)).Children(func() {
				if a.DevCfg.Enabled {
					mui.ButtonBase().Label("开发").Style(StTopUtil).
						Tooltip("本地开发源配置与模拟目录").
						OnClick(func() { a.DevDialogOpen.Set(true) }).
						Children(func() {
							renderDot(ColWarning)
							mui.Text("开发")
						})
				}
				mui.ButtonBase().Label("下载队列").Style(StTopUtil).
					Tooltip("下载队列").
					OnClick(func() { a.QueueOpen.Set(true) }).
					Children(func() {
						mui.Icon(svgDownload).Style(s.Width(15), s.Height(15))
						mui.Dynamic(func() {
							if label := downloadQueueBadge(a.Downloads.Get()); label != "" {
								mui.Text(label).Style(s.NoWrap(true))
							}
						})
					})
				mui.ButtonBase().Label("关于与更新").Style(StTopUtil).
					Tooltip("关于与更新").
					OnClick(func() {
						a.UpdateToastOpen.Set(false)
						a.UpdateDialogOpen.Set(true)
						if a.PluginUpdate.Peek() == nil && !a.UpdateChecking.Peek() {
							a.runUpdateCheck(c, false)
						}
					}).
					Children(func() {
						mui.Icon(svgInfo).Style(s.Width(15), s.Height(15))
						mui.Dynamic(func() {
							res, nodeRes := a.PluginUpdate.Get(), a.NodeUpdate.Get()
							if (res != nil && res.HasUpdate) || (nodeRes != nil && nodeRes.HasUpdate) {
								mui.Text("有更新").Style(s.TextColor(ColLink), s.NoWrap(true))
							}
						})
					})
			})
		})

		// Layer 2: Strictly window-centered 3-tab navigation pill (hidden during first-run onboarding)
		mui.Show(func() bool { return a.ActiveTab.Get() != "home" }, func() {
			mui.Box().PassThrough(true).Style(
				s.Position(s.Absolute),
				s.Left(0), s.Right(0), s.Top(0), s.Bottom(0),
				s.Align(s.Center),
				s.Justify(s.Center),
			).Children(func() {
				mui.Row().Style(StTopTabPill).Children(func() {
					tabs := [][2]string{
						{"ps", "Photoshop"},
						{"comfy", "ComfyUI"},
						{"services", "服务与扩展"},
					}
					for _, tab := range tabs {
						tID, tLabel := tab[0], tab[1]
						mui.ButtonBase().Label(tLabel).
							Style(s.Dynamic(func() s.Attr {
								cur := a.ActiveTab.Get()
								active := cur == tID || (tID == "comfy" && cur == "models")
								if active {
									return StTopTabActive
								}
								return StTopTab
							})).
							OnClick(func() {
								if a.ActiveTab.Peek() == "services" && tID != "services" {
									a.FlushAllExtensionSettings()
								}
								if tID == "services" {
									a.RefreshServices()
									if sec := a.ServiceSection.Peek(); strings.HasPrefix(sec, "ext:") {
										a.onEnterExtensionDetail(c, strings.TrimPrefix(sec, "ext:"))
									}
								}
								a.ActiveTab.Set(tID)
							}).
							Children(func() { mui.Text(tLabel) })
					}
				})
			})
		})
	})
}

func downloadQueueBadge(items []DownloadItem) string {
	queued, paused := false, false
	for _, d := range items {
		switch d.Status {
		case downloader.StatusDownloading, downloader.StatusVerifying:
			if d.TotalBytes > 0 {
				return fmt.Sprintf("%d%%", downloadProgressPct(d))
			}
			return "下载中"
		case downloader.StatusQueued:
			queued = true
		case downloader.StatusPaused:
			paused = true
		}
	}
	switch {
	case queued:
		return "排队中"
	case paused:
		return "已暂停"
	default:
		return ""
	}
}

func (a *App) renderDevSourceDialog(c *mui.Context) {
	if !a.DevCfg.Enabled {
		return
	}
	AnimatedDialog(a.DevDialogOpen, func(panel mui.Element) {
		panel.Style(s.Width(440))
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("本地开发源").Style(StTitle)
			renderIconButton(svgClose, "关闭", StBtnIcon, func() { a.DevDialogOpen.Set(false) })
		})

		mui.Column().Style(StSubCard, s.Gap(6)).Children(func() {
			if a.DevCfg.PluginDistDir != "" {
				mui.Text("PS 插件源：" + a.DevCfg.PluginDistDir).Style(StPath).TooltipTruncated()
			}
			if a.DevCfg.ComfyNodeDir != "" {
				mui.Text("ComfyUI 节点源：" + a.DevCfg.ComfyNodeDir).Style(StPath).TooltipTruncated()
			}
			if a.DevCfg.ManifestPath != "" {
				mui.Text("工作流清单：" + a.DevCfg.ManifestPath).Style(StPath).TooltipTruncated()
			}
		})

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("仅开发者可见，正式版不显示此入口").Style(StMeta)
			mui.Button("初始化 ComfyUI 模拟目录").Style(StBtnSecondary).
				Tooltip("在空白目录生成模拟 ComfyUI 结构，安全演练节点部署与工作流发布").
				OnClick(func() {
					a.DevDialogOpen.Set(false)
					a.ActiveTab.Set("comfy")
					a.createOrOpenSandboxComfy(c)
				})
		})
	})
}

func (a *App) handleDroppedFiles(c *mui.Context, files []string) {
	if len(files) == 0 {
		return
	}
	for _, f := range files {
		if strings.EqualFold(filepath.Ext(strings.TrimSpace(f)), ".hjps") {
			a.inspectAndPromptExtensionInstall(c, f)
			return
		}
	}
	tab := a.ActiveTab.Peek()
	switch tab {
	case "comfy", "models":
		a.probeAndSelectComfy(c, files[0], true, false)
	case "home":
		// Start page accepts both Photoshop and ComfyUI drops: fast ComfyUI roots route directly,
		// otherwise try Photoshop first and fall back to deep ComfyUI probing when no PS matched.
		for _, f := range files {
			if _, ok := comfydetect.ResolveComfyRoot(f); ok {
				a.HomeUseComfy.Set(true)
				a.probeAndSelectComfy(c, f, true, true)
				return
			}
		}
		toastMsg, statusMsg, clearStatus, matchedPS := a.applyDroppedPSFilesDetailed(files)
		if matchedPS {
			if clearStatus {
				a.PsStatusMessage.Set("")
			} else if statusMsg != "" {
				a.PsStatusMessage.Set(statusMsg)
			}
			if toastMsg != "" && c != nil {
				c.Toast(toastMsg)
			}
			return
		}
		a.probeAndSelectComfy(c, files[0], true, true)
	default:
		toastMsg, statusMsg, clearStatus := a.applyDroppedPSFiles(files)
		if clearStatus {
			a.PsStatusMessage.Set("")
		} else if statusMsg != "" {
			a.PsStatusMessage.Set(statusMsg)
		}
		if toastMsg != "" && c != nil {
			c.Toast(toastMsg)
		}
	}
}

func (a *App) applyDroppedPSFiles(files []string) (toastMsg, statusMsg string, clearStatus bool) {
	toastMsg, statusMsg, clearStatus, _ = a.applyDroppedPSFilesDetailed(files)
	return toastMsg, statusMsg, clearStatus
}

func (a *App) applyDroppedPSFilesDetailed(files []string) (toastMsg, statusMsg string, clearStatus bool, matchedAny bool) {
	var (
		added               int
		rejectedUnsupported int
		rejectedUnknown     int
		firstAddedName      string
		firstRejectReason   string
	)
	for _, f := range files {
		inst, err := psdetect.AddFromPath(f)
		if err != nil {
			continue
		}
		kind, reason := a.tryAddManualPS(inst)
		switch kind {
		case manualPSOK:
			added++
			if firstAddedName == "" {
				firstAddedName = inst.Name
			}
		case manualPSRejectUnsupported:
			rejectedUnsupported++
			if firstRejectReason == "" {
				firstRejectReason = reason
			}
		case manualPSRejectUnknownVersion:
			rejectedUnknown++
			if firstRejectReason == "" {
				firstRejectReason = reason
			}
		}
	}

	buildRejectSummary := func() string {
		var parts []string
		if rejectedUnsupported > 0 {
			parts = append(parts, fmt.Sprintf("%d 个旧版本", rejectedUnsupported))
		}
		if rejectedUnknown > 0 {
			parts = append(parts, fmt.Sprintf("%d 个版本无法识别", rejectedUnknown))
		}
		return strings.Join(parts, "、")
	}

	switch {
	case added > 0 && rejectedUnsupported == 0 && rejectedUnknown == 0:
		if added == 1 && firstAddedName != "" {
			return "已添加 " + firstAddedName, "", true, true
		}
		return fmt.Sprintf("已添加 %d 个 Photoshop", added), "", true, true
	case added > 0:
		msg := fmt.Sprintf("已添加 %d 个兼容版本，已忽略 %s（需 Photoshop 2021 (22.0)+）", added, buildRejectSummary())
		return msg, msg, false, true
	case rejectedUnsupported+rejectedUnknown == 1 && firstRejectReason != "":
		return firstRejectReason, firstRejectReason, false, true
	case rejectedUnsupported+rejectedUnknown > 1:
		msg := fmt.Sprintf("已忽略 %s，仅支持 Photoshop 2021 (22.0) 及以上", buildRejectSummary())
		return msg, msg, false, true
	default:
		if runtime.GOOS == "darwin" {
			return "未检测到有效 Photoshop 应用", "", false, false
		}
		return "未检测到有效 Photoshop.exe", "", false, false
	}
}

func (a *App) upsertPSInstance(inst psdetect.PSInstance) {
	if !inst.Compatible || inst.VersionUnknown() {
		return
	}
	a.rememberCustomPSDir(inst.InstallDir)
	inst.Selected = a.psNeedsInstallOrUpdate(inst)

	list := append([]psdetect.PSInstance(nil), a.PsInstances.Peek()...)
	instDirKey := normalizePSPathKey(inst.InstallDir)
	for i := range list {
		if strings.EqualFold(list[i].ID, inst.ID) ||
			(instDirKey != "" && normalizePSPathKey(list[i].InstallDir) == instDirKey) {
			list[i] = inst
			a.PsInstances.Set(list)
			return
		}
	}
	list = append([]psdetect.PSInstance{inst}, list...)
	a.PsInstances.Set(list)
}

const topNoticeToastID = "henji-top-notice"

// ShowTopNotice emits a unified top-down animated toast (either persistent with manual close
// or long-stay auto-dismissing) through the single top ToastViewport.
func (a *App) ShowTopNotice(c *mui.Context, n TopNotice) {
	ctx := c
	if ctx == nil {
		a.mu.Lock()
		ctx = a.dlUI
		a.mu.Unlock()
	}
	if ctx == nil {
		return
	}
	// On the first-run onboarding page, the footer already carries the primary restart/open button.
	if a.ActiveTab.Peek() == "home" && n.ActionKind == "restart_ps" {
		return
	}
	msg := strings.TrimSpace(n.Message)
	if msg == "" {
		a.DismissTopNotice()
		return
	}
	timeout := n.AutoHideDur
	if n.Persistent {
		timeout = -1
	} else if timeout <= 0 {
		timeout = 7 * time.Second
	}
	t := mui.Toast{
		ID:      topNoticeToastID,
		Title:   msg,
		Type:    n.Kind,
		Timeout: timeout,
	}
	if n.ActionKind == "restart_ps" {
		t.Action = "重启 Photoshop"
		t.OnAction = func() { a.restartPhotoshop(ctx) }
	}
	ctx.AddToast(t)
}

// DismissTopNotice closes the active important top notice immediately (with exit animation).
func (a *App) DismissTopNotice() {
	a.mu.Lock()
	ctx := a.dlUI
	a.mu.Unlock()
	if ctx != nil {
		ctx.CloseToast(topNoticeToastID)
	}
}

func formatBytesGB(b int64) string {
	if b <= 0 {
		return ""
	}
	gb := float64(b) / (1024 * 1024 * 1024)
	if gb >= 1.0 {
		return fmt.Sprintf("%.1f GB", gb)
	}
	mb := float64(b) / (1024 * 1024)
	return fmt.Sprintf("%.0f MB", mb)
}
