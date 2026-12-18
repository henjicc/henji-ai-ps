package ui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/bridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfyext"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdeploy"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

const (
	AppVersion = "1.0.1"
	AppTitle   = "痕迹 AI（Photoshop 版）· 安装与模型管家"
)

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
	Cancel       context.CancelFunc
}

type App struct {
	Win     *mygo.Window
	DevCfg  devsource.Config
	Payload psdeploy.PayloadSource

	// Navigation & global overlays
	ActiveTab *mui.Signal[string] // "ps" | "comfy" | "models"
	QueueOpen *mui.Signal[bool]
	DropHot   *mui.Signal[bool]

	// Module A: Photoshop Plugin
	PsInstances      *mui.Signal[[]psdetect.PSInstance]
	PsPreflight      *mui.Signal[psdetect.PreflightEnv]
	CleanCcx         *mui.Signal[bool]
	PsBusy           *mui.Signal[bool]
	PsStatusMessage  *mui.Signal[string]
	PsInstallDone    *mui.Signal[bool]
	UninstallOpen    *mui.Signal[bool]
	UninstallTarget  *mui.Signal[psdetect.PSInstance]

	// Module B: ComfyUI Connection & Extension
	ComfyInstance     *mui.Signal[*comfydetect.ComfyInstance]
	ComfyEndpoint     *mui.Signal[string]
	ComfyMountedDirs  *mui.Signal[[]comfyext.MountedModelDir]
	ComfyBusy         *mui.Signal[bool]
	ComfyStatusMsg    *mui.Signal[string]
	AllowOverwriteGit *mui.Signal[bool]

	// Module C: Workflows & Model Manager
	ManifestData      manifest.Manifest
	MirrorChoice      *mui.Signal[string] // "魔搭 ModelScope（推荐）" | "HF-Mirror 国内镜像" | "Hugging Face 官方"
	SelectedWfID      *mui.Signal[string]
	SlotMatches       *mui.Signal[[]matcher.SlotMatchResult]
	PublishedWfs      *mui.Signal[map[string]bool]
	FuzzyConfirmed    map[string]map[string]string // wfID -> slotKey -> boundPath
	FuzzyDraft        map[string]*mui.Signal[string]
	ModelsBusy        *mui.Signal[bool]
	Downloads         *mui.Signal[[]DownloadItem]

	mu sync.Mutex
}

var mirrorLabels = []string{
	"魔搭 ModelScope (推荐)",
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

	app := &App{
		DevCfg:            devCfg,
		Payload:           payload,
		ActiveTab:         mui.NewSignal("ps"),
		QueueOpen:         mui.NewSignal(false),
		DropHot:           mui.NewSignal(false),
		PsInstances:       mui.NewSignalFunc[[]psdetect.PSInstance](nil, nil),
		PsPreflight:       mui.NewSignal(psdetect.PreflightEnv{WebView2Available: true}),
		CleanCcx:          mui.NewSignal(true),
		PsBusy:            mui.NewSignal(false),
		PsStatusMessage:   mui.NewSignal(""),
		PsInstallDone:     mui.NewSignal(false),
		UninstallOpen:     mui.NewSignal(false),
		UninstallTarget:   mui.NewSignal(psdetect.PSInstance{}),
		ComfyInstance:     mui.NewSignal[*comfydetect.ComfyInstance](nil),
		ComfyEndpoint:     mui.NewSignal(comfydetect.DefaultEndpoint),
		ComfyMountedDirs:  mui.NewSignalFunc[[]comfyext.MountedModelDir](nil, nil),
		ComfyBusy:         mui.NewSignal(false),
		ComfyStatusMsg:    mui.NewSignal(""),
		AllowOverwriteGit: mui.NewSignal(false),
		ManifestData:      m,
		MirrorChoice:      mui.NewSignal(mirrorLabels[0]),
		SelectedWfID:      mui.NewSignal(firstWfID),
		SlotMatches:       mui.NewSignalFunc[[]matcher.SlotMatchResult](nil, nil),
		PublishedWfs:      mui.NewSignalFunc[map[string]bool](map[string]bool{}, nil),
		FuzzyConfirmed:    map[string]map[string]string{},
		FuzzyDraft:        map[string]*mui.Signal[string]{},
		ModelsBusy:        mui.NewSignal(false),
		Downloads:         mui.NewSignalFunc[[]DownloadItem](nil, nil),
	}

	if !skipAutoScan {
		app.RefreshPS()
		app.AutoDetectComfy()
	} else {
		app.RefreshWorkflowMatches()
	}
	return app
}

func (a *App) RefreshPS() {
	instances := psdetect.DiscoverAll()
	env := psdetect.InspectPreflight()
	a.PsInstances.Set(instances)
	a.PsPreflight.Set(env)
}

func (a *App) AutoDetectComfy() {
	found := comfydetect.DiscoverCommon(a.ComfyEndpoint.Peek())
	if len(found) > 0 {
		inst := found[0]
		a.SetComfyInstance(&inst)
		return
	}
	a.RefreshWorkflowMatches()
}

