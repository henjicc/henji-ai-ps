package ui

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
)

const extensionSkillPromptTemplate = `请帮我开发一个「痕迹AI - PS版」的 .hjps 扩展包（标准 ZIP 归档，后缀 .hjps）。
包内必须包含：
1. manifest.json（schemaVersion: 1, id, name, version, author, description, entry: "connector.js",
   auth: { type: "apiKey" | "webLogin" | "none", loginUrl?, cookieDomains? },
   settings: [{ id, label, type: "text" | "url" | "password", placeholder?, default?, secret? }],
   permissions: { network?: ["api.example.com"], photoshop?: ["read", "batchPlay"], webLogin?: false },
   contributes: {
     provider?: { id, name },
     models?: [{ id, name, capabilities: ["generate", "edit"], supportedRatios?: ["1:1", "16:9", "9:16"] }],
     tools?: [{ id, name, description, parameters: [{ id, type: "textfield"|"number"|"checkbox"|"select", label, default }] }]
   }）
2. connector.js（支持 ESM 或 CommonJS 导出）：
   - generateImage(ctx, req) -> 返回 string | string[]（图片 URL 或 data:image/png;base64,...）
   - runTool(ctx, toolId, params) -> 返回 { success: boolean, message?: string }
   - ctx 提供：ctx.config（设置值）、ctx.secrets.get(key)（加密密钥）、ctx.http.fetch/fetchJson(url, { method, headers, body, useSessionCookies })、ctx.storage、ctx.ps（已声明 photoshop 权限时可用 getActiveDocument / batchPlay）、ctx.toast(msg, kind)。
打包成 .hjps 后直接双击或拖入「痕迹AI - PS版」管理器即可安装，PS 悬浮窗会自动热加载生效。`

// RefreshServices reloads live cloud provider enabled/API-key state, model visibility,
// and installed .hjps extensions from the shared companion config directory.
func (a *App) RefreshServices() {
	if a.SyncStore == nil {
		// Initialize defaults for test/headless mode without touching real user files.
		a.ServiceProvidersSnap.Set(a.SyncStore.LoadProviderSnapshots())
		a.ServiceHiddenImages.Set(a.SyncStore.HiddenImageModels())
		a.ServiceDisabledLLMs.Set(a.SyncStore.DisabledLLMModels())
		a.Extensions.Set(nil)
		return
	}
	a.ServiceProvidersSnap.Set(a.SyncStore.LoadProviderSnapshots())
	a.ServiceHiddenImages.Set(a.SyncStore.HiddenImageModels())
	a.ServiceDisabledLLMs.Set(a.SyncStore.DisabledLLMModels())
	a.Extensions.Set(a.SyncStore.ListExtensions())

	// Hydrate API key draft for currently selected cloud provider.
	sec := a.ServiceSection.Peek()
	if strings.HasPrefix(sec, "prov:") {
		pid := strings.TrimPrefix(sec, "prov:")
		a.loadProviderAPIKeyDraft(pid)
	}
}

func (a *App) selectServiceSection(sec string) {
	a.ServiceSection.Set(sec)
	a.ServiceAPIKeyReveal.Set(false)
	a.ServiceOtherModelsOpen.Set(false)
	if strings.HasPrefix(sec, "prov:") {
		pid := strings.TrimPrefix(sec, "prov:")
		a.loadProviderAPIKeyDraft(pid)
	}
}

func (a *App) loadProviderAPIKeyDraft(pid string) {
	a.lastLoadedServiceProv = pid
	key := ""
	if a.SyncStore != nil {
		key = a.SyncStore.GetAPIKey(pid)
	}
	a.ServiceAPIKeyDraft.Set(key)
}

func (a *App) saveCurrentProviderAPIKey(c *mui.Context, pid string) {
	val := a.ServiceAPIKeyDraft.Peek()
	if a.SyncStore != nil {
		if err := a.SyncStore.SaveAPIKey(pid, val); err != nil {
			if c != nil {
				c.Toast("保存密钥失败：" + err.Error())
			}
			return
		}
		a.ServiceProvidersSnap.Set(a.SyncStore.LoadProviderSnapshots())
	} else {
		// In-memory update when SyncStore is nil (unit tests).
		prev := a.ServiceProvidersSnap.Peek()
		next := make(map[string]companionsync.ProviderSnapshot, len(prev)+1)
		for k, v := range prev {
			next[k] = v
		}
		cur := next[pid]
		cur.HasKey = strings.TrimSpace(val) != ""
		next[pid] = cur
		a.ServiceProvidersSnap.Set(next)
	}
}

func (a *App) toggleCloudProvider(c *mui.Context, pid string, enabled bool) {
	if a.SyncStore != nil {
		if err := a.SyncStore.SetProviderEnabled(pid, enabled); err != nil {
			if c != nil {
				c.Toast("保存失败：" + err.Error())
			}
			return
		}
		a.ServiceProvidersSnap.Set(a.SyncStore.LoadProviderSnapshots())
		return
	}
	prev := a.ServiceProvidersSnap.Peek()
	next := make(map[string]companionsync.ProviderSnapshot, len(prev)+1)
	for k, v := range prev {
		next[k] = v
	}
	cur := next[pid]
	cur.Enabled = enabled
	next[pid] = cur
	a.ServiceProvidersSnap.Set(next)
}

func (a *App) toggleImageModel(c *mui.Context, modelID string, enabled bool) {
	if a.SyncStore != nil {
		if err := a.SyncStore.SetImageModelEnabled(modelID, enabled); err != nil {
			if c != nil {
				c.Toast("保存失败：" + err.Error())
			}
			return
		}
		a.ServiceHiddenImages.Set(a.SyncStore.HiddenImageModels())
		return
	}
	prev := a.ServiceHiddenImages.Peek()
	next := make(map[string]bool, len(prev)+1)
	for k, v := range prev {
		next[k] = v
	}
	if enabled {
		delete(next, modelID)
	} else {
		next[modelID] = true
	}
	a.ServiceHiddenImages.Set(next)
}

