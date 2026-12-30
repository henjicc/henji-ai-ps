package ui

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

// homePlan is what the start page's install button is about to do.
type homePlan struct {
	PS            psSelectionSummary
	Comfy         *comfydetect.ComfyInstance
	NeedsNode     bool
	Workflow      *manifest.WorkflowSpec
	DownloadBytes int64
	Blocked       string
}

func (p homePlan) HasWork() bool {
	return p.PS.SelectedActionCount() > 0 || p.NeedsNode || p.Workflow != nil
}

func (a *App) homePlan() homePlan {
	plan := homePlan{PS: a.selectedPSStats()}
	if !a.HomeUseComfy.Get() {
		return plan
	}
	inst := a.ComfyInstance.Get()
	if inst == nil {
		plan.Blocked = "请选择 ComfyUI 目录"
		return plan
	}
	plan.Comfy = inst
	up := a.NodeUpdate.Get()
	// A .git checkout is someone's working copy; only the ComfyUI page may unlock it.
	plan.NeedsNode = !inst.HenjiccHasGit && (!inst.HenjiccInstalled || (up != nil && up.HasUpdate))
	if id := a.HomeWorkflowID.Get(); id != "" {
		plan.Workflow = a.workflowByID(id)
		plan.DownloadBytes = a.WorkflowReadiness.Get()[id].MissingBytes
	}
	return plan
}

func (p homePlan) summary() string {
	if p.Blocked != "" {
		return p.Blocked
	}
	var parts []string
	if p.PS.SelectedActionCount() > 0 {
		parts = append(parts, "插件")
	}
	if p.NeedsNode {
		parts = append(parts, "ComfyUI 节点")
	}
	if p.Workflow != nil {
		parts = append(parts, p.Workflow.Name)
	}
	if len(parts) == 0 {
		return ""
	}
	text := "将安装：" + strings.Join(parts, "、")
	if p.DownloadBytes > 0 {
		text += "；需下载 " + formatBytesGB(p.DownloadBytes)
	}
	if p.PS.NeedsAdmin {
		text += "；需要管理员权限"
	}
	if p.PS.SelectedRunning > 0 {
		text += "；安装后需重启 Photoshop"
	}
	return text
}

// homeShowsSummary is true once every detected Photoshop is current and nobody is choosing.
func (a *App) homeShowsSummary() bool {
	return !a.HomeEditing.Get() && !a.HomeBusy.Get() && a.selectedPSStats().AllCompatibleUpToDate()
}

func (a *App) workflowByID(id string) *manifest.WorkflowSpec {
	for i := range a.ManifestData.Workflows {
		if a.ManifestData.Workflows[i].ID == id {
			return &a.ManifestData.Workflows[i]
		}
	}
	return nil
}

func (a *App) renderHomeModule(c *mui.Context) {
	mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		mui.Column().Style(s.Width(s.Fill), s.Padding(30, 48, 20, 48)).Children(func() {
			mui.DynamicOn(a.homeShowsSummary, func(done bool) {
				if done {
					a.renderHomeSummary(c)
				} else {
					a.renderHomeSetup(c)
				}
			})
		})
	})
	a.renderHomeFooter(c)
}

func renderHomeTitle(title string, sub any) {
	mui.Column().Style(s.Width(s.Fill), s.Gap(4), s.Padding(0, 0, 20, 0)).Children(func() {
		mui.Text(title).Style(s.FontSize(26), s.FontWeight(s.Bold), s.TextColor(ColText))
		switch v := sub.(type) {
		case string:
			mui.Text(v).Style(s.FontSize(14), s.TextColor(ColTextMuted))
		case func() string:
			mui.Text(v).Style(s.FontSize(14), s.TextColor(ColTextMuted))
		}
	})
}

