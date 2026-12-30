package ui

import (
	"fmt"
	"strings"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

const (
	QQGroupURL   = "https://qm.qq.com/q/KZgLVmDI4g"
	ChangelogURL = AboutGitHubURL + "/blob/main/CHANGELOG.md"
)

type whatsNewItem struct {
	Title string
	Body  string
}

var whatsNewHighlights = []whatsNewItem{
	{
		Title: "全新三页签扁平化管理器",
		Body:  "更名为「痕迹AI - PS版」，顶部三页签居中导航（Photoshop · ComfyUI · 服务与扩展），移除冗余嵌套与边框。",
	},
	{
		Title: "支持 .hjps 扩展体系管理",
		Body:  "支持拖入或导入 .hjps 扩展包，统一预览权限、启停管理与卸载，并内置扩展开发 AI 提示词入口。",
	},
	{
		Title: "云端服务与 PS 悬浮窗共享配置",
		Body:  "可在管理器直接配置 7 家云端服务商 API Key（内置显隐切换）与图像/润色模型开关，与悬浮窗共享凭据库。",
	},
	{
		Title: "Photoshop 与 ComfyUI 体验优化",
		Body:  "PS 实例支持整行单击勾选与快捷跳转，ComfyUI 合并连接环境与官方工作流为统一分栏视图。",
	},
}

// ShouldShowWhatsNewOnStartup reports whether the release highlights dialog should appear once on launch.
func (a *App) ShouldShowWhatsNewOnStartup() bool {
	if a.AfterUpdate {
		return true
	}
	if a.skipAutoScan || a.NoPrefs {
		return false
	}
	if a.ActiveTab.Peek() == "home" {
		return false
	}
	return strings.TrimSpace(a.Prefs.LastSeenWhatsNewVersion) != strings.TrimSpace(AppVersion)
}

// OpenWhatsNew opens the release highlights dialog explicitly (e.g. from About or --whats-new).
func (a *App) OpenWhatsNew() {
	a.WhatsNewOpen.Set(true)
}

// DismissWhatsNew closes the release highlights dialog and records the current version as seen.
func (a *App) DismissWhatsNew() {
	a.WhatsNewOpen.Set(false)
	if !a.NoPrefs && strings.TrimSpace(a.Prefs.LastSeenWhatsNewVersion) != strings.TrimSpace(AppVersion) {
		a.Prefs.LastSeenWhatsNewVersion = strings.TrimSpace(AppVersion)
		_ = userprefs.Save(a.Prefs)
	}
}

func (a *App) renderWhatsNewDialog(c *mui.Context) {
	AnimatedDialog(a.WhatsNewOpen, func(panel mui.Element) {
		panel.Style(
			s.Width(620),
			s.Padding(22, 24),
			s.Gap(18),
			s.Radius(16),
			s.Background(s.Hex("#141519")),
			s.BorderWidth(1),
			s.BorderColor(s.RGBA(255, 255, 255, 0.09)),
		)

		// Header: Brand icon + Upgrade title + Version badge + Close icon
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(10), s.Grow(1), s.Width(0)).Children(func() {
				if svgBrandTile != nil {
					mui.Image(svgBrandTile).Style(s.Width(26), s.Height(26), s.NoShrink(true))
				}
				mui.Text("已升级至 " + AppTitle).Style(
					s.FontSize(16), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true),
				)
				verBadge := "v" + AppVersion
				if from := strings.TrimSpace(a.UpdatedFrom); from != "" && from != AppVersion {
					verBadge = fmt.Sprintf("v%s → v%s", from, AppVersion)
				}
				mui.Text(verBadge).Style(
					s.Padding(2, 8), s.Radius(6), s.FontSize(11), s.FontWeight(s.Medium), s.NoWrap(true),
					s.Background(s.RGBA(20, 115, 230, 0.16)), s.TextColor(ColLink),
				)
			})
			renderIconButton(svgClose, "关闭", StBtnIcon, func() { a.DismissWhatsNew() })
		})

		// Body: Left highlights + Right QQ Group QR card (zero internal vertical/horizontal divider clutter)
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Start), s.Gap(24)).Children(func() {
			// Left column: intro + 4 concise release highlights
			mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(14)).Children(func() {
				mui.Text("已有插件、服务商密钥、ComfyUI 路径与模型配置均已自动保留，本次更新带来全新管理界面与扩展能力：").Style(
					s.FontSize(12), s.TextColor(ColTextMuted),
				)

				mui.Column().Style(s.Width(s.Fill), s.Gap(11)).Children(func() {
					for _, item := range whatsNewHighlights {
						mui.Row().Style(s.Width(s.Fill), s.Align(s.Start), s.Gap(10)).Children(func() {
							mui.Box().Style(
								s.Width(6), s.Height(6), s.Radius(3),
								s.Margin(5, 0, 0, 0),
								s.Background(ColAccentHover),
								s.NoShrink(true),
							)
							mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(2)).Children(func() {
								mui.Text(item.Title).Style(
									s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(ColText),
								)
								mui.Text(item.Body).Style(
									s.FontSize(11), s.TextColor(ColTextMuted),
								)
							})
						})
					}
				})
			})

			// Right column: Official Henji AI QQ Group QR panel
			openQQ := func() { a.openExternalURL(c, QQGroupURL) }
			mui.Column().Style(
				s.Width(184),
				s.NoShrink(true),
				s.Padding(16, 14),
				s.Radius(12),
				s.Background(ColGroup),
				s.Align(s.Center),
				s.Gap(9),
			).Children(func() {
				mui.ButtonBase().Label("痕迹 AI 交流群二维码").
					Tooltip("扫码或点击打开 QQ 加群链接").
					Style(
						s.Padding(8),
						s.Radius(10),
						s.Background(s.Hex("#FFFFFF")),
						s.Hover(s.Background(s.Hex("#F5F7FA"))),
						s.Pressed(s.Background(s.Hex("#EBF0F7"))),
						s.Cursor(s.CursorPointer),
						mui.Animate(trControl),
					).
					OnClick(openQQ).
					Children(func() {
						if svgQQGroupQR != nil {
							mui.Image(svgQQGroupQR).Style(s.Width(116), s.Height(116))
						}
					})

				mui.Column().Style(s.Align(s.Center), s.Gap(3)).Children(func() {
					mui.Text("加入 QQ 交流群").Style(s.FontSize(13), s.FontWeight(s.Medium), s.TextColor(ColText))
					mui.Text("问题反馈、扩展交流与尝鲜").Style(s.FontSize(11), s.TextColor(ColTextSubtle))
				})

				mui.Button("点击直接加群").
					Style(StBtnCardAccentSoft, s.Width(s.Fill), s.Height(28)).
					OnClick(openQQ)
			})
		})

		// Footer: Left changelog link + Right primary CTA
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Padding(4, 0, 0, 0)).Children(func() {
			mui.Button("查看完整更新日志").
				Style(StBtnGhost, s.Padding(0, 8), s.FontSize(12)).
				OnClick(func() { a.openExternalURL(c, ChangelogURL) })

			mui.PrimaryButton("开始使用").
				Style(StBtnPrimary, s.Height(34), s.Padding(0, 22)).
				OnClick(func() { a.DismissWhatsNew() })
		})
	})
}
