package ui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/bridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfyext"
	"github.com/henjicc/henji-ai-ps/installer/internal/datareset"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

const (
	AppTitle = "痕迹 AI · Photoshop 版"
)

// AppVersion defaults to the repository version and can be overridden via -ldflags on release builds.
var AppVersion = "0.2.3"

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

type WorkflowReadiness struct {
	ReadyReq   int
	TotalReq   int
	FuzzyReq   int
	MissingReq int
}

type App struct {
	Win                     *mygo.Window
	DevCfg                  devsource.Config
	Payload                 psdeploy.PayloadSource
	Prefs                   userprefs.Prefs
	NoPrefs                 bool
	ReleaseSingleInstance   func()
	ReacquireSingleInstance func()

	ActiveTab      *mui.Signal[string] // "ps" | "comfy" | "models"
	QueueOpen      *mui.Signal[bool]
	DevDialogOpen  *mui.Signal[bool]
	OnboardingOpen *mui.Signal[bool]
	OnboardingStep *mui.Signal[int] // 0 = off, 1 = PS select, 2 = PS install, 3 = ComfyUI, 4 = Models
	ComfyGuideOpen *mui.Signal[bool]
	DropHot        *mui.Signal[bool]

	// Module A: Photoshop Plugin
	PsInstances     *mui.Signal[[]psdetect.PSInstance]
	PsUnsupported   *mui.Signal[[]psdetect.PSInstance]
	PsPreflight     *mui.Signal[psdetect.PreflightEnv]
	CleanCcx        *mui.Signal[bool]
	PsBusy          *mui.Signal[bool]
	PsStatusMessage *mui.Signal[string]
	PsInstallDone   *mui.Signal[bool]
	PsRestartNotice *mui.Signal[string]
	UninstallOpen   *mui.Signal[bool]
	UninstallTarget *mui.Signal[psdetect.PSInstance]

	// Module B: ComfyUI Connection & Extension
	ComfyInstance      *mui.Signal[*comfydetect.ComfyInstance]
	ComfyEndpoint      *mui.Signal[string]
	ComfyLauncherPick  *mui.Signal[string]
	ComfyMountedDirs   *mui.Signal[[]comfyext.MountedModelDir]
	ComfyBusy          *mui.Signal[bool]
	ComfyLaunching     *mui.Signal[bool]
	ComfyStatusMsg     *mui.Signal[string]
	ComfyRestartNotice *mui.Signal[string]
	AllowOverwriteGit  *mui.Signal[bool]

	// Module C: Workflows & Model Manager
	ManifestData      manifest.Manifest
	MirrorChoice      *mui.Signal[string]
	SelectedWfID      *mui.Signal[string]
	SlotMatches       *mui.Signal[[]matcher.SlotMatchResult]
	WorkflowReadiness *mui.Signal[map[string]WorkflowReadiness]
	PublishedWfs      *mui.Signal[map[string]bool]
	LocalWfStatus     *mui.Signal[map[string]bridge.LocalWorkflowStatus]
	FuzzyConfirmed    map[string]map[string]string
	FuzzyDraft        map[string]*mui.Signal[string]
	ModelsBusy            *mui.Signal[bool]
	Downloads             *mui.Signal[[]DownloadItem]
	SyncConflictOpen      *mui.Signal[bool]
	SyncConflictWf        *mui.Signal[manifest.WorkflowSpec]
	SyncConflictMatches   *mui.Signal[[]matcher.SlotMatchResult]
	OfflineOpenDialogOpen *mui.Signal[bool]
	OfflineOpenWf         *mui.Signal[manifest.WorkflowSpec]
	OfflineOpenMatches    *mui.Signal[[]matcher.SlotMatchResult]

	// Updater state (signed manifest via domestic domain + mirror fallback)
	AfterUpdate        bool
	UpdatedFrom        string
	PluginUpdate       *mui.Signal[*updater.CheckResult]
	NodeUpdate         *mui.Signal[*updater.CheckResult]
	UpdateDialogOpen   *mui.Signal[bool]
	UpdateToastOpen    *mui.Signal[bool]
	DismissedPluginVer string
	DismissedNodeVer   string
	UpdateChecking     *mui.Signal[bool]
	UpdateDownloading  *mui.Signal[bool]
	UpdateProgressPct  *mui.Signal[int]
	UpdateStatusText   *mui.Signal[string]
	UpdateError        *mui.Signal[string]

	// Data reset modal state
	ResetDialogOpen        *mui.Signal[bool]
	ResetOptManager        *mui.Signal[bool]
	ResetOptPluginSettings *mui.Signal[bool]
	ResetOptPluginAPIKeys  *mui.Signal[bool]
	ResetBusy              *mui.Signal[bool]
	ResetError             *mui.Signal[string]

	customPSDirs      []string
	discoverPS        func() []psdetect.PSInstance
	inspectPreflight  func() psdetect.PreflightEnv
	executePSPlan     func(plan psdeploy.OpPlan, payload psdeploy.PayloadSource, requireAdmin bool) ([]psdeploy.OpResult, error)
	openFolder        func(dir string) error
	openURL           func(url string)
	discoverComfy     func(string) []comfydetect.ComfyInstance
	inspectComfy      func(rootDir, explicitEndpoint, preferredLauncher string) comfydetect.ComfyInstance
	launchComfyFn     func(comfydetect.LauncherCandidate) error
	downloadModel     func(ctx context.Context, req downloader.Request) error
	checkPluginUpdate func(ctx context.Context, currentVersion string) (*updater.CheckResult, error)
	checkNodeUpdate   func(ctx context.Context, installedVersion string) (*updater.CheckResult, error)
	executeReset      func(opts datareset.Options) (datareset.Result, error)

	skipAutoScan        bool
	silentUpdateOnce    sync.Once
	postUpdateToastOnce sync.Once
	dlMgr               *downloader.Manager
	dlUI                *mui.Context
	dlSyncPending       atomic.Bool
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
	if !skipAutoScan {
		prefs = userprefs.Load()
	}

	app := &App{
		DevCfg:            devCfg,
		Payload:           payload,
		Prefs:             prefs,
		NoPrefs:           skipAutoScan,
		ActiveTab:           mui.NewSignal("ps"),
		QueueOpen:           mui.NewSignal(false),
		DevDialogOpen:       mui.NewSignal(false),
		OnboardingOpen:      mui.NewSignal(!skipAutoScan && !prefs.OnboardingDismissed),
		OnboardingStep:      mui.NewSignal(0),
		ComfyGuideOpen:      mui.NewSignal(false),
		DropHot:             mui.NewSignal(false),
		PsInstances:       mui.NewSignalFunc[[]psdetect.PSInstance](nil, nil),
		PsUnsupported:     mui.NewSignalFunc[[]psdetect.PSInstance](nil, nil),
		PsPreflight:       mui.NewSignal(psdetect.PreflightEnv{WebView2Available: true}),
		CleanCcx:          mui.NewSignal(true),
		PsBusy:               mui.NewSignal(false),
		PsStatusMessage:      mui.NewSignal(""),
		PsInstallDone:        mui.NewSignal(false),
		PsRestartNotice:      mui.NewSignal(""),
		UninstallOpen:        mui.NewSignal(false),
		UninstallTarget:      mui.NewSignal(psdetect.PSInstance{}),
		ComfyInstance:        mui.NewSignalFunc[*comfydetect.ComfyInstance](nil, nil),
		ComfyEndpoint:        mui.NewSignal(comfydetect.DefaultEndpoint),
		ComfyLauncherPick:    mui.NewSignal(""),
		ComfyMountedDirs:     mui.NewSignalFunc[[]comfyext.MountedModelDir](nil, nil),
		ComfyBusy:            mui.NewSignal(false),
		ComfyLaunching:       mui.NewSignal(false),
		ComfyStatusMsg:       mui.NewSignal(""),
		ComfyRestartNotice:   mui.NewSignal(""),
		AllowOverwriteGit:    mui.NewSignal(false),
		ManifestData:         m,
		MirrorChoice:         mui.NewSignal(mirrorLabels[0]),
		SelectedWfID:         mui.NewSignal(firstWfID),
		SlotMatches:          mui.NewSignalFunc[[]matcher.SlotMatchResult](nil, nil),
		WorkflowReadiness:    mui.NewSignalFunc[map[string]WorkflowReadiness](map[string]WorkflowReadiness{}, nil),
		PublishedWfs:         mui.NewSignalFunc[map[string]bool](map[string]bool{}, nil),
		LocalWfStatus:        mui.NewSignalFunc[map[string]bridge.LocalWorkflowStatus](map[string]bridge.LocalWorkflowStatus{}, nil),
		FuzzyConfirmed:       prefs.ConfirmedModelsCopy(),
		FuzzyDraft:           map[string]*mui.Signal[string]{},
		ModelsBusy:            mui.NewSignal(false),
		Downloads:             mui.NewSignalFunc[[]DownloadItem](nil, nil),
		SyncConflictOpen:      mui.NewSignal(false),
		SyncConflictWf:        mui.NewSignalFunc[manifest.WorkflowSpec](manifest.WorkflowSpec{}, nil),
		SyncConflictMatches:   mui.NewSignalFunc[[]matcher.SlotMatchResult](nil, nil),
		OfflineOpenDialogOpen: mui.NewSignal(false),
		OfflineOpenWf:         mui.NewSignalFunc[manifest.WorkflowSpec](manifest.WorkflowSpec{}, nil),
		OfflineOpenMatches:    mui.NewSignalFunc[[]matcher.SlotMatchResult](nil, nil),
		PluginUpdate:          mui.NewSignal[*updater.CheckResult](nil),
		NodeUpdate:            mui.NewSignal[*updater.CheckResult](nil),
		UpdateDialogOpen:      mui.NewSignal(false),
		UpdateToastOpen:       mui.NewSignal(false),
		UpdateChecking:        mui.NewSignal(false),
		UpdateDownloading:     mui.NewSignal(false),
		UpdateProgressPct:     mui.NewSignal(0),
		UpdateStatusText:       mui.NewSignal(""),
		UpdateError:            mui.NewSignal(""),
		ResetDialogOpen:        mui.NewSignal(false),
		ResetOptManager:        mui.NewSignal(false),
		ResetOptPluginSettings: mui.NewSignal(false),
		ResetOptPluginAPIKeys:  mui.NewSignal(false),
		ResetBusy:              mui.NewSignal(false),
		ResetError:             mui.NewSignal(""),
		customPSDirs:           prefs.CustomPSDirsCopy(),
		skipAutoScan:      skipAutoScan,
	}

	app.initDownloadManager()

	if !skipAutoScan {
		app.RefreshPS()
		app.AutoDetectComfy()
	} else {
		app.RefreshWorkflowMatches()
	}
	return app
}