func (a *App) renderHomeSetup(c *mui.Context) {
	renderHomeTitle("安装插件", "选择 Photoshop 版本和图像生成方式")

	mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
		a.renderPSPreflight(c)
		mui.Dynamic(func() {
			list := a.PsInstances.Get()
			if len(list) == 0 {
				a.renderHomeNoPS(c)
				return
			}
			for _, inst := range list {
				a.renderHomePSRow(inst)
			}
		})
	})

	mui.Text("图像生成方式").Style(s.FontSize(14), s.FontWeight(s.Semibold), s.TextColor(ColText), s.Padding(22, 0, 10, 0))
	mui.Row().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
		a.renderHomeWay(a.HomeUseAPI, "云端 API", "使用服务商 API Key，无需独立显卡")
		a.renderHomeWay(a.HomeUseComfy, "本机 ComfyUI", "使用本机显卡运行工作流")
	})
	mui.Show(a.HomeUseComfy, func() { a.renderHomeComfyOptions(c) })
}

func (a *App) renderHomeNoPS(c *mui.Context) {
	mui.Row().Style(s.Dynamic(func() s.Attr {
		base := StDropZone
		if a.DropHot.Get() {
			base = StDropZoneHot
		}
		return s.Of(base, s.Padding(14, 16), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12))
	})).Children(func() {
		mui.Column().Style(s.Gap(2), s.Grow(1), s.Width(0)).Children(func() {
			title := "未检测到 Photoshop"
			if len(a.PsUnsupported.Get()) > 0 {
				title = "未检测到兼容的 Photoshop"
			}
			mui.Text(title).Style(StTitle)
			mui.Text("需要 Photoshop 2021 (22.0) 或更高版本，可拖入安装目录").Style(StMuted)
		})
		renderIconButton(svgRefresh, "重新扫描", StBtnIcon, func() { a.RefreshPS() })
		mui.Button("选择目录").Style(StBtnPillSecondary).OnClick(func() { a.browseForPSDir(c) })
	})
}

func (a *App) renderHomePSRow(inst psdetect.PSInstance) {
	row := func() {
		mui.Text(inst.Name).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true))
		mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
			mui.Text(inst.Version).Style(s.FontSize(13), s.TextColor(ColTextMuted), s.NoWrap(true))
			if inst.Running {
				mui.Text("运行中").Style(s.FontSize(12), s.TextColor(ColWarningText), s.NoWrap(true))
			}
		})
		statusText, isUpdate, isOK := a.psInstalledStatusText(inst)
		switch {
		case isUpdate:
			mui.Text(statusText).Style(s.FontSize(12), s.TextColor(ColLink), s.NoWrap(true))
		case isOK:
			mui.Text(statusText).Style(s.FontSize(12), s.TextColor(ColSuccess), s.NoWrap(true))
		case statusText != "":
			mui.Text(statusText).Style(s.FontSize(12), s.TextColor(ColTextMuted), s.NoWrap(true))
		default:
			mui.Text("未安装").Style(s.FontSize(12), s.TextColor(ColTextMuted), s.NoWrap(true))
		}
	}
	style := s.Of(StCard, s.Height(44), s.Padding(0, 16), s.Align(s.Center), s.Gap(12))
	if !a.psNeedsInstallOrUpdate(inst) {
		mui.Row().Style(style).Children(func() {
			mui.Image(svgCheckCircle).Style(s.Width(18), s.Height(18))
			row()
		})
		return
	}
	checked := mui.NewSignal(inst.Selected)
	mui.CheckboxBase(checked).Label(inst.Name).
		Style(style, s.Cursor(s.CursorPointer), s.Hover(s.Background(ColCardHover))).
		Disabled(a.HomeBusy).
		OnChange(func() { a.setPSSelected(inst.ID, checked.Peek()) }).
		Children(func() {
			renderHomeCheck(checked)
			row()
		})
}

func renderHomeCheck(on *mui.Signal[bool]) {
	mui.Box().Style(s.Dynamic(func() s.Attr {
		base := s.Of(s.Width(18), s.Height(18), s.Radius(5), s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true), s.BorderWidth(1.5), mui.Animate(trControl))
		if on.Get() {
			return s.Of(base, s.Background(ColAccent), s.BorderColor(ColAccent))
		}
		return s.Of(base, s.BorderColor(s.RGBA(255, 255, 255, 0.35)))
	})).Children(func() {
		mui.Show(on, func() {
			mui.Icon(svgCheckMark).Style(s.Width(11), s.Height(11), s.TextColor(ColOnAccent))
		})
	})
}

