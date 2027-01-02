package nativeui

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
	"github.com/henjicc/henji-ai-ps/installer/internal/promptpresets"
)

// OnboardingTourState tracks the 3-step guided setup banner when user enters via Onboarding.
type OnboardingTourState struct {
	Flow string // "cloud" | "local"
	Step int    // 0 | 1 | 2
}

// LightboxItem describes one previewable image in the interactive GPU lightbox.
type LightboxItem struct {
	ThumbURL string
	FullURL  string
	Alt      string
	IsSVG    bool
	TaskID   string
	Index    int
	CanPlace bool
	CanRef   bool
	CanSave  bool
}

// LightboxState drives the full-window interactive pan/zoom Lightbox overlay.
type LightboxState struct {
	Items []LightboxItem
	Index int
}

// ToastEntry represents a bottom floating notice pill.
type ToastEntry struct {
	ID        string
	Tone      string // "info" | "success" | "error"
	Message   string
	ExpiresAt time.Time
}

// AppState owns all shared reactive UI state, RPC bridge bindings, GPU image cache,
// i18n dictionary, and Photoshop smart-focus coordination for the native MyGo UI.
type AppState struct {
	rtPtr    atomic.Pointer[jsruntime.Runtime]
	Host     *companion.HostService
	Follower *follow.Follower
	Win      *mygo.Window
	Icons       *IconSet
	Images      *ImageCache
	PresetStore *promptpresets.Store
	Presets     *ui.Signal[[]promptpresets.Preset]

	uiCtxMu sync.RWMutex
	uiCtx   *ui.Context

	// Core reactive state signals
	Theme           *ui.Signal[ThemeName]
	BridgeStatus    *ui.Signal[companion.BridgeStatus]
	Snapshot        *ui.Signal[*HostSnapshot]
	CatalogVersion  *ui.Signal[uint64]
	ImageTick       *ui.Signal[uint64]
	PendingTick     *ui.Signal[uint64]
	NowTick         *ui.Signal[int64] // 1s heartbeat while tasks are running

	// Navigation & modal overlay state
	ActiveTab                *ui.Signal[MainTab]
	TabSlideDir              *ui.Signal[float32] // +1 leftward (to right tab), -1 rightward (to left tab)
	SurfaceSlideDir          *ui.Signal[float32] // +1 push leftward (open Settings/Erase), -1 pop rightward (back)
	SettingsTabSlideDir      *ui.Signal[float32] // +1 leftward, -1 rightward across General/Defaults/Providers
	SettingsDetailSlideDir   *ui.Signal[float32] // +1 push leftward (open provider detail), -1 pop rightward (back)
	ShowSettings             *ui.Signal[bool]
	SettingsTab              *ui.Signal[SettingsTab]
	SettingsFilter           *ui.Signal[ProviderFilter]
	SettingsProviderID       *ui.Signal[string]
	SettingsNavNonce         *ui.Signal[int]
	ManualOnboarding        *ui.Signal[bool]
	LocalOnboardingDismissed *ui.Signal[bool]
	Tour                    *ui.Signal[*OnboardingTourState]
	ShowPromptOptSetup      *ui.Signal[bool]
	SnoozedUpdateVersion    *ui.Signal[string]
	Lightbox                *ui.Signal[*LightboxState]

	// Cross-tab push signals
	PendingApplyTask *ui.Signal[*ApplyTaskParamsPayload]
	PendingRefImage  *ui.Signal[*PendingAddRefImage]
	PromptOptStream  *ui.Signal[*PromptOptStreamPayload]
	OutpaintPush     *ui.Signal[*OutpaintStateResult]
	DroppedFiles     *ui.Signal[[]string]

	// Task badge & attention state
	TaskAttention *ui.Signal[TaskAttentionState]
	TaskSummary   *ui.Signal[TaskBadgeSummary]

	// Shell & morph state
	Collapsed         *ui.Signal[bool]
	AnchorLeft        *ui.Signal[bool]
	ExitWithPhotoshop *ui.Signal[bool]

	collapseMu      sync.RWMutex
	collapseHandler func(bool)

	flushSettingsMu     sync.RWMutex
	onFlushSettings     func()
	onFlushSettingsSync func(context.Context)
	rpcOverride         func(method string, args any, out any) error
	rpcSyncOverride     func(ctx context.Context, method string, args any, out any) error
	rpcAsyncOverride    func(method string, args any, out any, onDone func(err error))

	// Toasts
	Toasts   *ui.Signal[[]ToastEntry]
	toastSeq atomic.Uint64

	// i18n catalog synced from src/i18n/index.ts via i18n.getCatalog
	catalogMu sync.RWMutex
	catalog   map[string]map[string]string

	// In-flight placement/action tracker (matching PendingKeyTracker in taskTime.ts)
	pendingMu   sync.RWMutex
	pendingKeys map[string]bool

	// Smart WS_EX_NOACTIVATE text input tracking
	focusMu          sync.Mutex
	activeTextInputs int
	restoreTimer     *time.Timer

	refSeq atomic.Int32
}

