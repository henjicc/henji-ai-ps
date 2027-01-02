package ui

import (
	"context"
	_ "embed"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
)

//go:embed extension_skill.md
var extensionSkillPromptTemplate string

// RefreshServices reloads live cloud provider enabled/API-key state, model visibility,
// and installed .hjps extensions from the shared companion config directory.
func (a *App) RefreshServices() {
	if a.SyncStore == nil {
		// Initialize defaults for test/headless mode without touching real user files.
		a.ServiceProvidersSnap.Set(a.SyncStore.LoadProviderSnapshots())
		a.ServiceHiddenImages.Set(a.SyncStore.HiddenImageModels())
		a.ServiceShownExtModels.Set(a.SyncStore.ShownExtensionModels())
		a.ServiceDisabledLLMs.Set(a.SyncStore.DisabledLLMModels())
		a.Extensions.Set(nil)
		return
	}
	a.ServiceProvidersSnap.Set(a.SyncStore.LoadProviderSnapshots())
	a.ServiceHiddenImages.Set(a.SyncStore.HiddenImageModels())
	a.ServiceShownExtModels.Set(a.SyncStore.ShownExtensionModels())
	a.ServiceDisabledLLMs.Set(a.SyncStore.DisabledLLMModels())
	a.ServiceRunningHubSite.Set(a.SyncStore.GetRunningHubSite())
	a.Extensions.Set(a.SyncStore.ListExtensions())

	// Hydrate API key draft for currently selected cloud provider.
	sec := a.ServiceSection.Peek()
	if strings.HasPrefix(sec, "prov:") {
		pid := strings.TrimPrefix(sec, "prov:")
		a.loadProviderAPIKeyDraft(pid)
	}
}

func (a *App) selectServiceSection(sec string) {
	prev := a.ServiceSection.Peek()
	if prev != sec {
		if strings.HasPrefix(prev, "ext:") {
			a.flushExtensionSettings(nil, strings.TrimPrefix(prev, "ext:"))
		} else if prev == "prov:"+companionsync.RunningHubProviderID {
			a.flushRunningHubAPIKey(nil)
		}
	}
	a.ServiceSection.Set(sec)
	a.ServiceAPIKeyReveal.Set(false)
	a.ServiceOtherModelsOpen.Set(false)
	if strings.HasPrefix(sec, "prov:") {
		pid := strings.TrimPrefix(sec, "prov:")
		a.loadProviderAPIKeyDraft(pid)
	}
}

func (a *App) setServiceAPIKeyDraftQuiet(val string) {
	a.suppressServiceKeySave = true
	defer func() { a.suppressServiceKeySave = false }()
	a.ServiceAPIKeyDraft.Set(val)
}

func (a *App) loadProviderAPIKeyDraft(pid string) {
	a.lastLoadedServiceProv = pid
	if pid == companionsync.RunningHubProviderID {
		site := companionsync.RunningHubSiteCN
		key := ""
		if a.SyncStore != nil {
			site = a.SyncStore.GetRunningHubSite()
			key = a.SyncStore.GetRunningHubAPIKey(site)
		} else {
			site = companionsync.NormalizeRunningHubSite(a.ServiceRunningHubSite.Peek())
			if a.runningHubMemKeys != nil {
				key = a.runningHubMemKeys[site]
			}
		}
		a.ServiceRunningHubSite.Set(site)
		a.runningHubLoadedKey = key
		a.setServiceAPIKeyDraftQuiet(key)
		return
	}
	key := ""
	if a.SyncStore != nil {
		key = a.SyncStore.GetAPIKey(pid)
	}
	a.setServiceAPIKeyDraftQuiet(key)
}

func (a *App) saveRunningHubAPIKeyForSite(c *mui.Context, site, val string) {
	normSite := companionsync.NormalizeRunningHubSite(site)
	if a.SyncStore != nil {
		if err := a.SyncStore.SaveRunningHubAPIKey(normSite, val); err != nil {
			if c != nil {
				c.Toast("保存密钥失败：" + err.Error())
			}
			return
		}
		if companionsync.NormalizeRunningHubSite(a.ServiceRunningHubSite.Peek()) == normSite {
			a.runningHubLoadedKey = val
		}
		a.ServiceProvidersSnap.Set(a.SyncStore.LoadProviderSnapshots())
		return
	}
	if a.runningHubMemKeys == nil {
		a.runningHubMemKeys = map[string]string{}
	}
	a.runningHubMemKeys[normSite] = strings.TrimSpace(val)
	if companionsync.NormalizeRunningHubSite(a.ServiceRunningHubSite.Peek()) == normSite {
		a.runningHubLoadedKey = val
	}
	a.refreshRunningHubMemSnapshot()
}

func (a *App) refreshRunningHubMemSnapshot() {
	activeSite := companionsync.NormalizeRunningHubSite(a.ServiceRunningHubSite.Peek())
	hasKey := false
	if a.runningHubMemKeys != nil {
		hasKey = strings.TrimSpace(a.runningHubMemKeys[activeSite]) != ""
	}
	prev := a.ServiceProvidersSnap.Peek()
	next := make(map[string]companionsync.ProviderSnapshot, len(prev)+1)
	for k, v := range prev {
		next[k] = v
	}
	cur, ok := next[companionsync.RunningHubProviderID]
	if !ok {
		cur.Enabled = true
	}
	cur.HasKey = hasKey
	next[companionsync.RunningHubProviderID] = cur
	a.ServiceProvidersSnap.Set(next)
}

func (a *App) flushRunningHubAPIKey(c *mui.Context) {
	if a.ServiceSection.Peek() != "prov:"+companionsync.RunningHubProviderID {
		return
	}
	val := a.ServiceAPIKeyDraft.Peek()
	if val == a.runningHubLoadedKey {
		return
	}
	site := companionsync.NormalizeRunningHubSite(a.ServiceRunningHubSite.Peek())
	a.saveRunningHubAPIKeyForSite(c, site, val)
}