func (a *App) renderHomeWay(on *mui.Signal[bool], title, sub string) {
	mui.CheckboxBase(on).Label(title).
		Style(s.Dynamic(func() s.Attr {
			base := s.Of(StCard, s.Width(0), s.Grow(1), s.Padding(14, 18), s.Gap(10), s.Align(s.Start), s.Cursor(s.CursorPointer))
			if on.Get() {
				return s.Of(base, s.Background(ColCardSelected), s.BorderColor(ColCardSelBorder))
			}
			return s.Of(base, s.Hover(s.Background(ColCardHover)))
		})).
		Disabled(a.HomeBusy).
		Children(func() {
			mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(2)).Children(func() {
				mui.Text(title).Style(s.FontSize(15), s.FontWeight(s.Semibold), s.TextColor(ColText))
				mui.Text(sub).Style(s.FontSize(13), s.TextColor(ColTextMuted))
			})
			renderHomeCheck(on)
		})
}

func (a *App) renderHomeComfyOptions(c *mui.Context) {
	mui.Column().Style(StCard, s.Margin(12, 0, 0, 0), s.Padding(0, 16), s.Gap(0)).Children(func() {
		option := func(label string, body func()) {
			mui.Row().Style(s.Width(s.Fill), s.Height(46), s.Align(s.Center), s.Gap(12)).Children(func() {
				mui.Text(label).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(ColText), s.Width(48))
				body()
			})
		}
		mui.Dynamic(func() {
			inst := a.ComfyInstance.Get()
			scanning := a.ComfyScanning.Get()
			option("目录", func() {
				if inst == nil {
					statusText := "未检测到 ComfyUI"
					if scanning {
						statusText = "正在探测 ComfyUI…"
					}
					mui.Text(statusText).Style(s.FontSize(13), s.TextColor(ColTextMuted), s.Grow(1), s.Width(0))
					renderIconButton(svgRefresh, "重新扫描", StBtnIcon, func() { a.rescanComfyAuto(c) }).Disabled(scanning)
					mui.Button("官网下载").Style(StBtnGhost).OnClick(func() { c.OpenURL("https://www.comfy.org/download") })
					mui.Button("选择目录").Style(StBtnSecondary).Disabled(scanning).OnClick(func() { a.browseForComfyDir(c) })
					return
				}
				mui.Text(inst.RootDir).Style(s.FontSize(13), s.TextColor(ColTextMuted), s.NoWrap(true), s.Grow(1), s.Width(0)).TooltipTruncated()
				if discovered := a.ComfyDiscovered.Get(); len(discovered) > 1 {
					mui.Button(fmt.Sprintf("切换 (%d)", len(discovered))).Style(StBtnGhost).
						Disabled(a.HomeBusy.Get() || scanning).
						OnClick(func() { a.openComfyPicker("选择 ComfyUI", a.ComfyDiscovered.Peek()) })
				}
				mui.Button("更改").Style(StBtnSecondary).Disabled(a.HomeBusy.Get() || scanning).OnClick(func() { a.browseForComfyDir(c) })
			})
		})
		renderDivider()
		option("工作流", func() {
			ids := []string{""}
			for _, wf := range a.ManifestData.Workflows {
				ids = append(ids, wf.ID)
			}
			mui.Box().Style(s.Grow(1))
			mui.Dynamic(func() {
				readiness := a.WorkflowReadiness.Get()
				mui.SelectNamed(a.HomeWorkflowID, ids, func(id string) string {
					wf := a.workflowByID(id)
					if wf == nil {
						return "暂不下载模型"
					}
					if r := readiness[id]; r.MissingBytes > 0 {
						return fmt.Sprintf("%s（需下载 %s）", wf.Name, formatBytesGB(r.MissingBytes))
					}
					return wf.Name + "（模型已就绪）"
				}).Label("工作流").Style(s.Width(300), s.Height(30)).Disabled(a.HomeBusy)
			})
		})
	})
}

type homeRowState int

const (
	homeRowDone homeRowState = iota
	homeRowTodo
	homeRowWarn
	homeRowOff
)

