package ui

import (
	"fmt"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
)

const (
	SetupWindowTitle     = "安装痕迹 AI · Photoshop 版"
	UninstallWindowTitle = "卸载痕迹 AI · Photoshop 版"
)

type SetupKind int

const (
	SetupFresh SetupKind = iota
	SetupUpgrade
	SetupRepair
)

type SetupAppOptions struct {
	AppVersion       string
	ExistingRecord   *appinstall.InstallRecord
	DefaultDir       string
	HasDesktopLnk    *bool
	HasStartMenuLnk  *bool
	RequestCloseApp  func(timeout time.Duration) bool
	ReleaseSetupLock func()
	// Optional test/integration hooks; nil falls back to real appinstall & os.Exit.
	OnInstall func(opts appinstall.InstallOptions) (*appinstall.InstallResult, error)
	OnLaunch  func(exePath string, args []string) error
	OnExit    func()
}

type SetupApp struct {
	Win              *mygo.Window
	AppVersion       string
	Kind             SetupKind
	OldVersion       string
	RequestCloseApp  func(timeout time.Duration) bool
	ReleaseSetupLock func()
	OnInstall        func(opts appinstall.InstallOptions) (*appinstall.InstallResult, error)
	OnLaunch         func(exePath string, args []string) error
	OnExit           func()

	InstallDir      *mui.Signal[string]
	CreateDesktop   *mui.Signal[bool]
	CreateStartMenu *mui.Signal[bool]
	Busy            *mui.Signal[bool]
	StatusMsg       *mui.Signal[string]
	ErrorMsg        *mui.Signal[string]
}

func resolveSetupKind(rec *appinstall.InstallRecord, appVersion string) (SetupKind, string) {
	if rec == nil || strings.TrimSpace(rec.InstallLocation) == "" {
		return SetupFresh, ""
	}
	oldVer := strings.TrimSpace(rec.DisplayVersion)
	curVer := strings.TrimSpace(appVersion)
	if oldVer == "" {
		return SetupRepair, ""
	}
	if cmp, err := updater.CompareSemver(curVer, oldVer); err == nil {
		if cmp == 0 {
			return SetupRepair, oldVer
		}
		return SetupUpgrade, oldVer
	}
	if strings.EqualFold(curVer, oldVer) {
		return SetupRepair, oldVer
	}
	return SetupUpgrade, oldVer
}

func NewSetupApp(opts SetupAppOptions) *SetupApp {
	appVer := strings.TrimSpace(opts.AppVersion)
	if appVer == "" {
		appVer = AppVersion
	}
	kind, oldVer := resolveSetupKind(opts.ExistingRecord, appVer)

	initDir := strings.TrimSpace(opts.DefaultDir)
	if kind != SetupFresh && opts.ExistingRecord != nil && strings.TrimSpace(opts.ExistingRecord.InstallLocation) != "" {
		initDir = strings.TrimSpace(opts.ExistingRecord.InstallLocation)
	}
	if initDir == "" {
		initDir = appinstall.DefaultInstallDir()
	}

	desktopChecked := runtime.GOOS != "darwin"
	startChecked := runtime.GOOS != "darwin"
	if kind != SetupFresh {
		if opts.HasDesktopLnk != nil {
			desktopChecked = *opts.HasDesktopLnk
		} else {
			desktopChecked, _ = appinstall.ShortcutStatus()
		}
		if opts.HasStartMenuLnk != nil {
			startChecked = *opts.HasStartMenuLnk
		} else {
			_, startChecked = appinstall.ShortcutStatus()
		}
	} else {
		if opts.HasDesktopLnk != nil {
			desktopChecked = *opts.HasDesktopLnk
		}
		if opts.HasStartMenuLnk != nil {
			startChecked = *opts.HasStartMenuLnk
		}
	}

	return &SetupApp{
		AppVersion:       appVer,
		Kind:             kind,
		OldVersion:       oldVer,
		RequestCloseApp:  opts.RequestCloseApp,
		ReleaseSetupLock: opts.ReleaseSetupLock,
		OnInstall:        opts.OnInstall,
		OnLaunch:         opts.OnLaunch,
		OnExit:           opts.OnExit,
		InstallDir:       mui.NewSignal(initDir),
		CreateDesktop:    mui.NewSignal(desktopChecked),
		CreateStartMenu:  mui.NewSignal(startChecked),
		Busy:             mui.NewSignal(false),
		StatusMsg:        mui.NewSignal(""),
		ErrorMsg:         mui.NewSignal(""),
	}
}