// NewAppState initializes the reactive store and binds image cache callbacks.
func NewAppState(rt *jsruntime.Runtime, host *companion.HostService, win *mygo.Window) *AppState {
	initTheme := ThemeDark
	var initStatus companion.BridgeStatus
	if host != nil {
		info := host.Init()
		initStatus = info.BridgeStatus
		if info.BridgeStatus.Theme != "" {
			initTheme = NormalizeTheme(info.BridgeStatus.Theme)
		}
	}
	histDir := ""
	if host != nil {
		histDir = host.HistoryDir()
	}

	exitWithPS := false
	var presetStore *promptpresets.Store
	if host != nil {
		exitWithPS = host.ExitWithPhotoshop()
		if cfgDir := host.ConfigDir(); cfgDir != "" {
			presetStore = promptpresets.NewStore(promptpresets.DefaultPath(cfgDir))
		}
	}
	st := &AppState{
		Host:        host,
		Win:         win,
		Icons:       NewIconSet(),
		Images:      NewImageCache(rt, histDir, nil),
		PresetStore: presetStore,
		Presets:     ui.NewSignalFunc[[]promptpresets.Preset](nil, nil),

		Theme:                    ui.NewSignal(initTheme),
		BridgeStatus:             ui.NewSignalFunc(initStatus, nil),
		Snapshot:                 ui.NewSignalFunc[*HostSnapshot](nil, nil),
		CatalogVersion:           ui.NewSignal[uint64](0),
		ImageTick:                ui.NewSignal[uint64](0),
		PendingTick:              ui.NewSignal[uint64](0),
		NowTick:                  ui.NewSignal(time.Now().UnixMilli()),
		ActiveTab:                ui.NewSignal(TabCreate),
		TabSlideDir:              ui.NewSignal[float32](1),
		SurfaceSlideDir:          ui.NewSignal[float32](1),
		SettingsTabSlideDir:      ui.NewSignal[float32](1),
		SettingsDetailSlideDir:   ui.NewSignal[float32](1),
		ShowSettings:             ui.NewSignal(false),
		SettingsTab:              ui.NewSignal(SettingsTabProviders),
		SettingsFilter:           ui.NewSignal(FilterAll),
		SettingsProviderID:       ui.NewSignal(""),
		SettingsNavNonce:         ui.NewSignal(0),
		ManualOnboarding:         ui.NewSignal(false),
		LocalOnboardingDismissed: ui.NewSignal(false),
		Tour:                     ui.NewSignalFunc[*OnboardingTourState](nil, nil),
		ShowPromptOptSetup:       ui.NewSignal(false),
		SnoozedUpdateVersion:     ui.NewSignal(""),
		Lightbox:                 ui.NewSignalFunc[*LightboxState](nil, nil),
		PendingApplyTask:         ui.NewSignalFunc[*ApplyTaskParamsPayload](nil, nil),
		PendingRefImage:          ui.NewSignalFunc[*PendingAddRefImage](nil, nil),
		PromptOptStream:          ui.NewSignalFunc[*PromptOptStreamPayload](nil, nil),
		OutpaintPush:             ui.NewSignalFunc[*OutpaintStateResult](nil, nil),
		DroppedFiles:             ui.NewSignalFunc[[]string](nil, nil),
		TaskAttention:            ui.NewSignalFunc(TaskAttentionState{}, nil),
		TaskSummary:              ui.NewSignalFunc(TaskBadgeSummary{}, nil),
		Collapsed:                ui.NewSignal(false),
		AnchorLeft:               ui.NewSignal(false),
		ExitWithPhotoshop:        ui.NewSignal(exitWithPS),
		Toasts:                   ui.NewSignalFunc[[]ToastEntry](nil, nil),
		catalog:                  map[string]map[string]string{},
		pendingKeys:              map[string]bool{},
	}

	if rt != nil {
		st.rtPtr.Store(rt)
	}

	st.Images.SetOnReady(func() {
		v := st.Images.Version()
		st.PostUI(func() {
			st.ImageTick.Set(v)
		})
	})

	return st
}

// AttachUIContext captures the MyGo *ui.Context so background callbacks safely post updates.
func (a *AppState) AttachUIContext(c *ui.Context) {
	a.uiCtxMu.Lock()
	a.uiCtx = c
	a.uiCtxMu.Unlock()
}

func (a *AppState) runtime() *jsruntime.Runtime {
	return a.rtPtr.Load()
}

// AttachRuntime binds the booted QuickJS-NG runtime to AppState and ImageCache,
// atomically replaying the current bridge status and cached Photoshop document
// state so no event is lost regardless of whether PS or JS becomes ready first.
func (a *AppState) AttachRuntime(rt *jsruntime.Runtime) {
	bind := func() {
		a.rtPtr.Store(rt)
		if a.Images != nil {
			a.Images.SetRuntime(rt)
		}
	}
	if a.Host != nil && rt != nil {
		a.Host.ReplayBridgeState(bind, rt.EmitPsStatus, rt.EmitPsEvent)
		return
	}
	bind()
	if rt != nil {
		rt.EmitPsStatus(a.BridgeStatus.Peek())
	}
}

// SetCollapseHandler registers MountShell's collapse/expand orchestrator so external wakes
// (e.g. single-instance IPC or Photoshop menu command) can smoothly expand from the ball.
func (a *AppState) SetCollapseHandler(fn func(bool)) {
	a.collapseMu.Lock()
	a.collapseHandler = fn
	a.collapseMu.Unlock()
}

// ExpandFromBall expands the floating ball back into the full panel on the UI thread if collapsed.
func (a *AppState) ExpandFromBall() {
	a.PostUI(func() {
		a.collapseMu.RLock()
		fn := a.collapseHandler
		a.collapseMu.RUnlock()
		if fn != nil {
			fn(false)
		} else if a.Collapsed.Peek() {
			a.Collapsed.Set(false)
			a.TriggerComfyAutoSync(nil)
		}
	})
}