func renderHomeRow(state homeRowState, title string, caption string, action func()) {
	mui.Row().Style(StCard, s.Padding(13, 16), s.Align(s.Center), s.Gap(14)).Children(func() {
		icon, fg, bg := svgCheckMark, ColSuccess, s.RGBA(111, 207, 151, 0.15)
		switch state {
		case homeRowTodo:
			icon, fg, bg = svgArrowRight, ColLink, s.RGBA(20, 115, 230, 0.22)
		case homeRowWarn:
			icon, fg, bg = svgRefresh, ColWarning, s.RGBA(245, 166, 35, 0.18)
		case homeRowOff:
			icon, fg, bg = svgPlus, ColTextMuted, s.RGBA(255, 255, 255, 0.07)
		}
		mui.Box().Style(s.Width(28), s.Height(28), s.Radius(14), s.NoShrink(true), s.Align(s.Center), s.Justify(s.Center), s.Background(bg)).Children(func() {
			mui.Icon(icon).Style(s.Width(14), s.Height(14), s.TextColor(fg))
		})
		mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(2)).Children(func() {
			mui.Text(title).Style(s.FontSize(15), s.FontWeight(s.Semibold), s.TextColor(ColText))
			mui.Text(caption).Style(s.FontSize(13), s.TextColor(ColTextMuted))
		})
		if action != nil {
			action()
		}
	})
}

func (a *App) renderHomeSummary(c *mui.Context) {
	renderHomeTitle("安装完成", func() string {
		if a.PsPendingRestart.Get() {
			return "检测到 Photoshop 正在运行，重启后在菜单「文件 → 自动 → 痕迹 AI」中打开"
		}
		return "在 Photoshop 菜单「文件 → 自动 → 痕迹 AI」中打开"
	})
	mui.Column().Style(s.Width(s.Fill), s.Gap(10)).Children(func() {
		mui.Dynamic(func() {
			var names []string
			restart := false
			for _, inst := range a.PsInstances.Get() {
				if isPSPluginInstalled(inst) {
					names = append(names, inst.Name)
					restart = restart || inst.Running
				}
			}
			needRestart := restart && (a.PsPendingRestart.Get() || a.PsInstallDone.Get())
			caption := strings.Join(names, "、")
			rowState := homeRowDone
			if needRestart {
				caption += " 正在运行，重启 Photoshop 后生效"
				rowState = homeRowWarn
			}
			renderHomeRow(rowState, "Photoshop 插件", caption, nil)
		})
		mui.Dynamic(func() {
			if a.HomeUseAPI.Get() {
				renderHomeRow(homeRowTodo, "云端 API", "可在服务与扩展中配置 API Key", func() {
					mui.Button("去配置").Style(StBtnPillSecondary).OnClick(func() {
						a.RefreshServices()
						a.ActiveTab.Set("services")
					})
				})
			} else {
				renderHomeRow(homeRowOff, "云端 API", "未启用，可在服务与扩展中配置", nil)
			}
		})
		mui.Dynamic(func() { a.renderHomeComfyRow() })
	})
}

func (a *App) renderHomeComfyRow() {
	inst := a.ComfyInstance.Get()
	if inst == nil || !inst.HenjiccInstalled {
		renderHomeRow(homeRowOff, "本机 ComfyUI", "未配置", func() {
			mui.Button("配置").Style(StBtnPillSecondary).OnClick(func() {
				a.HomeUseComfy.Set(true)
				a.HomeEditing.Set(true)
			})
		})
		return
	}
	caption, button := "节点已安装，尚未选择工作流", "选择工作流"
	if n := len(a.PublishedWfs.Get()); n > 0 {
		caption, button = fmt.Sprintf("%d 个工作流可用", n), "查看"
	}
	if badge := downloadQueueBadge(a.Downloads.Get()); badge != "" {
		caption, button = "模型下载 "+badge, "查看"
	} else if a.ComfyRestartNotice.Get() != "" && inst.Running {
		caption += "，重启 ComfyUI 后生效"
	}
	renderHomeRow(homeRowDone, "本机 ComfyUI", caption, func() {
		mui.Button(button).Style(StBtnPillSecondary).OnClick(func() {
			if wf := a.currentWorkflow(); wf != nil {
				a.ComfySection.Set("wf:" + wf.ID)
			}
			a.ActiveTab.Set("comfy")
		})
	})
}