func (a *App) setAllProviderImageModels(c *mui.Context, pid string, enabled bool) {
	includeLegacy := a.ServiceOtherModelsOpen.Peek()
	if a.SyncStore != nil {
		if err := a.SyncStore.SetAllProviderImageModelsEnabled(pid, enabled, includeLegacy); err != nil {
			if c != nil {
				c.Toast("保存失败：" + err.Error())
			}
			return
		}
		a.ServiceHiddenImages.Set(a.SyncStore.HiddenImageModels())
		return
	}
	spec, ok := companionsync.FindCloudProvider(pid)
	if !ok {
		return
	}
	prev := a.ServiceHiddenImages.Peek()
	next := make(map[string]bool, len(prev)+len(spec.ImageModels))
	for k, v := range prev {
		next[k] = v
	}
	for _, m := range spec.ImageModels {
		if !includeLegacy && m.DefaultHidden {
			continue
		}
		if enabled {
			delete(next, m.ID)
		} else {
			next[m.ID] = true
		}
	}
	a.ServiceHiddenImages.Set(next)
}

func (a *App) toggleLLMModel(c *mui.Context, pid, modelID string, enabled bool) {
	if a.SyncStore != nil {
		if err := a.SyncStore.SetLLMModelEnabled(pid, modelID, enabled); err != nil {
			if c != nil {
				c.Toast("保存失败：" + err.Error())
			}
			return
		}
		a.ServiceDisabledLLMs.Set(a.SyncStore.DisabledLLMModels())
		return
	}
	key := companionsync.LLMModelStorageKey(pid, modelID)
	prev := a.ServiceDisabledLLMs.Peek()
	next := make(map[string]bool, len(prev)+1)
	for k, v := range prev {
		next[k] = v
	}
	if enabled {
		delete(next, key)
	} else {
		next[key] = true
	}
	a.ServiceDisabledLLMs.Set(next)
}

func (a *App) setAllProviderLLMModels(c *mui.Context, pid string, enabled bool) {
	if a.SyncStore != nil {
		if err := a.SyncStore.SetAllProviderLLMModelsEnabled(pid, enabled); err != nil {
			if c != nil {
				c.Toast("保存失败：" + err.Error())
			}
			return
		}
		a.ServiceDisabledLLMs.Set(a.SyncStore.DisabledLLMModels())
		return
	}
	spec, ok := companionsync.FindCloudProvider(pid)
	if !ok {
		return
	}
	prev := a.ServiceDisabledLLMs.Peek()
	next := make(map[string]bool, len(prev)+len(spec.LLMModels))
	for k, v := range prev {
		next[k] = v
	}
	for _, m := range spec.LLMModels {
		key := companionsync.LLMModelStorageKey(pid, m.ID)
		if enabled {
			delete(next, key)
		} else {
			next[key] = true
		}
	}
	a.ServiceDisabledLLMs.Set(next)
}