// CollapseToBall collapses the full panel into the compact floating ball on the UI thread.
func (a *AppState) CollapseToBall() {
	a.PostUI(func() {
		a.collapseMu.RLock()
		fn := a.collapseHandler
		a.collapseMu.RUnlock()
		if fn != nil {
			fn(true)
		} else {
			a.Collapsed.Set(true)
		}
	})
}

// ToggleCollapse toggles between expanded panel and compact floating ball (used by PS menu command).
func (a *AppState) ToggleCollapse() {
	a.PostUI(func() {
		next := !a.Collapsed.Peek()
		a.collapseMu.RLock()
		fn := a.collapseHandler
		a.collapseMu.RUnlock()
		if fn != nil {
			fn(next)
		} else {
			a.Collapsed.Set(next)
			if !next {
				a.TriggerComfyAutoSync(nil)
			}
		}
	})
}

// SetExitWithPhotoshop updates and persists the optional auto-close with Photoshop preference.
func (a *AppState) SetExitWithPhotoshop(enabled bool) {
	a.ExitWithPhotoshop.Set(enabled)
	if a.Host != nil {
		a.Host.SetExitWithPhotoshop(enabled)
	}
}

// PostUI schedules fn onto MyGo's UI thread when attached (or runs inline in headless tests).
func (a *AppState) PostUI(fn func()) {
	if fn == nil {
		return
	}
	a.uiCtxMu.RLock()
	c := a.uiCtx
	a.uiCtxMu.RUnlock()
	if c != nil {
		c.Post(fn)
		return
	}
	fn()
}

// PostUIOnly schedules fn strictly onto MyGo's UI thread and returns false if no UI
// context is attached, never falling back to inline execution on a background goroutine.
func (a *AppState) PostUIOnly(fn func()) bool {
	if fn == nil {
		return false
	}
	a.uiCtxMu.RLock()
	c := a.uiCtx
	a.uiCtxMu.RUnlock()
	if c == nil {
		return false
	}
	c.Post(fn)
	return true
}

// HydrateCatalogAndIcons fetches the full i18n dictionary and official provider SVG brand icons
// once from the headless TS host (single source of truth, zero duplicated copy or icons).
func (a *AppState) HydrateCatalogAndIcons() {
	rt := a.runtime()
	if rt == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var cat map[string]map[string]string
		if err := rt.Call(ctx, "i18n.getCatalog", nil, &cat); err == nil && len(cat) > 0 {
			a.catalogMu.Lock()
			a.catalog = cat
			a.catalogMu.Unlock()
			a.PostUI(func() {
				a.CatalogVersion.Set(a.CatalogVersion.Peek() + 1)
			})
		}
		var iconResp struct {
			Dark  map[string]string `json:"dark"`
			Light map[string]string `json:"light"`
		}
		if err := rt.Call(ctx, "icons.getProviderSvgs", nil, &iconResp); err == nil {
			a.Icons.LoadProviderSVGs(iconResp.Dark, iconResp.Light)
			a.PostUI(func() {
				a.CatalogVersion.Set(a.CatalogVersion.Peek() + 1)
			})
		}
	}()
}

// Palette returns the active Photoshop color palette reactively.
func (a *AppState) Palette() PSPalette {
	return PaletteFor(a.Theme.Get())
}

// PalettePeek returns the current Photoshop color palette without subscribing.
func (a *AppState) PalettePeek() PSPalette {
	return PaletteFor(a.Theme.Peek())
}

// PromptPresetClickAction returns the normalized click action ("replace" or "insert") reactively.
func (a *AppState) PromptPresetClickAction() string {
	snap := a.Snapshot.Get()
	if snap == nil {
		return "replace"
	}
	return NormalizePromptPresetClickAction(snap.Settings.PromptPresetClickAction)
}

// ReloadPresets reads prompt presets from disk into a.Presets.
// If a corrupted store file was backed up aside, a user-visible notice is toasted.
func (a *AppState) ReloadPresets() error {
	if a.PresetStore == nil {
		return nil
	}
	res, err := a.PresetStore.Load()
	if err != nil {
		applog.Warn("presets", "load failed: %v", err)
		a.PushToast("error", FormatPresetError(a, err, "prompt_preset_err_save_failed"))
		return err
	}
	a.Presets.Set(res.Presets)
	if res.BackupPath != "" {
		applog.Warn("presets", "corrupted preset file backed up")
		a.PushToast("info", a.T("prompt_preset_corrupt_backup"))
	}
	return nil
}

// Lang returns the active UI language ("zh" or "en") reactively.
func (a *AppState) Lang() string {
	snap := a.Snapshot.Get()
	if snap != nil && snap.Settings.Language == "en" {
		return "en"
	}
	return "zh"
}

// T resolves a localized string from the TS host i18n catalog with optional {key} substitutions.
func (a *AppState) T(key string, vars ...string) string {
	_ = a.CatalogVersion.Get()
	lang := a.Lang()
	a.catalogMu.RLock()
	txt := ""
	if table := a.catalog[lang]; table != nil {
		txt = table[key]
	}
	if txt == "" {
		if zh := a.catalog["zh"]; zh != nil {
			txt = zh[key]
		}
	}
	a.catalogMu.RUnlock()
	if txt == "" {
		txt = fallbackText(lang, key)
	}
	for i := 0; i+1 < len(vars); i += 2 {
		txt = strings.ReplaceAll(txt, "{"+vars[i]+"}", vars[i+1])
	}
	return txt
}