func (a *App) renderHomeFooter(c *mui.Context) {
	mui.Row().Style(StModuleFooter, s.Height(64), s.Padding(0, 48)).Children(func() {
		mui.Text(func() string {
			switch {
			case a.HomeBusy.Get():
				return firstNonEmpty(a.PsStatusMessage.Get(), a.ComfyStatusMsg.Get(), "正在安装…")
			case a.HomeError.Get() != "":
				return a.HomeError.Get()
			case a.homeShowsSummary():
				return ""
			}
			return a.homePlan().summary()
		}).Style(s.FontSize(13), s.Grow(1), s.Width(0), s.TextColor(func() s.Color {
			if a.HomeError.Get() != "" && !a.HomeBusy.Get() {
				return ColDangerText
			}
			return ColTextMuted
		}))
		big := s.Of(StBtnPrimary, s.Height(38), s.Padding(0, 24), s.Radius(11), s.FontSize(14), s.FontWeight(s.Semibold))
		mui.Row().Style(s.Align(s.Center), s.Gap(10), s.NoShrink(true)).Children(func() {
			mui.Dynamic(func() {
				if a.homeShowsSummary() {
					mui.Button("进入管理器").Style(StBtnPillSecondary, s.Height(38), s.Padding(0, 16), s.Radius(11)).
						OnClick(func() { a.ActiveTab.Set("ps") })
					if a.PsPendingRestart.Get() {
						btnLabel := "重启 Photoshop"
						if a.PsRestarting.Get() {
							btnLabel = "正在重启…"
						}
						mui.PrimaryButton(btnLabel).Style(big).
							Disabled(a.PsRestarting.Get()).
							OnClick(func() { a.restartPhotoshop(c) })
						return
					}
					mui.PrimaryButton("打开 Photoshop").Style(big).OnClick(func() { a.openPhotoshop(c) })
					return
				}
				if !a.HomeBusy.Get() {
					mui.Button("跳过").Style(StBtnGhost, s.Height(36), s.Padding(0, 12), s.FontSize(13)).
						OnClick(func() { a.ActiveTab.Set("ps") })
				}
				plan := a.homePlan()
				if !plan.HasWork() && plan.Blocked == "" && plan.PS.AllCompatibleUpToDate() {
					mui.PrimaryButton("完成").Style(big).OnClick(func() { a.HomeEditing.Set(false) })
					return
				}
				label := "安装"
				switch {
				case a.HomeBusy.Get():
					label = "安装中…"
				case a.HomeError.Get() != "":
					label = "重试"
				case plan.PS.SelectedUpdate > 0 && plan.PS.SelectedInstall == 0 && !plan.NeedsNode && plan.Workflow == nil:
					label = "更新"
				}
				mui.PrimaryButton(label).Style(big).
					Disabled(a.HomeBusy.Get() || a.PsBusy.Get() || a.ComfyBusy.Get() || plan.Blocked != "" || !plan.HasWork()).
					OnClick(func() { a.runHomeInstall(c, plan) })
			})
		})
	})
}

// runHomeInstall chains the per-page actions in dependency order and stops at the first failure,
// so retrying picks up from the step that failed.
func (a *App) runHomeInstall(c *mui.Context, plan homePlan) {
	if a.HomeBusy.Peek() {
		return
	}
	a.HomeBusy.Set(true)
	a.HomeError.Set("")
	finish := func(prefix string, err error) {
		a.HomeBusy.Set(false)
		if err != nil {
			a.HomeError.Set(prefix + "：" + err.Error())
			return
		}
		a.HomeEditing.Set(false)
	}
	models := func() {
		if plan.Workflow != nil {
			a.startHomeWorkflow(c, *plan.Workflow)
		}
		finish("", nil)
	}
	node := func() {
		if !plan.NeedsNode {
			models()
			return
		}
		a.runInstallComfyNode(c, plan.Comfy, func(err error) {
			if err != nil {
				finish("ComfyUI 节点安装失败", err)
				return
			}
			models()
		})
	}
	if plan.PS.SelectedActionCount() == 0 {
		node()
		return
	}
	a.runPSInstall(c, func(err error) {
		if err != nil {
			finish("插件安装失败", err)
			return
		}
		node()
	})
}

