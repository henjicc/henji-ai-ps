package nativeui

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

const noDocumentID = -1

// TasksController holds UI state for the Tasks tab.
type TasksController struct {
	Filter      *ui.Signal[string] // "all" | "current"
	Retrying    *ui.Signal[bool]
	autoLoadMu  sync.Mutex
	autoLoading map[string]string // taskId -> "loading" | "error"

	// UI-thread-only targeting state for the stable TasksView PopoverMenu host.
	menuPressHitCard bool
	menuPressTaskID  string
	menuFromPointer  bool
	menuTargetTaskID string
	cardEls          map[string]ui.Element
}

// NewTasksController creates a TasksController.
func NewTasksController() *TasksController {
	return &TasksController{
		Filter:      ui.NewSignal("all"),
		Retrying:    ui.NewSignal(false),
		autoLoading: map[string]string{},
		cardEls:     map[string]ui.Element{},
	}
}

func (tc *TasksController) markCardMenuPress(taskID string) {
	tc.menuPressHitCard = true
	tc.menuPressTaskID = taskID
}

func (tc *TasksController) finalizeMenuPress() {
	tc.menuFromPointer = true
	if tc.menuPressHitCard {
		tc.menuTargetTaskID = tc.menuPressTaskID
	} else {
		tc.menuTargetTaskID = ""
	}
	tc.menuPressHitCard = false
	tc.menuPressTaskID = ""
}

func (tc *TasksController) consumeMenuTargetTaskID() string {
	if tc.menuFromPointer {
		tid := tc.menuTargetTaskID
		tc.menuFromPointer = false
		tc.menuTargetTaskID = ""
		return tid
	}
	// Opened via keyboard (Menu key / Shift+F10): resolve the card holding focus.
	for tid, el := range tc.cardEls {
		if el.FocusWithin() {
			return tid
		}
	}
	return ""
}

func findTaskByID(snap *HostSnapshot, taskID string) (SerializedTask, bool) {
	if snap == nil || taskID == "" {
		return SerializedTask{}, false
	}
	for i := range snap.Tasks {
		if snap.Tasks[i].TaskID == taskID {
			return snap.Tasks[i], true
		}
	}
	return SerializedTask{}, false
}

func formatLiveStageLabel(a *AppState, task SerializedTask) string {
	if task.Stage == "capture" {
		return a.T("task_stage_capture")
	}
	live := task.LiveState
	targetCount := max(1, task.TargetCount)
	if live != nil && live.TargetCount != nil && *live.TargetCount > 1 {
		targetCount = *live.TargetCount
	}
	completed := min(targetCount, len(task.ResultURLs))
	if live != nil && live.CompletedCount != nil {
		completed = *live.CompletedCount
	}

	if IsTaskQueuedOnly(task) {
		base := a.T("status_queued")
		if live != nil && live.QueuePosition != nil && *live.QueuePosition > 1 {
			base = a.T("status_queued_pos", "pos", strconv.Itoa(*live.QueuePosition))
		}
		if targetCount > 1 && completed > 0 {
			return fmt.Sprintf("%s · %d/%d", base, completed, targetCount)
		}
		return base
	}

	if targetCount > 1 {
		activeSlots, queuedSlots := 0, 0
		if live != nil && live.ActiveSlots != nil {
			activeSlots = *live.ActiveSlots
		}
		if live != nil && live.QueuedSlots != nil {
			queuedSlots = *live.QueuedSlots
		}
		if activeSlots > 0 && queuedSlots > 0 {
			return a.T("status_concurrent_queued_progress",
				"active", strconv.Itoa(activeSlots),
				"queued", strconv.Itoa(queuedSlots),
				"done", strconv.Itoa(completed),
				"total", strconv.Itoa(targetCount))
		}
		if activeSlots > 0 {
			return a.T("status_concurrent_progress",
				"active", strconv.Itoa(activeSlots),
				"done", strconv.Itoa(completed),
				"total", strconv.Itoa(targetCount))
		}
		return fmt.Sprintf("%d/%d", completed, targetCount)
	}

	if live == nil {
		if strings.HasPrefix(task.ModelID, "comfyui:") {
			return a.T("comfy_stage_queued")
		}
		return ""
	}
	if live.Stage != "" {
		if live.Stage == "queued" {
			if live.QueuePosition != nil && *live.QueuePosition > 1 {
				return a.T("status_queued_pos", "pos", strconv.Itoa(*live.QueuePosition))
			}
			return a.T("status_queued")
		}
		base := a.T("comfy_stage_" + live.Stage)
		if live.Step != nil && live.MaxSteps != nil && *live.MaxSteps > 0 {
			return fmt.Sprintf("%s %d/%d", base, *live.Step, *live.MaxSteps)
		}
		return base
	}
	if strings.HasPrefix(task.ModelID, "comfyui:") && live.Phase != "" {
		if live.Phase == "queued" {
			if live.QueuePosition != nil && *live.QueuePosition > 1 {
				return a.T("status_queued_pos", "pos", strconv.Itoa(*live.QueuePosition))
			}
			return a.T("status_queued")
		}
		return a.T("comfy_stage_" + live.Phase)
	}
	return ""
}