// BuildRestartNotice builds a precise single-component or combined post-update restart notice.
// Updating only PS never mentions ComfyUI; updating only ComfyUI-Henjicc never mentions Photoshop.
func BuildRestartNotice(psUpdated, psRunning, comfyUpdated, comfyRunning bool) string {
	switch {
	case psUpdated && comfyUpdated:
		switch {
		case psRunning && comfyRunning:
			return "PS 插件与 ComfyUI-Henjicc 节点已更新，请分别重启 Photoshop 与 ComfyUI 使新版生效"
		case psRunning && !comfyRunning:
			return "PS 插件与 ComfyUI-Henjicc 节点已更新，请重启 Photoshop，启动 ComfyUI 即可生效"
		case !psRunning && comfyRunning:
			return "PS 插件与 ComfyUI-Henjicc 节点已更新，请重启 ComfyUI，启动 Photoshop 即可生效"
		default:
			return "PS 插件与 ComfyUI-Henjicc 节点已就绪，启动 Photoshop 与 ComfyUI 即可使用"
		}
	case psUpdated:
		if psRunning {
			return "PS 插件已更新，请重启 Photoshop 使新版生效（增效工具 → 痕迹AI）"
		}
		return "PS 插件已就绪，启动 Photoshop 即可使用（增效工具 → 痕迹AI）"
	case comfyUpdated:
		if comfyRunning {
			return "ComfyUI-Henjicc 节点已更新，请重启 ComfyUI 使新版生效"
		}
		return "ComfyUI-Henjicc 节点已部署，启动 ComfyUI 即可生效"
	default:
		return ""
	}
}