func (a *App) renderServicesModule(c *mui.Context) {
	mui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		// Left quiet navigation rail (226px): Cloud Services + Extensions + bottom tools
		mui.Column().Style(
			s.Width(LeftRailW),
			s.Height(s.Fill),
			s.Background(ColCanvas),
			s.BorderWidth(0, 1, 0, 0),
			s.BorderColor(ColDivider),
			s.NoShrink(true),
		).Children(func() {
			mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
				mui.Column().Style(s.Width(s.Fill), s.Padding(14, 10, 12, 10), s.Gap(2)).Children(func() {
					renderRailSectionLabel("云端服务", nil)

					// Mount built-in cloud providers statically (no outer Dynamic teardown on click!)
					for _, prov := range companionsync.CloudProviders() {
						p := prov
						secID := "prov:" + p.ID
						mui.ButtonBase().Key("svc-rail-"+p.ID).Label(p.Name).
							Style(s.Dynamic(func() s.Attr {
								base := StRailItemBase
								if a.ServiceSection.Get() == secID {
									base = StRailItemActive
								}
								return s.Of(base, s.Height(34), s.Padding(0, 10), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8))
							})).
							OnClick(func() { a.selectServiceSection(secID) }).
							Children(func() {
								mui.Row().Style(s.Align(s.Center), s.Gap(9), s.Grow(1), s.Width(0)).Children(func() {
									if ic := providerIconSVG(p.ID); ic != nil {
										mui.Image(ic).Style(s.Width(17), s.Height(17), s.NoShrink(true))
									}
									mui.Text(p.Name).Style(
										s.FontSize(12),
										s.FontWeight(s.Medium),
										s.TextColor(func() s.Color {
											if a.ServiceSection.Get() == secID {
												return ColText
											}
											return ColTextMuted
										}),
										s.NoWrap(true),
									).TooltipTruncated()
								})
								mui.Dynamic(func() {
									snaps := a.ServiceProvidersSnap.Get()
									snap, hasSnap := snaps[p.ID]
									if !hasSnap {
										snap.Enabled = p.DefaultEnabled
									}
									if snap.Enabled && snap.HasKey {
										renderDot(ColSuccess)
									} else if !snap.Enabled {
										mui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(s.RGBA(255, 255, 255, 0.14)))
									}
								})
							})
					}

					mui.Box().Style(s.Height(10))

					renderRailSectionLabel("扩展", func() {
						mui.ButtonBase().Label("导入扩展").Tooltip("导入 .hjps 扩展包").
							Style(
								s.Width(22), s.Height(22), s.Radius(6),
								s.Align(s.Center), s.Justify(s.Center),
								s.Background(s.Transparent), s.TextColor(ColTextMuted),
								s.Cursor(s.CursorPointer),
								s.Hover(s.Background(ColSubtleFill), s.TextColor(ColText)),
								s.Pressed(s.Background(ColSoftBtnBg), s.TextColor(ColText)),
								mui.Animate(trControl),
							).
							OnClick(func() { a.browseExtensionArchive(c) }).
							Children(func() {
								mui.Icon(svgPlus).Style(s.Width(13), s.Height(13))
							})
					})

					mui.Dynamic(func() {
						exts := a.Extensions.Get()
						if len(exts) == 0 {
							mui.ButtonBase().Key("svc-rail-empty-ext").Label("导入 .hjps 扩展").
								Style(
									StRailItemBase,
									s.Padding(8, 10),
									s.Align(s.Center),
									s.Gap(8),
									s.TextColor(ColTextSubtle),
									s.Hover(s.Background(ColRailItemHover), s.TextColor(ColTextMuted)),
								).
								OnClick(func() { a.browseExtensionArchive(c) }).
								Children(func() {
									mui.Icon(svgPuzzle).Style(s.Width(14), s.Height(14))
									mui.Text("暂无扩展 · 点击导入").Style(s.FontSize(11), s.NoWrap(true))
								})
							return
						}
						for _, ext := range exts {
							item := ext
							secID := "ext:" + item.Manifest.ID
							mui.ButtonBase().Key("svc-rail-ext-"+item.Manifest.ID).Label(item.Manifest.Name).
								Style(s.Dynamic(func() s.Attr {
									base := StRailItemBase
									if a.ServiceSection.Get() == secID {
										base = StRailItemActive
									}
									return s.Of(base, s.Height(34), s.Padding(0, 10), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8))
								})).
								OnClick(func() { a.selectServiceSection(secID) }).
								Children(func() {
									mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
										mui.Icon(svgPuzzle).Style(s.Width(15), s.Height(15), s.TextColor(ColLink), s.NoShrink(true))
										mui.Text(item.Manifest.Name).Style(
											s.FontSize(12),
											s.FontWeight(s.Medium),
											s.TextColor(func() s.Color {
												if a.ServiceSection.Get() == secID {
													return ColText
												}
												return ColTextMuted
											}),
											s.NoWrap(true),
										).TooltipTruncated()
									})
									if item.Enabled {
										renderDot(ColSuccess)
									} else {
										mui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(s.RGBA(255, 255, 255, 0.14)))
									}
								})
						}
					})
				})
			})

			// Bottom pinned rail footer: Import .hjps + Dev Skill
			mui.Row().Style(
				s.Width(s.Fill),
				s.Padding(10),
				s.Gap(6),
				s.BorderWidth(1, 0, 0, 0),
				s.BorderColor(ColDivider),
			).Children(func() {
				mui.ButtonBase().Label("导入 .hjps").
					Style(
						s.Grow(1), s.Width(0), s.Height(30), s.Radius(8),
						s.Align(s.Center), s.Justify(s.Center), s.Gap(5),
						s.Background(ColSoftBtnBg), s.TextColor(ColText),
						s.FontSize(11), s.FontWeight(s.Medium),
						s.Cursor(s.CursorPointer),
						s.Hover(s.Background(ColSoftBtnHover)),
						s.Pressed(s.Background(ColSoftBtnPressed)),
						mui.Animate(trControl),
					).
					OnClick(func() { a.browseExtensionArchive(c) }).
					Children(func() {
						mui.Icon(svgUpload).Style(s.Width(12), s.Height(12))
						mui.Text("导入 .hjps").Style(s.NoWrap(true))
					})
				mui.ButtonBase().Label("开发 Skill").
					Style(
						s.Grow(1), s.Width(0), s.Height(30), s.Radius(8),
						s.Align(s.Center), s.Justify(s.Center), s.Gap(5),
						s.Background(s.Transparent), s.TextColor(ColTextMuted),
						s.FontSize(11), s.FontWeight(s.Medium),
						s.Cursor(s.CursorPointer),
						s.Hover(s.Background(ColSubtleFill), s.TextColor(ColText)),
						s.Pressed(s.Background(ColSoftBtnBg), s.TextColor(ColText)),
						mui.Animate(trControl),
					).
					OnClick(func() { a.ExtSkillDialogOpen.Set(true) }).
					Children(func() {
						mui.Icon(svgBook).Style(s.Width(12), s.Height(12))
						mui.Text("开发 Skill").Style(s.NoWrap(true))
					})
			})
		})

		// Right detail pane (keyed strictly by ServiceSection so typing/toggling never tears down the input)
		mui.ScrollView().Style(s.Grow(1), s.Width(0), s.Height(s.Fill)).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Padding(28, 34), s.Gap(20)).Children(func() {
				mui.DynamicOn(a.ServiceSection.Get, func(sec string) {
					if strings.HasPrefix(sec, "ext:") {
						extID := strings.TrimPrefix(sec, "ext:")
						a.renderExtensionDetail(c, extID)
						return
					}
					pid := strings.TrimPrefix(sec, "prov:")
					spec, ok := companionsync.FindCloudProvider(pid)
					if !ok {
						all := companionsync.CloudProviders()
						if len(all) == 0 {
							return
						}
						spec = all[0]
					}
					a.renderCloudProviderDetail(c, spec)
				})
			})
		})
	})
}

type modelToggleItem struct {
	Key    string
	FullID string
	Name   string
	Badge  string
	Muted  bool
}

func (a *App) renderModelToggleList(c *mui.Context, items []modelToggleItem, hiddenMap map[string]bool) {
	mui.Column().Style(StGroupSurface).Children(func() {
		for i, item := range items {
			it := item
			if i > 0 {
				renderGroupDivider()
			}
			isOn := !hiddenMap[it.FullID]
			rowH := float32(44)
			nameStyle := s.Of(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText), s.NoWrap(true))
			if it.Muted {
				rowH = 42
				nameStyle = s.Of(s.FontSize(12), s.TextColor(ColTextMuted), s.NoWrap(true))
			}
			mui.Row().Key(it.Key).Style(
				s.Width(s.Fill), s.Height(rowH), s.NoShrink(true), s.Padding(0, 16),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10),
			).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
					mui.Text(it.Name).Style(nameStyle).TooltipTruncated()
					if it.Badge != "" {
						mui.Text(it.Badge).Style(StTagMuted, s.NoWrap(true))
					}
				})
				renderSwitch(isOn, false, it.Name, func() {
					a.toggleImageModel(c, it.FullID, !isOn)
				})
			})
		}
	})
}