func groupTasksByDocument(tasks []SerializedTask, activeDocID *int) [][]SerializedTask {
	byDoc := map[int][]SerializedTask{}
	var order []int
	for _, tk := range tasks {
		if _, ok := byDoc[tk.DocumentID]; !ok {
			order = append(order, tk.DocumentID)
		}
		byDoc[tk.DocumentID] = append(byDoc[tk.DocumentID], tk)
	}
	groups := make([][]SerializedTask, 0, len(order))
	for _, id := range order {
		groups = append(groups, byDoc[id])
	}
	sort.SliceStable(groups, func(i, j int) bool {
		if activeDocID != nil {
			if groups[i][0].DocumentID == *activeDocID {
				return true
			}
			if groups[j][0].DocumentID == *activeDocID {
				return false
			}
		}
		return groups[i][0].CreatedAt > groups[j][0].CreatedAt
	})
	return groups
}

func runTrackedTaskRPC(a *AppState, key, method string, args any, errPrefix string) {
	a.RunPending(key, func() error {
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		err := a.RPCSync(ctx, method, args, nil)
		if err != nil && errPrefix != "" {
			return fmt.Errorf("%s: %w", errPrefix, err)
		}
		return err
	})
}

// RenderTasksView renders the full Task Center tab with document grouping, GPU texture
// thumbnails, real-time progress, placement spinners, and interactive lightbox handoff.
// The context menu is hosted on the stable root container outside ui.Dynamic so
// 1s NowTick heartbeats and Snapshot refreshes never dispose or dismiss an open menu.
func RenderTasksView(a *AppState, tc *TasksController, active bool) {
	host := ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill))
	host.OnMenuPress(func(ui.Point) {
		tc.finalizeMenuPress()
	})
	host.PopoverMenu(func(m *ui.Menu) {
		// Untrack prevents menuTrigger's reactive watcher from subscribing to
		// Snapshot/CatalogVersion via a.T and rebuilding menu rows mid-click.
		ui.Untrack(func() struct{} {
			taskID := tc.consumeMenuTargetTaskID()
			if taskID == "" {
				return struct{}{}
			}
			snap := a.Snapshot.Peek()
			task, ok := findTaskByID(snap, taskID)
			if !ok {
				return struct{}{}
			}
			buildTaskCardContextMenu(a, snap, task, m)
			return struct{}{}
		})
	})
	host.Children(func() {
		ui.Dynamic(func() {
			renderTasksViewBody(a, tc, active)
		})
	})
}

func renderTasksViewBody(a *AppState, tc *TasksController, active bool) {
	snap := a.Snapshot.Get()
	if snap == nil {
		tc.cardEls = map[string]ui.Element{}
		return
	}
	p := a.Palette()

	effFilter := tc.Filter.Get()
	if snap.ActiveDocumentID == nil {
		effFilter = "all"
	}

	var filtered []SerializedTask
	hasFinished := false
	for _, tk := range snap.Tasks {
		if tk.Status != "running" {
			hasFinished = true
		}
		if effFilter == "current" && snap.ActiveDocumentID != nil && tk.DocumentID != *snap.ActiveDocumentID {
			continue
		}
		filtered = append(filtered, tk)
	}
	groups := groupTasksByDocument(filtered, snap.ActiveDocumentID)
	cardEls := make(map[string]ui.Element, len(filtered))

	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		// Top Filter Bar (All Documents / Current Document + Clear Finished)
		ui.Row().Style(
			s.Width(s.Fill),
			s.Height(30),
			s.Padding(0, 10),
			s.Align(s.Center),
			s.Justify(s.SpaceBetween),
			s.BorderWidth(0, 0, 1, 0),
			s.BorderColor(p.Divider),
			s.Shrink(0),
		).Children(func() {
			ui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
				renderFilterTab := func(val, label string, disabled bool) {
					isAct := effFilter == val
					bg := s.Transparent
					fg := p.TextMuted
					if isAct {
						bg = p.Surface
						fg = p.Text
					}
					btn := ui.ButtonBase().Style(
						s.Height(22),
						s.Padding(0, 8),
						s.Radius(4),
						s.Background(bg),
						s.Cursor(s.CursorPointer),
					)
					if disabled {
						btn.Style(s.Opacity(0.4), s.Cursor(s.CursorDefault))
					} else {
						btn.OnClick(func() { tc.Filter.Set(val) })
					}
					btn.Children(func() {
						ui.Text(label).Style(s.FontSize(11), s.TextColor(fg), s.SingleLine(true))
					})
				}
				renderFilterTab("all", a.T("task_filter_all"), false)
				renderFilterTab("current", a.T("task_filter_current"), snap.ActiveDocumentID == nil)
			})

			if hasFinished {
				PsButton(a, ButtonOptions{
					Label:   a.T("task_clear_finished"),
					Small:   true,
					Variant: BtnQuiet,
					OnClick: func() {
						a.RPC("tasks.clearFinished", nil, nil, nil)
					},
				})
			}
		})

		// History health warning banner
		if issue := snap.HistoryHealth.Issue; issue != "" {
			ui.Row().Style(
				s.Width(s.Fill),
				s.Padding(6, 10),
				s.Align(s.Center),
				s.Justify(s.SpaceBetween),
				s.Gap(8),
				s.Background(p.WarningBg),
				s.BorderWidth(0, 0, 1, 0),
				s.BorderColor(p.WarningBorder),
				s.Shrink(0),
			).Children(func() {
				ui.Text(a.T("history_issue_"+issue)).Style(s.Grow(1), s.MinWidth(0), s.FontSize(11), s.TextColor(p.Text))
				PsButton(a, ButtonOptions{
					Label:    a.T("history_retry"),
					Small:    true,
					Variant:  BtnSecondary,
					Disabled: tc.Retrying.Get(),
					OnClick: func() {
						tc.Retrying.Set(true)
						a.RPC("tasks.retryHistory", nil, nil, func(error) {
							tc.Retrying.Set(false)
						})
					},
				})
			})
		}

		// Scrollable task groups with silky 120Hz smooth wheel scrolling
		c := ui.Current()
		reduce := c != nil && c.Preferences().ReduceMotion
		taskScroll := ui.ScrollView().Style(
			s.Width(s.Fill),
			s.Grow(1),
			s.MinHeight(0),
			s.Padding(8, 10),
			s.Gap(10),
		)
		AttachSmoothScroll(taskScroll, "tasks-body", reduce)
		taskScroll.Children(func() {
			if len(groups) == 0 {
				ui.Column().Style(
					s.Width(s.Fill),
					s.Padding(36, 16),
					s.Align(s.Center),
					s.Justify(s.Center),
					s.Gap(6),
				).Children(func() {
					if svg := a.Icons.Get(IconLayers); svg != nil {
						ui.Icon(svg).Style(s.Width(24), s.Height(24), s.TextColor(p.TextSubtle))
					}
					ui.Text(a.T("task_empty_title")).Style(s.FontSize(13), s.FontWeight(s.Medium), s.TextColor(p.TextMuted))
					ui.Text(a.T("task_empty_description")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
				})
				return
			}

			for _, grp := range groups {
				docTasks := grp
				first := docTasks[0]
				isCurDoc := snap.ActiveDocumentID != nil && first.DocumentID == *snap.ActiveDocumentID
				docState := ""
				if isCurDoc {
					docState = a.T("task_document_current")
				} else if first.IsOpen {
					docState = a.T("task_document_open")
				} else if first.DocumentID != noDocumentID {
					docState = a.T("task_status_doc_closed")
				}

				ui.Column().Key(fmt.Sprintf("doc-%d", first.DocumentID)).Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
					// Document Group Header
					ui.Row().Style(
						s.Width(s.Fill),
						s.Padding(3, 6),
						s.Radius(4),
						s.Background(p.HeaderBg),
						s.Align(s.Center),
						s.Justify(s.SpaceBetween),
						s.Gap(6),
					).Children(func() {
						ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(5)).Children(func() {
							if svg := a.Icons.Get(IconImage); svg != nil {
								ui.Icon(svg).Style(s.Width(11), s.Height(11), s.TextColor(p.TextSubtle), s.Shrink(0))
							}
							ui.Text(first.DocumentName).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(11), s.FontWeight(s.Medium), s.TextColor(p.Text))
						})
						if docState != "" {
							stCol := p.TextSubtle
							if isCurDoc {
								stCol = p.Accent
							}
							ui.Text(docState).Style(s.FontSize(10), s.TextColor(stCol), s.Shrink(0))
						}
					})

					for _, item := range docTasks {
						cardEls[item.TaskID] = renderTaskCard(a, tc, snap, item)
					}
				})
			}
		})
	})
	tc.cardEls = cardEls
}