func (a *App) switchRunningHubSite(c *mui.Context, nextSite string) {
	target := companionsync.NormalizeRunningHubSite(nextSite)
	prev := companionsync.NormalizeRunningHubSite(a.ServiceRunningHubSite.Peek())
	if target == prev {
		return
	}
	// Persist any unsaved edit to the previous site before switching so keys never cross sites.
	if a.ServiceSection.Peek() == "prov:"+companionsync.RunningHubProviderID {
		if draft := a.ServiceAPIKeyDraft.Peek(); draft != a.runningHubLoadedKey {
			a.saveRunningHubAPIKeyForSite(c, prev, draft)
		}
	}
	if a.SyncStore != nil {
		if err := a.SyncStore.SetRunningHubSite(target); err != nil {
			if c != nil {
				c.Toast("保存失败：" + err.Error())
			}
			return
		}
	}
	a.ServiceRunningHubSite.Set(target)
	nextKey := ""
	if a.SyncStore != nil {
		nextKey = a.SyncStore.GetRunningHubAPIKey(target)
	} else if a.runningHubMemKeys != nil {
		nextKey = a.runningHubMemKeys[target]
	}
	a.runningHubLoadedKey = nextKey
	a.ServiceAPIKeyReveal.Set(false)
	a.setServiceAPIKeyDraftQuiet(nextKey)
	if a.SyncStore != nil {
		a.ServiceProvidersSnap.Set(a.SyncStore.LoadProviderSnapshots())
	} else {
		a.refreshRunningHubMemSnapshot()
	}
}

func (a *App) saveCurrentProviderAPIKey(c *mui.Context, pid string) {
	if a.suppressServiceKeySave {
		return
	}
	val := a.ServiceAPIKeyDraft.Peek()
	if pid == companionsync.RunningHubProviderID {
		site := companionsync.NormalizeRunningHubSite(a.ServiceRunningHubSite.Peek())
		a.saveRunningHubAPIKeyForSite(c, site, val)
		return
	}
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
								mui.Row().Style(s.Align(s.Center), s.Gap(9), s.Grow(1), s.Width(0), s.MinWidth(0)).Children(func() {
									if ic := providerIconSVG(p.ID); ic != nil {
										mui.Image(ic).Style(s.Width(17), s.Height(17), s.NoShrink(true))
									} else if p.ShortBadge != "" {
										mui.Box().Style(
											s.Width(17), s.Height(17), s.Radius(4),
											s.Background(s.RGBA(255, 255, 255, 0.08)),
											s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
										).Children(func() {
											mui.Text(p.ShortBadge).Style(s.FontSize(10), s.FontWeight(s.Semibold), s.TextColor(ColText))
										})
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
										s.SingleLine(true),
										s.MinWidth(0),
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

					renderRailSectionLabel("扩展", nil)

					mui.Dynamic(func() {
						exts := a.Extensions.Get()
						if len(exts) == 0 {
							mui.Box().Style(s.Width(s.Fill), s.Padding(6, 10)).Children(func() {
								mui.Text("暂无扩展").Style(s.FontSize(11), s.TextColor(ColTextSubtle), s.NoWrap(true))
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
									mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0), s.MinWidth(0)).Children(func() {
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
											s.SingleLine(true),
											s.MinWidth(0),
										).TooltipTruncated()
									})
									mui.Dynamic(func() {
										_ = a.ExtWebLoginRev.Get()
										if a.isExtensionUsable(item) {
											renderDot(ColSuccess)
										} else {
											mui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(s.RGBA(255, 255, 255, 0.14)), s.NoShrink(true))
										}
									})
								})
						}
					})
				})
			})

			// Bottom pinned rail footer: Import Extension + Make Extension
			mui.Row().Style(
				s.Width(s.Fill),
				s.Padding(10),
				s.Gap(6),
				s.BorderWidth(1, 0, 0, 0),
				s.BorderColor(ColDivider),
			).Children(func() {
				mui.ButtonBase().Label("导入扩展").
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
						mui.Text("导入扩展").Style(s.NoWrap(true))
					})
				mui.ButtonBase().Label("制作扩展").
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
						mui.Text("制作扩展").Style(s.NoWrap(true))
					})
			})
		})

		// Right detail pane (keyed strictly by ServiceSection so typing/toggling never tears down the input)
		mui.ScrollView().Style(s.Grow(1), s.Width(0), s.MinWidth(0), s.Height(s.Fill)).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.MinWidth(0), s.Padding(28, 34), s.Gap(20)).Children(func() {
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
	Key           string
	FullID        string
	Name          string
	Badge         string
	Muted         bool
	DefaultHidden bool
	IsExtension   bool
}

func (a *App) renderModelToggleList(c *mui.Context, items []modelToggleItem, hiddenMap, shownMap map[string]bool) {
	mui.Column().Style(StGroupSurface).Children(func() {
		for i, item := range items {
			it := item
			if i > 0 {
				renderGroupDivider()
			}
			isOn := !hiddenMap[it.FullID]
			if it.IsExtension {
				isOn = !companionsync.IsExtensionModelHidden(it.FullID, it.DefaultHidden, hiddenMap, shownMap)
			}
			rowH := float32(44)
			nameStyle := s.Of(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText), s.SingleLine(true), s.MinWidth(0))
			if it.Muted {
				rowH = 42
				nameStyle = s.Of(s.FontSize(12), s.TextColor(ColTextMuted), s.SingleLine(true), s.MinWidth(0))
			}
			mui.Row().Key(it.Key).Style(
				s.Width(s.Fill), s.MinWidth(0), s.Height(rowH), s.NoShrink(true), s.Padding(0, 16),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10),
			).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0), s.MinWidth(0)).Children(func() {
					mui.Text(it.Name).Style(nameStyle).TooltipTruncated()
					if it.Badge != "" {
						mui.Text(it.Badge).Style(StTagMuted, s.NoWrap(true), s.NoShrink(true))
					}
				})
				renderSwitch(isOn, false, it.Name, func() {
					if it.IsExtension {
						a.toggleExtensionModel(c, it.FullID, it.DefaultHidden, !isOn)
					} else {
						a.toggleImageModel(c, it.FullID, !isOn)
					}
				})
			})
		}
	})
}