func (a *App) renderCloudProviderDetail(c *mui.Context, spec companionsync.CloudProviderSpec) {
	// 1. Provider Header: stably mounted; only the right switch reacts to ServiceProvidersSnap.
	mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(14)).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(13)).Children(func() {
			mui.Box().Style(
				s.Width(42), s.Height(42), s.Radius(11),
				s.Background(s.RGBA(255, 255, 255, 0.055)),
				s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
			).Children(func() {
				if ic := providerIconSVG(spec.ID); ic != nil {
					mui.Image(ic).Style(s.Width(22), s.Height(22))
				} else {
					mui.Text(spec.ShortBadge).Style(s.FontSize(16), s.FontWeight(s.Semibold), s.TextColor(ColText))
				}
			})

			mui.Column().Style(s.Gap(3)).Children(func() {
				mui.Text(spec.Name).Style(s.FontSize(16), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true))
				if spec.PortalURL != "" {
					mui.ButtonBase().Label("获取 API KEY").
						Style(
							s.Padding(0),
							s.Align(s.Center),
							s.Gap(4),
							s.Background(s.Transparent),
							s.TextColor(ColLink),
							s.Cursor(s.CursorPointer),
							s.Hover(s.TextColor(s.Hex("#82BEFF"))),
							s.Pressed(s.TextColor(s.Hex("#82BEFF"))),
							mui.Animate(trControl),
						).
						OnClick(func() { a.openExternalURL(c, spec.PortalURL) }).
						Children(func() {
							mui.Text("获取 API KEY").Style(s.FontSize(12), s.FontWeight(s.Medium), s.NoWrap(true))
							mui.Icon(svgExternalLink).Style(s.Width(12), s.Height(12))
						})
				}
			})
		})

		mui.Dynamic(func() {
			snaps := a.ServiceProvidersSnap.Get()
			snap, ok := snaps[spec.ID]
			if !ok {
				snap.Enabled = spec.DefaultEnabled
			}
			renderSwitch(snap.Enabled, false, "启用 "+spec.Name, func() {
				a.toggleCloudProvider(c, spec.ID, !snap.Enabled)
			})
		})
	})

	// 2. Flat single-layer API Key input DIRECTLY on canvas (stably mounted so typing never rebuilds the field!)
	mui.Column().Style(s.Width(s.Fill), s.Gap(7)).Children(func() {
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("API Key").Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextMuted))
			mui.Dynamic(func() {
				if a.ServiceProvidersSnap.Get()[spec.ID].HasKey {
					renderStatusInline(ColSuccess, "已配置")
				}
			})
		})
		renderFlatSecretInput(
			a.ServiceAPIKeyDraft,
			a.ServiceAPIKeyReveal,
			"输入 "+spec.Name+" API Key",
			func() { a.saveCurrentProviderAPIKey(c, spec.ID) },
		)
	})

	// 3. Models Segmented Switch + Bulk All On / All Off (stably mounted!)
	mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
		mui.Row().Style(StSegTrack).Children(func() {
			renderSeg := func(id, label string) {
				mui.ButtonBase().Key("svc-seg-"+id).Label(label).
					Style(s.Dynamic(func() s.Attr {
						if a.ServiceSubTab.Get() == id {
							return StSegItemActive
						}
						return StSegItem
					})).
					OnClick(func() {
						a.ServiceSubTab.Set(id)
					}).
					Children(func() { mui.Text(label) })
			}
			renderSeg("image", "图像模型")
			renderSeg("llm", "润色模型")
		})

		mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
			mui.Button("全开").Style(StBtnGhost).OnClick(func() {
				if a.ServiceSubTab.Peek() == "llm" {
					a.setAllProviderLLMModels(c, spec.ID, true)
				} else {
					a.setAllProviderImageModels(c, spec.ID, true)
				}
			})
			mui.Button("全关").Style(StBtnGhost).OnClick(func() {
				if a.ServiceSubTab.Peek() == "llm" {
					a.setAllProviderLLMModels(c, spec.ID, false)
				} else {
					a.setAllProviderImageModels(c, spec.ID, false)
				}
			})
		})
	})

	// 4. Single-layer soft group surface for models (only this section reacts to subtab / model toggles)
	mui.Dynamic(func() {
		subTab := a.ServiceSubTab.Get()
		if subTab == "llm" {
			disabledLLMs := a.ServiceDisabledLLMs.Get()
			mui.Column().Style(StGroupSurface).Children(func() {
				for i, m := range spec.LLMModels {
					model := m
					if i > 0 {
						renderGroupDivider()
					}
					key := companionsync.LLMModelStorageKey(spec.ID, model.ID)
					isOn := !disabledLLMs[key]
					mui.Row().Key("llm-row-"+model.ID).Style(
						s.Width(s.Fill), s.Height(44), s.Padding(0, 16),
						s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10),
					).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
							mui.Text(model.Label).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText), s.NoWrap(true)).TooltipTruncated()
							if model.Recommended {
								mui.Text("推荐").Style(StTagMuted)
							}
						})
						renderSwitch(isOn, false, model.Label, func() {
							a.toggleLLMModel(c, spec.ID, model.ID, !isOn)
						})
					})
				}
			})
			return
		}

		hiddenMap := a.ServiceHiddenImages.Get()
		var primaryItems, legacyItems []modelToggleItem
		for _, m := range spec.ImageModels {
			if m.DefaultHidden {
				legacyItems = append(legacyItems, modelToggleItem{
					Key:    "img-legacy-" + m.ID,
					FullID: m.ID,
					Name:   m.Name,
					Muted:  true,
				})
			} else {
				primaryItems = append(primaryItems, modelToggleItem{
					Key:    "img-row-" + m.ID,
					FullID: m.ID,
					Name:   m.Name,
				})
			}
		}

		a.renderModelToggleList(c, primaryItems, hiddenMap)

		if len(legacyItems) > 0 {
			open := a.ServiceOtherModelsOpen.Get()
			mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
				mui.ButtonBase().Label(fmt.Sprintf("其他模型 (%d)", len(legacyItems))).
					Style(
						s.Align(s.Center), s.Gap(6), s.Padding(4, 2),
						s.Background(s.Transparent), s.TextColor(ColTextSubtle),
						s.Cursor(s.CursorPointer), s.Hover(s.TextColor(ColTextMuted)),
						s.Pressed(s.TextColor(ColText)),
						mui.Animate(trControl),
					).
					OnClick(func() { a.ServiceOtherModelsOpen.Set(!open) }).
					Children(func() {
						ic := svgChevronRight
						if open {
							ic = svgChevronDown
						}
						mui.Icon(ic).Style(s.Width(13), s.Height(13))
						mui.Text(fmt.Sprintf("其他模型 (%d)", len(legacyItems))).Style(s.FontSize(11), s.FontWeight(s.Medium))
					})
				if open {
					a.renderModelToggleList(c, legacyItems, hiddenMap)
				}
			})
		}
	})
}

func (a *App) renderExtensionDetail(c *mui.Context, extID string) {
	if c != nil {
		c.Post(func() {
			a.onEnterExtensionDetail(c, extID)
		})
	}
	mui.Dynamic(func() {
		a.renderExtensionDetailBody(c, extID)
	})
}