func renderTaskCard(
	a *AppState,
	tc *TasksController,
	snap *HostSnapshot,
	task SerializedTask,
) ui.Element {
	p := a.Palette()

	// Auto-load deferred history assets when thumbnails aren't ready yet.
	needsAutoLoad := task.DeferredHistory && !task.ThumbnailsReady && task.Status == "completed" && len(task.ResultURLs) > 0
	loadState := ""
	if needsAutoLoad {
		tc.autoLoadMu.Lock()
		loadState = tc.autoLoading[task.TaskID]
		if loadState == "" {
			tc.autoLoading[task.TaskID] = "loading"
			loadState = "loading"
			tid := task.TaskID
			a.RPC("tasks.loadAssets", map[string]any{"taskId": tid}, nil, func(err error) {
				tc.autoLoadMu.Lock()
				if err != nil {
					tc.autoLoading[tid] = "error"
				} else {
					delete(tc.autoLoading, tid)
				}
				tc.autoLoadMu.Unlock()
			})
		}
		tc.autoLoadMu.Unlock()
	}

	statusCol := p.TextMuted
	switch task.Status {
	case "running":
		statusCol = p.Accent
	case "completed":
		statusCol = p.Success
	case "failed":
		statusCol = p.Danger
	}
	statusLabel := a.T("task_status_" + task.Status)
	typeKey := TaskTypeBadgeLabelKey(task.TabType)

	openTaskLightbox := func(idx int) {
		items := make([]LightboxItem, 0, len(task.ResultURLs))
		for i, thumb := range task.ResultURLs {
			full := thumb
			if i < len(task.FullResultURLs) && task.FullResultURLs[i] != "" {
				full = task.FullResultURLs[i]
			}
			isSVG := (i < len(task.ResultIsSVG) && task.ResultIsSVG[i]) ||
				strings.Contains(strings.ToLower(thumb), ".svg") ||
				strings.HasPrefix(strings.ToLower(thumb), "data:image/svg+xml")
			canPlace := task.CanPlace || task.ToolResultKind == "upscale"
			items = append(items, LightboxItem{
				ThumbURL: thumb,
				FullURL:  full,
				Alt:      a.T("task_result_alt", "index", strconv.Itoa(i+1)),
				IsSVG:    isSVG,
				TaskID:   task.TaskID,
				Index:    i,
				CanPlace: canPlace,
				CanRef:   !isSVG,
				CanSave:  true,
			})
		}
		a.OpenLightbox(items, idx)
	}

	card := ui.Column().Key(task.TaskID).Style(
		s.Width(s.Fill),
		s.Padding(8, 9),
		s.Gap(6),
		s.Radius(6),
		s.Background(p.CardBg),
		s.BorderWidth(1),
		s.BorderColor(p.Border),
	)
	cardTaskID := task.TaskID
	card.OnMenuPress(func(ui.Point) {
		tc.markCardMenuPress(cardTaskID)
	})
	card.Children(func() {
		// Card Header: status dot + badge + status + prompt + time + quick action icons
		ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(4)).Children(func() {
			ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(5)).Children(func() {
				ui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(statusCol), s.Shrink(0))
				if typeKey != "" {
					ui.Text(a.T(typeKey)).Style(
						s.Padding(0, 4),
						s.Radius(3),
						s.FontSize(10),
						s.Background(p.Surface),
						s.TextColor(p.TextMuted),
						s.Shrink(0),
					)
				}
				ui.Text(statusLabel).Style(s.FontSize(11), s.FontWeight(s.Medium), s.TextColor(statusCol), s.Shrink(0))
				if (task.Status == "completed" || task.Status == "cancelled") && task.FailedSubtasks > 0 {
					ui.Text(a.T("status_partial_failed", "count", strconv.Itoa(task.FailedSubtasks))).
						Style(s.FontSize(10), s.TextColor(p.DangerText), s.Shrink(0))
				}
				if task.Prompt != "" {
					ui.Text("· "+task.Prompt).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(11), s.TextColor(p.TextMuted))
				}
			})

			ui.Row().Style(s.Align(s.Center), s.Gap(2), s.Shrink(0)).Children(func() {
				if task.CreatedAt > 0 {
					createdAt := task.CreatedAt
					ui.Text(func() string {
						return FormatTaskTimestamp(createdAt, time.UnixMilli(a.NowTick.Get()))
					}).Style(s.FontSize(10), s.TextColor(p.TextSubtle))
				}
				if task.TabType == "create" {
					PsIconButton(a, IconUndo, a.T("task_apply_parameters"), 20, false, func() {
						a.RPC("tasks.applyParameters", map[string]any{"taskId": task.TaskID}, nil, func(err error) {
							if err != nil {
								a.PushToast("error", err.Error())
							}
						})
					})
				}
				PsIconButton(a, IconCopy, a.T("task_copy_parameters"), 20, false, func() {
					a.RPC("tasks.copyParameters", map[string]any{"taskId": task.TaskID}, nil, func(err error) {
						if err != nil {
							a.PushToast("error", err.Error())
						}
					})
				})
				if task.IsOpen && (snap.ActiveDocumentID == nil || task.DocumentID != *snap.ActiveDocumentID) {
					PsIconButton(a, IconExternalLink, a.T("btn_switch_document"), 20, false, func() {
						a.RPC("tasks.switchDocument", map[string]any{"documentId": task.DocumentID}, nil, func(err error) {
							if err != nil {
								a.PushToast("error", a.T("error_switch_document_failed")+": "+err.Error())
							}
						})
					})
				}
				dismissTip := a.T("btn_clear_task")
				if task.Status == "running" {
					dismissTip = a.T("btn_cancel_generate")
				}
				PsIconButton(a, IconX, dismissTip, 20, false, func() {
					a.RPC("tasks.dismiss", map[string]any{"taskId": task.TaskID}, nil, nil)
				})
			})
		})

		// Live Progress Bar for running tasks (reads NowTick locally so 1s ticks
		// update progress in-place without rebuilding the task list or buttons).
		if task.Status == "running" {
			liveLbl := formatLiveStageLabel(a, task)
			queuedOrMulti := IsTaskQueuedOnly(task) || task.TargetCount > 1
			ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
				bar := ui.Box().Style(s.Grow(1), s.Height(4), s.Radius(2), s.Background(p.InputBorder))
				ui.Effect(func() {
					_ = a.NowTick.Get()
					bar.Repaint()
				})
				bar.Draw(func(pt *ui.Painter, r ui.Rect) {
					pct := ComputeLiveTaskProgress(task, a.NowTick.Peek())
					w := r.W * float32(pct) / 100.0
					if w > 0 {
						pt.Fill(ui.Rect{X: r.X, Y: r.Y, W: w, H: r.H}, p.Accent, 2)
					}
				})
				ui.Text(func() string {
					pct := ComputeLiveTaskProgress(task, a.NowTick.Get())
					if liveLbl != "" {
						if queuedOrMulti {
							return liveLbl
						}
						return fmt.Sprintf("%s · %d%%", liveLbl, pct)
					}
					return fmt.Sprintf("%d%%", pct)
				}).Style(s.FontSize(10), s.TextColor(p.TextMuted), s.Shrink(0))
			})
		}

		// Failure message
		if task.Status == "failed" && task.ErrorMessage != "" {
			ui.Text(task.ErrorMessage).Style(s.FontSize(11), s.TextColor(p.DangerText))
		}

		// Interrupted notice
		if task.Interrupted {
			k := "task_interrupted_unknown"
			if task.HasCheckpoint {
				k = "task_interrupted_query"
			}
			ui.Text(a.T(k)).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
		}

		// Deferred history loading/error fallback
		if needsAutoLoad {
			if loadState == "error" {
				PsButton(a, ButtonOptions{
					Label:   a.T("task_load_results"),
					Icon:    IconRefresh,
					Small:   true,
					Variant: BtnSecondary,
					OnClick: func() {
						tc.autoLoadMu.Lock()
						delete(tc.autoLoading, task.TaskID)
						tc.autoLoadMu.Unlock()
						a.RPC("tasks.loadAssets", map[string]any{"taskId": task.TaskID}, nil, nil)
					},
				})
			} else {
				ui.Row().Style(s.Wrap(true), s.Gap(6)).Children(func() {
					for i := range task.ResultURLs {
						ui.Box().Key(fmt.Sprintf("sk-%s-%d", task.TaskID, i)).Style(
							s.Width(74), s.Height(74), s.Radius(4), s.Background(p.Surface),
							s.Align(s.Center), s.Justify(s.Center),
						).Children(func() { PsSpinner(14, p.TextSubtle) })
					}
				})
			}
		}

		// Result thumbnails & tool placement actions
		showResults := (!task.DeferredHistory || task.ThumbnailsReady) &&
			(len(task.ResultURLs) > 0 || (task.Status == "running" && task.TargetCount > 1))
		if showResults {
			// Tool-level action row (Upscale destinations / Layer Import / Comfy Outputs)
			if task.ToolResultKind != "" && len(task.ResultURLs) > 0 {
				ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(5)).Children(func() {
					primKey := "tool:" + task.TaskID + ":default"
					primLabel := a.T("task_import_layers")
					var destArg any
					if task.ToolResultKind == "upscale" {
						primKey = "tool:" + task.TaskID + ":new-document"
						primLabel = a.T("upscale_new_document")
						destArg = "new-document"
					} else if task.ToolResultKind == "comfyui-outputs" {
						primLabel = a.T("comfy_place_outputs")
					}
					PsButton(a, ButtonOptions{
						Label:    primLabel,
						Small:    true,
						Variant:  BtnSecondary,
						Loading:  a.IsPending(primKey),
						Disabled: a.IsPending(primKey) || (task.ToolResultKind != "upscale" && !task.CanPlace),
						OnClick: func() {
							args := map[string]any{"taskId": task.TaskID}
							if destArg != nil {
								args["destination"] = destArg
							}
							runTrackedTaskRPC(a, primKey, "tasks.placeToolResult", args, a.T("error_place_failed"))
						},
					})

					if task.ToolResultKind == "upscale" {
						fitKey := "tool:" + task.TaskID + ":fit-original"
						PsButton(a, ButtonOptions{
							Label:    a.T("upscale_fit_original"),
							Small:    true,
							Variant:  BtnSecondary,
							Loading:  a.IsPending(fitKey),
							Disabled: !task.IsOpen || a.IsPending(fitKey),
							OnClick: func() {
								runTrackedTaskRPC(a, fitKey, "tasks.placeToolResult", map[string]any{
									"taskId":      task.TaskID,
									"destination": "fit-original",
								}, a.T("error_place_failed"))
							},
						})
						abKey := "tool:" + task.TaskID + ":new-artboard"
						PsButton(a, ButtonOptions{
							Label:    a.T("dest_new_artboard"),
							Small:    true,
							Variant:  BtnSecondary,
							Loading:  a.IsPending(abKey),
							Disabled: !task.IsOpen || a.IsPending(abKey),
							OnClick: func() {
								runTrackedTaskRPC(a, abKey, "tasks.placeToolResult", map[string]any{
									"taskId":      task.TaskID,
									"destination": "new-artboard",
								}, a.T("error_place_failed"))
							},
						})
					}
				})
			}

			// Spread multi-image outputs across Photoshop Artboards
			if task.CanPlaceToArtboard && task.IsOpen && len(task.ResultURLs) >= 2 {
				spreadKey := "tool:" + task.TaskID + ":spread"
				PsButton(a, ButtonOptions{
					Label:    a.T("task_spread_artboards"),
					Icon:     IconLayout,
					Small:    true,
					Variant:  BtnSecondary,
					Loading:  a.IsPending(spreadKey),
					Disabled: a.IsPending(spreadKey),
					OnClick: func() {
						runTrackedTaskRPC(a, spreadKey, "tasks.spreadToArtboards", map[string]any{"taskId": task.TaskID}, a.T("error_place_failed"))
					},
				})
			}

			// Thumbnail Grid
			ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(6)).Children(func() {
				const thumbSz = float32(76)
				for idx, rawURL := range task.ResultURLs {
					i := idx
					u := rawURL
					isSVG := (i < len(task.ResultIsSVG) && task.ResultIsSVG[i]) ||
						strings.Contains(strings.ToLower(u), ".svg")
					fit := ui.Cover
					if isSVG || task.ToolResultKind == "layer-decomposition" {
						fit = ui.Contain
					}
					thumbKey := fmt.Sprintf("thumb:%s:%d", task.TaskID, i)
					placing := a.IsPending(thumbKey)
					selected := task.CanPlace && i == task.CurrentSelectedIndex

					ui.Column().Key(fmt.Sprintf("res-%s-%d", task.TaskID, i)).Style(s.Width(thumbSz), s.Gap(3)).Children(func() {
						borderCol := p.Border
						if selected {
							borderCol = p.Accent
						}
						wrap := ui.Box().Style(
							s.Width(thumbSz),
							s.Height(thumbSz),
							s.Radius(5),
							s.Overflow(s.Clip),
							s.BorderWidth(1),
							s.BorderColor(borderCol),
							s.Cursor(s.CursorPointer),
						)
						wrap.OnClick(func() {
							if placing {
								return
							}
							if !task.CanPlace {
								openTaskLightbox(i)
								return
							}
							if task.ToolResultKind == "comfyui-outputs" {
								runTrackedTaskRPC(a, thumbKey, "tasks.placeToolResult", map[string]any{"taskId": task.TaskID, "urlIndex": i}, a.T("error_place_failed"))
							} else if task.ToolResultKind != "" {
								runTrackedTaskRPC(a, thumbKey, "tasks.placeToolResult", map[string]any{"taskId": task.TaskID}, a.T("error_place_failed"))
							} else {
								runTrackedTaskRPC(a, thumbKey, "tasks.placeResult", map[string]any{"taskId": task.TaskID, "urlIndex": i}, a.T("error_place_failed"))
							}
						})
						wrap.Children(func() {
							PsImageThumb(a, u, 256, thumbSz, thumbSz, fit)
							if placing {
								ui.Box().Style(
									s.Position(s.Absolute),
									s.Insets(0),
									s.Background(s.RGBA(0, 0, 0, 0.55)),
									s.Align(s.Center),
									s.Justify(s.Center),
								).Children(func() { PsSpinner(18, p.OnAccent) })
							} else if u != "" {
								// Bottom-right quick Lightbox zoom button
								zm := ui.ButtonBase().Style(
									s.Position(s.Absolute), s.Right(3), s.Bottom(3),
									s.Width(18), s.Height(18), s.Radius(4),
									s.Background(s.RGBA(0, 0, 0, 0.68)),
									s.Align(s.Center), s.Justify(s.Center), s.Cursor(s.CursorPointer),
								)
								zm.Tooltip(a.T("task_preview_result"))
								zm.Children(func() {
									if svg := a.Icons.Get(IconMaximize); svg != nil {
										ui.Icon(svg).Style(s.Width(10), s.Height(10), s.TextColor(p.OnAccent))
									}
								})
								zm.OnClick(func() { openTaskLightbox(i) })
							}
						})

						// Per-thumbnail micro action bar (New Artboard / Use as Ref / Save)
						if u != "" {
							ui.Row().Style(s.Width(thumbSz), s.Justify(s.SpaceBetween), s.Align(s.Center)).Children(func() {
								if task.IsOpen && task.CanPlaceToArtboard {
									PsIconButton(a, IconLayout, a.T("task_place_new_artboard"), 20, false, func() {
										runTrackedTaskRPC(a, thumbKey, "tasks.placeToNewArtboard", map[string]any{
											"taskId":   task.TaskID,
											"urlIndex": i,
										}, a.T("error_place_failed"))
									})
								}
								if !isSVG {
									PsIconButton(a, IconPlus, a.T("task_use_as_ref"), 20, false, func() {
										full := u
										if i < len(task.FullResultURLs) && task.FullResultURLs[i] != "" {
											full = task.FullResultURLs[i]
										}
										a.SendToReference(full, a.T("task_result_alt", "index", strconv.Itoa(i+1)))
									})
								}
								PsIconButton(a, IconDownload, a.T("task_save_result"), 20, false, func() {
									a.RPC("tasks.saveResult", map[string]any{"taskId": task.TaskID, "index": i}, nil, func(err error) {
										if err != nil {
											a.PushToast("error", err.Error())
										}
									})
								})
							})
						}
					})
				}

				// Pending skeleton slots during multi-image fan-out
				if task.Status == "running" && task.TargetCount > len(task.ResultURLs) {
					for k := len(task.ResultURLs); k < task.TargetCount; k++ {
						ui.Box().Key(fmt.Sprintf("pend-%s-%d", task.TaskID, k)).Style(
							s.Width(thumbSz), s.Height(thumbSz), s.Radius(5),
							s.Background(p.Surface), s.BorderWidth(1), s.BorderColor(p.Border),
							s.Align(s.Center), s.Justify(s.Center),
						).Children(func() { PsSpinner(14, p.TextSubtle) })
					}
				}
			})
		}

		// Resume interrupted query / Bind closed-doc task to current doc
		canResume := task.HasCheckpoint && task.Status != "running"
		canBind := CanBindTaskToCurrentDocument(task)
		if canResume || canBind {
			ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(6)).Children(func() {
				if canResume {
					PsButton(a, ButtonOptions{
						Label:   a.T("task_resume_query"),
						Small:   true,
						Variant: BtnSecondary,
						OnClick: func() {
							a.RPC("tasks.resume", map[string]any{"taskId": task.TaskID}, nil, func(err error) {
								if err != nil {
									a.PushToast("error", err.Error())
								}
							})
						},
					})
				}
				if canBind {
					PsButton(a, ButtonOptions{
						Label:    a.T("task_bind_current"),
						Small:    true,
						Variant:  BtnSecondary,
						Disabled: snap.ActiveDocumentID == nil,
						OnClick: func() {
							a.RPC("tasks.bindToCurrent", map[string]any{"taskId": task.TaskID}, nil, func(err error) {
								if err != nil {
									a.PushToast("error", err.Error())
								}
							})
						},
					})
				}
			})
		}
	})
	return card
}