func fallbackText(lang, key string) string {
	if lang == "en" {
		switch key {
		case "provider_runninghub":
			return "RunningHub"
		case "runninghub_site_label":
			return "Site"
		case "runninghub_site_cn":
			return "China"
		case "runninghub_site_intl":
			return "Global"
		case "runninghub_balance_label":
			return "Balance"
		case "runninghub_balance_refresh":
			return "Refresh balance"
		case "runninghub_balance_points":
			return "Points"
		case "runninghub_balance_coins":
			return "RH Coins"
		case "runninghub_balance_money":
			return "Wallet"
		case "runninghub_balance_running_tasks":
			return "Running"
		case "runninghub_entries_title":
			return "Apps & Workflows"
		case "runninghub_entries_refresh":
			return "Refresh"
		case "runninghub_input_placeholder":
			return "Paste app or workflow link"
		case "runninghub_entries_empty":
			return "No apps or workflows"
		case "runninghub_kind_app":
			return "App"
		case "runninghub_kind_workflow":
			return "Workflow"
		case "btn_add":
			return "Add"
		case "btn_delete":
			return "Delete"
		case "settings_back":
			return "Back"
		case "prompt_opt_label_api_key":
			return "API Key"
		case "placeholder_api_key":
			return "Enter API Key"
		case "error_save_failed":
			return "Save failed"
		}
	}
	switch key {
	case "provider_runninghub":
		return "RunningHub"
	case "runninghub_site_label":
		return "站点"
	case "runninghub_site_cn":
		return "国内站"
	case "runninghub_site_intl":
		return "国际站"
	case "runninghub_balance_label":
		return "余额"
	case "runninghub_balance_refresh":
		return "刷新余额"
	case "runninghub_balance_points":
		return "积分"
	case "runninghub_balance_coins":
		return "RH 币"
	case "runninghub_balance_money":
		return "钱包"
	case "runninghub_balance_running_tasks":
		return "运行中"
	case "runninghub_entries_title":
		return "应用与工作流"
	case "runninghub_entries_refresh":
		return "刷新"
	case "runninghub_input_placeholder":
		return "粘贴应用或工作流链接"
	case "runninghub_entries_empty":
		return "暂无应用或工作流"
	case "runninghub_kind_app":
		return "应用"
	case "runninghub_kind_workflow":
		return "工作流"
	case "btn_add":
		return "添加"
	case "settings_back":
		return "返回"
	case "prompt_opt_label_api_key":
		return "API Key"
	case "placeholder_api_key":
		return "输入 API Key"
	case "error_save_failed":
		return "保存失败"
	case "tab_create":
		return "创作"
	case "tab_tools":
		return "工具"
	case "tab_tasks":
		return "任务"
	case "title_settings":
		return "设置"
	case "btn_generate":
		return "生成图像"
	case "btn_cancel":
		return "取消"
	case "btn_confirm":
		return "确定"
	case "btn_save":
		return "保存"
	case "btn_back":
		return "返回"
	case "btn_copy":
		return "复制"
	case "btn_close":
		return "关闭"
	case "btn_delete":
		return "删除"
	case "comfy_lora_add":
		return "添加 LoRA"
	case "comfy_lora_strength":
		return "强度"
	case "comfy_lora_not_found":
		return "未找到"
	case "comfy_lora_empty_options":
		return "当前无可用 LoRA"
	case "placeholder_search":
		return "搜索..."
	case "btn_prompt_presets":
		return "预设"
	case "prompt_preset_save_current":
		return "存为预设"
	case "prompt_preset_search":
		return "搜索预设"
	case "prompt_preset_more":
		return "更多"
	case "prompt_preset_import":
		return "导入"
	case "prompt_preset_export":
		return "导出"
	case "prompt_preset_replace":
		return "替换"
	case "prompt_preset_insert":
		return "插入"
	case "prompt_preset_pin":
		return "置顶"
	case "prompt_preset_unpin":
		return "取消置顶"
	case "prompt_preset_edit":
		return "编辑"
	case "prompt_preset_name":
		return "名称"
	case "prompt_preset_content":
		return "内容"
	case "prompt_preset_name_placeholder":
		return "留空将自动取开头"
	case "prompt_preset_content_placeholder":
		return "输入提示词内容"
	case "prompt_preset_confirm_delete":
		return "确认删除"
	case "prompt_preset_missing_refs":
		return "当前没有对应参考图：{refs}"
	case "prompt_preset_import_done":
		return "新增 {added} 条，跳过 {skipped} 条"
	case "prompt_preset_export_done":
		return "已导出 {count} 条预设"
	case "prompt_preset_err_empty_content":
		return "提示词内容不能为空"
	case "prompt_preset_err_content_too_long":
		return "提示词内容过长"
	case "prompt_preset_err_name_too_long":
		return "预设名称过长"
	case "prompt_preset_err_file_too_large":
		return "导入文件过大"
	case "prompt_preset_err_invalid_format":
		return "预设文件格式无效"
	case "prompt_preset_err_unsupported_version":
		return "预设文件版本过高，请更新软件后重试"
	case "prompt_preset_err_too_many":
		return "预设数量超出上限"
	case "prompt_preset_err_save_failed":
		return "保存预设失败：{reason}"
	case "prompt_preset_err_export_failed":
		return "导出预设失败：{reason}"
	case "prompt_preset_err_import_failed":
		return "导入预设失败：{reason}"
	case "prompt_preset_corrupt_backup":
		return "预设文件已损坏，已自动备份原文件"
	case "settings_section_prompt_presets":
		return "提示词预设"
	case "label_prompt_preset_click_action":
		return "点击预设时"
	case "option_prompt_preset_replace":
		return "替换"
	case "option_prompt_preset_insert":
		return "插入"
	case "task_copy_prompt":
		return "复制提示词"
	case "toast_prompt_copied":
		return "已复制提示词"
	case "task_apply_parameters":
		return "恢复参数与选区"
	case "task_copy_parameters":
		return "复制生成参数"
	case "btn_switch_document":
		return "切换到该文档"
	case "task_resume_query":
		return "继续查询结果"
	case "task_bind_current":
		return "关联到当前文档"
	case "btn_cancel_generate":
		return "取消生成"
	case "btn_clear_task":
		return "清除任务"
	case "task_diag_copy":
		return "复制诊断日志"
	case "task_diag_export":
		return "导出诊断日志…"
	case "task_diag_copied":
		return "已复制任务诊断日志"
	case "task_diag_copy_failed":
		return "复制诊断日志失败"
	case "task_diag_exported":
		return "已导出任务诊断日志"
	case "task_diag_export_failed":
		return "导出诊断日志失败"
	default:
		return key
	}
}