func (a *App) renderExtensionDetailBody(c *mui.Context, extID string) {
	var found *companionsync.InstalledExtension
	for _, ext := range a.Extensions.Get() {
		if ext.Manifest.ID == extID {
			cp := ext
			found = &cp
			break
		}
	}
	if found == nil {
		mui.Column().Style(s.Width(s.Fill), s.Padding(40, 0), s.Align(s.Center), s.Gap(10)).Children(func() {
			mui.Text("未找到该扩展").Style(StTitle)
			mui.Button("导入 .hjps 扩展").Style(StBtnPrimary).OnClick(func() { a.browseExtensionArchive(c) })
		})
		return
	}

	m := found.Manifest
	mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(14)).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(13)).Children(func() {
			mui.Box().Style(
				s.Width(42), s.Height(42), s.Radius(11),
				s.Background(s.RGBA(20, 115, 230, 0.14)),
				s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
			).Children(func() {
				mui.Icon(svgPuzzle).Style(s.Width(20), s.Height(20), s.TextColor(ColLink))
			})
			mui.Column().Style(s.Gap(4)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
					mui.Text(m.Name).Style(s.FontSize(16), s.FontWeight(s.Semibold), s.TextColor(ColText))
					mui.Text("v" + m.Version).Style(StMeta)
				})
				subParts := []string{m.KindSummary()}
				if author := strings.TrimSpace(m.Author); author != "" {
					subParts = append(subParts, author)
				}
				mui.Text(strings.Join(subParts, " · ")).Style(StMeta)
			})
		})

		renderSwitch(found.Enabled, false, "启用 "+m.Name, func() {
			a.setExtensionEnabled(c, m.ID, !found.Enabled)
		})
	})

	if strings.TrimSpace(m.Description) != "" {
		mui.Text(m.Description).Style(StMuted)
	}

	// On-demand WebLogin row (only for webLogin extensions)
	if strings.EqualFold(m.Auth.Type, "webLogin") || m.Permissions.WebLogin {
		a.renderExtensionWebLoginRow(c, m)
	}

	// Standard MCP OAuth 2.1 + PKCE authorization row (e.g. TapNow MCP)
	if strings.EqualFold(m.Auth.Type, "mcp-oauth") || (strings.EqualFold(m.Auth.Type, "oauth") && m.Permissions.MCP) {
		a.renderExtensionMCPOAuthRow(c, m)
	}

	// Manager-only provider actions (e.g. status / balance check)
	if len(m.Contributes.ProviderActions) > 0 {
		a.renderExtensionProviderActions(c, *found)
	}

	// Declarative Extension Settings (non-secret -> prefs.json, secret -> OS Credential Manager)
	if len(m.Settings) > 0 {
		a.renderExtensionSettingsForm(c, m)
	}

	// Merged static + dynamic cached models with shared toggle list UI
	a.renderExtensionModelsSection(c, *found)

	// Capabilities & Permissions inside a single-layer group surface
	mui.Column().Style(StGroupSurface).Children(func() {
		row := func(label, val string) {
			mui.Row().Style(
				s.Width(s.Fill), s.MinHeight(42), s.Padding(10, 16),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
			).Children(func() {
				mui.Text(label).Style(s.FontSize(12), s.TextColor(ColTextMuted))
				mui.Text(val).Style(s.FontSize(12), s.TextColor(ColText))
			})
		}
		row("扩展 ID", m.ID)
		renderGroupDivider()
		mui.Dynamic(func() {
			_ = a.ExtRuntimeRev.Get()
			merged := a.mergedExtensionModels(*found)
			if len(merged) > 0 || isDynamicModelsManifest(m) {
				row("模型数量", fmt.Sprintf("%d 个", len(merged)))
				renderGroupDivider()
			}
		})
		if n := len(m.Contributes.Tools) + len(m.Contributes.Commands); n > 0 {
			row("工具与命令", fmt.Sprintf("%d 项", n))
			renderGroupDivider()
		}
		perms := m.PermissionBadges()
		permText := "无特殊权限"
		if len(perms) > 0 {
			permText = strings.Join(perms, " · ")
		}
		row("权限声明", permText)
	})

	mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			if found.InstallDir != "" {
				mui.Button("打开目录").Style(StBtnSecondary).OnClick(func() {
					a.openPSFolder(c, found.InstallDir)
				})
			}
			if strings.HasPrefix(m.Homepage, "http://") || strings.HasPrefix(m.Homepage, "https://") {
				mui.Button("访问主页").Style(StBtnSecondary).OnClick(func() {
					a.openExternalURL(c, m.Homepage)
				})
			}
		})
		mui.Button("卸载扩展").Style(StBtnCardDangerSecondary).OnClick(func() {
			a.ExtUninstallTarget.Set(*found)
			a.ExtUninstallOpen.Set(true)
		})
	})
}

func (a *App) renderExtensionProviderActions(c *mui.Context, ext companionsync.InstalledExtension) {
	m := ext.Manifest
	mui.Dynamic(func() {
		_ = a.ExtRuntimeRev.Get()
		_, actionBusy, activeActionID, details := a.extensionRuntimeSnapshot(m.ID)
		mui.Column().Style(s.Width(s.Fill), s.Gap(10)).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Wrap(true), s.Gap(8)).Children(func() {
				for _, action := range m.Contributes.ProviderActions {
					act := action
					name := strings.TrimSpace(act.Name)
					if name == "" || strings.TrimSpace(act.ID) == "" {
						continue
					}
					isActive := actionBusy && activeActionID == act.ID
					mui.ButtonBase().
						Key("ext-action-"+m.ID+"-"+act.ID).
						Label(name).
						Disabled(!ext.Enabled || actionBusy).
						Style(StBtnSecondary, s.Align(s.Center), s.Gap(6)).
						OnClick(func() {
							a.runExtensionProviderAction(c, m.ID, act.ID)
						}).
						Children(func() {
							if isActive {
								renderSmallSpinner(12, ColTextMuted)
							}
							mui.Text(name).Style(s.NoWrap(true))
						})
				}
			})

			if len(details) > 0 {
				mui.Column().Style(StGroupSurface).Children(func() {
					for i, d := range details {
						if i > 0 {
							renderGroupDivider()
						}
						mui.Row().Style(
							s.Width(s.Fill), s.MinHeight(40), s.Padding(9, 16),
							s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
						).Children(func() {
							mui.Text(d.Label).Style(s.FontSize(12), s.TextColor(ColTextMuted), s.NoWrap(true))
							mui.Text(d.Value).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText))
						})
					}
				})
			}
		})
	})
}