// SetPostUpdateState marks that this launch arrived right after an in-place OTA update.
func (a *App) SetPostUpdateState(fromVersion string) {
	a.AfterUpdate = true
	a.UpdatedFrom = strings.TrimSpace(fromVersion)
	a.OnboardingOpen.Set(false)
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
	}

	prevList := a.PsInstances.Peek()
	prevByID := make(map[string]prevPSState, len(prevList))
	prevByDir := make(map[string]prevPSState, len(prevList))
	for _, prev := range prevList {
		st := prevPSState{
			selected:    prev.Selected,
			needsAction: psNeedsInstallOrUpdate(prev),
			kind:        prev.Kind,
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
		nowNeedsAction := psNeedsInstallOrUpdate(*inst)

		prev, hasPrev := prevByID[idKey]
		if !hasPrev && dirKey != "" {
			prev, hasPrev = prevByDir[dirKey]
		}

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

func (a *App) RefreshWorkflowMatches() {
	if len(a.ManifestData.Workflows) == 0 {
		a.SlotMatches.Set(nil)
		a.WorkflowReadiness.Set(map[string]WorkflowReadiness{})
		a.LocalWfStatus.Set(map[string]bridge.LocalWorkflowStatus{})
		return
	}
	var localIndex map[string][]matcher.LocalWeight
	inst := a.ComfyInstance.Peek()
	if inst != nil {
		localIndex = matcher.IndexLocalModelsWithExtra(inst.ModelsDir, inst.ExtraPathsFile, inst.SharedModelsDirs)
		a.PublishedWfs.Set(bridge.ListPublishedIDs(inst.WorkflowStoreDir))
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

// View builds the root 900x600 full-height split-pane Photoshop-Edition MyGo UI.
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

	root := mui.Row().
		Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(ColCanvas)).
		OnFileDragOver(func(over bool) { a.DropHot.Set(over) }).
		OnFileDrop(func(files []string) {
			a.DropHot.Set(false)
			a.handleDroppedFiles(c, files)
		})

	root.Children(func() {
		a.renderRail(c)
		mui.Column().Style(s.Grow(1), s.Width(0), s.Height(s.Fill)).Children(func() {
			mui.DynamicOn(a.ActiveTab.Get, func(tab string) {
				mui.Column().Style(stTabContent).Children(func() {
					switch tab {
					case "comfy":
						a.renderComfyModule(c)
					case "models":
						a.renderModelsModule(c)
					default:
						a.renderPSModule(c)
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
	a.renderOnboardingDialog(c)
	a.renderDevSourceDialog(c)
	a.renderUpdateDialog(c)
	a.renderResetDialog(c)
	a.renderUpdateFloatingCard(c)
	renderToastViewport()

	if a.AfterUpdate {
		a.postUpdateToastOnce.Do(func() {
			c.Post(func() {
				c.Toast("已更新至 v" + AppVersion)
			})
		})
	}
}

func (a *App) renderRail(c *mui.Context) {
	bar := c.TitleBar()
	mui.Column().Style(StRail).Children(func() {
		// Unified 48px draggable header. When macOS traffic lights occupy the top-left (b.Left > 0),
		// keep the top strip clean for native window buttons and place the brand lockup right below.
		mui.Dynamic(func() {
			b := bar.Get()
			h := max(b.Height, TopBarHeight)
			if b.Left > 0 {
				mui.Row().DragWindow().Style(
					s.Width(s.Fill),
					s.Height(h),
					s.Padding(0, 12, 0, b.Left+8),
					s.Align(s.Center),
				)
				mui.Row().Style(
					s.Width(s.Fill),
					s.Padding(2, 14, 12, 14),
					s.Align(s.Center),
					s.Gap(10),
					s.BorderWidth(0, 0, 1, 0),
					s.BorderColor(ColDivider),
				).Children(func() {
					renderBrandLockup()
				})
				return
			}
			mui.Row().DragWindow().Style(
				StRailBrandHeader,
				s.Height(h),
				s.Padding(0, 12, 0, 14),
			).Children(func() {
				renderBrandLockup()
			})
		})

		// Navigation + Bottom utility
		mui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Height(0), s.Padding(10, 12, 8, 12), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				a.renderNavItem("ps", "Photoshop 插件", svgPS, true, func() (string, s.Color) {
					list := a.PsInstances.Get()
					installed, compat := 0, 0
					for _, inst := range list {
						if inst.Compatible {
							compat++
							if inst.InstalledVersion != "" {
								installed++
							}
						}
					}
					if installed > 0 {
						return fmt.Sprintf("%d/%d", installed, compat), ColSuccess
					}
					if compat > 0 {
						return fmt.Sprintf("%d", compat), ColTextSubtle
					}
					return "", ColTextSubtle
				})

				a.renderNavItem("comfy", "ComfyUI 接入", svgComfy, false, func() (string, s.Color) {
					inst := a.ComfyInstance.Get()
					if inst == nil {
						return "", ColTextSubtle
					}
					if inst.Running && inst.BridgeAvailable {
						return "运行中", ColSuccess
					}
					if inst.HenjiccHasGit {
						return "Git", ColWarning
					}
					if inst.HenjiccInstalled {
						return "就绪", ColSuccess
					}
					return "待装", ColLink
				})

				a.renderNavItem("models", "工作流与模型", svgModels, false, func() (string, s.Color) {
					dls := a.Downloads.Get()
					hasActive := false
					hasPaused := false
					for _, d := range dls {
						switch d.Status {
						case downloader.StatusDownloading, downloader.StatusVerifying, downloader.StatusQueued:
							hasActive = true
						case downloader.StatusPaused:
							hasPaused = true
						}
					}
					if hasActive {
						return "下载中", ColLink
					}
					if hasPaused {
						return "已暂停", ColWarning
					}
					pub := len(a.PublishedWfs.Get())
					if pub > 0 {
						return fmt.Sprintf("%d/%d", pub, len(a.ManifestData.Workflows)), ColSuccess
					}
					return fmt.Sprintf("%d", len(a.ManifestData.Workflows)), ColTextSubtle
				})
			})

			// Calm bottom bar
			mui.Column().Style(s.Width(s.Fill), s.Gap(5), s.Padding(8, 0, 0, 0), s.BorderWidth(1, 0, 0, 0), s.BorderColor(ColDivider)).Children(func() {
				mui.Column().Style(s.Width(s.Fill), s.Gap(5)).Children(func() {
					mui.Row().Style(StRailUtilCard).Tooltip("查看模型下载队列与断点续传").OnClick(func() {
						a.QueueOpen.Set(true)
					}).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
							mui.Icon(svgDownload).Style(s.Width(13), s.Height(13), s.TextColor(ColTextMuted))
							mui.Text("下载队列").Style(StBody, s.NoWrap(true))
						})
						mui.Text(func() string {
							dls := a.Downloads.Get()
							hasQueued := false
							hasPaused := false
							for _, d := range dls {
								if d.Status == downloader.StatusDownloading || d.Status == downloader.StatusVerifying {
									if d.TotalBytes > 0 {
										return fmt.Sprintf("%d%%", downloadProgressPct(d))
									}
									return "下载中"
								}
								if d.Status == downloader.StatusQueued {
									hasQueued = true
								} else if d.Status == downloader.StatusPaused {
									hasPaused = true
								}
							}
							if hasQueued {
								return "排队中"
							}
							if hasPaused {
								return "已暂停"
							}
							return fmt.Sprintf("%d", len(dls))
						}).Style(StMeta, s.NoWrap(true))
					})

					mui.Row().Style(s.Dynamic(func() s.Attr {
						res := a.PluginUpdate.Get()
						nodeRes := a.NodeUpdate.Get()
						if (res != nil && res.HasUpdate) || (nodeRes != nil && nodeRes.HasUpdate) {
							return StRailUtilCardHighlight
						}
						return StRailUtilCard
					})).Tooltip("查看版本信息、开源协议与检查更新").OnClick(func() {
						a.UpdateToastOpen.Set(false)
						a.UpdateDialogOpen.Set(true)
						if a.PluginUpdate.Peek() == nil && !a.UpdateChecking.Peek() {
							a.runUpdateCheck(c, false)
						}
					}).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
							if svgInfo != nil {
								mui.Icon(svgInfo).Style(s.Width(13), s.Height(13), s.TextColor(func() s.Color {
									res := a.PluginUpdate.Get()
									nodeRes := a.NodeUpdate.Get()
									if (res != nil && res.HasUpdate) || (nodeRes != nil && nodeRes.HasUpdate) {
										return ColBrand
									}
									return ColTextMuted
								}))
							}
							mui.Text("关于与更新").Style(StBody, s.NoWrap(true))
						})
						mui.Dynamic(func() {
							res := a.PluginUpdate.Get()
							nodeRes := a.NodeUpdate.Get()
							if res != nil && res.HasUpdate {
								mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
									renderDot(ColBrand)
									mui.Text("有新版").Style(s.FontSize(11), s.FontWeight(s.Medium), s.TextColor(ColBrand), s.NoWrap(true))
								})
								return
							}
							if nodeRes != nil && nodeRes.HasUpdate {
								mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
									renderDot(ColBrand)
									mui.Text("节点新版").Style(s.FontSize(11), s.FontWeight(s.Medium), s.TextColor(ColBrand), s.NoWrap(true))
								})
								return
							}
							mui.Text("v" + AppVersion).Style(StMeta, s.NoWrap(true))
						})
					})
				})

				mui.Row().Style(s.Width(s.Fill), s.Padding(0, 2), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
					mui.Text("痕继痕迹").Style(StMeta, s.Padding(1, 4), s.NoWrap(true))
					mui.Row().Style(s.Align(s.Center), s.Gap(2)).Children(func() {
						if a.DevCfg.Enabled {
							mui.Row().Style(
								s.Align(s.Center), s.Gap(4), s.Padding(1, 5), s.Radius(4),
								s.Cursor(s.CursorPointer), s.Hover(s.Background(ColSubtleFill)),
								mui.Animate(trControl),
							).
								Tooltip("本地开发源配置与模拟目录").
								OnClick(func() { a.DevDialogOpen.Set(true) }).
								Children(func() {
									renderDot(ColWarning)
									mui.Text("开发").Style(s.FontSize(11), s.TextColor(ColTextMuted), s.NoWrap(true))
								})
						}
						mui.Row().Style(
							s.Align(s.Center), s.Gap(4), s.Padding(1, 5), s.Radius(4),
							s.Cursor(s.CursorPointer), s.Hover(s.Background(ColSubtleFill)),
							mui.Animate(trControl),
						).
							Tooltip("重新体验完整新手引导流程").
							OnClick(func() { a.replayOnboarding() }).
							Children(func() {
								mui.Text("引导").Style(StMeta, s.NoWrap(true))
							})
					})
				})
			})
		})
	})
}