func (a *App) renderOtherModelsGroup(c *mui.Context, legacyItems []modelToggleItem, hiddenMap, shownMap map[string]bool) {
	if len(legacyItems) == 0 {
		return
	}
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
			a.renderModelToggleList(c, legacyItems, hiddenMap, shownMap)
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
						OnClick(func() {
							targetURL := spec.PortalURL
							if spec.ID == companionsync.RunningHubProviderID {
								targetURL = companionsync.RunningHubPortalURL(a.ServiceRunningHubSite.Peek())
							}
							a.openExternalURL(c, targetURL)
						}).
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

	// 2. Site switch (RunningHub only) + Flat single-layer API Key input DIRECTLY on canvas
	if spec.ID == companionsync.RunningHubProviderID {
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
			mui.Text("站点").Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextMuted))
			mui.Row().Style(StSegTrack).Children(func() {
				renderSite := func(site, label string) {
					mui.ButtonBase().Key("rh-site-"+site).Label(label).
						Style(s.Dynamic(func() s.Attr {
							if companionsync.NormalizeRunningHubSite(a.ServiceRunningHubSite.Get()) == site {
								return StSegItemActive
							}
							return StSegItem
						})).
						OnClick(func() {
							a.switchRunningHubSite(c, site)
						}).
						Children(func() { mui.Text(label) })
				}
				renderSite(companionsync.RunningHubSiteCN, "国内站")
				renderSite(companionsync.RunningHubSiteIntl, "国际站")
			})
		})
	}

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

	hasImageModels := len(spec.ImageModels) > 0
	hasLLMModels := len(spec.LLMModels) > 0
	if !hasImageModels && !hasLLMModels {
		return
	}

	// 3. Models Segmented Switch + Bulk All On / All Off (stably mounted!)
	mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
		if hasImageModels && hasLLMModels {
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
		} else if hasImageModels {
			mui.Text("图像模型").Style(StSection)
		} else {
			mui.Text("润色模型").Style(StSection)
		}

		mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
			mui.Button("全开").Style(StBtnGhost).OnClick(func() {
				if !hasImageModels || (hasLLMModels && a.ServiceSubTab.Peek() == "llm") {
					a.setAllProviderLLMModels(c, spec.ID, true)
				} else {
					a.setAllProviderImageModels(c, spec.ID, true)
				}
			})
			mui.Button("全关").Style(StBtnGhost).OnClick(func() {
				if !hasImageModels || (hasLLMModels && a.ServiceSubTab.Peek() == "llm") {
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
		if !hasImageModels || (hasLLMModels && subTab == "llm") {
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
						s.Width(s.Fill), s.MinWidth(0), s.Height(44), s.Padding(0, 16),
						s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10),
					).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0), s.MinWidth(0)).Children(func() {
							mui.Text(model.Label).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText), s.SingleLine(true), s.MinWidth(0)).TooltipTruncated()
							if model.Recommended {
								mui.Text("推荐").Style(StTagMuted, s.NoWrap(true), s.NoShrink(true))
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

		a.renderModelToggleList(c, primaryItems, hiddenMap, nil)
		a.renderOtherModelsGroup(c, legacyItems, hiddenMap, nil)
	})
}

func (a *App) renderExtensionDetail(c *mui.Context, extID string) {
	if c != nil {
		c.Post(func() {
			a.onEnterExtensionDetail(c, extID)
		})
	}
	// Key only on existence + version + installDir so typing settings, toggling enabled,
	// logging in/out, or refreshing balances never tears down input focus.
	mui.DynamicOn(func() string {
		for _, ext := range a.Extensions.Get() {
			if ext.Manifest.ID == extID {
				return ext.Manifest.ID + "@" + ext.Manifest.Version + "@" + ext.InstallDir
			}
		}
		return ""
	}, func(key string) {
		if key == "" {
			mui.Column().Style(s.Width(s.Fill), s.Padding(32, 0), s.Align(s.Center), s.Gap(10)).Children(func() {
				mui.Text("未找到该扩展").Style(StMuted)
			})
			return
		}
		ext, ok := a.findInstalledExtension(extID)
		if !ok {
			return
		}
		a.renderExtensionDetailBody(c, ext)
	})
}