func (a *SetupApp) headingText() string {
	switch a.Kind {
	case SetupUpgrade:
		if a.OldVersion != "" {
			return fmt.Sprintf("升级痕迹 AI · Photoshop 版 · v%s → v%s", a.OldVersion, a.AppVersion)
		}
		return "升级痕迹 AI · Photoshop 版"
	case SetupRepair:
		return "修复安装"
	default:
		return "安装痕迹 AI · Photoshop 版"
	}
}

func (a *SetupApp) actionLabel(busy bool) string {
	switch a.Kind {
	case SetupUpgrade:
		if busy {
			return "升级中…"
		}
		return "立即升级"
	case SetupRepair:
		if busy {
			return "修复中…"
		}
		return "立即修复"
	default:
		if busy {
			return "安装中…"
		}
		return "立即安装"
	}
}

func (a *SetupApp) View() {
	c := mui.Current()
	c.SetTheme(BuildDarkTheme())
	applyGlobalMotion(c)

	bar := c.TitleBar()
	mui.Column().Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(ColCanvas)).Children(func() {
		// Compact draggable header aligned with native OS window buttons
		mui.Row().DragWindow().Style(s.Dynamic(func() s.Attr {
			b := bar.Get()
			h := max(b.Height, 44)
			padLeft := max(b.Left+12, 20)
			return s.Of(
				StModuleHeaderBase,
				s.Height(h),
				s.Padding(0, b.Right+16, 0, padLeft),
				s.Justify(s.Start),
				s.Gap(10),
			)
		})).Children(func() {
			if runtime.GOOS != "darwin" && svgBrandTile != nil {
				mui.Image(svgBrandTile).Style(s.Width(24), s.Height(24))
			}
			mui.Text(a.headingText()).Style(StTitle, s.NoWrap(true))
		})

		// Compact centered body
		mui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Height(0), s.Padding(20, 24), s.Gap(14)).Children(func() {
			// Install path row
			mui.Column().Style(StCard, s.Gap(10)).Children(func() {
				mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
					mui.Text("安装位置").Style(StSection)
					if a.Kind == SetupRepair {
						mui.Text("v" + a.AppVersion).Style(StMeta)
					}
				})
				mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
					mui.TextInput(a.InstallDir).
						Style(s.Grow(1), s.Width(0), s.Height(30), mui.Animate(trControl)).
						Disabled(a.Busy)
					mui.Button("浏览…").
						Style(StBtnSecondary, s.Height(30)).
						Disabled(a.Busy).
						OnClick(func() { a.browseInstallDir(c) })
				})
			})

			// Compact shortcut checkboxes
			mui.Row().Style(StCard, s.Align(s.Center), s.Gap(24), s.Padding(12, 14)).Children(func() {
				mui.Checkbox(a.CreateDesktop, "桌面快捷方式").Disabled(a.Busy)
				if runtime.GOOS != "darwin" {
					mui.Checkbox(a.CreateStartMenu, "开始菜单快捷方式").Disabled(a.Busy)
				}
			})

			// Single concise status or error feedback line
			mui.Dynamic(func() {
				if errMsg := a.ErrorMsg.Get(); errMsg != "" {
					mui.Text(errMsg).Style(s.FontSize(11), s.TextColor(ColDangerText))
					return
				}
				if status := a.StatusMsg.Get(); status != "" {
					mui.Text(status).Style(StMeta)
				}
			})
		})

		// Footer bar
		mui.Row().Style(StModuleFooter, s.Padding(0, 24)).Children(func() {
			mui.Text("痕迹 AI · v" + a.AppVersion).Style(StMeta)
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Button("取消").
					Style(StBtnPillSecondary).
					Disabled(a.Busy).
					OnClick(func() { a.closeWindow() })
				mui.PrimaryButton(func() string {
					return a.actionLabel(a.Busy.Get())
				}).
					Style(StBtnPrimary).
					Disabled(a.Busy).
					OnClick(func() { a.runInstall(c) })
			})
		})
	})
}

