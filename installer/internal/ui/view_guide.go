package ui

import (
	"runtime"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

func (a *App) dismissOnboarding(targetTab string) {
	a.OnboardingOpen.Set(false)
	if !a.NoPrefs && !a.Prefs.OnboardingDismissed {
		a.Prefs.OnboardingDismissed = true
		_ = userprefs.Save(a.Prefs)
	}
	if targetTab != "" {
		a.ActiveTab.Set(targetTab)
	}
}

func (a *App) renderOnboardingDialog(c *mui.Context) {
	// Persist dismissal even if the user closes the modal via Escape or backdrop click.
	mui.Watch(a.OnboardingOpen.Get, func(open, prev bool) {
		if prev && !open && !a.NoPrefs && !a.Prefs.OnboardingDismissed {
			a.Prefs.OnboardingDismissed = true
			_ = userprefs.Save(a.Prefs)
		}
	})
	mui.Dialog(a.OnboardingOpen, func(panel mui.Element) {
		panel.Style(
			s.Width(484), s.Padding(22), s.Gap(18),
			s.Background(ColCard), s.BorderWidth(1), s.BorderColor(ColBorderStrong), s.Radius(8),
		)

		// Header: Brand icon + title + portable tag + quiet close (no verbose paragraph).
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(9)).Children(func() {
				if svgBrandTile != nil {
					mui.Icon(svgBrandTile).Style(s.Width(26), s.Height(26))
				}
				mui.Text("痕迹 AI · Photoshop 版").Style(StTitle)
				mui.Text("单文件免安装").Style(StTagMuted)
			})
			mui.Button("×").Style(StBtnGhost, s.FontSize(14), s.Padding(0, 7)).OnClick(func() {
				a.dismissOnboarding("")
			})
		})

		isMac := runtime.GOOS == "darwin"
		tile3Title := "单文件管理"
		tile3Sub := "更新 · 卸载"
		if isMac {
			tile3Title = "macOS · .ccx"
			tile3Sub = "官网下载安装"
		}

		// Three-step horizontal icon flow (Scheme A).
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
			renderOnboardFlowTile(svgPSTile, "安装插件", "自动识别 PS", func() {
				a.dismissOnboarding("ps")
			})
			mui.Text("›").Style(s.FontSize(16), s.TextColor(ColTextSubtle))
			renderOnboardFlowTile(svgOnboardDualEngine, "云端或本地", "API · ComfyUI", func() {
				a.dismissOnboarding("comfy")
			})
			mui.Text("›").Style(s.FontSize(16), s.TextColor(ColTextSubtle))
			renderOnboardFlowTile(svgOnboardPortable, tile3Title, tile3Sub, func() {
				if isMac {
					c.OpenURL(updater.SiteBaseURL + "/#download")
					return
				}
				a.dismissOnboarding("ps")
				c.Toast("随时双击本工具即可更新或卸载插件")
			})
		})

		// Quiet bottom bar separated by a hairline divider.
		mui.Row().Style(
			s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8),
			s.Padding(12, 0, 0, 0), s.BorderWidth(1, 0, 0, 0), s.BorderColor(ColDivider),
		).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
				macLabel := "macOS 版"
				if isMac {
					macLabel = "下载 .ccx"
				}
				mui.Button(macLabel).Style(StBtnGhost).OnClick(func() {
					c.OpenURL(updater.SiteBaseURL + "/#download")
				})
				mui.Text("·").Style(s.FontSize(11), s.TextColor(ColBorderStrong))
				mui.Button("ComfyUI 指南").Style(StBtnGhost).OnClick(func() {
					a.dismissOnboarding("")
					a.ComfyGuideOpen.Set(true)
				})
			})
			mui.PrimaryButton("开始安装").Style(StBtnPrimary).OnClick(func() {
				a.dismissOnboarding("ps")
			})
		})
	})
}

func renderOnboardFlowTile(ic *mui.SVG, title, caption string, onClick func()) {
	mui.Column().Style(
		s.Grow(1), s.Width(0), s.Padding(15, 10), s.Gap(10),
		s.Align(s.Center), s.Radius(8),
		s.Background(ColInput), s.BorderWidth(1), s.BorderColor(ColBorder),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(ColCardSelected), s.BorderColor(ColCardSelBorder)),
	).OnClick(onClick).Children(func() {
		if ic != nil {
			mui.Icon(ic).Style(s.Width(40), s.Height(40))
		}
		mui.Column().Style(s.Align(s.Center), s.Gap(3)).Children(func() {
			mui.Text(title).Style(StSection)
			mui.Text(caption).Style(s.FontSize(11), s.TextColor(ColTextMuted))
		})
	})
}