func (a *App) renderExtensionDetailBody(c *mui.Context, ext companionsync.InstalledExtension) {
	m := ext.Manifest
	extID := m.ID

	// 1. Header: icon, extension name, single-line truncated description, switch, "more" menu button (⋯)
	mui.Row().Style(s.Width(s.Fill), s.MinWidth(0), s.NoShrink(true), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(14)).Children(func() {
		mui.Row().Style(s.Align(s.Center), s.Gap(13), s.Grow(1), s.Width(0), s.MinWidth(0)).Children(func() {
			mui.Box().Style(
				s.Width(42), s.Height(42), s.Radius(11),
				s.Background(s.RGBA(20, 115, 230, 0.14)),
				s.Align(s.Center), s.Justify(s.Center), s.NoShrink(true),
			).Children(func() {
				mui.Icon(svgPuzzle).Style(s.Width(20), s.Height(20), s.TextColor(ColLink))
			})
			mui.Column().Style(s.Gap(6), s.Justify(s.Center), s.Grow(1), s.Width(0), s.MinWidth(0)).Children(func() {
				mui.Text(m.Name).Style(s.Width(s.Fill), s.MinWidth(0), s.FontSize(16), s.FontWeight(s.Semibold), s.TextColor(ColText), s.SingleLine(true)).TooltipTruncated()
				if desc := strings.TrimSpace(m.Description); desc != "" {
					mui.Text(desc).Style(s.Width(s.Fill), s.MinWidth(0), s.FontSize(12), s.TextColor(ColTextMuted), s.SingleLine(true)).TooltipTruncated()
				}
			})
		})

		mui.Row().Style(s.Align(s.Center), s.Gap(8), s.NoShrink(true)).Children(func() {
			mui.Dynamic(func() {
				enabled := false
				for _, item := range a.Extensions.Get() {
					if item.Manifest.ID == extID {
						enabled = item.Enabled
						break
					}
				}
				renderSwitch(enabled, false, "启用 "+m.Name, func() {
					a.setExtensionEnabled(c, extID, !enabled)
				})
			})

			moreBtn := mui.ButtonBase().Key("ext-more-"+extID).Label("更多").Tooltip("更多").Style(StBtnIcon).Children(func() {
				mui.Icon(svgMoreHorizontal).Style(s.Width(16), s.Height(16))
			})
			moreBtn.PopoverMenuButton(func(menu *mui.Menu) {
				a.buildExtensionMoreMenu(c, menu, ext)
			}, mui.PopoverMenuButtonOptions{
				Placement: mui.Placement{Align: s.End},
				Panel:     stPopoverMenuAnim,
				Item:      stPopoverMenuItem,
				Separator: s.Of(s.Background(ColDivider), s.Margin(4, 6)),
			})
		})
	})

	// 2. Account row (shared by webLogin and OAuth extensions) or standalone status row
	authKind := extensionAuthKind(m)
	if authKind != "" {
		a.renderExtensionAccountRow(c, ext, authKind)
	} else if len(m.Contributes.ProviderActions) > 0 {
		a.renderExtensionStatusRow(c, ext)
	}

	// 3. Model list (shown when models exist or dynamic models are available; hidden when login-required & logged out & empty)
	a.renderExtensionModelsSection(c, ext)

	// 4. Tools (shown only when extension contributes tools/commands; names only)
	a.renderExtensionToolsSection(m)

	// 5. Settings (shown only when settings exist; auto-saved; advanced fields collapsed by default)
	if len(m.Settings) > 0 {
		a.renderExtensionSettingsForm(c, m)
	}
}

func (a *App) buildExtensionMoreMenu(c *mui.Context, menu *mui.Menu, ext companionsync.InstalledExtension) {
	styleContextMenu(menu)
	m := ext.Manifest
	hasAction := false
	if strings.HasPrefix(m.Homepage, "http://") || strings.HasPrefix(m.Homepage, "https://") {
		menu.Item("访问主页").OnClick(func() {
			a.openExternalURL(c, m.Homepage)
		})
		hasAction = true
	}
	if ext.InstallDir != "" {
		menu.Item("打开所在文件夹").OnClick(func() {
			a.openPSFolder(c, ext.InstallDir)
		})
		hasAction = true
	}
	if hasAction {
		menu.Separator()
	}
	ver := strings.TrimPrefix(strings.TrimSpace(m.Version), "v")
	if ver == "" {
		ver = m.Version
	}
	menu.Item("版本 " + ver).Disabled(true)
	menu.Separator()
	menu.Item("卸载").Danger().OnClick(func() {
		a.ExtUninstallTarget.Set(ext)
		a.ExtUninstallOpen.Set(true)
	})
}

func extensionAccountTitle(m companionsync.ExtensionManifest) string {
	raw := ""
	if m.Contributes.Provider != nil {
		raw = strings.TrimSpace(m.Contributes.Provider.Name)
	}
	if raw == "" {
		raw = strings.TrimSpace(m.Name)
	}
	cleaned := cleanServiceDisplayName(raw)
	if cleaned == "" {
		return "账号"
	}
	if strings.HasSuffix(cleaned, "账号") {
		return cleaned
	}
	return cleaned + "账号"
}

func cleanServiceDisplayName(name string) string {
	parts := strings.Fields(strings.TrimSpace(name))
	if len(parts) == 0 {
		return ""
	}
	kept := make([]string, 0, len(parts))
	for _, p := range parts {
		if strings.EqualFold(p, "mcp") || strings.EqualFold(p, "oauth") {
			continue
		}
		kept = append(kept, p)
	}
	return strings.TrimSpace(strings.Join(kept, " "))
}