// RPC invokes any typed host RPC asynchronously on a worker goroutine and delivers results
// back onto the UI thread cleanly.
func (a *AppState) RPC(method string, args any, out any, onDone func(err error)) {
	if a.rpcAsyncOverride != nil {
		a.rpcAsyncOverride(method, args, out, onDone)
		return
	}
	if a.rpcOverride != nil {
		err := a.rpcOverride(method, args, out)
		if onDone != nil {
			a.PostUI(func() { onDone(err) })
		}
		return
	}
	rt := a.runtime()
	if rt == nil {
		if onDone != nil {
			a.PostUI(func() { onDone(fmt.Errorf("runtime not ready")) })
		}
		return
	}
	go func() {
		t0 := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		err := rt.Call(ctx, method, args, out)
		durMs := time.Since(t0).Milliseconds()
		if err != nil {
			applog.Warn("rpc", "%s failed in %dms: %v", method, durMs, err)
		} else if durMs >= 250 || method == "create.run" || method == "tasks.place" || method == "tools.erase.run" || method == "tools.outpaint.run" {
			applog.Info("rpc", "%s ok in %dms", method, durMs)
		}
		if onDone != nil {
			a.PostUI(func() { onDone(err) })
		}
	}()
}

// RPCSync invokes a host RPC synchronously (only call from background goroutines).
func (a *AppState) RPCSync(ctx context.Context, method string, args any, out any) error {
	if a.rpcSyncOverride != nil {
		return a.rpcSyncOverride(ctx, method, args, out)
	}
	if a.rpcOverride != nil {
		return a.rpcOverride(method, args, out)
	}
	rt := a.runtime()
	if rt == nil {
		return fmt.Errorf("runtime not ready")
	}
	return rt.Call(ctx, method, args, out)
}

// HandleUIMessage processes inbound HostToWebViewMessage events from jsruntime.
func (a *AppState) HandleUIMessage(msg jsruntime.UIMessage) {
	switch msg.Kind {
	case "theme":
		var tp PsThemePayload
		if json.Unmarshal(msg.Payload, &tp) == nil && tp.Theme != "" {
			next := NormalizeTheme(tp.Theme)
			a.PostUI(func() {
				a.Theme.Set(next)
			})
		}
	case "snapshot":
		var snap HostSnapshot
		if err := json.Unmarshal(msg.Payload, &snap); err == nil {
			a.PostUI(func() {
				prev := a.Snapshot.Peek()
				wasErase := prev != nil && (prev.EraseState.Active || prev.EraseState.AdjustingSelection)
				nowErase := snap.EraseState.Active || snap.EraseState.AdjustingSelection
				if !wasErase && nowErase {
					a.SurfaceSlideDir.Set(1)
				} else if wasErase && !nowErase {
					a.SurfaceSlideDir.Set(-1)
				}
				a.Snapshot.Set(&snap)
				a.reconcileTaskAttentionLocked(&snap)
			})
		} else {
			a.PushToast("error", "快照解析失败: "+err.Error())
		}
	case "toast":
		a.PushToast(msg.Tone, msg.Message)
	case "apply-task-params":
		var p ApplyTaskParamsPayload
		if json.Unmarshal(msg.Payload, &p) == nil {
			a.PostUI(func() {
				a.SurfaceSlideDir.Set(-1)
				a.ShowSettings.Set(false)
				a.SettingsProviderID.Set("")
				a.Tour.Set(nil)
				a.ManualOnboarding.Set(false)
				a.SelectTab(TabCreate)
				a.PendingApplyTask.Set(&p)
			})
		}
	case "prompt-opt-stream":
		var p PromptOptStreamPayload
		if json.Unmarshal(msg.Payload, &p) == nil {
			a.PostUI(func() {
				a.PromptOptStream.Set(&p)
			})
		}
	case "outpaint-state-changed":
		var p OutpaintStateResult
		if json.Unmarshal(msg.Payload, &p) == nil {
			a.PostUI(func() {
				a.OutpaintPush.Set(&p)
			})
		}
	}
}

// HandleBridgeStatus updates live Photoshop connection status and theme.
func (a *AppState) HandleBridgeStatus(st companion.BridgeStatus) {
	if rt := a.runtime(); rt != nil {
		rt.EmitPsStatus(st)
	}
	a.PostUI(func() {
		a.BridgeStatus.Set(st)
		if st.Theme != "" {
			a.Theme.Set(NormalizeTheme(st.Theme))
		}
	})
}