func (a *App) renderDevSourceDialog(c *mui.Context) {
	if !a.DevCfg.Enabled {
		return
	}
	AnimatedDialog(a.DevDialogOpen, func(panel mui.Element) {
		panel.Style(s.Width(440))
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("本地开发源").Style(StTitle)
			mui.Button("关闭").Style(StBtnSecondary).OnClick(func() { a.DevDialogOpen.Set(false) })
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

func (a *App) renderNavItem(id, title string, ic *mui.SVG, multicolor bool, badgeFn func() (string, s.Color)) {
	mui.Row().
		Style(s.Dynamic(func() s.Attr {
			if a.ActiveTab.Get() == id {
				return StNavItemActive
			}
			return StNavItem
		})).
		OnClick(func() {
			a.ActiveTab.Set(id)
			if cur := a.OnboardingStep.Peek(); cur > 0 {
				switch id {
				case "ps":
					if cur != 1 && cur != 2 {
						a.OnboardingStep.Set(1)
					}
				case "comfy":
					a.OnboardingStep.Set(3)
				case "models":
					a.OnboardingStep.Set(4)
				}
			}
		}).
		Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Box().Style(s.Width(16), s.Height(16), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
					if ic == nil {
						return
					}
					if multicolor {
						mui.Image(ic).Style(s.Width(16), s.Height(16))
						return
					}
					mui.Icon(ic).Style(s.Width(14), s.Height(14), s.TextColor(func() s.Color {
						if a.ActiveTab.Get() == id {
							return ColBrand
						}
						return ColTextMuted
					}))
				})
				mui.Text(title).Style(s.FontSize(12), s.TextColor(func() s.Color {
					if a.ActiveTab.Get() == id {
						return ColText
					}
					return ColTextMuted
				}))
			})
			mui.Text(func() string {
				txt, _ := badgeFn()
				return txt
			}).Style(s.FontSize(11), s.TextColor(func() s.Color {
				_, col := badgeFn()
				return col
			}))
		})
}