func isBalanceLabel(label string) bool {
	lower := strings.ToLower(strings.TrimSpace(label))
	for _, kw := range []string{"余额", "积分", "点数", "额度", "balance", "credit", "quota", "tapies"} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func formatDetailPair(d extProviderActionDetail) string {
	l := strings.TrimSpace(d.Label)
	v := strings.TrimSpace(d.Value)
	switch {
	case l != "" && v != "":
		return l + " " + v
	case v != "":
		return v
	default:
		return l
	}
}

func extractInlineActionSummary(details []extProviderActionDetail, msg string) (inline string, extra []extProviderActionDetail) {
	if len(details) == 0 {
		return sanitizeUserMessage(msg, ""), nil
	}
	pickIdx := -1
	for i, d := range details {
		if isBalanceLabel(d.Label) {
			pickIdx = i
			break
		}
	}
	if pickIdx < 0 {
		pickIdx = 0
	}
	inline = formatDetailPair(details[pickIdx])
	if len(details) > 1 {
		extra = make([]extProviderActionDetail, 0, len(details)-1)
		for i, d := range details {
			if i == pickIdx {
				continue
			}
			extra = append(extra, d)
		}
	}
	return inline, extra
}

func (a *App) renderExtensionAccountRow(c *mui.Context, ext companionsync.InstalledExtension, authKind string) {
	m := ext.Manifest
	extID := m.ID
	accountLabel := extensionAccountTitle(m)
	hasActions := len(m.Contributes.ProviderActions) > 0

	mui.Dynamic(func() {
		_ = a.ExtWebLoginRev.Get()
		_ = a.ExtRuntimeRev.Get()
		anyBusy := a.ExtWebLoginBusy.Get()
		loginID := ""
		if a.ExtLoginExtID != nil {
			loginID = a.ExtLoginExtID.Get()
		}
		thisLoggingIn := anyBusy && (loginID == "" || strings.EqualFold(loginID, extID))
		enabled := false
		for _, item := range a.Extensions.Get() {
			if item.Manifest.ID == extID {
				enabled = item.Enabled
				break
			}
		}
		loggedIn := a.isExtensionLoggedIn(m)
		_, actionBusy, _, details, actionMsg := a.extensionRuntimeSnapshotFull(extID)
		var inlineSummary string
		var extraDetails []extProviderActionDetail
		if loggedIn && hasActions {
			inlineSummary, extraDetails = extractInlineActionSummary(details, actionMsg)
		}

		mui.Column().Style(StGroupSurface, s.MinWidth(0), s.NoShrink(true)).Children(func() {
			mui.Row().Style(
				s.Width(s.Fill), s.MinWidth(0), s.MinHeight(50), s.Padding(10, 16),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
			).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0), s.MinWidth(0)).Children(func() {
					mui.Text(accountLabel).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText), s.SingleLine(true), s.MinWidth(0)).TooltipTruncated()
					if loggedIn {
						mui.Row().Style(s.Align(s.Center), s.Gap(5), s.NoShrink(true)).Children(func() {
							renderDot(ColSuccess)
							mui.Text("已登录").Style(s.FontSize(11), s.TextColor(ColTextMuted), s.NoWrap(true))
						})
						if inlineSummary != "" {
							mui.Text(inlineSummary).Style(s.FontSize(12), s.TextColor(ColTextMuted), s.SingleLine(true), s.MinWidth(0)).TooltipTruncated()
						}
						if hasActions {
							mui.ButtonBase().
								Key("ext-refresh-action-"+extID).
								Label("刷新").
								Tooltip("刷新").
								Disabled(!enabled || actionBusy).
								Style(StBtnIcon, s.Width(24), s.Height(24), s.Radius(6)).
								OnClick(func() {
									a.runExtensionProviderActions(c, extID, false)
								}).
								Children(func() {
									if actionBusy {
										renderSmallSpinner(13, ColTextMuted)
									} else {
										mui.Icon(svgRefresh).Style(s.Width(13), s.Height(13))
									}
								})
						}
					}
				})

				mui.Row().Style(s.Align(s.Center), s.Gap(6), s.NoShrink(true)).Children(func() {
					switch {
					case thisLoggingIn:
						mui.Button("取消").Style(StBtnGhost, s.Height(28)).OnClick(func() {
							a.cancelExtensionLogin(c)
						})
						mui.ButtonBase().
							Key("ext-login-busy-"+extID).
							Label("登录中").
							Disabled(true).
							Style(StBtnCardPrimary, s.Align(s.Center), s.Gap(6)).
							Children(func() {
								renderSmallSpinner(12, ColOnAccent)
								mui.Text("登录中").Style(s.NoWrap(true))
							})
					case loggedIn:
						mui.Button("退出登录").Style(StBtnGhost, s.Height(28)).Disabled(anyBusy).OnClick(func() {
							a.logoutExtension(c, m, authKind)
						})
					default:
						mui.PrimaryButton("登录").Style(StBtnCardPrimary).Disabled(anyBusy).OnClick(func() {
							a.launchExtensionLogin(c, m, authKind)
						})
					}
				})
			})

			if loggedIn && len(extraDetails) > 0 {
				for _, d := range extraDetails {
					renderGroupDivider()
					mui.Row().Style(
						s.Width(s.Fill), s.MinWidth(0), s.MinHeight(40), s.Padding(8, 16),
						s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
					).Children(func() {
						mui.Text(d.Label).Style(s.FontSize(12), s.TextColor(ColTextMuted), s.SingleLine(true), s.MinWidth(0), s.MaxWidth(s.Percent(45))).TooltipTruncated()
						mui.Text(d.Value).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText), s.SingleLine(true), s.MinWidth(0)).TooltipTruncated()
					})
				}
			}
		})
	})
}

func (a *App) renderExtensionStatusRow(c *mui.Context, ext companionsync.InstalledExtension) {
	m := ext.Manifest
	extID := m.ID
	mui.Dynamic(func() {
		_ = a.ExtRuntimeRev.Get()
		_ = a.ExtWebLoginRev.Get()
		enabled := false
		for _, item := range a.Extensions.Get() {
			if item.Manifest.ID == extID {
				enabled = item.Enabled
				break
			}
		}
		if extensionNeedsLogin(m) && !a.isExtensionLoggedIn(m) {
			return
		}
		_, actionBusy, _, details, actionMsg := a.extensionRuntimeSnapshotFull(extID)
		inlineSummary, extraDetails := extractInlineActionSummary(details, actionMsg)

		mui.Column().Style(StGroupSurface, s.MinWidth(0), s.NoShrink(true)).Children(func() {
			mui.Row().Style(
				s.Width(s.Fill), s.MinWidth(0), s.MinHeight(46), s.Padding(9, 16),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
			).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0), s.MinWidth(0)).Children(func() {
					text := inlineSummary
					col := ColText
					if text == "" {
						col = ColTextMuted
						if actionBusy {
							text = "正在获取状态…"
						} else {
							text = "状态"
						}
					}
					mui.Text(text).Style(s.Width(s.Fill), s.MinWidth(0), s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(col), s.SingleLine(true)).TooltipTruncated()
				})
				mui.ButtonBase().
					Key("ext-refresh-status-"+extID).
					Label("刷新").
					Tooltip("刷新").
					Disabled(!enabled || actionBusy).
					Style(StBtnIcon, s.Width(26), s.Height(26), s.Radius(6)).
					OnClick(func() {
						a.runExtensionProviderActions(c, extID, false)
					}).
					Children(func() {
						if actionBusy {
							renderSmallSpinner(13, ColTextMuted)
						} else {
							mui.Icon(svgRefresh).Style(s.Width(14), s.Height(14))
						}
					})
			})

			for _, d := range extraDetails {
				renderGroupDivider()
				mui.Row().Style(
					s.Width(s.Fill), s.MinWidth(0), s.MinHeight(40), s.Padding(8, 16),
					s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(12),
				).Children(func() {
					mui.Text(d.Label).Style(s.FontSize(12), s.TextColor(ColTextMuted), s.SingleLine(true), s.MinWidth(0), s.MaxWidth(s.Percent(45))).TooltipTruncated()
					mui.Text(d.Value).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText), s.SingleLine(true), s.MinWidth(0)).TooltipTruncated()
				})
			}
		})
	})
}