// HandlePsEvent forwards real-time Photoshop events to the headless TS host.
func (a *AppState) HandlePsEvent(ev companion.PsEventPayload) {
	if rt := a.runtime(); rt != nil {
		rt.EmitPsEvent(ev)
	}
}

func (a *AppState) reconcileTaskAttentionLocked(snap *HostSnapshot) {
	if snap == nil {
		return
	}
	overlayOpen := a.ShowSettings.Peek() || snap.EraseState.Active || snap.EraseState.AdjustingSelection
	showOnboarding := a.IsOnboardingVisiblePeek(snap)
	viewingTasks := !overlayOpen && !showOnboarding && a.ActiveTab.Peek() == TabTasks
	nextAtt := ReconcileTaskAttention(a.TaskAttention.Peek(), snap.Tasks, viewingTasks)
	a.TaskAttention.Set(nextAtt)
	a.TaskSummary.Set(ComputeTaskBadgeSummary(nextAtt, snap.Tasks))
}

// IsOnboardingVisible reports reactively whether the first-run onboarding welcome view is shown.
func (a *AppState) IsOnboardingVisible(snap *HostSnapshot) bool {
	if snap == nil {
		return false
	}
	if a.ShowSettings.Get() || snap.EraseState.Active || snap.EraseState.AdjustingSelection {
		return false
	}
	return a.ManualOnboarding.Get() ||
		(!a.LocalOnboardingDismissed.Get() && !snap.OnboardingDismissed && !snap.HasAnyConfiguredEngine)
}

// IsOnboardingVisiblePeek reports onboarding visibility without reactive subscriptions.
func (a *AppState) IsOnboardingVisiblePeek(snap *HostSnapshot) bool {
	if snap == nil {
		return false
	}
	if a.ShowSettings.Peek() || snap.EraseState.Active || snap.EraseState.AdjustingSelection {
		return false
	}
	return a.ManualOnboarding.Peek() ||
		(!a.LocalOnboardingDismissed.Peek() && !snap.OnboardingDismissed && !snap.HasAnyConfiguredEngine)
}

func mainTabIndex(t MainTab) int {
	switch t {
	case TabTools:
		return 1
	case TabTasks:
		return 2
	default:
		return 0
	}
}

func settingsTabIndex(t SettingsTab) int {
	switch t {
	case SettingsTabDefaults:
		return 1
	case SettingsTabProviders:
		return 2
	default:
		return 0
	}
}

// SelectTab switches between Create, Tools, and Tasks tabs cleanly with directional slide.
func (a *AppState) SelectTab(next MainTab) {
	if snap := a.Snapshot.Peek(); a.IsOnboardingVisiblePeek(snap) {
		a.DismissOnboarding()
	}
	if a.Tour.Peek() != nil && next != TabCreate {
		a.Tour.Set(nil)
	}
	cur := a.ActiveTab.Peek()
	if mainTabIndex(next) < mainTabIndex(cur) {
		a.TabSlideDir.Set(-1)
	} else {
		a.TabSlideDir.Set(1)
	}
	a.ActiveTab.Set(next)
	if next == TabTasks {
		a.ClearAttention()
	}
}

// SelectSettingsTab switches between General, Defaults, and Providers with directional slide.
func (a *AppState) SelectSettingsTab(next SettingsTab) {
	cur := a.SettingsTab.Peek()
	if settingsTabIndex(next) < settingsTabIndex(cur) {
		a.SettingsTabSlideDir.Set(-1)
	} else {
		a.SettingsTabSlideDir.Set(1)
	}
	a.SettingsTab.Set(next)
	if next != SettingsTabProviders {
		a.Tour.Set(nil)
	}
}

// SetFlushSettingsHandler registers a callback to flush pending auto-save settings drafts.
func (a *AppState) SetFlushSettingsHandler(fn func()) {
	a.flushSettingsMu.Lock()
	a.onFlushSettings = fn
	a.flushSettingsMu.Unlock()
}

// SetFlushSettingsSyncHandler registers a synchronous flush callback used before closing/shutdown.
func (a *AppState) SetFlushSettingsSyncHandler(fn func(context.Context)) {
	a.flushSettingsMu.Lock()
	a.onFlushSettingsSync = fn
	a.flushSettingsMu.Unlock()
}

// FlushSettings immediately persists any pending debounced settings edits asynchronously.
func (a *AppState) FlushSettings() {
	a.flushSettingsMu.RLock()
	fn := a.onFlushSettings
	a.flushSettingsMu.RUnlock()
	if fn != nil {
		fn()
	}
}

// FlushSettingsSync synchronously persists any pending debounced settings edits before exiting.
func (a *AppState) FlushSettingsSync(ctx context.Context) {
	a.flushSettingsMu.RLock()
	syncFn := a.onFlushSettingsSync
	asyncFn := a.onFlushSettings
	a.flushSettingsMu.RUnlock()
	if syncFn != nil {
		syncFn(ctx)
		return
	}
	if asyncFn != nil {
		asyncFn()
	}
}

// OpenProviderDetail pushes into a provider or ComfyUI detail subpage (sliding leftward).
func (a *AppState) OpenProviderDetail(provID string) {
	a.FlushSettings()
	a.SettingsDetailSlideDir.Set(1)
	a.SettingsProviderID.Set(provID)
}