func (a *App) renderExtensionModelsSection(c *mui.Context, ext companionsync.InstalledExtension) {
	m := ext.Manifest
	isDynamic := isDynamicModelsManifest(m)
	mui.Dynamic(func() {
		_ = a.ExtRuntimeRev.Get()
		hiddenMap := a.ServiceHiddenImages.Get()
		merged := a.mergedExtensionModels(ext)
		if !isDynamic && len(merged) == 0 {
			return
		}
		modelsLoading, _, _, _ := a.extensionRuntimeSnapshot(m.ID)

		mui.Column().Style(s.Width(s.Fill), s.Gap(10)).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
					mui.Text("模型").Style(StSection)
					if isDynamic {
						mui.ButtonBase().
							Key("ext-refresh-models-"+m.ID).
							Label("刷新模型列表").
							Tooltip("刷新模型列表").
							Disabled(!ext.Enabled || modelsLoading).
							Style(StBtnIcon).
							OnClick(func() {
								a.refreshExtensionModelsAsync(c, m.ID)
							}).
							Children(func() {
								if modelsLoading {
									renderSmallSpinner(14, ColTextMuted)
								} else {
									mui.Icon(svgRefresh).Style(s.Width(15), s.Height(15))
								}
							})
					}
				})

				if len(merged) > 0 {
					mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
						mui.Button("全开").Style(StBtnGhost).OnClick(func() {
							a.setAllExtensionModels(c, m.ID, merged, true)
						})
						mui.Button("全关").Style(StBtnGhost).OnClick(func() {
							a.setAllExtensionModels(c, m.ID, merged, false)
						})
					})
				}
			})

			if len(merged) == 0 {
				emptyText := "暂无模型"
				if modelsLoading {
					emptyText = "刷新中…"
				}
				mui.Column().Style(StGroupSurface).Children(func() {
					mui.Row().Style(
						s.Width(s.Fill), s.Height(44), s.Padding(0, 16),
						s.Align(s.Center),
					).Children(func() {
						mui.Text(emptyText).Style(StMuted)
					})
				})
				return
			}

			items := make([]modelToggleItem, 0, len(merged))
			for _, model := range merged {
				items = append(items, modelToggleItem{
					Key:    "ext-model-" + m.ID + "-" + model.ID,
					FullID: companionsync.ExtensionModelFullID(m.ID, model.ID),
					Name:   model.Name,
					Badge:  extensionModelKindLabel(model.Kind),
				})
			}
			a.renderModelToggleList(c, items, hiddenMap)
		})
	})
}

func (a *App) extDraftSignal(extID string, field companionsync.ExtensionSettingField) *mui.Signal[string] {
	key := extID + ":" + field.ID
	if sig, ok := a.ExtFieldDrafts[key]; ok {
		return sig
	}
	initial := field.Default
	if a.SyncStore != nil {
		if field.Secret || strings.EqualFold(field.Type, "password") {
			if v := a.SyncStore.GetExtensionSecret(extID, field.ID); v != "" {
				initial = v
			}
		} else {
			if cfg := a.SyncStore.GetExtensionConfig(extID); cfg != nil {
				if v, ok := cfg[field.ID]; ok {
					initial = v
				}
			}
		}
	}
	sig := mui.NewSignal(initial)
	a.ExtFieldDrafts[key] = sig
	return sig
}

func (a *App) extRevealSignal(extID, fieldID string) *mui.Signal[bool] {
	key := extID + ":" + fieldID
	if sig, ok := a.ExtFieldReveal[key]; ok {
		return sig
	}
	sig := mui.NewSignal(false)
	a.ExtFieldReveal[key] = sig
	return sig
}

func (a *App) saveExtensionSettings(c *mui.Context, m companionsync.ExtensionManifest) {
	if a.SyncStore == nil {
		return
	}
	cfg := a.SyncStore.GetExtensionConfig(m.ID)
	for _, field := range m.Settings {
		val := strings.TrimSpace(a.extDraftSignal(m.ID, field).Peek())
		if field.Secret || strings.EqualFold(field.Type, "password") {
			if err := a.SyncStore.SaveExtensionSecret(m.ID, field.ID, val); err != nil {
				if c != nil {
					c.Toast("保存密钥失败：" + err.Error())
				}
				return
			}
		} else {
			cfg[field.ID] = val
		}
	}
	if err := a.SyncStore.SaveExtensionConfig(m.ID, cfg); err != nil {
		if c != nil {
			c.Toast("保存配置失败：" + err.Error())
		}
		return
	}
	a.evictExtensionInstance(m.ID)
	if c != nil {
		c.Toast("已保存配置，PS 悬浮窗将自动同步")
	}
	if strings.EqualFold(m.Auth.Type, "apiKey") && isDynamicModelsManifest(m) && a.isExtensionLoggedIn(m) {
		a.onExtensionLoginSuccess(c, m.ID)
	}
}

func (a *App) renderExtensionSettingsForm(c *mui.Context, m companionsync.ExtensionManifest) {
	mui.Column().Style(s.Width(s.Fill), s.Gap(12)).Children(func() {
		for _, f := range m.Settings {
			field := f
			draft := a.extDraftSignal(m.ID, field)
			isSecret := field.Secret || strings.EqualFold(field.Type, "password")
			mui.Column().Style(s.Width(s.Fill), s.Gap(6)).Children(func() {
				mui.Text(field.Label).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextMuted))
				if isSecret {
					reveal := a.extRevealSignal(m.ID, field.ID)
					mui.Row().Style(
						s.Width(s.Fill), s.Height(36), s.Radius(9),
						s.Background(s.Hex("#141418")),
						s.BorderWidth(1), s.BorderColor(ColBorderStrong),
						s.Align(s.Center), s.Padding(0, 6, 0, 12), s.Gap(6),
					).Children(func() {
						placeholder := field.Placeholder
						if placeholder == "" {
							placeholder = "输入 " + field.Label
						}
						mui.DynamicOn(reveal.Get, func(shown bool) {
							mui.TextInput(draft).
								Placeholder(placeholder).
								Password(!shown).
								OnSubmit(func() { a.saveExtensionSettings(c, m) }).
								Style(
									s.Grow(1), s.Width(0), s.Height(32),
									s.Background(s.Transparent), s.BorderWidth(0), s.Padding(0),
									s.FontSize(12), s.TextColor(ColText),
								)
						})
						mui.Dynamic(func() {
							shown := reveal.Get()
							ico := svgEye
							tip := "显示"
							if shown {
								ico = svgEyeOff
								tip = "隐藏"
							}
							renderIconButton(ico, tip, StBtnIcon, func() { reveal.Set(!shown) })
						})
					})
				} else {
					placeholder := field.Placeholder
					if placeholder == "" {
						placeholder = "输入 " + field.Label
					}
					mui.TextInput(draft).
						Placeholder(placeholder).
						OnSubmit(func() { a.saveExtensionSettings(c, m) }).
						Style(
							s.Width(s.Fill), s.Height(36), s.Radius(9),
							s.Background(s.Hex("#141418")),
							s.BorderWidth(1), s.BorderColor(ColBorderStrong),
							s.Padding(0, 12), s.FontSize(12), s.TextColor(ColText),
						)
				}
			})
		}
		mui.Row().Style(s.Width(s.Fill), s.Justify(s.End)).Children(func() {
			mui.PrimaryButton("保存配置").Style(StBtnCardPrimary).OnClick(func() {
				a.saveExtensionSettings(c, m)
			})
		})
	})
}