func (a *App) SetComfyInstance(inst *comfydetect.ComfyInstance) {
	a.ComfyInstance.Set(inst)
	if inst != nil {
		if inst.Endpoint != "" {
			a.ComfyEndpoint.Set(inst.Endpoint)
		}
		if dirs, err := comfyext.ListMountedModelDirs(inst.ExtraPathsFile); err == nil {
			a.ComfyMountedDirs.Set(dirs)
		} else {
			a.ComfyMountedDirs.Set(nil)
		}
		a.PublishedWfs.Set(bridge.ListPublishedIDs(inst.WorkflowStoreDir))
	} else {
		a.ComfyMountedDirs.Set(nil)
		a.PublishedWfs.Set(map[string]bool{})
	}
	a.RefreshWorkflowMatches()
}

func (a *App) RefreshWorkflowMatches() {
	wf := a.currentWorkflow()
	if wf == nil {
		a.SlotMatches.Set(nil)
		return
	}
	var localIndex map[string][]matcher.LocalWeight
	if inst := a.ComfyInstance.Peek(); inst != nil {
		localIndex = matcher.IndexLocalModels(inst.ModelsDir, inst.ExtraPathsFile)
	}
	confirmed := a.FuzzyConfirmed[wf.ID]
	matches := matcher.MatchWorkflow(*wf, a.ManifestData, localIndex, confirmed)
	a.SlotMatches.Set(matches)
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

// View builds the root 900×600 standardized Photoshop-Edition MyGo Native UI.
func (a *App) View() {
	c := mui.Current()
	c.SetTheme(BuildDarkTheme())

	root := mui.Column().
		Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(ColCanvas)).
		OnFileDragOver(func(over bool) { a.DropHot.Set(over) }).
		OnFileDrop(func(files []string) {
			a.DropHot.Set(false)
			a.handleDroppedFiles(c, files)
		})

	root.Children(func() {
		a.renderTitlebar(c)
		mui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
			a.renderRail(c)
			mui.Column().Style(s.Grow(1), s.Width(0), s.Height(s.Fill)).Children(func() {
				mui.DynamicOn(a.ActiveTab.Get, func(tab string) {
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

	// Modal dialogs
	a.renderUninstallDialog(c)
	a.renderDownloadQueueDialog(c)
	mui.ToastViewport(func(v mui.Element) {})
}

func (a *App) renderTitlebar(c *mui.Context) {
	bar := c.TitleBar()
	mui.Row().DragWindow().Style(s.Dynamic(func() s.Attr {
		b := bar.Get()
		h := max(b.Height, 36)
		return s.Of(
			StTitlebar,
			s.Height(h),
			s.Padding(0, b.Right+14, 0, b.Left+14),
		)
	})).Children(func() {
		if svgBrandMark != nil {
			mui.Icon(svgBrandMark).Style(s.Width(14), s.Height(14), s.TextColor(ColBrand))
		}
		mui.Text(AppTitle).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextMuted))
	})
}

func (a *App) renderRail(c *mui.Context) {
	mui.Column().Style(StRail, s.Justify(s.SpaceBetween)).Children(func() {
		// Upper brand block + 3 modules
		mui.Column().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
			// Brand Identity Block (Explicitly marks Photoshop Edition!)
			mui.Row().Style(
				s.Width(s.Fill),
				s.Padding(4, 4, 12, 4),
				s.Align(s.Center),
				s.Gap(10),
				s.BorderWidth(0, 0, 1, 0),
				s.BorderColor(ColDivider),
			).Children(func() {
				mui.Box().Style(
					s.Width(32), s.Height(32), s.Radius(6),
					s.Background(s.Hex("#0D1522")),
					s.BorderWidth(1), s.BorderColor(s.RGBA(9, 168, 247, 0.38)),
					s.Align(s.Center), s.Justify(s.Center),
				).Children(func() {
					if svgBrandMark != nil {
						mui.Icon(svgBrandMark).Style(s.Width(18), s.Height(18), s.TextColor(ColBrand))
					}
				})
				mui.Column().Style(s.Gap(2), s.Grow(1), s.Width(0)).Children(func() {
					mui.Text("痕迹 AI").Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(ColText))
					mui.Text("Photoshop 版 · v"+AppVersion).Style(s.FontSize(11), s.TextColor(ColBrand))
				})
			})

			// 3 Core Modules
			mui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
				a.renderNavItem("ps", "Photoshop 插件", svgPS, func() (string, s.Color) {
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
						return fmt.Sprintf("已装 %d/%d", installed, compat), ColSuccess
					}
					if compat > 0 {
						return fmt.Sprintf("已发现 %d 个", compat), ColLink
					}
					return "待定位目录", ColTextSubtle
				})

				a.renderNavItem("comfy", "ComfyUI 接入", svgComfy, func() (string, s.Color) {
					inst := a.ComfyInstance.Get()
					if inst == nil {
						return "可选 · 未接入", ColTextSubtle
					}
					if inst.HenjiccHasGit {
						return "Git 仓已保护", ColWarningText
					}
					if inst.HenjiccInstalled {
						if inst.HenjiccVersion != "" {
							return "节点 v" + inst.HenjiccVersion, ColSuccess
						}
						return "节点已就绪", ColSuccess
					}
					return "待安装节点", ColLink
				})

				a.renderNavItem("models", "工作流与模型", svgModels, func() (string, s.Color) {
					dls := a.Downloads.Get()
					active := 0
					for _, d := range dls {
						if d.Status == downloader.StatusDownloading || d.Status == downloader.StatusQueued {
							active++
						}
					}
					if active > 0 {
						return fmt.Sprintf("下载中 %d 项", active), ColLink
					}
					pub := len(a.PublishedWfs.Get())
					if pub > 0 {
						return fmt.Sprintf("已同步 %d/%d", pub, len(a.ManifestData.Workflows)), ColSuccess
					}
					return fmt.Sprintf("精选 %d 套模板", len(a.ManifestData.Workflows)), ColTextSubtle
				})
			})
		})

		// Bottom utility section: Dev source tag + Download Queue trigger
		mui.Column().Style(s.Width(s.Fill), s.Gap(8), s.Padding(12, 0, 0, 0), s.BorderWidth(1, 0, 0, 0), s.BorderColor(ColDivider)).Children(func() {
			if a.DevCfg.Enabled {
				mui.Row().Style(
					s.Width(s.Fill), s.Padding(6, 10), s.Radius(6),
					s.Background(ColWarningBg), s.BorderWidth(1), s.BorderColor(ColWarningBorder),
					s.Align(s.Center), s.Gap(6),
				).Children(func() {
					mui.Text("本地开发源已启用").Style(s.FontSize(11), s.FontWeight(s.Medium), s.TextColor(ColWarningText))
				})
			}

			mui.Row().Style(
				s.Width(s.Fill), s.Height(32), s.Padding(0, 10), s.Radius(6),
				s.Background(ColCard), s.BorderWidth(1), s.BorderColor(ColBorder),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Cursor(s.CursorPointer),
				s.Hover(s.Background(ColCardHover)),
			).OnClick(func() {
				a.QueueOpen.Set(true)
			}).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					mui.Icon(svgDownload).Style(s.Width(13), s.Height(13), s.TextColor(ColLink))
					mui.Text("下载队列").Style(StBody)
				})
				mui.Text(func() string {
					dls := a.Downloads.Get()
					for _, d := range dls {
						if d.Status == downloader.StatusDownloading && d.TotalBytes > 0 {
							return fmt.Sprintf("%d%%", int(d.BytesDone*100/d.TotalBytes))
						}
					}
					return fmt.Sprintf("%d", len(dls))
				}).Style(s.FontSize(11), s.TextColor(ColTextMuted))
			})
		})
	})
}