func styleTaskContextMenu(a *AppState, m *ui.Menu) {
	p := a.PalettePeek()
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	m.Style(
		s.Background(p.MenuBg),
		s.BorderWidth(1),
		s.BorderColor(p.InputBorderHover),
		s.Radius(8),
		s.Padding(4),
		s.Shadow(FloatingShadowLayers(p)),
		PopoverTransition(reduce),
	)
	m.ItemStyle(
		s.Radius(5),
		s.Padding(6, 10),
		s.FontSize(12),
		ColorTransition(reduce),
	)
	m.SeparatorStyle(s.Background(p.Divider), s.Margin(4, 6))
}

func buildTaskCardContextMenu(a *AppState, snap *HostSnapshot, task SerializedTask, m *ui.Menu) {
	styleTaskContextMenu(a, m)

	taskID := task.TaskID
	withLatestTask := func(fn func(latestSnap *HostSnapshot, latestTask SerializedTask)) func() {
		return func() {
			latestSnap := a.Snapshot.Peek()
			latestTask, ok := findTaskByID(latestSnap, taskID)
			if !ok {
				return
			}
			fn(latestSnap, latestTask)
		}
	}

	if strings.TrimSpace(task.Prompt) != "" {
		m.Item(a.T("task_copy_prompt")).OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
			copyTaskPromptText(a, latest.Prompt)
		}))
	}
	if task.TabType == "create" {
		m.Item(a.T("task_apply_parameters")).OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
			a.RPC("tasks.applyParameters", map[string]any{"taskId": latest.TaskID}, nil, func(err error) {
				if err != nil {
					a.PushToast("error", err.Error())
				}
			})
		}))
	}
	m.Item(a.T("task_copy_parameters")).OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
		a.RPC("tasks.copyParameters", map[string]any{"taskId": latest.TaskID}, nil, func(err error) {
			if err != nil {
				a.PushToast("error", err.Error())
			}
		})
	}))
	if task.IsOpen && (snap == nil || snap.ActiveDocumentID == nil || task.DocumentID != *snap.ActiveDocumentID) {
		m.Item(a.T("btn_switch_document")).OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
			a.RPC("tasks.switchDocument", map[string]any{"documentId": latest.DocumentID}, nil, func(err error) {
				if err != nil {
					a.PushToast("error", a.T("error_switch_document_failed")+": "+err.Error())
				}
			})
		}))
	}
	if task.HasCheckpoint && task.Status != "running" {
		m.Item(a.T("task_resume_query")).OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
			a.RPC("tasks.resume", map[string]any{"taskId": latest.TaskID}, nil, func(err error) {
				if err != nil {
					a.PushToast("error", err.Error())
				}
			})
		}))
	}
	if CanBindTaskToCurrentDocument(task) {
		hasActiveDoc := snap != nil && snap.ActiveDocumentID != nil
		m.Item(a.T("task_bind_current")).Disabled(!hasActiveDoc).OnClick(withLatestTask(func(latestSnap *HostSnapshot, latest SerializedTask) {
			if latestSnap == nil || latestSnap.ActiveDocumentID == nil {
				return
			}
			a.RPC("tasks.bindToCurrent", map[string]any{"taskId": latest.TaskID}, nil, func(err error) {
				if err != nil {
					a.PushToast("error", err.Error())
				}
			})
		}))
	}
	if task.Status == "running" {
		m.Item(a.T("btn_cancel_generate")).Danger().OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
			if latest.Status != "running" {
				return
			}
			a.RPC("tasks.dismiss", map[string]any{"taskId": latest.TaskID}, nil, nil)
		}))
	} else {
		m.Item(a.T("btn_clear_task")).Danger().OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
			a.RPC("tasks.dismiss", map[string]any{"taskId": latest.TaskID}, nil, nil)
		}))
	}

	m.Separator()

	m.Item(a.T("task_diag_copy")).OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
		copyTaskDiagnosticReport(a, latest)
	}))
	m.Item(a.T("task_diag_export")).OnClick(withLatestTask(func(_ *HostSnapshot, latest SerializedTask) {
		exportTaskDiagnosticReport(a, latest)
	}))
}