func (a *App) launchExtensionLogin(c *mui.Context, m companionsync.ExtensionManifest, authKind string) {
	if authKind == "webLogin" {
		a.launchExtensionWebLogin(c, m)
		return
	}
	a.launchExtensionOAuthLogin(c, m)
}

func (a *App) launchExtensionOAuthLogin(c *mui.Context, m companionsync.ExtensionManifest) {
	if a.SyncStore == nil {
		return
	}
	a.flushExtensionSettings(c, m.ID)
	targetURL := strings.TrimSpace(m.Auth.LoginURL)
	if cfg := a.SyncStore.GetExtensionConfig(m.ID); cfg != nil {
		if customURL := strings.TrimSpace(cfg["mcpUrl"]); customURL != "" {
			targetURL = customURL
		}
	}
	if targetURL == "" {
		a.uiToast(c, "无法打开登录页面", "error")
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	if !a.beginExtensionLogin(m.ID, cancel) {
		cancel()
		return
	}
	go func() {
		defer cancel()
		_, err := a.SyncStore.RunMCPOAuthLogin(ctx, m.ID, targetURL, func(u string) {
			postUI(c, func() { a.openExternalURL(c, u) })
		})
		a.finishExtensionLogin(c, m.ID)
		postUI(c, func() {
			if err != nil {
				if msg := friendlyLoginError(err); msg != "" {
					a.uiToast(c, msg, "error")
				}
				return
			}
			a.uiToast(c, "登录成功", "success")
			a.onExtensionLoginSuccess(c, m.ID)
		})
	}()
}

func (a *App) renderExtensionModelsSection(c *mui.Context, ext companionsync.InstalledExtension) {
	m := ext.Manifest
	extID := m.ID
	isDynamic := isDynamicModelsManifest(m)
	needsLogin := extensionNeedsLogin(m)
	mui.Dynamic(func() {
		_ = a.ExtRuntimeRev.Get()
		_ = a.ExtWebLoginRev.Get()
		hiddenMap := a.ServiceHiddenImages.Get()
		shownMap := a.ServiceShownExtModels.Get()
		enabled := false
		for _, item := range a.Extensions.Get() {
			if item.Manifest.ID == extID {
				enabled = item.Enabled
				break
			}
		}
		merged := a.mergedExtensionModels(ext)
		if !isDynamic && len(merged) == 0 {
			return
		}
		if needsLogin && !a.isExtensionLoggedIn(m) && len(merged) == 0 {
			return
		}
		modelsLoading, _, _, _ := a.extensionRuntimeSnapshot(extID)

		mui.Column().Style(s.Width(s.Fill), s.MinWidth(0), s.NoShrink(true), s.Gap(10)).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(4)).Children(func() {
					mui.Text("模型").Style(StSection)
					if isDynamic {
						mui.ButtonBase().
							Key("ext-refresh-models-"+extID).
							Label("刷新模型列表").
							Tooltip("刷新模型列表").
							Disabled(!enabled || modelsLoading).
							Style(StBtnIcon).
							OnClick(func() {
								a.refreshExtensionModelsAsync(c, extID)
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
							a.setAllExtensionModels(c, extID, merged, true)
						})
						mui.Button("全关").Style(StBtnGhost).OnClick(func() {
							a.setAllExtensionModels(c, extID, merged, false)
						})
					})
				}
			})

			if len(merged) == 0 {
				emptyText := "暂无模型"
				if modelsLoading {
					emptyText = "正在获取模型…"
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

			var primaryItems, legacyItems []modelToggleItem
			for _, model := range merged {
				it := modelToggleItem{
					FullID:        companionsync.ExtensionModelFullID(extID, model.ID),
					Name:          model.Name,
					Badge:         extensionModelKindLabel(model.Kind),
					DefaultHidden: model.DefaultHidden,
					IsExtension:   true,
				}
				if model.DefaultHidden {
					it.Key = "ext-model-legacy-" + extID + "-" + model.ID
					it.Muted = true
					legacyItems = append(legacyItems, it)
				} else {
					it.Key = "ext-model-" + extID + "-" + model.ID
					primaryItems = append(primaryItems, it)
				}
			}
			if len(primaryItems) > 0 {
				a.renderModelToggleList(c, primaryItems, hiddenMap, shownMap)
			}
			a.renderOtherModelsGroup(c, legacyItems, hiddenMap, shownMap)
		})
	})
}