// CloseProviderDetail pops back from a provider or ComfyUI detail subpage (sliding rightward).
func (a *AppState) CloseProviderDetail() {
	a.FlushSettings()
	a.SettingsDetailSlideDir.Set(-1)
	a.SettingsProviderID.Set("")
}

// ClearAttention clears unread completed/failed task badges & mini-dock highlights.
func (a *AppState) ClearAttention() {
	nextAtt := ClearTaskAttention(a.TaskAttention.Peek())
	a.TaskAttention.Set(nextAtt)
	if snap := a.Snapshot.Peek(); snap != nil {
		a.TaskSummary.Set(ComputeTaskBadgeSummary(nextAtt, snap.Tasks))
	}
}

// DismissOnboarding closes the onboarding view and persists onboarding.dismiss.
func (a *AppState) DismissOnboarding() {
	a.ManualOnboarding.Set(false)
	a.LocalOnboardingDismissed.Set(true)
	a.RPC("onboarding.dismiss", nil, nil, nil)
}

// OpenSettings opens Settings at a specific sub-tab, provider filter, and optional guided tour.
func (a *AppState) OpenSettings(tab SettingsTab, filter ProviderFilter, tourFlow string) {
	targetProv := ""
	if tourFlow == "local" {
		targetProv = "comfyui"
	}
	a.ShowPromptOptSetup.Set(false)
	a.SurfaceSlideDir.Set(1)
	a.SettingsTab.Set(tab)
	a.SettingsFilter.Set(filter)
	a.SettingsDetailSlideDir.Set(1)
	a.SettingsProviderID.Set(targetProv)
	a.SettingsNavNonce.Set(a.SettingsNavNonce.Peek() + 1)
	if tourFlow != "" {
		a.Tour.Set(&OnboardingTourState{Flow: tourFlow, Step: 0})
	} else {
		a.Tour.Set(nil)
	}
	a.ShowSettings.Set(true)
}

// CloseSettings closes Settings (sliding rightward) and advances onboarding tour step 1 -> 2 when applicable.
func (a *AppState) CloseSettings() {
	a.FlushSettings()
	a.SurfaceSlideDir.Set(-1)
	a.ShowSettings.Set(false)
	a.SettingsProviderID.Set("")
	if tour := a.Tour.Peek(); tour != nil {
		if tour.Step == 1 {
			a.ActiveTab.Set(TabCreate)
			a.Tour.Set(&OnboardingTourState{Flow: tour.Flow, Step: 2})
		} else {
			a.Tour.Set(nil)
		}
	}
}

// SendToReference queues an image (from Tasks or Lightbox) to be added to Create's ref grid.
func (a *AppState) SendToReference(url, name string) {
	seq := int(a.refSeq.Add(1))
	a.PendingRefImage.Set(&PendingAddRefImage{Seq: seq, URL: url, Name: name})
	a.Lightbox.Set(nil)
	a.SurfaceSlideDir.Set(-1)
	a.ShowSettings.Set(false)
	a.SelectTab(TabCreate)
}

// OpenLightbox opens the interactive GPU pan/zoom Lightbox at the chosen image index.
func (a *AppState) OpenLightbox(items []LightboxItem, index int) {
	if len(items) == 0 {
		return
	}
	if index < 0 || index >= len(items) {
		index = 0
	}
	cp := make([]LightboxItem, len(items))
	copy(cp, items)
	a.Lightbox.Set(&LightboxState{Items: cp, Index: index})
}

// PushToast shows a transient bottom-center toast pill.
func (a *AppState) PushToast(tone, message string) {
	msg := strings.TrimSpace(message)
	if msg == "" {
		return
	}
	if tone == "" {
		tone = "info"
	}
	id := fmt.Sprintf("t-%d", a.toastSeq.Add(1))
	dur := 3200 * time.Millisecond
	if tone == "error" {
		dur = 4800 * time.Millisecond
	}
	exp := time.Now().Add(dur)
	a.PostUI(func() {
		cur := append([]ToastEntry(nil), a.Toasts.Peek()...)
		cur = append(cur, ToastEntry{ID: id, Tone: tone, Message: msg, ExpiresAt: exp})
		if len(cur) > 3 {
			cur = cur[len(cur)-3:]
		}
		a.Toasts.Set(cur)
	})
	go func() {
		time.Sleep(dur)
		a.DismissToast(id)
	}()
}

// DismissToast removes a toast by ID.
func (a *AppState) DismissToast(id string) {
	a.PostUI(func() {
		cur := a.Toasts.Peek()
		next := make([]ToastEntry, 0, len(cur))
		for _, item := range cur {
			if item.ID != id {
				next = append(next, item)
			}
		}
		if len(next) != len(cur) {
			a.Toasts.Set(next)
		}
	})
}

// IsPending reports reactively whether an async UI action key (e.g. placing image) is running.
func (a *AppState) IsPending(key string) bool {
	_ = a.PendingTick.Get()
	a.pendingMu.RLock()
	ok := a.pendingKeys[key]
	a.pendingMu.RUnlock()
	return ok
}

// RunPending runs work deduplicated by key and exposes spinner state via IsPending(key).
func (a *AppState) RunPending(key string, work func() error) {
	a.pendingMu.Lock()
	if a.pendingKeys[key] {
		a.pendingMu.Unlock()
		return
	}
	a.pendingKeys[key] = true
	a.pendingMu.Unlock()
	a.PostUI(func() { a.PendingTick.Set(a.PendingTick.Peek() + 1) })

	go func() {
		err := work()
		a.pendingMu.Lock()
		delete(a.pendingKeys, key)
		a.pendingMu.Unlock()
		a.PostUI(func() {
			a.PendingTick.Set(a.PendingTick.Peek() + 1)
			if err != nil {
				a.PushToast("error", err.Error())
			}
		})
	}()
}