func formatMiniDockRunning(a *AppState, sum TaskBadgeSummary, nowMs int64) (stageText string, pct int, cancelTaskID string) {
	if sum.PrimaryRunningTask == nil {
		return "", 0, ""
	}
	tk := *sum.PrimaryRunningTask
	pct = ComputeLiveTaskProgress(tk, nowMs)
	liveLbl := formatLiveStageLabel(a, tk)
	if sum.RunningCount == 1 {
		cancelTaskID = tk.TaskID
		if liveLbl != "" && (IsTaskQueuedOnly(tk) || tk.TargetCount > 1) {
			stageText = liveLbl
		} else if liveLbl != "" {
			stageText = fmt.Sprintf("%s %d%%", liveLbl, pct)
		} else {
			base := a.T("task_stage_generate")
			if tk.Stage == "capture" {
				base = a.T("task_stage_capture")
			} else if tk.TabType == "outpaint" {
				base = a.T("outpaint_btn_running")
			}
			stageText = fmt.Sprintf("%s %d%%", base, pct)
		}
	} else if sum.QueuedTaskCount > 0 && sum.ActiveTaskCount > 0 {
		stageText = a.T("task_mini_running_queued", "running", strconv.Itoa(sum.ActiveTaskCount), "queued", strconv.Itoa(sum.QueuedTaskCount))
	} else if sum.QueuedTaskCount > 0 && sum.ActiveTaskCount == 0 {
		stageText = a.T("task_mini_queued_only", "count", strconv.Itoa(sum.QueuedTaskCount))
	} else {
		stageText = fmt.Sprintf("%s %d%%", a.T("task_summary_running", "count", strconv.Itoa(sum.RunningCount)), pct)
	}
	return stageText, pct, cancelTaskID
}

