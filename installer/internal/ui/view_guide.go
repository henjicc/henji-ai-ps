package ui

import (
	"runtime"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

// comfyAuthoringMarkdown is copied verbatim to clipboard so users can paste it alongside
// any ComfyUI workflow JSON into their preferred AI assistant to adapt it for Henji AI PS.
const comfyAuthoringMarkdown = `# 痕迹 AI（Photoshop 插件）ComfyUI 工作流接入与改造规范

> 使用方法：将本 Markdown 与你的 ComfyUI 工作流 JSON 一并发送给 AI，让其按以下节点契约完成 PS 联动改造。

## 1. 整体数据流

` + "```" + `
[HenjiccSuperLoader] ──(prompt / primary_image / primary_mask / media)──▶ [你的模型与采样主干] ──▶ [HenjiccOutput] (必接)
        │                                                                        ▲
   (preset)                                                               (width / height)
        ▼                                                                        │
[HenjiccResolutionBoard] ────────────────────────────────────────────────────────┘
` + "```" + `

## 2. 核心节点契约（来自 ComfyUI-Henjicc V3 节点包）

### ① 统一输入：` + "`HenjiccSuperLoader`" + `（推荐，可选）
- **分类**：` + "`Henjicc/Media`" + ` · 显示名：` + "`Super Input`" + `
- **作用**：单节点接收 PS 面板的提示词、画布主图、局部选区蒙版、多张参考图与预设尺寸。
- **输入**：` + "`media`" + `（JSON 字符串，PS 运行时自动注入，无需连线）
- **输出端口（按顺序）**：
  0. ` + "`media`" + ` (` + "`HENJICC_MEDIA`" + `)：接 ` + "`HenjiccQwenReferenceList`" + `（多参考图缩放/编码）或 ` + "`HenjiccMiniMaxMedia`" + `
  1. ` + "`prompt`" + ` (` + "`STRING`" + `)：接文本编码器（如 ` + "`CLIPTextEncode.text`" + `）
  2. ` + "`has_images`" + ` (` + "`BOOLEAN`" + `)：是否传入了参考图（用于文生图 / 图生图双模式分支）
  3. ` + "`first_last`" + ` (` + "`BOOLEAN`" + `)：首尾帧模式标记
  4. ` + "`preset`" + ` (` + "`HENJICC_PRESET`" + `)：接 ` + "`HenjiccResolutionBoard.preset`" + `
  5. ` + "`primary_image`" + ` (` + "`IMAGE`" + `)：PS 当前画布/选区主图
  6. ` + "`primary_mask`" + ` (` + "`MASK`" + `)：PS 局部选区蒙版
  7. ` + "`has_mask`" + ` (` + "`BOOLEAN`" + `)：是否存在有效局部选区蒙版
- **免改造兼容**：若省略该节点，PS 桥接会自动扫描并绑定图中的标准 ` + "`CLIPTextEncode.text`" + `（正向提示词）与 ` + "`LoadImage.image`" + `（主图），或辅助图层节点 ` + "`HenjiccLayerInput`" + `（` + "`role_name` / `image` / `required`" + `）。

### ② 画布分辨率：` + "`HenjiccResolutionBoard`" + `（推荐，可选）
- **分类**：` + "`Henjicc/Image`" + ` · 显示名：` + "`Resolution Board`" + `
- **作用**：自动接收 PS 面板选中的比例（跟随选区 / 16:9 / 1:1 等）与分辨率档位（自动 / 1K / 2K / 4K），并结合显存+内存动态防爆。
- **关键输入**：` + "`mode`" + `（` + "`preset` / `custom` / `reference`" + `）、` + "`profile`" + `（` + "`qwen21` / `general`" + `）、` + "`width`" + `、` + "`height`" + `、` + "`megapixels`" + `、` + "`fit`" + `、可选 ` + "`preset`" + `（连自 ` + "`HenjiccSuperLoader.preset`" + `）、可选 ` + "`image`" + `、` + "`alignment`" + `（` + "`auto` / `2` / `8` / `16` / `32`" + `）、` + "`vram_auto`" + `、` + "`min_megapixels`" + `。
- **输出**：` + "`width`" + ` (` + "`INT`" + `)、` + "`height`" + ` (` + "`INT`" + `) → 连到 ` + "`EmptySD3LatentImage`" + ` / ` + "`EmptyLatentImage`" + ` / ` + "`EmptyFlux2LatentImage`" + `。
- **免改造兼容**：若省略该节点，PS 桥接会自动改写标准 ` + "`Empty*LatentImage`" + ` 的 ` + "`width` / `height`" + ` 及采样器 ` + "`seed`" + `。

### ③ 回传 Photoshop：` + "`HenjiccOutput`" + `（必接）
- **分类**：` + "`Henjicc/PS`" + ` · 显示名：` + "`PS Output`" + `（输出节点，可替代 ` + "`SaveImage`" + `）
- **输入**：` + "`images`" + `（` + "`IMAGE`" + `，可选）、` + "`mask`" + `（` + "`MASK`" + `，可选）、` + "`svg`" + ` / ` + "`svg_text`" + `（矢量输出可选）、` + "`layer_name`" + `（图层名）、` + "`output_mode`" + `（动态组合）：
  - ` + "`generated_layer`" + `：文生图 / 整图生成，作为新图层或新画板置入 PS
  - ` + "`edit_result`" + `：局部编辑 / 绿膜消除（含 ` + "`post_process`" + ` / ` + "`blend_mode`" + ` / ` + "`opacity`" + `）
  - ` + "`rgba_cutout`" + `：透明抠图（支持 ` + "`images`" + ` + ` + "`mask`" + ` 合成 RGBA）
  - ` + "`layer_stack`" + `：多图层透明拆分（将批次图像按 ` + "`layer_order`" + ` / ` + "`layer_names`" + ` 置入 PS 图层组）
  - ` + "`ps_mask`" + ` / ` + "`ps_selection`" + `：回传为 PS 蒙版或选区
  - ` + "`svg_vector`" + `：回传为矢量智能对象

## 3. 改造核对清单（供 AI 输出前自检）
1. 末端已接入 ` + "`HenjiccOutput`" + ` 并设置了匹配的 ` + "`output_mode`" + `（至少 1 个）。
2. 提示词连自 ` + "`HenjiccSuperLoader.prompt`" + ` 或保留标准 ` + "`CLIPTextEncode`" + `。
3. 需要传图/局部编辑时，` + "`primary_image`" + ` / ` + "`primary_mask`" + ` 或 ` + "`HenjiccQwenReferenceList`" + ` 已接通主干。
4. 画布尺寸连自 ` + "`HenjiccResolutionBoard`" + ` 或标准 ` + "`Empty*LatentImage`" + `，未硬编码写死分辨率。
5. 未引入非必要的第三方冷门节点，尽量复用 ComfyUI 原生节点与官方量化权重。

## 4. 同步到 Photoshop
1. 在 ComfyUI 中导入改造后的工作流，打开左侧「痕迹 PS」侧边栏点击一键同步（或按 ` + "`Ctrl+Alt+S`" + `）建立绑定。
2. 此后每次在 ComfyUI 按 ` + "`Ctrl+S`" + ` 保存都会自动同步，切回 Photoshop 即可直接使用。
`

func (a *App) replayOnboarding() {
	a.UpdateDialogOpen.Set(false)
	a.DevDialogOpen.Set(false)
	a.ComfyGuideOpen.Set(false)
	a.OnboardingStep.Set(0)
	a.ActiveTab.Set("ps")
	a.OnboardingOpen.Set(true)
}

func (a *App) startGuidedStep(step int) {
	a.OnboardingOpen.Set(false)
	if !a.NoPrefs && !a.Prefs.OnboardingDismissed {
		a.Prefs.OnboardingDismissed = true
		_ = userprefs.Save(a.Prefs)
	}
	a.OnboardingStep.Set(step)
	switch step {
	case 1:
		a.ActiveTab.Set("ps")
	case 2:
		a.ActiveTab.Set("comfy")
	case 3:
		a.ActiveTab.Set("models")
	}
}

func (a *App) renderOnboardingStepBar(c *mui.Context) {
	mui.Dynamic(func() {
		step := a.OnboardingStep.Get()
		if step <= 0 {
			return
		}
		var badge, text string
		switch step {
		case 1:
			badge = "引导 1/3"
			text = "勾选 Photoshop 版本，点击右下角「一键安装」"
		case 2:
			badge = "引导 2/3"
			text = "确认 ComfyUI 目录并安装桥接节点（仅用云端 API 可跳过）"
		default:
			badge = "引导 3/3"
			text = "同步就绪工作流，完成后打开 Photoshop 即可创作"
		}

		mui.Row().Style(
			s.Width(s.Fill), s.Padding(7, 22), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10),
			s.Background(ColCardSelected), s.BorderWidth(0, 0, 1, 0), s.BorderColor(ColCardSelBorder),
		).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
				mui.Text(badge).Style(
					s.Padding(1, 6), s.Radius(4), s.FontSize(11), s.FontWeight(s.Semibold),
					s.Background(ColAccent), s.TextColor(s.Hex("#F5F7FA")),
				)
				mui.Text(text).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true))
			})
			mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
				switch step {
				case 1:
					mui.Button("仅用云端，完成").Style(StBtnGhost).OnClick(func() {
						a.OnboardingStep.Set(0)
						c.Toast("引导已完成，打开 Photoshop 填入 API 密钥即可出图")
					})
					mui.Button("下一步：ComfyUI ›").Style(StBtnSecondary, s.Height(24), s.FontSize(11), s.Padding(0, 10)).OnClick(func() {
						a.startGuidedStep(2)
					})
				case 2:
					mui.Button("上一步").Style(StBtnGhost).OnClick(func() {
						a.startGuidedStep(1)
					})
					mui.Button("下一步：模型同步 ›").Style(StBtnSecondary, s.Height(24), s.FontSize(11), s.Padding(0, 10)).OnClick(func() {
						a.startGuidedStep(3)
					})
				default:
					mui.Button("上一步").Style(StBtnGhost).OnClick(func() {
						a.startGuidedStep(2)
					})
					mui.Button("完成引导").Style(StBtnSecondary, s.Height(24), s.FontSize(11), s.Padding(0, 10)).OnClick(func() {
						a.OnboardingStep.Set(0)
						c.Toast("引导已完成，可在左下角「引导」或版本号内随时重放")
					})
				}
			})
		})
	})
}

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

		// Header: multi-color brand tile via mui.Image + title + portable tag + quiet close.
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(9)).Children(func() {
				if svgBrandTile != nil {
					mui.Image(svgBrandTile).Style(s.Width(26), s.Height(26))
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
				a.startGuidedStep(1)
			})
			mui.Text("›").Style(s.FontSize(16), s.TextColor(ColTextSubtle))
			renderOnboardFlowTile(svgOnboardDualEngine, "云端或本地", "API · ComfyUI", func() {
				a.startGuidedStep(2)
			})
			mui.Text("›").Style(s.FontSize(16), s.TextColor(ColTextSubtle))
			renderOnboardFlowTile(svgOnboardPortable, tile3Title, tile3Sub, func() {
				if isMac {
					c.OpenURL(updater.SiteBaseURL + "/#download")
					return
				}
				a.startGuidedStep(1)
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
				a.startGuidedStep(1)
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
			mui.Image(ic).Style(s.Width(40), s.Height(40))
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
			s.Width(580), s.Padding(20), s.Gap(14),
			s.Background(ColCard), s.BorderWidth(1), s.BorderColor(ColBorderStrong), s.Radius(8),
		)

		// Header with official ComfyUI tile icon.
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(9)).Children(func() {
				if svgComfyTile != nil {
					mui.Image(svgComfyTile).Style(s.Width(24), s.Height(24))
				}
				mui.Text("ComfyUI 工作流接入指南").Style(StTitle)
			})
			mui.Button("×").Style(StBtnGhost, s.FontSize(14), s.Padding(0, 7)).OnClick(func() {
				a.ComfyGuideOpen.Set(false)
			})
		})

		// Visual ComfyUI mini-graph pipeline (node boxes + colored pins + flow arrows).
		mui.Row().Style(
			s.Width(s.Fill), s.Padding(12, 12), s.Gap(6), s.Align(s.Center),
			s.Radius(8), s.Background(ColInput), s.BorderWidth(1), s.BorderColor(ColBorder),
		).Children(func() {
			renderPipelineNodeBox(ColBrand, "SuperLoader", "提示词 · 图 · 蒙版", false)
			mui.Text("→").Style(s.FontSize(13), s.TextColor(ColTextSubtle))
			renderPipelineNodeBox(ColLink, "ResolutionBoard", "比例 · K 档尺寸", false)
			mui.Text("→").Style(s.FontSize(13), s.TextColor(ColTextSubtle))
			renderPipelineNodeBox(ColTextSubtle, "模型与采样", "原有生图主干", true)
			mui.Text("→").Style(s.FontSize(13), s.TextColor(ColTextSubtle))
			renderPipelineNodeBox(ColSuccess, "HenjiccOutput", "回传 PS（必接）", false)
		})

		// Scannable 2x2 concise grid (no dense walls of text).
		mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
				renderGuideGridCard(
					ColBrand,
					"输入 · SuperLoader",
					"推荐",
					"接收提示词、主图、选区蒙版与参考图；省略时自动识别 CLIPTextEncode / LoadImage。",
				)
				renderGuideGridCard(
					ColLink,
					"画布 · ResolutionBoard",
					"推荐",
					"写入 PS 比例与 1K–4K 分辨率并防爆显存；省略时自动改写 Empty*LatentImage。",
				)
			})
			mui.Row().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
				renderGuideGridCard(
					ColSuccess,
					"输出 · HenjiccOutput",
					"必接",
					"切换 output_mode 回传图层、局部修图、透明抠图、拆层组或 SVG 矢量。",
				)
				renderGuideGridCard(
					ColTextMuted,
					"同步 · Ctrl+S 即同步",
					"自动",
					"左侧「痕迹 PS」首次点同步绑定，之后每次保存即在 PS 生效；11 套官模可直接参考。",
				)
			})
		})

		// Footer with 1-click Copy Markdown for AI.
		mui.Row().Style(
			s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8),
			s.Padding(10, 0, 0, 0), s.BorderWidth(1, 0, 0, 0), s.BorderColor(ColDivider),
		).Children(func() {
			mui.Button("在线文档").Style(StBtnGhost).OnClick(func() {
				c.OpenURL(updater.SiteBaseURL + "/#comfyui")
			})
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Row().Style(
					StBtnSecondary, s.Align(s.Center), s.Gap(6),
				).Tooltip("复制完整 Markdown 节点规范，粘贴给 AI 协助改造你的工作流").OnClick(func() {
					c.WriteClipboardThen(comfyAuthoringMarkdown, func(err error) {
						if err != nil {
							c.Toast("复制失败：" + err.Error())
							return
						}
						c.Toast("已复制 Markdown 规范，可粘贴给 AI 协助改造工作流")
					})
				}).Children(func() {
					if svgCopy != nil {
						mui.Icon(svgCopy).Style(s.Width(12), s.Height(12), s.TextColor(ColTextMuted))
					}
					mui.Text("复制 AI 指南 (MD)").Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText))
				})
				mui.PrimaryButton("我知道了").Style(StBtnPrimary).OnClick(func() {
					a.ComfyGuideOpen.Set(false)
				})
			})
		})
	})
}