func (a *App) startHomeWorkflow(c *mui.Context, wf manifest.WorkflowSpec) {
	a.SelectedWfID.Set(wf.ID)
	a.RefreshWorkflowMatches()
	a.homePendingWf = wf.ID
	matches := a.SlotMatches.Peek()
	if _, _, _, missing := summarizeSlots(matches); missing > 0 {
		a.enqueueAllMissing(c, wf, matches)
		return
	}
	a.publishPendingHomeWorkflow(c)
}

// publishPendingHomeWorkflow syncs the workflow chosen on the start page once its last weight is in place.
func (a *App) publishPendingHomeWorkflow(c *mui.Context) {
	wf := a.workflowByID(a.homePendingWf)
	if wf == nil {
		return
	}
	r := a.WorkflowReadiness.Peek()[wf.ID]
	if r.MissingReq > 0 {
		return
	}
	a.homePendingWf = ""
	// Fuzzy matches need the user's confirmation, and a synced workflow may hold their edits.
	if r.FuzzyReq > 0 || a.PublishedWfs.Peek()[wf.ID] {
		return
	}
	selected := a.SelectedWfID.Peek()
	a.SelectedWfID.Set(wf.ID)
	a.RefreshWorkflowMatches()
	matches := a.SlotMatches.Peek()
	if selected != wf.ID {
		a.SelectedWfID.Set(selected)
		a.RefreshWorkflowMatches()
	}
	a.publishWorkflowToBridge(c, *wf, matches)
}

func (a *App) openPhotoshop(c *mui.Context) {
	for _, inst := range a.PsInstances.Peek() {
		if !isPSPluginInstalled(inst) || inst.ExePath == "" {
			continue
		}
		if err := a.launchSinglePS(inst); err != nil {
			c.Toast("无法打开 Photoshop：" + err.Error())
		}
		return
	}
}