func (a *App) renderComfyGuideDialog(c *mui.Context) {
	mui.Dialog(a.ComfyGuideOpen, func(panel mui.Element) {
		panel.Style(
			s.Width(540), s.Padding(20), s.Gap(12),
			s.Background(ColCard), s.BorderWidth(1), s.BorderColor(ColBorderStrong), s.Radius(8),
		)

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Text("自定义 ComfyUI 工作流接入指南").Style(StTitle)
				mui.Text("4 个关键要点").Style(StTagMuted)
			})
			mui.Button("关闭").Style(StBtnSecondary).OnClick(func() {
				a.ComfyGuideOpen.Set(false)
			})
		})

		mui.Text("把任意 ComfyUI 工作流接入 Photoshop「痕迹 AI」面板，只需关注下面 4 个衔接点：").Style(StMuted)

		mui.ScrollView().Style(s.Width(s.Fill), s.MaxHeight(360)).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
				renderGuideStepCard(
					"①",
					"输入节点：提示词、主图、选区蒙版与多参考图",
					"推荐放置「HenjiccSuperLoader（痕迹超级输入）」：一个节点即可接收 PS 面板的提示词、画布主图、局部选区蒙版与多张参考图。\n不放该节点也能联动：插件会自动识别图中的标准 CLIPTextEncode（正向提示词）与 LoadImage（主图）。",
				)
				renderGuideStepCard(
					"②",
					"画布尺寸与比例：PS 选区 / K 档分辨率如何生效",
					"推荐放置「HenjiccResolutionBoard（痕迹画布分辨率面板）」，将其 width / height 连到 Empty*LatentImage 或条件节点。PS 面板选中的比例（跟随选区 / 16:9 等）与分辨率档位（自动 / 1K / 2K / 4K）会自动写入，并按显存+内存自动防爆。\n未放分辨率面板时，插件也会自动查找并改写 EmptyLatentImage / EmptySD3LatentImage / EmptyFlux2LatentImage 的宽高及 KSampler 随机种子。",
				)
				renderGuideStepCard(
					"③",
					"输出节点：把结果回传为 PS 图层",
					"在工作流末端接入「HenjiccOutput（PS 输出）」即可回传 Photoshop。可在节点内切换模式：generated_layer（新图层）、edit_result（局部修图融合）、rgba_cutout（透明抠图）、layer_stack（拆层图层组）或 svg_vector（矢量智能对象）。",
				)
				renderGuideStepCard(
					"④",
					"保存即同步：改完立刻在 PS 中生效",
					"首次接入自定义工作流时，先点击 ComfyUI 左侧「痕迹 PS」侧边栏一键同步（或按 Ctrl+Alt+S）建立绑定；此后每次按 Ctrl+S 保存都会自动同步，切回 Photoshop 即刻生效，无需重启 PS。官方精选模板均已预绑，点「在 ComfyUI 中打开」即可参考。",
				)
			})
		})

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("小技巧：官方 11 套内置模板就是最好的范例，可随时打开查看连线").Style(StMeta)
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Button("在线文档").Style(StBtnSecondary).OnClick(func() {
					c.OpenURL(updater.SiteBaseURL + "/#comfyui")
				})
				mui.PrimaryButton("我知道了").Style(StBtnPrimary).OnClick(func() {
					a.ComfyGuideOpen.Set(false)
				})
			})
		})
	})
}

func renderGuideStepCard(badge, title, body string) {
	mui.Column().Style(StSubCard, s.Gap(4)).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(7)).Children(func() {
			mui.Text(badge).Style(
				s.Padding(1, 6), s.Radius(4), s.FontSize(11), s.FontWeight(s.Semibold),
				s.Background(ColCardSelected), s.TextColor(ColBrand),
			)
			mui.Text(title).Style(StSection)
		})
		mui.Text(body).Style(s.FontSize(11), s.TextColor(ColTextMuted))
	})
}