func (a *App) renderExtensionWebLoginRow(c *mui.Context, m companionsync.ExtensionManifest) {
	mui.Row().Style(
		s.Width(s.Fill), s.Padding(12, 16), s.Radius(11),
		s.Background(ColGroup), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
	).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			mui.Text("网页登录").Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText))
			mui.Dynamic(func() {
				_ = a.ExtWebLoginRev.Get()
				loggedIn := a.SyncStore != nil && a.SyncStore.HasExtensionWebSession(m.ID)
				if loggedIn {
					renderStatusInline(ColSuccess, "已登录")
				} else {
					renderStatusInline(ColTextSubtle, "未登录")
				}
			})
		})
		mui.Dynamic(func() {
			_ = a.ExtWebLoginRev.Get()
			busy := a.ExtWebLoginBusy.Get()
			loggedIn := a.SyncStore != nil && a.SyncStore.HasExtensionWebSession(m.ID)
			mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
				if loggedIn {
					mui.Button("退出登录").Style(StBtnGhost).Disabled(busy).OnClick(func() {
						a.logoutExtension(c, m, "webLogin")
					})
				}
				lbl := "打开登录窗"
				if busy {
					lbl = "等待登录完成…"
				}
				mui.PrimaryButton(lbl).Style(StBtnCardPrimary).Disabled(busy).OnClick(func() {
					a.launchExtensionWebLogin(c, m)
				})
			})
		})
	})
}

func (a *App) renderExtensionMCPOAuthRow(c *mui.Context, m companionsync.ExtensionManifest) {
	mui.Row().Style(
		s.Width(s.Fill), s.Padding(12, 16), s.Radius(11),
		s.Background(ColGroup), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
	).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			lbl := strings.TrimSpace(m.Auth.Label)
			if lbl == "" {
				lbl = "MCP 账号授权"
			}
			mui.Text(lbl).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText))
			mui.Dynamic(func() {
				_ = a.ExtWebLoginRev.Get()
				authed := a.SyncStore != nil && a.SyncStore.HasExtensionOAuthSession(m.ID)
				if authed {
					renderStatusInline(ColSuccess, "已授权")
				} else {
					renderStatusInline(ColTextSubtle, "未授权")
				}
			})
		})
		mui.Dynamic(func() {
			_ = a.ExtWebLoginRev.Get()
			busy := a.ExtWebLoginBusy.Get()
			authed := a.SyncStore != nil && a.SyncStore.HasExtensionOAuthSession(m.ID)
			mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
				if authed {
					mui.Button("断开授权").Style(StBtnGhost).Disabled(busy).OnClick(func() {
						a.logoutExtension(c, m, "oauth")
					})
				}
				btnLabel := "授权登录"
				if authed {
					btnLabel = "重新授权"
				}
				if busy {
					btnLabel = "等待浏览器授权…"
				}
				mui.PrimaryButton(btnLabel).Style(StBtnCardPrimary).Disabled(busy).OnClick(func() {
					if a.SyncStore == nil {
						return
					}
					targetURL := strings.TrimSpace(m.Auth.LoginURL)
					if cfg := a.SyncStore.GetExtensionConfig(m.ID); cfg != nil {
						if customURL := strings.TrimSpace(cfg["mcpUrl"]); customURL != "" {
							targetURL = customURL
						}
					}
					if targetURL == "" {
						c.Toast("该扩展未配置 MCP 服务地址")
						return
					}
					a.ExtWebLoginBusy.Set(true)
					go func() {
						ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
						defer cancel()
						_, err := a.SyncStore.RunMCPOAuthLogin(ctx, m.ID, targetURL, func(u string) {
							postUI(c, func() { a.openExternalURL(c, u) })
						})
						postUI(c, func() {
							a.ExtWebLoginBusy.Set(false)
							a.ExtWebLoginRev.Set(a.ExtWebLoginRev.Peek() + 1)
							if err != nil {
								c.Toast("MCP 授权失败：" + err.Error())
								return
							}
							c.Toast("MCP 授权成功，PS 悬浮窗已可调用")
							a.onExtensionLoginSuccess(c, m.ID)
						})
					}()
				})
			})
		})
	})
}

func (a *App) browseExtensionArchive(c *mui.Context) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent: a.Win,
			Title:  "选择 .hjps 扩展包",
			Filters: []mygo.FileFilter{
				{Name: "痕迹AI 扩展包 (*.hjps)", Extensions: []string{"hjps"}},
			},
		})
		if err != nil || len(paths) == 0 {
			return
		}
		postUI(c, func() {
			a.inspectAndPromptExtensionInstall(c, paths[0])
		})
	}()
}

// QueueExternalHJPS schedules a .hjps file passed via CLI/double-click to open as soon as the UI mounts.
func (a *App) QueueExternalHJPS(path string) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return
	}
	a.pendingExtMu.Lock()
	a.pendingExtPath = trimmed
	a.pendingExtMu.Unlock()
}

// OpenExternalHJPS opens a .hjps package passed from a secondary instance (double-click handoff)
// on the active UI thread, switching to Services & Extensions and showing the install modal.
func (a *App) OpenExternalHJPS(path string) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return
	}
	a.mu.Lock()
	uiCtx := a.dlUI
	a.mu.Unlock()
	if uiCtx == nil {
		a.QueueExternalHJPS(trimmed)
		return
	}
	uiCtx.Post(func() {
		a.openExternalHJPSOnUI(uiCtx, trimmed)
	})
}