func (a *App) launchSinglePS(inst psdetect.PSInstance) error {
	if a.launchPSInstance != nil {
		return a.launchPSInstance(inst)
	}
	if runtime.GOOS == "darwin" {
		if appBundle := enclosingMacAppBundle(inst.ExePath); appBundle != "" {
			if err := exec.Command("/usr/bin/open", appBundle).Start(); err == nil {
				return nil
			}
		}
	}
	cmd := exec.Command(inst.ExePath)
	cmd.Dir = filepath.Dir(inst.ExePath)
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func (a *App) gracefulQuitSinglePS(inst psdetect.PSInstance) error {
	if a.requestQuitPS != nil {
		return a.requestQuitPS(inst)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	switch runtime.GOOS {
	case "darwin":
		appBundle := enclosingMacAppBundle(inst.ExePath)
		if appBundle == "" {
			appBundle = inst.Name
		}
		escaped := strings.ReplaceAll(strings.ReplaceAll(appBundle, `\`, `\\`), `"`, `\"`)
		// Polite AppleEvent quit: if Photoshop has unsaved documents, Photoshop prompts the user to save.
		script := fmt.Sprintf(`tell application "%s" to quit`, escaped)
		return exec.CommandContext(ctx, "/usr/bin/osascript", "-e", script).Run()
	case "windows":
		exeName := filepath.Base(inst.ExePath)
		if exeName == "" {
			exeName = "Photoshop.exe"
		}
		// taskkill without /F sends WM_CLOSE so Photoshop prompts to save unsaved documents.
		cmd := exec.CommandContext(ctx, "taskkill.exe", "/IM", exeName)
		hideCmdWindow(cmd)
		return cmd.Run()
	default:
		return nil
	}
}

// restartPhotoshop politely asks running installed Photoshop instances to quit (preserving native
// unsaved-document save dialogs), waits for them to exit, and relaunches Photoshop cleanly.
func (a *App) restartPhotoshop(c *mui.Context) {
	if a.PsRestarting.Peek() {
		return
	}
	a.PsRestarting.Set(true)

	go func() {
		discoverFn := a.discoverPS
		isMock := discoverFn != nil
		if discoverFn == nil {
			discoverFn = psdetect.DiscoverAll
		}

		var runningTargets []psdetect.PSInstance
		var primaryInst *psdetect.PSInstance
		targetDirs := make(map[string]bool)
		for _, inst := range discoverFn() {
			if !isPSPluginInstalled(inst) || inst.ExePath == "" {
				continue
			}
			if primaryInst == nil {
				cp := inst
				primaryInst = &cp
			}
			if inst.Running {
				runningTargets = append(runningTargets, inst)
				if key := normalizePSPathKey(inst.InstallDir); key != "" {
					targetDirs[key] = true
				}
			}
		}
		if primaryInst == nil {
			for _, inst := range a.PsInstances.Peek() {
				if isPSPluginInstalled(inst) && inst.ExePath != "" {
					cp := inst
					primaryInst = &cp
					if inst.Running {
						runningTargets = append(runningTargets, inst)
						if key := normalizePSPathKey(inst.InstallDir); key != "" {
							targetDirs[key] = true
						}
					}
					break
				}
			}
		}

		if len(runningTargets) > 0 {
			cp := runningTargets[0]
			primaryInst = &cp
		}

		if len(runningTargets) == 0 {
			var launchErr error
			if primaryInst != nil {
				launchErr = a.launchSinglePS(*primaryInst)
			}
			c.Post(func() {
				a.PsPendingRestart.Set(false)
				a.PsRestarting.Set(false)
				a.RefreshPS()
				if launchErr != nil {
					c.Toast("无法打开 Photoshop：" + launchErr.Error())
				} else {
					c.Toast("已打开 Photoshop")
				}
			})
			return
		}

		quitRequested := 0
		var lastQuitErr error
		for _, inst := range runningTargets {
			if err := a.gracefulQuitSinglePS(inst); err != nil {
				lastQuitErr = err
			} else {
				quitRequested++
			}
		}
		if quitRequested == 0 && lastQuitErr != nil {
			c.Post(func() {
				a.PsRestarting.Set(false)
				a.RefreshPS()
				if runtime.GOOS == "darwin" {
					c.Toast("无法自动关闭 Photoshop（可能缺少自动化控制权限），请手动退出并重新打开 Photoshop")
				} else {
					c.Toast("无法自动关闭 Photoshop，请手动退出并重新打开 Photoshop")
				}
			})
			return
		}

		pollInterval := 400 * time.Millisecond
		maxWait := 60 * time.Second
		settleWait := 450 * time.Millisecond
		if isMock {
			pollInterval = 10 * time.Millisecond
			maxWait = 1500 * time.Millisecond
			settleWait = 10 * time.Millisecond
		}

		deadline := time.Now().Add(maxWait)
		exited := false
		for time.Now().Before(deadline) {
			stillRunning := false
			for _, live := range discoverFn() {
				if targetDirs[normalizePSPathKey(live.InstallDir)] && live.Running {
					stillRunning = true
					break
				}
			}
			if !stillRunning {
				exited = true
				break
			}
			time.Sleep(pollInterval)
		}

		if !exited {
			c.Post(func() {
				a.PsRestarting.Set(false)
				a.RefreshPS()
				c.Toast("Photoshop 尚未退出，请先在 Photoshop 中保存或关闭文档后重试")
			})
			return
		}

		time.Sleep(settleWait)
		var launchErr error
		if primaryInst != nil {
			launchErr = a.launchSinglePS(*primaryInst)
		}

		c.Post(func() {
			a.PsPendingRestart.Set(false)
			a.PsRestarting.Set(false)
			msg := "Photoshop 已重启，可在「文件 → 自动 → 痕迹 AI」中打开"
			a.PsRestartNotice.Set(msg)
			a.RefreshPS()
			if launchErr != nil {
				c.Toast("重启后打开 Photoshop 失败：" + launchErr.Error())
			} else {
				a.ShowTopNotice(c, TopNotice{
					Kind:        "success",
					Message:     msg,
					AutoHideDur: 6 * time.Second,
				})
			}
		})
	}()
}

func enclosingMacAppBundle(exePath string) string {
	cur := filepath.Clean(strings.TrimSpace(exePath))
	for cur != "" {
		if strings.HasSuffix(strings.ToLower(cur), ".app") {
			if st, err := os.Stat(cur); err == nil && st.IsDir() {
				return cur
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ""
}