func renderPipelineNodeBox(pinColor s.Color, title, caption string, dashed bool) {
	bdStyle := s.BorderStyle(s.Solid)
	bdColor := ColBorderStrong
	bg := ColCard
	if dashed {
		bdStyle = s.BorderStyle(s.Dashed)
		bdColor = ColBorder
		bg = s.Transparent
	}
	mui.Column().Style(
		s.Grow(1), s.Width(0), s.Padding(8, 8), s.Gap(4),
		s.Radius(6), s.Background(bg), s.BorderWidth(1), bdStyle, s.BorderColor(bdColor),
	).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
			renderDot(pinColor)
			mui.Text(title).Style(s.FontSize(11), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true))
		})
		mui.Text(caption).Style(s.FontSize(10), s.TextColor(ColTextMuted), s.NoWrap(true))
	})
}

func renderGuideGridCard(dotColor s.Color, title, badge, body string) {
	mui.Column().Style(
		s.Grow(1), s.Width(0), s.Padding(10, 12), s.Gap(5),
		s.Radius(6), s.Background(ColInput), s.BorderWidth(1), s.BorderColor(ColBorder),
	).Children(func() {
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
				renderDot(dotColor)
				mui.Text(title).Style(StSection)
			})
			mui.Text(badge).Style(StTagMuted)
		})
		mui.Text(body).Style(s.FontSize(11), s.TextColor(ColTextMuted))
	})
}