func (a *App) openExternalHJPSOnUI(c *mui.Context, path string) {
	a.RefreshServices()
	a.ActiveTab.Set("services")
	a.inspectAndPromptExtensionInstall(c, path)
}

func (a *App) inspectAndPromptExtensionInstall(c *mui.Context, path string) {
	if a.SyncStore == nil {
		if c != nil {
			c.Toast("当前环境不支持安装扩展")
		}
		return
	}
	preview, err := a.SyncStore.InspectArchive(path)
	if err != nil {
		a.ExtInstallPreview.Set(nil)
		a.ExtInstallError.Set(err.Error())
		if c != nil {
			c.Toast("扩展包无效：" + err.Error())
		}
		return
	}
	a.ExtInstallError.Set("")
	a.ExtInstallPreview.Set(preview)
	a.ExtInstallOpen.Set(true)
}

func (a *App) renderExtInstallDialog(c *mui.Context) {
	AnimatedDialog(a.ExtInstallOpen, func(panel mui.Element) {
		panel.Style(s.Width(420))
		mui.Dynamic(func() {
			prev := a.ExtInstallPreview.Get()
			if prev == nil {
				return
			}
			m := prev.Manifest
			title := "安装扩展"
			btnLabel := "确认安装"
			if prev.IsUpgrade {
				title = "更新扩展"
				btnLabel = "确认更新"
			}
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
				mui.Text(title).Style(StTitle)
				renderIconButton(svgClose, "关闭", StBtnIcon, func() { a.ExtInstallOpen.Set(false) })
			})

			mui.Column().Style(StGroupSurface, s.Padding(12, 14), s.Gap(6)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
					mui.Text(m.Name).Style(s.FontSize(14), s.FontWeight(s.Semibold), s.TextColor(ColText))
					mui.Text("v" + m.Version).Style(StMeta)
					if author := strings.TrimSpace(m.Author); author != "" {
						mui.Text("· " + author).Style(StMeta)
					}
				})
				if prev.IsUpgrade && prev.ExistingVersion != "" {
					mui.Text(fmt.Sprintf("已安装 v%s → 将更新至 v%s", prev.ExistingVersion, m.Version)).Style(StMeta)
				}
				if m.Description != "" {
					mui.Text(m.Description).Style(StMuted)
				}
				if perms := m.PermissionBadges(); len(perms) > 0 {
					mui.Text("权限：" + strings.Join(perms, " · ")).Style(StMeta)
				}
			})

			if errMsg := a.ExtInstallError.Get(); errMsg != "" {
				mui.Text(errMsg).Style(s.FontSize(11), s.TextColor(ColDangerText))
			}

			mui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
				mui.Button("取消").Style(StBtnPillSecondary).OnClick(func() { a.ExtInstallOpen.Set(false) })
				mui.PrimaryButton(btnLabel).Style(StBtnPrimary).OnClick(func() {
					inst, err := a.confirmInstallExtension(c, prev)
					if err != nil {
						a.ExtInstallError.Set(err.Error())
						return
					}
					a.ExtInstallOpen.Set(false)
					if c != nil {
						c.Toast("已安装扩展：" + inst.Manifest.Name)
					}
				})
			})
		})
	})
}

func (a *App) renderExtUninstallDialog(c *mui.Context) {
	AnimatedDialog(a.ExtUninstallOpen, func(panel mui.Element) {
		panel.Style(s.Width(360))
		mui.Text("卸载扩展").Style(StTitle)
		mui.Text(func() string {
			t := a.ExtUninstallTarget.Get()
			return fmt.Sprintf("将移除「%s」扩展及其本地文件。", t.Manifest.Name)
		}).Style(StMuted)
		mui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
			mui.Button("取消").Style(StBtnPillSecondary).OnClick(func() { a.ExtUninstallOpen.Set(false) })
			mui.Button("确认卸载").Style(StBtnDangerSolid).OnClick(func() {
				t := a.ExtUninstallTarget.Peek()
				a.ExtUninstallOpen.Set(false)
				if err := a.uninstallExtension(c, t); err != nil {
					if c != nil {
						c.Toast("卸载失败：" + err.Error())
					}
					return
				}
				if c != nil {
					c.Toast("已卸载 " + t.Manifest.Name)
				}
			})
		})
	})
}

func (a *App) renderExtSkillDialog(c *mui.Context) {
	AnimatedDialog(a.ExtSkillDialogOpen, func(panel mui.Element) {
		panel.Style(s.Width(440))
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("开发 .hjps 扩展").Style(StTitle)
			renderIconButton(svgClose, "关闭", StBtnIcon, func() { a.ExtSkillDialogOpen.Set(false) })
		})
		mui.Column().Style(StGroupSurface, s.Padding(12, 14), s.Gap(6)).Children(func() {
			mui.Text("将 AI 提示词发给编程助手，即可快速生成自定义服务商、MCP 或 Photoshop 工具扩展包（.hjps）。").Style(StMuted)
			if a.SyncStore != nil && a.SyncStore.ExtensionsDir() != "" {
				mui.Text("扩展目录：" + a.SyncStore.ExtensionsDir()).Style(StPath).TooltipTruncated()
			}
		})
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			if a.SyncStore != nil && a.SyncStore.ExtensionsDir() != "" {
				mui.Button("打开扩展目录").Style(StBtnGhost).OnClick(func() {
					a.openPSFolder(c, a.SyncStore.ExtensionsDir())
				})
			} else {
				mui.Box()
			}
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Button("关闭").Style(StBtnPillSecondary).OnClick(func() { a.ExtSkillDialogOpen.Set(false) })
				mui.PrimaryButton("复制开发提示词").Style(StBtnPrimary).OnClick(func() {
					copyFn := a.writeClipboard
					if copyFn == nil {
						copyFn = func(ctx *mui.Context, text string, done func(error)) {
							if ctx != nil {
								ctx.WriteClipboardThen(text, done)
							}
						}
					}
					copyFn(c, extensionSkillPromptTemplate, func(err error) {
						if err != nil {
							if c != nil {
								c.Toast("复制失败：" + err.Error())
							}
							return
						}
						if c != nil {
							c.Toast("已复制开发提示词")
						}
					})
				})
			})
		})
	})
}