func (a *SetupApp) browseInstallDir(c *mui.Context) {
	defaultPath := strings.TrimSpace(a.InstallDir.Peek())
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent:      a.Win,
			Title:       "选择安装目录",
			DefaultPath: defaultPath,
			Directory:   true,
		})
		if err != nil || len(paths) == 0 {
			return
		}
		resolved, adjusted, normErr := appinstall.NormalizeInstallDir(paths[0])
		c.Post(func() {
			if normErr != nil {
				a.ErrorMsg.Set(normErr.Error())
				a.StatusMsg.Set("")
				return
			}
			a.InstallDir.Set(resolved)
			a.ErrorMsg.Set("")
			if adjusted {
				a.StatusMsg.Set("将安装到 " + appinstall.InstallDirName + " 子目录")
			} else {
				a.StatusMsg.Set("")
			}
		})
	}()
}

func (a *SetupApp) runInstall(c *mui.Context) {
	if a.Busy.Peek() {
		return
	}
	rawDir := a.InstallDir.Peek()
	resolved, adjusted, err := appinstall.NormalizeInstallDir(rawDir)
	if err != nil {
		a.ErrorMsg.Set(err.Error())
		a.StatusMsg.Set("")
		return
	}
	if adjusted {
		a.InstallDir.Set(resolved)
	}

	opts := appinstall.InstallOptions{
		TargetDir:        resolved,
		AppVersion:       a.AppVersion,
		CreateDesktopLnk: a.CreateDesktop.Peek(),
		CreateStartLnk:   a.CreateStartMenu.Peek(),
		RequestCloseApp:  a.RequestCloseApp,
	}

	a.Busy.Set(true)
	a.ErrorMsg.Set("")
	a.StatusMsg.Set("正在安装…")

	installFn := a.OnInstall
	if installFn == nil {
		installFn = appinstall.InstallOrUpgrade
	}
	launchFn := a.OnLaunch
	if launchFn == nil {
		launchFn = appinstall.LaunchInstalledApp
	}

	go func() {
		res, ierr := installFn(opts)
		if ierr != nil {
			c.Post(func() {
				a.Busy.Set(false)
				a.StatusMsg.Set("")
				a.ErrorMsg.Set(ierr.Error())
			})
			return
		}

		launchArgs := []string{"--after-install"}
		if res.WasUpgrade && res.PreviousVersion != "" && !strings.EqualFold(res.PreviousVersion, a.AppVersion) {
			launchArgs = []string{"--after-update", "--updated-from", res.PreviousVersion}
		}

		if a.ReleaseSetupLock != nil {
			a.ReleaseSetupLock()
		}
		if lerr := launchFn(res.ExePath, launchArgs); lerr != nil {
			c.Post(func() {
				a.Busy.Set(false)
				a.StatusMsg.Set("")
				a.ErrorMsg.Set("安装完成，但无法启动：" + lerr.Error())
			})
			return
		}

		c.Post(func() {
			a.Busy.Set(false)
			a.StatusMsg.Set("已完成，正在启动…")
			a.closeWindow()
		})
	}()
}

func (a *SetupApp) closeWindow() {
	if a.OnExit != nil {
		a.OnExit()
		return
	}
	if a.Win != nil {
		a.Win.Close()
	}
	os.Exit(0)
}

type UninstallAppOptions struct {
	AppVersion            string
	RequestCloseApp       func(timeout time.Duration) bool
	RequestCloseCompanion func(timeout time.Duration) bool
	HasInstalledBridge    func() bool
	ReleaseSetupLock      func()
	// Optional test hooks; nil uses real appinstall.UninstallApp & os.Exit.
	OnUninstall func(opts appinstall.UninstallOptions) error
	OnExit      func()
}

type UninstallApp struct {
	Win                   *mygo.Window
	AppVersion            string
	RequestCloseApp       func(timeout time.Duration) bool
	RequestCloseCompanion func(timeout time.Duration) bool
	HasInstalledBridge    func() bool
	ReleaseSetupLock      func()
	OnUninstall           func(opts appinstall.UninstallOptions) error
	OnExit                func()

	RemovePrefs *mui.Signal[bool]
	Busy        *mui.Signal[bool]
	StatusMsg   *mui.Signal[string]
	ErrorMsg    *mui.Signal[string]
}