func (a *App) renderNavItem(id, title string, ic *mui.SVG, statusFn func() (string, s.Color)) {
	mui.Column().
		Style(s.Dynamic(func() s.Attr {
			if a.ActiveTab.Get() == id {
				return StNavItemActive
			}
			return StNavItem
		})).
		OnClick(func() { a.ActiveTab.Set(id) }).
		Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Icon(ic).Style(s.Width(14), s.Height(14), s.TextColor(func() s.Color {
					if a.ActiveTab.Get() == id {
						return ColBrand
					}
					return ColTextMuted
				}))
				mui.Text(title).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText))
			})
			mui.Text(func() string {
				txt, _ := statusFn()
				return txt
			}).Style(s.Padding(0, 0, 0, 22), s.FontSize(11), s.TextColor(func() s.Color {
				_, col := statusFn()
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
				inst := comfydetect.Inspect(root, a.ComfyEndpoint.Peek())
				a.SetComfyInstance(&inst)
				c.Toast("已接入 ComfyUI：" + filepath.Base(root))
				return
			}
			if st, err := os.Stat(f); err == nil && st.IsDir() {
				if inst := a.ComfyInstance.Peek(); inst != nil {
					if _, err := comfyext.MountModelDir(inst.ExtraPathsFile, f); err == nil {
						a.SetComfyInstance(inst)
						c.Toast("已零拷贝挂载模型目录：" + filepath.Base(f))
						return
					}
				}
			}
		}
		c.Toast("未识别为 ComfyUI 目录或有效模型文件夹")
	default:
		added := 0
		for _, f := range files {
			inst, err := psdetect.AddFromPath(f)
			if err != nil {
				continue
			}
			a.upsertPSInstance(inst)
			added++
		}
		if added > 0 {
			c.Toast(fmt.Sprintf("已识别并添加 %d 个 Photoshop 实例", added))
		} else {
			c.Toast("未在拖入路径中检测到有效 Photoshop.exe（支持便携版与快捷方式）")
		}
	}
}

func (a *App) upsertPSInstance(inst psdetect.PSInstance) {
	list := append([]psdetect.PSInstance(nil), a.PsInstances.Peek()...)
	for i := range list {
		if strings.EqualFold(list[i].ID, inst.ID) {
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
		return "未知大小"
	}
	gb := float64(b) / (1024 * 1024 * 1024)
	if gb >= 1.0 {
		return fmt.Sprintf("%.1f GB", gb)
	}
	mb := float64(b) / (1024 * 1024)
	return fmt.Sprintf("%.0f MB", mb)
}