func (a *App) renderExtensionToolsSection(m companionsync.ExtensionManifest) {
	names := make([]string, 0, len(m.Contributes.Tools)+len(m.Contributes.Commands))
	for _, t := range m.Contributes.Tools {
		if n := strings.TrimSpace(t.Name); n != "" {
			names = append(names, n)
		}
	}
	for _, cmd := range m.Contributes.Commands {
		if n := strings.TrimSpace(cmd.Name); n != "" {
			names = append(names, n)
		}
	}
	if len(names) == 0 {
		return
	}

	mui.Column().Style(s.Width(s.Fill), s.MinWidth(0), s.NoShrink(true), s.Gap(10)).Children(func() {
		mui.Text("工具").Style(StSection)
		mui.Column().Style(StGroupSurface, s.MinWidth(0)).Children(func() {
			for i, name := range names {
				if i > 0 {
					renderGroupDivider()
				}
				mui.Row().Style(
					s.Width(s.Fill), s.MinWidth(0), s.Height(42), s.NoShrink(true), s.Padding(0, 16),
					s.Align(s.Center),
				).Children(func() {
					mui.Text(name).Style(s.Grow(1), s.Width(0), s.MinWidth(0), s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColText), s.SingleLine(true)).TooltipTruncated()
				})
			}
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

func (a *App) extAdvancedOpenSignal(extID string) *mui.Signal[bool] {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	if a.ExtAdvancedOpen == nil {
		a.ExtAdvancedOpen = map[string]*mui.Signal[bool]{}
	}
	if sig, ok := a.ExtAdvancedOpen[cleanID]; ok {
		return sig
	}
	sig := mui.NewSignal(false)
	a.ExtAdvancedOpen[cleanID] = sig
	return sig
}

func (a *App) renderExtensionSettingField(c *mui.Context, m companionsync.ExtensionManifest, field companionsync.ExtensionSettingField) {
	draft := a.extDraftSignal(m.ID, field)
	isSecret := field.Secret || strings.EqualFold(field.Type, "password")
	placeholder := field.Placeholder
	if placeholder == "" {
		placeholder = "输入 " + field.Label
	}

	mui.Column().Key("ext-setting-"+m.ID+"-"+field.ID).Style(s.Width(s.Fill), s.MinWidth(0), s.Gap(6)).Children(func() {
		if strings.EqualFold(field.Type, "boolean") {
			mui.Row().Style(
				s.Width(s.Fill), s.MinWidth(0), s.MinHeight(38), s.Padding(0, 2),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10),
			).Children(func() {
				mui.Text(field.Label).Style(s.Grow(1), s.Width(0), s.MinWidth(0), s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextMuted), s.SingleLine(true)).TooltipTruncated()
				mui.Dynamic(func() {
					on := strings.EqualFold(strings.TrimSpace(draft.Get()), "true")
					renderSwitch(on, false, field.Label, func() {
						if on {
							draft.Set("false")
						} else {
							draft.Set("true")
						}
						a.scheduleExtensionSettingsSave(c, m)
						a.flushExtensionSettings(c, m.ID)
					})
				})
			})
			return
		}

		mui.Text(field.Label).Style(s.Width(s.Fill), s.MinWidth(0), s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(ColTextMuted), s.SingleLine(true)).TooltipTruncated()
		if isSecret {
			reveal := a.extRevealSignal(m.ID, field.ID)
			renderFlatSecretInput(draft, reveal, placeholder, func() {
				a.scheduleExtensionSettingsSave(c, m)
			})
			return
		}
		if strings.EqualFold(field.Type, "select") && len(field.Options) > 0 {
			values := make([]string, 0, len(field.Options))
			labels := make(map[string]string, len(field.Options))
			for _, opt := range field.Options {
				if opt.Value == "" && strings.TrimSpace(opt.Label) == "" {
					continue
				}
				if _, dup := labels[opt.Value]; dup {
					continue
				}
				values = append(values, opt.Value)
				labels[opt.Value] = opt.DisplayLabel()
			}
			if len(values) > 0 {
				if cur := draft.Peek(); cur != "" {
					if _, known := labels[cur]; !known {
						values = append([]string{cur}, values...)
						labels[cur] = cur
					}
				}
				mui.SelectNamed(draft, values, func(v string) string {
					if lbl, ok := labels[v]; ok {
						return lbl
					}
					return v
				}).
					Label(field.Label).
					Style(s.Width(s.Fill), s.Height(36), mui.Animate(trControl)).
					OnChange(func() {
						a.scheduleExtensionSettingsSave(c, m)
						a.flushExtensionSettings(c, m.ID)
					})
				return
			}
		}
		mui.TextInput(draft).
			Placeholder(placeholder).
			OnChange(func() { a.scheduleExtensionSettingsSave(c, m) }).
			OnSubmit(func() {
				a.scheduleExtensionSettingsSave(c, m)
				a.flushExtensionSettings(c, m.ID)
			}).
			Style(StFlatInput, s.Width(s.Fill))
	})
}

func (a *App) renderExtensionSettingsForm(c *mui.Context, m companionsync.ExtensionManifest) {
	var basicFields, advancedFields []companionsync.ExtensionSettingField
	for _, f := range m.Settings {
		if f.Advanced {
			advancedFields = append(advancedFields, f)
		} else {
			basicFields = append(basicFields, f)
		}
	}
	if len(basicFields) == 0 && len(advancedFields) == 0 {
		return
	}

	mui.Column().Style(s.Width(s.Fill), s.MinWidth(0), s.NoShrink(true), s.Gap(12)).Children(func() {
		if len(basicFields) > 0 {
			mui.Text("设置").Style(StSection)
			for _, f := range basicFields {
				a.renderExtensionSettingField(c, m, f)
			}
		}

		if len(advancedFields) > 0 {
			advOpen := a.extAdvancedOpenSignal(m.ID)
			mui.Column().Style(s.Width(s.Fill), s.MinWidth(0), s.Gap(10)).Children(func() {
				mui.ButtonBase().Key("ext-adv-toggle-"+m.ID).Label("高级设置").
					Style(
						s.AlignSelf(s.Start), s.Justify(s.Start), s.Align(s.Center),
						s.Gap(6), s.Padding(4, 6, 4, 0),
						s.Background(s.Transparent), s.TextColor(ColTextSubtle),
						s.Cursor(s.CursorPointer), s.Hover(s.TextColor(ColTextMuted)),
						s.Pressed(s.TextColor(ColText)),
						mui.Animate(trControl),
					).
					OnClick(func() { advOpen.Set(!advOpen.Peek()) }).
					Children(func() {
						mui.Icon(svgChevronRight).Style(
							s.Width(13), s.Height(13), s.NoShrink(true),
							s.Rotate(func() float32 {
								if advOpen.Get() {
									return 90
								}
								return 0
							}),
							mui.Animate(trRotate),
						)
						mui.Text("高级设置").Style(s.FontSize(11), s.FontWeight(s.Medium), s.NoWrap(true))
					})
				mui.Dynamic(func() {
					if !advOpen.Get() {
						return
					}
					mui.Column().Style(s.Width(s.Fill), s.MinWidth(0), s.Gap(12)).Children(func() {
						for _, f := range advancedFields {
							a.renderExtensionSettingField(c, m, f)
						}
					})
				})
			})
		}
	})
}

func (a *App) browseExtensionArchive(c *mui.Context) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent: a.Win,
			Title:  "选择扩展包",
			Filters: []mygo.FileFilter{
				{Name: "扩展包 (*.hjps)", Extensions: []string{"hjps"}},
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
			c.Toast("当前暂不支持安装扩展")
		}
		return
	}
	preview, err := a.SyncStore.InspectArchive(path)
	if err != nil {
		a.ExtInstallPreview.Set(nil)
		a.ExtInstallError.Set(err.Error())
		if c != nil {
			c.Toast("无法读取扩展包：" + err.Error())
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

			mui.Column().Style(StGroupSurface, s.Padding(12, 14), s.Gap(8)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
					mui.Text(m.Name).Style(s.FontSize(14), s.FontWeight(s.Semibold), s.TextColor(ColText), s.NoWrap(true)).TooltipTruncated()
					if !prev.IsUpgrade && strings.TrimSpace(m.Version) != "" {
						mui.Text("v" + strings.TrimPrefix(strings.TrimSpace(m.Version), "v")).Style(StMeta, s.NoShrink(true))
					}
				})
				if prev.IsUpgrade && prev.ExistingVersion != "" {
					fromVer := strings.TrimPrefix(strings.TrimSpace(prev.ExistingVersion), "v")
					toVer := strings.TrimPrefix(strings.TrimSpace(m.Version), "v")
					mui.Text(fmt.Sprintf("从 %s 更新到 %s", fromVer, toVer)).Style(StMeta)
				}
				if desc := strings.TrimSpace(m.Description); desc != "" {
					mui.Text(desc).Style(StMuted)
				}
				if permLines := m.HumanPermissionLines(); len(permLines) > 0 {
					mui.Column().Style(s.Width(s.Fill), s.Gap(4), s.Padding(4, 0, 0, 0)).Children(func() {
						for _, line := range permLines {
							mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
								renderDot(ColTextSubtle)
								mui.Text(line).Style(s.FontSize(12), s.TextColor(ColTextMuted))
							})
						}
					})
				}
			})

			if errMsg := a.ExtInstallError.Get(); errMsg != "" {
				mui.Text(errMsg).Style(s.FontSize(11), s.TextColor(ColDangerText))
			}

			mui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
				mui.Button("取消").Style(StBtnPillSecondary).OnClick(func() { a.ExtInstallOpen.Set(false) })
				mui.PrimaryButton(btnLabel).Style(StBtnPrimary).OnClick(func() {
					isUpgrade := prev.IsUpgrade
					inst, err := a.confirmInstallExtension(c, prev)
					if err != nil {
						a.ExtInstallError.Set(err.Error())
						return
					}
					a.ExtInstallOpen.Set(false)
					if c != nil {
						if isUpgrade {
							c.Toast("已更新 " + inst.Manifest.Name)
						} else {
							c.Toast("已安装 " + inst.Manifest.Name)
						}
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
			return fmt.Sprintf("卸载后将移除「%s」及其本地数据。", t.Manifest.Name)
		}).Style(StMuted)
		mui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
			mui.Button("取消").Style(StBtnPillSecondary).OnClick(func() { a.ExtUninstallOpen.Set(false) })
			mui.Button("确认卸载").Style(StBtnDangerSolid).OnClick(func() {
				t := a.ExtUninstallTarget.Peek()
				a.ExtUninstallOpen.Set(false)
				if err := a.uninstallExtension(c, t); err != nil {
					if c != nil {
						c.Toast("卸载失败，请重试")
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
			mui.Text("制作扩展").Style(StTitle)
			renderIconButton(svgClose, "关闭", StBtnIcon, func() { a.ExtSkillDialogOpen.Set(false) })
		})
		mui.Column().Style(StGroupSurface, s.Padding(12, 14), s.Gap(6)).Children(func() {
			mui.Text("复制提示词发给 AI，描述你想要的功能，生成后直接拖入窗口安装。").Style(StMuted)
			if a.SyncStore != nil && a.SyncStore.ExtensionsDir() != "" {
				mui.Text("扩展文件夹：" + a.SyncStore.ExtensionsDir()).Style(StPath).TooltipTruncated()
			}
		})
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			if a.SyncStore != nil && a.SyncStore.ExtensionsDir() != "" {
				mui.Button("打开文件夹").Style(StBtnGhost).OnClick(func() {
					a.openPSFolder(c, a.SyncStore.ExtensionsDir())
				})
			} else {
				mui.Box()
			}
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Button("关闭").Style(StBtnPillSecondary).OnClick(func() { a.ExtSkillDialogOpen.Set(false) })
				mui.PrimaryButton("复制提示词").Style(StBtnPrimary).OnClick(func() {
					copyFn := a.writeClipboard
					if copyFn == nil {
						copyFn = func(ctx *mui.Context, text string, done func(error)) {
							if ctx != nil {
								ctx.WriteClipboardThen(text, done)
							}
						}
					}
					copyFn(c, strings.TrimSpace(extensionSkillPromptTemplate), func(err error) {
						if err != nil {
							if c != nil {
								c.Toast("复制失败，请重试")
							}
							return
						}
						if c != nil {
							c.Toast("已复制提示词")
						}
					})
				})
			})
		})
	})
}