type miniDockMountKey struct {
	Kind  TaskBadgeKind
	Theme ThemeName
}

// RenderTaskMiniDock renders the slim bottom live status bar on Create & Tools tabs
// whenever tasks are running or unread completed/failed tasks await review.
// Keyed solely on (BadgeKind, Theme) so 1s progress ticks update text & bar width
// smoothly in-place without tearing down the container or replaying CollapseTransition.
func RenderTaskMiniDock(a *AppState) {
	ui.DynamicOn(func() miniDockMountKey {
		return miniDockMountKey{
			Kind:  a.TaskSummary.Get().BadgeKind,
			Theme: a.Theme.Get(),
		}
	}, func(k miniDockMountKey) {
		if k.Kind == TaskBadgeNone {
			return
		}
		renderTaskMiniDockMounted(a, k.Kind)
	})
}

func renderTaskMiniDockMounted(a *AppState, kind TaskBadgeKind) {
	p := a.Palette()
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion

	if kind == TaskBadgeRunning {
		_, initPct, _ := formatMiniDockRunning(a, a.TaskSummary.Peek(), a.NowTick.Peek())
		targetPct := float32(initPct)
		animPct := targetPct

		dock := ui.Row().Key("mini-dock-running").Style(
			s.Width(s.Fill),
			s.Height(30),
			s.Padding(0, 8),
			s.Align(s.Center),
			s.Gap(6),
			s.Background(p.HeaderBg),
			s.BorderWidth(1, 0, 0, 0),
			s.BorderColor(p.Divider),
			s.Shrink(0),
			CollapseTransition(reduce),
		)
		ui.Effect(func() {
			sum := a.TaskSummary.Get()
			nowMs := a.NowTick.Get()
			_, pct, _ := formatMiniDockRunning(a, sum, nowMs)
			targetPct = float32(pct)
			dock.Repaint()
		})
		dock.Draw(func(pt *ui.Painter, r ui.Rect) {
			if pt.ReduceMotion() {
				animPct = targetPct
			} else {
				diff := targetPct - animPct
				if diff > 0.25 || diff < -0.25 {
					animPct += diff * 0.22
					pt.AnimationFrame()
				} else {
					animPct = targetPct
				}
			}
			w := r.W * animPct / 100.0
			if w > 0 {
				pt.Fill(ui.Rect{X: r.X, Y: r.Y, W: w, H: 2}, p.Accent, 0)
			}
		})
		dock.Children(func() {
			mainBtn := ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(6), s.Cursor(s.CursorPointer))
			mainBtn.OnClick(func() { a.SelectTab(TabTasks) })
			mainBtn.Children(func() {
				PsSpinner(11, p.Accent)
				ui.Text(func() string {
					sum := a.TaskSummary.Get()
					nowMs := a.NowTick.Get()
					txt, _, _ := formatMiniDockRunning(a, sum, nowMs)
					return txt
				}).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(11), s.TextColor(p.Text))
				if svg := a.Icons.Get(IconChevronRight); svg != nil {
					ui.Icon(svg).Style(s.Width(12), s.Height(12), s.TextColor(p.TextSubtle), s.Shrink(0))
				}
			})
			ui.DynamicOn(func() string {
				sum := a.TaskSummary.Get()
				if sum.RunningCount == 1 && sum.PrimaryRunningTask != nil {
					return sum.PrimaryRunningTask.TaskID
				}
				return ""
			}, func(tid string) {
				if tid == "" {
					return
				}
				PsIconButton(a, IconX, a.T("btn_cancel_generate"), 20, false, func() {
					a.RPC("tasks.dismiss", map[string]any{"taskId": tid}, nil, nil)
				})
			})
		})
		return
	}

	isFailed := kind == TaskBadgeFailed
	dotCol := p.Success
	if isFailed {
		dotCol = p.Danger
	}

	ui.Row().Key("mini-dock-done").Style(
		s.Width(s.Fill),
		s.Height(30),
		s.Padding(0, 8),
		s.Align(s.Center),
		s.Gap(6),
		s.Background(p.HeaderBg),
		s.BorderWidth(1, 0, 0, 0),
		s.BorderColor(p.Divider),
		s.Shrink(0),
		CollapseTransition(reduce),
	).Children(func() {
		mainBtn := ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(6), s.Cursor(s.CursorPointer))
		mainBtn.OnClick(func() { a.SelectTab(TabTasks) })
		mainBtn.Children(func() {
			ui.DynamicOn(func() string {
				if isFailed {
					return ""
				}
				sum := a.TaskSummary.Get()
				if sum.HighlightTask != nil && len(sum.HighlightTask.ResultURLs) > 0 {
					return sum.HighlightTask.ResultURLs[0]
				}
				return ""
			}, func(thumbURL string) {
				if thumbURL != "" {
					PsImageThumb(a, thumbURL, 64, 18, 18, ui.Cover)
				} else {
					ui.Box().Style(s.Width(7), s.Height(7), s.Radius(4), s.Background(dotCol), s.Shrink(0))
				}
			})
			ui.Text(func() string {
				sum := a.TaskSummary.Get()
				if isFailed {
					return a.T("task_mini_failed", "count", strconv.Itoa(sum.UnreadFailedCount))
				}
				if sum.UnreadCompletedCount == 1 {
					return a.T("task_mini_completed_one")
				}
				return a.T("task_summary_completed", "count", strconv.Itoa(sum.UnreadCompletedCount))
			}).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(11), s.TextColor(p.Text))
			if svg := a.Icons.Get(IconChevronRight); svg != nil {
				ui.Icon(svg).Style(s.Width(12), s.Height(12), s.TextColor(p.TextSubtle), s.Shrink(0))
			}
		})
		PsIconButton(a, IconX, a.T("btn_close"), 20, false, a.ClearAttention)
	})
}