func NewUninstallApp(opts UninstallAppOptions) *UninstallApp {
	appVer := strings.TrimSpace(opts.AppVersion)
	if appVer == "" {
		appVer = AppVersion
	}
	return &UninstallApp{
		AppVersion:            appVer,
		RequestCloseApp:       opts.RequestCloseApp,
		RequestCloseCompanion: opts.RequestCloseCompanion,
		HasInstalledBridge:    opts.HasInstalledBridge,
		ReleaseSetupLock:      opts.ReleaseSetupLock,
		OnUninstall:           opts.OnUninstall,
		OnExit:                opts.OnExit,
		RemovePrefs:           mui.NewSignal(false),
		Busy:                  mui.NewSignal(false),
		StatusMsg:             mui.NewSignal(""),
		ErrorMsg:              mui.NewSignal(""),
	}
}

func (u *UninstallApp) View() {
	c := mui.Current()
	c.SetTheme(BuildDarkTheme())
	applyGlobalMotion(c)

	bar := c.TitleBar()
	mui.Column().Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(ColCanvas)).Children(func() {
		// Compact draggable header
		mui.Row().DragWindow().Style(s.Dynamic(func() s.Attr {
			b := bar.Get()
			h := max(b.Height, 44)
			padLeft := max(b.Left+12, 20)
			return s.Of(
				StModuleHeaderBase,
				s.Height(h),
				s.Padding(0, b.Right+16, 0, padLeft),
				s.Justify(s.Start),
				s.Gap(10),
			)
		})).Children(func() {
			if runtime.GOOS != "darwin" && svgBrandTile != nil {
				mui.Image(svgBrandTile).Style(s.Width(22), s.Height(22))
			}
			mui.Text(UninstallWindowTitle).Style(StTitle, s.NoWrap(true))
		})

		// Body
		mui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Height(0), s.Padding(18, 22), s.Gap(12)).Children(func() {
			mui.Column().Style(StCard, s.Gap(12)).Children(func() {
				mui.Text("Photoshop 插件、ComfyUI 节点和模型会保留").Style(StBody)
				renderDivider()
				mui.Checkbox(u.RemovePrefs, "同时删除安装器设置").Disabled(u.Busy)
			})

			mui.Dynamic(func() {
				if errMsg := u.ErrorMsg.Get(); errMsg != "" {
					mui.Text(errMsg).Style(s.FontSize(11), s.TextColor(ColDangerText))
					return
				}
				if status := u.StatusMsg.Get(); status != "" {
					mui.Text(status).Style(StMeta)
				}
			})
		})

		// Footer
		mui.Row().Style(StModuleFooter, s.Padding(0, 22)).Children(func() {
			mui.Text("v" + u.AppVersion).Style(StMeta)
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Button("取消").
					Style(StBtnPillSecondary).
					Disabled(u.Busy).
					OnClick(func() { u.closeWindow() })
				mui.Button(func() string {
					if u.Busy.Get() {
						return "卸载中…"
					}
					return "卸载"
				}).
					Style(StBtnDangerSolid).
					Disabled(u.Busy).
					OnClick(func() { u.runUninstall(c) })
			})
		})
	})
}

func (u *UninstallApp) runUninstall(c *mui.Context) {
	if u.Busy.Peek() {
		return
	}
	opts := appinstall.UninstallOptions{
		RemovePrefs:           u.RemovePrefs.Peek(),
		RequestCloseApp:       u.RequestCloseApp,
		RequestCloseCompanion: u.RequestCloseCompanion,
		HasInstalledBridge:    u.HasInstalledBridge,
	}

	u.Busy.Set(true)
	u.ErrorMsg.Set("")
	u.StatusMsg.Set("正在卸载…")

	uninstallFn := u.OnUninstall
	if uninstallFn == nil {
		uninstallFn = appinstall.UninstallApp
	}

	go func() {
		if err := uninstallFn(opts); err != nil {
			c.Post(func() {
				u.Busy.Set(false)
				u.StatusMsg.Set("")
				u.ErrorMsg.Set(err.Error())
			})
			return
		}
		if u.ReleaseSetupLock != nil {
			u.ReleaseSetupLock()
		}
		c.Post(func() {
			u.Busy.Set(false)
			u.StatusMsg.Set("卸载完成")
			u.closeWindow()
		})
	}()
}

func (u *UninstallApp) closeWindow() {
	if u.OnExit != nil {
		u.OnExit()
		return
	}
	if u.Win != nil {
		u.Win.Close()
	}
	os.Exit(0)
}
