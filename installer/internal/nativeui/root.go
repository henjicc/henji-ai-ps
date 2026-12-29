package nativeui

import "context"

// NewNativeCompanionView constructs persistent tab/settings/tools controllers once and returns
// the top-level MyGo view closure to pass to win.SetView(...).
func NewNativeCompanionView(a *AppState) func() {
	createCtrl := NewCreateController()
	tasksCtrl := NewTasksController()
	toolsCtrl := NewToolsController()
	settingsCtrl := NewSettingsController()
	a.SetFlushSettingsHandler(func() { settingsCtrl.FlushPending(a) })
	a.SetFlushSettingsSyncHandler(func(ctx context.Context) { settingsCtrl.FlushPendingSync(a, ctx) })

	miniDock := func() {
		RenderTaskMiniDock(a)
	}

	return func() {
		MountShell(a, ShellViews{
			CreateView: func(st *AppState, active bool) {
				RenderCreateView(st, createCtrl, active, miniDock)
			},
			ToolsView: func(st *AppState, active bool) {
				RenderToolsView(st, toolsCtrl, active, miniDock)
			},
			TasksView: func(st *AppState, active bool) {
				RenderTasksView(st, tasksCtrl, active)
			},
			MiniDockView:   RenderTaskMiniDock,
			SettingsView:   func(st *AppState) { RenderSettingsView(st, settingsCtrl) },
			EraseOverlay:   func(st *AppState) { RenderEraseOverlay(st, toolsCtrl) },
			OnboardingView: RenderOnboardingView,
			TourOverlay:    RenderTourOverlay,
			LightboxView:   RenderLightbox,
			ModalsView:     RenderAppModals,
		})
	}
}