// ActivateTextInput activates the companion OS window on demand when focusing a text field,
// keeping WS_EX_NOACTIVATE active for all non-text interactions (preserving PS marching ants).
func (a *AppState) ActivateTextInput() {
	a.focusMu.Lock()
	if a.restoreTimer != nil {
		a.restoreTimer.Stop()
		a.restoreTimer = nil
	}
	a.focusMu.Unlock()
	if a.Host != nil {
		go a.Host.ActivateTextInput()
	}
}

// OnTextInputFocusChange coordinates automatic focus return to Photoshop when leaving text inputs.
func (a *AppState) OnTextInputFocusChange(focused bool) {
	a.focusMu.Lock()
	if focused {
		a.activeTextInputs++
		count := a.activeTextInputs
		if a.restoreTimer != nil {
			a.restoreTimer.Stop()
			a.restoreTimer = nil
		}
		a.focusMu.Unlock()
		applog.Debug("focus", "textInput focused count=%d", count)
		if a.Host != nil {
			go a.Host.ActivateTextInput()
		}
		return
	}
	if a.activeTextInputs > 0 {
		a.activeTextInputs--
	}
	count := a.activeTextInputs
	if a.activeTextInputs == 0 {
		if a.restoreTimer != nil {
			a.restoreTimer.Stop()
		}
		a.restoreTimer = time.AfterFunc(120*time.Millisecond, func() {
			a.focusMu.Lock()
			stillNone := a.activeTextInputs == 0
			a.restoreTimer = nil
			a.focusMu.Unlock()
			if stillNone && a.Host != nil {
				a.Host.RestorePhotoshopFocus()
			}
		})
	}
	a.focusMu.Unlock()
	applog.Debug("focus", "textInput blurred count=%d", count)
}

// RestorePhotoshopFocus immediately restores non-activating mode and returns focus to Photoshop.
func (a *AppState) RestorePhotoshopFocus() {
	a.focusMu.Lock()
	a.activeTextInputs = 0
	if a.restoreTimer != nil {
		a.restoreTimer.Stop()
		a.restoreTimer = nil
	}
	a.focusMu.Unlock()
	if a.Host != nil {
		go a.Host.RestorePhotoshopFocus()
	}
}

const comfyDropdownAutoSyncMinIntervalMs = 2000

// CanTriggerComfyAutoSync reports whether ComfyUI is enabled with a non-empty base URL
// in the current host snapshot.
func (a *AppState) CanTriggerComfyAutoSync() bool {
	snap := a.Snapshot.Peek()
	return snap != nil &&
		snap.Settings.ComfyConfig.Enabled &&
		strings.TrimSpace(snap.Settings.ComfyConfig.BaseURL) != ""
}

// TriggerComfyAutoSync fires a silent, non-blocking comfy.autoSync RPC when ComfyUI is
// configured. Passing nil reuses the host's default 15s cooldown and in-flight coalescing;
// user-initiated dropdown opens pass an explicit shorter minIntervalMs without forcing
// full workflow package downloads.
func (a *AppState) TriggerComfyAutoSync(minIntervalMs *int) bool {
	if !a.CanTriggerComfyAutoSync() {
		return false
	}
	var args any
	if minIntervalMs != nil && *minIntervalMs >= 0 {
		args = map[string]any{"minIntervalMs": *minIntervalMs}
	}
	a.RPC("comfy.autoSync", args, nil, nil)
	return true
}

// TriggerComfyAutoSyncOnDropdownOpen triggers a lightweight fingerprint-only ComfyUI
// workflow check when the user opens a model selector that can list ComfyUI models.
func (a *AppState) TriggerComfyAutoSyncOnDropdownOpen() bool {
	ms := comfyDropdownAutoSyncMinIntervalMs
	return a.TriggerComfyAutoSync(&ms)
}

// StartBackgroundServices runs periodic silent update checks, ComfyUI auto-sync, and the 1s
// progress heartbeat for running tasks until stopCh closes.
func (a *AppState) StartBackgroundServices(stopCh <-chan struct{}) {
	// 1s live progress timer (only bumps NowTick when at least 1 task is running).
	go func() {
		tk := time.NewTicker(time.Second)
		defer tk.Stop()
		for {
			select {
			case <-stopCh:
				return
			case now := <-tk.C:
				snap := a.Snapshot.Peek()
				if snap == nil {
					continue
				}
				hasRunning := false
				for i := range snap.Tasks {
					if snap.Tasks[i].Status == "running" {
						hasRunning = true
						break
					}
				}
				if hasRunning {
					ms := now.UnixMilli()
					a.PostUI(func() { a.NowTick.Set(ms) })
				}
			}
		}
	}()

	// Silent update check 8s after launch (matches AiGenApp.tsx).
	go func() {
		select {
		case <-stopCh:
			return
		case <-time.After(8 * time.Second):
		}
		a.RPC("update.check", map[string]any{"silent": true}, nil, nil)
	}()

	// Initial ComfyUI auto-sync once snapshot arrives.
	go func() {
		select {
		case <-stopCh:
			return
		case <-time.After(1500 * time.Millisecond):
		}
		a.TriggerComfyAutoSync(nil)
	}()
}