func (a *App) handleDroppedFiles(c *mui.Context, files []string) {
	if len(files) == 0 {
		return
	}
	tab := a.ActiveTab.Peek()
	switch tab {
	case "comfy":
		for _, f := range files {
			if root, ok := comfydetect.ResolveComfyRoot(f); ok {
				if refreshed := a.refreshComfyRoot(root, a.Prefs.EndpointFor(root), a.Prefs.LauncherFor(root), true); refreshed != nil {
					a.syncComfyEndpointToShared(refreshed.Endpoint, false)
				}
				a.ComfyStatusMsg.Set("")
				c.Toast("已接入 ComfyUI：" + filepath.Base(root))
				return
			}
			if st, err := os.Stat(f); err == nil && st.IsDir() {
				if inst := a.ComfyInstance.Peek(); inst != nil {
					if _, err := comfyext.MountModelDir(inst.ExtraPathsFile, f); err == nil {
						a.SetComfyInstance(inst, false)
						c.Toast("已挂载目录：" + filepath.Base(f))
						return
					}
				}
			}
		}
		c.Toast("未识别为 ComfyUI 或模型目录")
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
			return "已添加 " + firstAddedName, "", true
		}
		return fmt.Sprintf("已添加 %d 个 Photoshop", added), "", true
	case added > 0:
		msg := fmt.Sprintf("已添加 %d 个兼容版本，已忽略 %s（需 Photoshop 2026 (27.0)+）", added, buildRejectSummary())
		return msg, msg, false
	case rejectedUnsupported+rejectedUnknown == 1 && firstRejectReason != "":
		return firstRejectReason, firstRejectReason, false
	case rejectedUnsupported+rejectedUnknown > 1:
		msg := fmt.Sprintf("已忽略 %s，仅支持 Photoshop 2026 (27.0) 及以上", buildRejectSummary())
		return msg, msg, false
	default:
		if runtime.GOOS == "darwin" {
			return "未检测到有效 Photoshop 应用", "", false
		}
		return "未检测到有效 Photoshop.exe", "", false
	}
}

func renderBrandLockup() {
	mui.Box().Style(
		s.Width(26), s.Height(26), s.Radius(6),
		s.Background(s.Hex("#111827")),
		s.BorderWidth(1), s.BorderColor(s.RGBA(255, 255, 255, 0.15)),
		s.Align(s.Center), s.Justify(s.Center),
	).Children(func() {
		if svgBrandMark != nil {
			mui.Icon(svgBrandMark).Style(s.Width(14), s.Height(16), s.TextColor(ColBrand))
		}
	})
	mui.Column().Style(s.Gap(1), s.Grow(1), s.Width(0)).Children(func() {
		mui.Text("痕迹 AI").Style(s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(ColText))
		mui.Text("Photoshop 版").Style(s.FontSize(10), s.TextColor(ColBrand))
	})
}

func (a *App) upsertPSInstance(inst psdetect.PSInstance) {
	if !inst.Compatible || inst.VersionUnknown() {
		return
	}
	a.rememberCustomPSDir(inst.InstallDir)
	inst.Selected = psNeedsInstallOrUpdate(inst)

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
