package ui

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/bridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
	"github.com/henjicc/henji-ai-ps/installer/internal/userprefs"
)

func (a *App) renderModelsModule(c *mui.Context) {
	// 1. Unified 48px draggable header
	renderModuleHeader(c, "工作流与模型", func() {
		mui.Select(a.MirrorChoice, mirrorLabels).
			Style(s.Width(164), s.Height(28), mui.Animate(trControl)).
			Tooltip("优先下载镜像，失败时自动切换备用源")
		mui.Button("搭建指南").Style(StBtnSecondary).
			Tooltip("查看自定义工作流与 PS 联动的节点配置要点").
			OnClick(func() { a.ComfyGuideOpen.Set(true) })
		mui.Button("刷新").Style(StBtnSecondary).
			Tooltip("重新扫描本机与外部挂载的模型权重").
			OnClick(func() {
				a.RefreshWorkflowMatches()
				c.Toast("已重新核对权重")
			})
	})

	// 2. Master-detail split workspace
	mui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		// Left Master Workflow List (8 official models with at-a-glance readiness)
		mui.ScrollView().Style(
			s.Width(232), s.Height(s.Fill),
			s.Background(ColHeaderFooter),
			s.BorderWidth(0, 1, 0, 0), s.BorderColor(ColDivider),
		).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Padding(10), s.Gap(3)).Children(func() {
				mui.Dynamic(func() {
					selID := a.SelectedWfID.Get()
					pubMap := a.PublishedWfs.Get()
					readinessMap := a.WorkflowReadiness.Get()
					hasComfy := a.ComfyInstance.Get() != nil

					for _, wf := range a.ManifestData.Workflows {
						item := wf
						active := item.ID == selID
						rowBg := s.Transparent
						if active {
							rowBg = ColCard
						}
						r := readinessMap[item.ID]
						rowEl := mui.Column().
							Style(
								s.Width(s.Fill),
								s.Padding(8, 10),
								s.Gap(3),
								s.Radius(6),
								s.Background(rowBg),
								s.Cursor(s.CursorPointer),
								s.Hover(s.Background(ColCard)),
								mui.Animate(trControl),
							).
							OnClick(func() {
								a.SelectedWfID.Set(item.ID)
								a.RefreshWorkflowMatches()
							})
						rowEl.PopoverMenu(func(m *mui.Menu) {
							a.buildWorkflowContextMenu(c, m, item)
						})
						rowEl.Children(func() {
								titleCol := ColTextMuted
								if active {
									titleCol = ColText
								}
								mui.Text(item.Name).
									Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(titleCol), s.NoWrap(true)).
									TooltipTruncated()

								mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
									subMeta := fmt.Sprintf("%dG", item.MinVramGB)
									if len(item.Tags) > 0 {
										subMeta = fmt.Sprintf("%s · %dG", item.Tags[0], item.MinVramGB)
									}
									mui.Text(subMeta).Style(StMeta)

									if pubMap[item.ID] {
										renderStatusInline(ColSuccess, "已同步")
									} else if hasComfy {
										if r.TotalReq > 0 && r.MissingReq == 0 && r.FuzzyReq == 0 {
											renderStatusInline(ColSuccess, "就绪")
										} else if r.MissingReq == 0 && r.FuzzyReq > 0 {
											renderStatusInline(ColWarning, "待确认")
										} else if r.MissingReq > 0 {
											mui.Text(fmt.Sprintf("缺 %d 项", r.MissingReq)).Style(StMeta)
										}
									}
								})
							})
					}
				})
			})
		})

		// Right Detail & 3-Tier Model List
		mui.ScrollView().Style(s.Grow(1), s.Width(0), s.Height(s.Fill)).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Padding(18, 22), s.Gap(14)).Children(func() {
				mui.Dynamic(func() {
					_ = a.SelectedWfID.Get()
					wf := a.currentWorkflow()
					if wf == nil {
						mui.Text("暂无工作流模板").Style(StMuted)
						return
					}
					matches := a.SlotMatches.Get()
					comfyInst := a.ComfyInstance.Get()
					pubMap := a.PublishedWfs.Get()
					localSt := a.LocalWfStatus.Get()[wf.ID]
					_, _, bannerFuzzyCnt, bannerMissingBytes := summarizeSlots(matches)
					bannerAllReady := comfyInst != nil && comfyInst.HenjiccInstalled && bannerFuzzyCnt == 0 && bannerMissingBytes == 0
					bannerGateTip := ""
					if comfyInst != nil && !comfyInst.HenjiccInstalled {
						bannerGateTip = "请先安装 ComfyUI-Henjicc 节点"
					} else if bannerFuzzyCnt > 0 || bannerMissingBytes > 0 {
						bannerGateTip = "请先补齐或确认必选模型权重"
					}

					if comfyInst == nil {
						mui.Row().Style(StNoticeSubtle, s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
							renderStatusInline(ColWarning, "请先接入 ComfyUI 目录")
							mui.Button("去接入").Style(StBtnSecondary).OnClick(func() {
								a.ActiveTab.Set("comfy")
								if a.OnboardingStep.Peek() > 0 {
									a.OnboardingStep.Set(3)
								}
							})
						})
					} else if localSt.UpdateAvailable {
						mui.Row().Style(StNoticeSubtle, s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
							if localSt.UserModified {
								renderStatusInline(ColLink, fmt.Sprintf("官方模板有新版 v%d（已保留你的修改）", localSt.LatestVersion))
								mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
									mui.Button("预览新版").Style(StBtnSecondary).
										Tooltip("独立打开官方新版模板，不影响你的原工作流").
										Disabled(a.ModelsBusy.Get()).
										OnClick(func() { a.previewUpdatedTemplate(c, *wf, matches) })
									updateTip := "先备份当前文件到 痕迹AI/备份/，再替换为官方新版并同步到 PS"
									if !bannerAllReady && bannerGateTip != "" {
										updateTip = bannerGateTip
									}
									mui.Button("备份并更新同步").Style(StBtnSecondary).
										Tooltip(updateTip).
										Disabled(a.ModelsBusy.Get() || !bannerAllReady).
										OnClick(func() { a.resetWorkflowToOfficial(c, *wf, matches) })
								})
							} else {
								renderStatusInline(ColLink, fmt.Sprintf("官方模板可升级至 v%d", localSt.LatestVersion))
								updateTip := "升级本地工作流并同步最新模板到 PS"
								if !bannerAllReady && bannerGateTip != "" {
									updateTip = bannerGateTip
								}
								mui.Button("更新并同步").Style(StBtnSecondary).
									Tooltip(updateTip).
									Disabled(a.ModelsBusy.Get() || !bannerAllReady).
									OnClick(func() { a.resetWorkflowToOfficial(c, *wf, matches) })
							}
						})
					}

					// Borderless airy workflow heading with official full model name & concise spec tags
					mui.Column().Style(s.Width(s.Fill), s.Gap(5)).Children(func() {
						mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
							mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
								mui.Text(wf.Name).Style(s.Of(StTitle, s.NoWrap(true))).TooltipTruncated()
								mui.Text(fmt.Sprintf("≥ %d GB", wf.MinVramGB)).Style(StTagMuted)
								if len(wf.Tags) > 1 {
									mui.Text(wf.Tags[1]).Style(StTagMuted)
								}
							})
							if pubMap[wf.ID] {
								if localSt.UserModified {
									renderStatusInline(ColSuccess, "已同步 · 已自定义")
								} else {
									renderStatusInline(ColSuccess, "已同步到 PS")
								}
							} else if localSt.Exists && localSt.UserModified {
								renderStatusInline(ColWarning, "本地已修改")
							}
						})
						mui.Text(wf.Summary).Style(StMuted)
					})

					renderDivider()

					readyReq, totalReq, _, _ := summarizeSlots(matches)
					mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
						mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
							mui.Text("模型权重").Style(StSection)
							if dlRoot, isShared := resolveDownloadModelsRoot(comfyInst); isShared {
								mui.Text("存入共享目录").Style(StTagMuted).Tooltip("新下载权重将保存至：" + dlRoot)
							}
						})
						mui.Text(fmt.Sprintf("%d/%d 就绪", readyReq, totalReq)).Style(StMeta)
					})

					mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
						for _, sm := range matches {
							a.renderModelSlotCard(c, *wf, sm, comfyInst != nil)
						}
					})
				})
			})
		})
	})

	// 3. Calm dual-exit footer (Download missing + Open in ComfyUI + Sync/Update to PS)
	footerEl := mui.Row().Style(StModuleFooter)
	footerEl.Children(func() {
		mui.Text(func() string {
			_ = a.SelectedWfID.Get()
			wf := a.currentWorkflow()
			matches := a.SlotMatches.Get()
			inst := a.ComfyInstance.Get()
			pubMap := a.PublishedWfs.Get()
			localMap := a.LocalWfStatus.Get()
			_, _, fuzzyCnt, missingBytes := summarizeSlots(matches)
			if inst == nil {
				return "接入 ComfyUI 后自动核对本机权重"
			}
			if missingBytes > 0 {
				return fmt.Sprintf("缺少必选权重 · 约 %s", formatBytesGB(missingBytes))
			}
			if fuzzyCnt > 0 {
				return fmt.Sprintf("有 %d 项同类权重待确认", fuzzyCnt)
			}
			if !inst.HenjiccInstalled {
				return "请先安装 ComfyUI-Henjicc 节点"
			}
			if wf != nil && pubMap[wf.ID] && !localMap[wf.ID].UpdateAvailable {
				return "已同步到 PS · 右键左侧列表可重新同步"
			}
			return "权重与节点已就绪"
		}).Style(StMeta)

		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			mui.Dynamic(func() {
				_ = a.SelectedWfID.Get()
				wf := a.currentWorkflow()
				matches := a.SlotMatches.Get()
				inst := a.ComfyInstance.Get()
				pubMap := a.PublishedWfs.Get()
				localMap := a.LocalWfStatus.Get()
				comfyOK := inst != nil
				nodeOK := comfyOK && inst.HenjiccInstalled
				busy := a.ModelsBusy.Get()
				_, _, fuzzyCnt, missingBytes := summarizeSlots(matches)
				allReady := comfyOK && nodeOK && wf != nil && fuzzyCnt == 0 && missingBytes == 0
				published := wf != nil && pubMap[wf.ID]
				var localSt bridge.LocalWorkflowStatus
				if wf != nil {
					localSt = localMap[wf.ID]
				}

				if comfyOK && wf != nil && missingBytes > 0 {
					mui.PrimaryButton("下载缺失").Style(StBtnPrimary).
						Tooltip("一键加入队列下载全部缺失的必选模型权重").
						Disabled(busy).
						OnClick(func() { a.enqueueAllMissing(c, *wf, matches) })
				}

				openTip := "导出可视化工作流并在 ComfyUI 中打开画布"
				if !comfyOK {
					openTip = "请先接入 ComfyUI 目录"
				} else if !inst.Running {
					openTip = "ComfyUI 当前未运行，点击选择导出或启动 ComfyUI"
				}
				mui.Button("在 ComfyUI 中打开").Style(StBtnPillSecondary).
					Tooltip(openTip).
					Disabled(!comfyOK || wf == nil || busy).
					OnClick(func() {
						if wf == nil {
							return
						}
						a.triggerOpenWorkflowInComfyUI(c, *wf, matches)
					})

				var primaryLabel string
				var primaryTip string
				var primaryAction func()
				switch {
				case localSt.UpdateAvailable && !localSt.UserModified:
					primaryLabel = "更新并同步"
					primaryTip = "升级本地工作流并同步最新官方模板到 PS"
					primaryAction = func() {
						if wf != nil {
							a.resetWorkflowToOfficial(c, *wf, matches)
						}
					}
				case !published:
					primaryLabel = "同步到 PS"
					primaryTip = "将绑定好本机权重路径的工作流写入 PS 桥接"
					primaryAction = func() {
						if wf != nil {
							a.publishWorkflowToBridge(c, *wf, matches)
						}
					}
				}

				if primaryLabel == "" {
					a.attachCoachmark(c, 4, footerEl, footerEl, mui.Placement{
						Side: mui.SideTop, Align: s.End, Offset: 12, EdgeMargin: 12,
					})
					return
				}

				switch {
				case !comfyOK:
					primaryTip = "请先接入 ComfyUI 目录"
				case !nodeOK:
					primaryTip = "请先安装 ComfyUI-Henjicc 节点"
				case fuzzyCnt > 0 || missingBytes > 0:
					primaryTip = "请先补齐或确认必选模型权重"
				case !inst.Running || !inst.BridgeAvailable:
					if localSt.UpdateAvailable && !localSt.UserModified {
						primaryTip = "升级本地模板并离线写入 PS 桥接，启动 ComfyUI 与 Photoshop 后自动生效"
					} else {
						primaryTip = "离线写入工作流，启动 ComfyUI 与 Photoshop 后自动生效"
					}
				}
				syncBtnWrap := mui.Box().
					Style(s.Dynamic(func() s.Attr {
						if a.coachmarkStepActive(4) {
							return StCoachBtnWrapActive
						}
						return StCoachBtnWrap
					})).
					Children(func() {
						mui.PrimaryButton(primaryLabel).Style(StBtnPrimary).
							Tooltip(primaryTip).
							Disabled(!allReady || busy).
							OnClick(primaryAction)
					})
				a.attachCoachmark(c, 4, syncBtnWrap, syncBtnWrap, mui.Placement{
					Side: mui.SideTop, Align: s.End, Offset: 14, EdgeMargin: 12,
				})
			})
		})
	})
}

func (a *App) buildWorkflowContextMenu(c *mui.Context, m *mui.Menu, wf manifest.WorkflowSpec) {
	styleContextMenu(m)

	inst := a.ComfyInstance.Get()
	comfyOK := inst != nil
	nodeOK := comfyOK && inst.HenjiccInstalled
	busy := a.ModelsBusy.Get()
	published := a.PublishedWfs.Get()[wf.ID]
	r, hasReadiness := a.WorkflowReadiness.Get()[wf.ID]
	weightsReady := hasReadiness && r.MissingReq == 0 && r.FuzzyReq == 0
	canSync := comfyOK && nodeOK && weightsReady && !busy

	m.Item("在 ComfyUI 中打开").Disabled(!comfyOK || busy).OnClick(func() {
		a.SelectedWfID.Set(wf.ID)
		a.RefreshWorkflowMatches()
		a.triggerOpenWorkflowInComfyUI(c, wf, a.SlotMatches.Peek())
	})

	syncLabel := "同步到 PS"
	if published {
		syncLabel = "重新同步到 PS"
	}
	m.Item(syncLabel).Disabled(!canSync).OnClick(func() {
		a.SelectedWfID.Set(wf.ID)
		a.RefreshWorkflowMatches()
		matches := a.SlotMatches.Peek()
		_, _, fuzzyCnt, missingBytes := summarizeSlots(matches)
		if fuzzyCnt > 0 || missingBytes > 0 {
			c.Toast("请先补齐或确认必选模型权重")
			return
		}
		a.publishWorkflowToBridge(c, wf, matches)
	})
}

func (a *App) triggerOpenWorkflowInComfyUI(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		return
	}
	if !inst.Running {
		a.OfflineOpenWf.Set(wf)
		a.OfflineOpenMatches.Set(append([]matcher.SlotMatchResult(nil), matches...))
		a.OfflineOpenDialogOpen.Set(true)
		return
	}
	a.openWorkflowInComfyUI(c, wf, matches, false)
}

func (a *App) renderModelSlotCard(c *mui.Context, wf manifest.WorkflowSpec, sm matcher.SlotMatchResult, hasComfy bool) {
	slotKey := matcher.SlotKey(sm.Slot)

	switch sm.Tier {
	case matcher.TierMatched:
		isConfirmedReuse := a.FuzzyConfirmed[wf.ID] != nil &&
			a.FuzzyConfirmed[wf.ID][slotKey] != "" &&
			strings.EqualFold(a.FuzzyConfirmed[wf.ID][slotKey], sm.BoundPath)
		reusedOther := sm.BoundPath != "" && !strings.EqualFold(filepath.Base(sm.BoundPath), sm.Model.Filename)
		mui.Row().Style(s.Of(StCard, s.Padding(10, 14), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10))).Children(func() {
			mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(4)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					renderDot(ColSuccess)
					mui.Text(sm.Model.Role).Style(StMeta, s.NoWrap(true))
					if sm.Slot.Optional {
						mui.Text("可选").Style(StTagMuted, s.NoWrap(true))
					}
					if isConfirmedReuse || reusedOther {
						mui.Text("已复用").Style(StTagMuted, s.NoWrap(true))
					}
				})
				mui.Text(sm.Model.Filename).
					Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true), s.Width(s.Fill)).
					TooltipTruncated()
				if sm.BoundPath != "" && sm.BoundPath != sm.Model.Filename {
					mui.Text("已绑定：" + filepath.Base(sm.BoundPath)).
						Style(StPath, s.Width(s.Fill)).
						Tooltip(sm.BoundPath)
				}
			})

			mui.Row().Style(s.Shrink(0), s.Align(s.Center), s.Gap(6)).Children(func() {
				if isConfirmedReuse {
					mui.Button("更换").Style(StBtnGhost).
						Tooltip("重新选择其他本机权重或下载推荐量化版").
						OnClick(func() {
							delete(a.FuzzyConfirmed[wf.ID], slotKey)
							if !a.NoPrefs {
								a.Prefs.SetConfirmedModel(wf.ID, slotKey, "")
								_ = userprefs.Save(a.Prefs)
							}
							a.RefreshWorkflowMatches()
						})
				}
				mui.Text("已就绪").Style(StMeta, s.NoWrap(true))
			})
		})

	case matcher.TierFuzzy:
		draftKey := wf.ID + "|" + slotKey
		draftSig, ok := a.FuzzyDraft[draftKey]
		if !ok || draftSig == nil {
			initial := ""
			if len(sm.Candidates) > 0 {
				initial = sm.Candidates[0]
			}
			draftSig = mui.NewSignal(initial)
			a.FuzzyDraft[draftKey] = draftSig
		} else if len(sm.Candidates) > 0 {
			cur := draftSig.Peek()
			stillValid := false
			for _, cand := range sm.Candidates {
				if cand == cur {
					stillValid = true
					break
				}
			}
			if !stillValid {
				draftSig.Set(sm.Candidates[0])
			}
		}
		mui.Column().Style(s.Of(StCard, s.Padding(10, 14), s.Gap(8))).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					renderDot(ColWarning)
					mui.Text(sm.Model.Role).Style(StMeta, s.NoWrap(true))
					mui.Text("同类权重").Style(
						s.Padding(1, 6), s.Radius(4), s.FontSize(11),
						s.Background(s.RGBA(214, 154, 56, 0.14)),
						s.TextColor(ColWarningText),
						s.NoWrap(true),
					)
					if sm.Slot.Optional {
						mui.Text("可选").Style(StTagMuted, s.NoWrap(true))
					}
				})
				mui.Text(sm.Model.Filename).
					Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true), s.Width(s.Fill)).
					TooltipTruncated()
			})
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(6)).Children(func() {
				mui.Select(draftSig, sm.Candidates).Style(s.Grow(1), s.Width(0), s.Height(28), mui.Animate(trControl))
				mui.Row().Style(s.Shrink(0), s.Align(s.Center), s.Gap(6)).Children(func() {
					mui.Button("复用").Style(StBtnSecondary).OnClick(func() {
						chosen := draftSig.Peek()
						if chosen == "" {
							return
						}
						if a.FuzzyConfirmed[wf.ID] == nil {
							a.FuzzyConfirmed[wf.ID] = map[string]string{}
						}
						a.FuzzyConfirmed[wf.ID][slotKey] = chosen
						if !a.NoPrefs {
							a.Prefs.SetConfirmedModel(wf.ID, slotKey, chosen)
							_ = userprefs.Save(a.Prefs)
						}
						a.RefreshWorkflowMatches()
						c.Toast("已绑定 " + filepath.Base(chosen))
					})
					mui.Button("下载").Style(StBtnSecondary).Disabled(!hasComfy).OnClick(func() {
						a.enqueueSingleModel(c, sm)
					})
				})
			})
		})

	default: // TierMissing
		mui.Row().Style(s.Of(StCard, s.Padding(10, 14), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(10))).Children(func() {
			mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(4)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					renderDot(ColTextSubtle)
					mui.Text(sm.Model.Role).Style(StMeta, s.NoWrap(true))
					if sm.Slot.Optional {
						mui.Text("可选").Style(StTagMuted, s.NoWrap(true))
					}
				})
				mui.Text(sm.Model.Filename).
					Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true), s.Width(s.Fill)).
					TooltipTruncated()
			})
			mui.Row().Style(s.Shrink(0), s.Align(s.Center), s.Gap(6)).Children(func() {
				dlLabel := "下载"
				if sz := formatBytesGB(sm.Model.SizeBytes); sz != "" {
					dlLabel = "下载 " + sz
				}
				mui.Button(dlLabel).Style(StBtnSecondary).
					Disabled(!hasComfy).
					OnClick(func() { a.enqueueSingleModel(c, sm) })
			})
		})
	}
}

func (a *App) renderDownloadQueueDialog(c *mui.Context) {
	AnimatedDialog(a.QueueOpen, func(panel mui.Element) {
		panel.Style(s.Width(460), s.Padding(16))
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("下载队列").Style(StTitle)
			mui.Button("关闭").Style(StBtnSecondary).OnClick(func() { a.QueueOpen.Set(false) })
		})

		mui.ScrollView().Style(s.Width(s.Fill), s.MaxHeight(280)).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
				mui.Dynamic(func() {
					items := a.Downloads.Get()
					if len(items) == 0 {
						mui.Text("暂无下载任务").Style(StMuted)
						return
					}
					for _, it := range items {
						item := it
						pct := 0.0
						if item.TotalBytes > 0 {
							pct = float64(item.BytesDone) / float64(item.TotalBytes)
						} else if item.Status == downloader.StatusDone {
							pct = 1.0
						}
						mui.Column().Style(StSubCard, s.Gap(6)).Children(func() {
							mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
								mui.Text(item.Filename).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true), s.Grow(1), s.Width(0))
								mui.Text(downloadStatusText(item)).Style(s.FontSize(11), s.TextColor(ColLink))
							})
							mui.ProgressBar(pct).Style(s.Width(s.Fill), s.Height(4))
							mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
								mui.Text(fmt.Sprintf("%s · %s", item.ActiveMirror, formatBytesGB(item.TotalBytes))).Style(StMeta)
								if item.Status == downloader.StatusDownloading && item.Cancel != nil {
									mui.Button("暂停").Style(StBtnDangerGhost).OnClick(func() { item.Cancel() })
								} else if item.Status == downloader.StatusPaused || item.Status == downloader.StatusFailed {
									btnTxt := "继续"
									if item.Status == downloader.StatusFailed {
										btnTxt = "重试"
									}
									mui.Button(btnTxt).Style(StBtnSecondary).OnClick(func() { a.resumeDownloadItem(c, item) })
								}
							})
							if item.Error != "" {
								mui.Text(item.Error).Style(s.FontSize(11), s.TextColor(ColDangerText))
							}
						})
					}
				})
			})
		})
	})
}

func (a *App) enqueueAllMissing(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	for _, sm := range matches {
		if !sm.Slot.Optional && sm.Tier == matcher.TierMissing {
			a.enqueueSingleModel(c, sm)
		}
	}
}

func validateModelDestPath(modelsDir, subdir, filename string) (string, error) {
	fn := strings.TrimSpace(filename)
	if fn == "" || strings.ContainsAny(fn, `/\`) || strings.Contains(fn, "..") {
		return "", fmt.Errorf("非法的模型文件名：%q", filename)
	}
	absBase, err := filepath.Abs(modelsDir)
	if err != nil {
		return "", err
	}
	destPath := filepath.Clean(filepath.Join(absBase, filepath.FromSlash(subdir), fn))
	rel, err := filepath.Rel(absBase, destPath)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("拒绝越界模型保存路径：%s", destPath)
	}
	return destPath, nil
}

func openSafeHTTPURL(c *mui.Context, raw string) {
	u := strings.TrimSpace(raw)
	low := strings.ToLower(u)
	if !strings.HasPrefix(low, "http://") && !strings.HasPrefix(low, "https://") {
		c.Toast("无效的服务地址（仅支持 http:// 或 https://）")
		return
	}
	c.OpenURL(u)
}

func resolveDownloadModelsRoot(inst *comfydetect.ComfyInstance) (string, bool) {
	if inst == nil {
		return "", false
	}
	fallback := strings.TrimSpace(inst.ModelsDir)
	preferred := strings.TrimSpace(inst.DownloadModelsDir)
	if preferred == "" || samePathFold(preferred, fallback) {
		return fallback, false
	}
	if !isAccessibleDownloadRoot(preferred) {
		return fallback, false
	}
	return preferred, true
}

func isAccessibleDownloadRoot(dir string) bool {
	cleaned := filepath.Clean(strings.TrimSpace(dir))
	if cleaned == "" || cleaned == "." {
		return false
	}
	if st, err := os.Stat(cleaned); err == nil {
		return st.IsDir()
	} else if !os.IsNotExist(err) {
		return false
	}
	parent := filepath.Dir(cleaned)
	if parent == "" || parent == cleaned {
		return false
	}
	st, err := os.Stat(parent)
	return err == nil && st.IsDir()
}

func (a *App) enqueueSingleModel(c *mui.Context, sm matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		c.Toast("请先接入 ComfyUI 目录")
		return
	}

	preferred := mirrorIDFromLabel(a.MirrorChoice.Peek())
	sources := a.ManifestData.ResolveDownloadURLs(sm.Model, preferred)
	if len(sources) == 0 {
		c.Toast("暂无可用镜像地址")
		return
	}

	targetModelsDir, _ := resolveDownloadModelsRoot(inst)
	destPath, err := validateModelDestPath(targetModelsDir, sm.Model.Subdir, sm.Model.Filename)
	if err != nil {
		c.Toast(err.Error())
		return
	}
	normDest := strings.ToLower(filepath.Clean(destPath))

	// Hold `a.mu` across check-and-insert so rapid double-clicks can never launch
	// two concurrent workers racing on the same `.part` file.
	ctx, cancel := context.WithCancel(context.Background())
	dlID := fmt.Sprintf("dl-%d-%s", time.Now().UnixNano(), sm.Slot.ModelID)

	a.mu.Lock()
	existing := a.Downloads.Peek()
	for i, it := range existing {
		if strings.ToLower(filepath.Clean(it.DestPath)) == normDest {
			if it.Status == downloader.StatusDownloading || it.Status == downloader.StatusVerifying || it.Status == downloader.StatusQueued {
				a.mu.Unlock()
				cancel()
				a.QueueOpen.Set(true)
				c.Toast(sm.Model.Filename + " 已在下载队列中")
				return
			}
			if it.Status == downloader.StatusPaused || it.Status == downloader.StatusFailed {
				list := append([]DownloadItem(nil), existing...)
				list[i].Status = downloader.StatusDownloading
				list[i].Error = ""
				list[i].ActiveMirror = sources[0].Provider
				list[i].Cancel = cancel
				resumeID := list[i].ID
				resumeModel := list[i].ModelSpec
				resumeDest := list[i].DestPath
				a.Downloads.Set(list)
				a.mu.Unlock()
				a.QueueOpen.Set(true)
				a.startDownloadWorker(c, ctx, cancel, resumeID, resumeModel, sources, resumeDest)
				return
			}
		}
	}

	entry := DownloadItem{
		ID:           dlID,
		ModelID:      sm.Slot.ModelID,
		ModelSpec:    sm.Model,
		Filename:     sm.Model.Filename,
		Subdir:       sm.Model.Subdir,
		DestPath:     destPath,
		SizeBytes:    sm.Model.SizeBytes,
		TotalBytes:   sm.Model.SizeBytes,
		ActiveMirror: sources[0].Provider,
		Status:       downloader.StatusDownloading,
		Cancel:       cancel,
	}
	cur := append([]DownloadItem(nil), existing...)
	cur = append([]DownloadItem{entry}, cur...)
	a.Downloads.Set(cur)
	a.mu.Unlock()

	a.QueueOpen.Set(true)
	a.startDownloadWorker(c, ctx, cancel, dlID, sm.Model, sources, destPath)
}

func (a *App) resumeDownloadItem(c *mui.Context, item DownloadItem) {
	preferred := mirrorIDFromLabel(a.MirrorChoice.Peek())
	sources := a.ManifestData.ResolveDownloadURLs(item.ModelSpec, preferred)
	if len(sources) == 0 {
		c.Toast("暂无可用镜像地址")
		return
	}

	normDest := strings.ToLower(filepath.Clean(item.DestPath))
	ctx, cancel := context.WithCancel(context.Background())

	a.mu.Lock()
	list := append([]DownloadItem(nil), a.Downloads.Peek()...)
	targetIdx := -1
	for i, it := range list {
		if strings.ToLower(filepath.Clean(it.DestPath)) == normDest &&
			(it.Status == downloader.StatusDownloading || it.Status == downloader.StatusVerifying) {
			a.mu.Unlock()
			cancel()
			c.Toast(item.Filename + " 正在下载中")
			return
		}
		if it.ID == item.ID {
			targetIdx = i
		}
	}
	if targetIdx < 0 {
		a.mu.Unlock()
		cancel()
		return
	}
	list[targetIdx].Status = downloader.StatusDownloading
	list[targetIdx].Error = ""
	list[targetIdx].ActiveMirror = sources[0].Provider
	list[targetIdx].Cancel = cancel
	a.Downloads.Set(list)
	a.mu.Unlock()

	a.startDownloadWorker(c, ctx, cancel, item.ID, item.ModelSpec, sources, item.DestPath)
}

func (a *App) startDownloadWorker(
	c *mui.Context,
	ctx context.Context,
	cancel context.CancelFunc,
	dlID string,
	model manifest.ModelSpec,
	sources []manifest.ResolvedMirrorURL,
	destPath string,
) {
	go func() {
		defer cancel()
		dlFn := a.downloadModel
		if dlFn == nil {
			dlFn = downloader.DownloadWithFallback
		}
		err := dlFn(ctx, downloader.Request{
			Sources:      sources,
			DestPath:     destPath,
			ExpectedSize: model.SizeBytes,
			ExpectedSHA:  model.SHA256,
			OnProgress: func(p downloader.Progress) {
				c.Post(func() {
					a.updateDownloadItem(dlID, func(it *DownloadItem) {
						it.BytesDone = p.BytesDone
						if p.TotalBytes > 0 {
							it.TotalBytes = p.TotalBytes
						}
						it.SpeedBps = p.SpeedBps
						it.ActiveMirror = p.ActiveMirror
						it.Status = p.Status
					})
				})
			},
		})
		c.Post(func() {
			if err != nil {
				st := downloader.StatusFailed
				msg := err.Error()
				if ctx.Err() == context.Canceled {
					st = downloader.StatusPaused
					msg = "已暂停（保留断点）"
				}
				a.updateDownloadItem(dlID, func(it *DownloadItem) {
					it.Status = st
					it.Error = msg
					it.Cancel = nil
				})
				return
			}
			a.updateDownloadItem(dlID, func(it *DownloadItem) {
				it.Status = downloader.StatusDone
				it.Error = ""
				it.Cancel = nil
			})
			a.RefreshWorkflowMatches()
			c.Toast("下载完成：" + model.Filename)
		})
	}()
}

func (a *App) updateDownloadItem(id string, mutate func(*DownloadItem)) {
	a.mu.Lock()
	defer a.mu.Unlock()
	list := append([]DownloadItem(nil), a.Downloads.Peek()...)
	for i := range list {
		if list[i].ID == id {
			mutate(&list[i])
			break
		}
	}
	a.Downloads.Set(list)
}

func (a *App) buildCuratedPackage(wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) (map[string]any, map[string]any, error) {
	tmpl, err := manifest.LoadTemplateJSON(wf, a.DevCfg)
	if err != nil {
		return nil, nil, fmt.Errorf("读取模板失败：%w", err)
	}
	uiRaw, err := manifest.LoadUIWorkflowJSON(wf, a.DevCfg)
	if err != nil {
		return nil, nil, fmt.Errorf("读取可视化工作流失败：%w", err)
	}
	pkg, err := bridge.BuildWorkflowPackage(wf, tmpl, uiRaw, matches)
	if err != nil {
		return nil, nil, err
	}
	uiWf, _ := pkg["uiWorkflow"].(map[string]any)
	return pkg, uiWf, nil
}

func (a *App) openWorkflowInComfyUI(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult, launchAfterExport bool) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		return
	}

	rootDir := inst.RootDir
	endpoint := strings.TrimRight(strings.TrimSpace(a.ComfyEndpoint.Peek()), "/")
	running := inst.Running
	bridgeReady := inst.BridgeAvailable
	storeDir := inst.WorkflowStoreDir
	finishOfflineLaunch := func() {
		curInst := a.ComfyInstance.Peek()
		if curInst == nil {
			curInst = inst
		}
		chosen := preferredComfyLauncher(curInst)
		if chosen == nil {
			c.Toast("已导出工作流，尚未配置启动器，请前往「ComfyUI 接入」启动")
			return
		}
		a.launchComfyWithCandidate(c, curInst, *chosen)
	}

	// Protect user-modified local workflows: keep custom nodes/layout intact,
	// while still patching any newly confirmed local model bindings so ComfyUI never
	// opens with stale missing-model alerts.
	status := bridge.InspectLocalWorkflow(storeDir, wf)
	if status.Exists && status.UserModified {
		a.ModelsBusy.Set(true)
		go func() {
			_, _, patchErr := bridge.PatchLocalWorkflowModels(context.Background(), storeDir, endpoint, running, bridgeReady, wf, matches)
			c.Post(func() {
				a.ModelsBusy.Set(false)
				if patchErr != nil {
					c.Toast("更新本地模型绑定失败：" + patchErr.Error())
					return
				}
				a.persistAndSyncComfyEndpoint(rootDir, endpoint, true)
				a.RefreshWorkflowMatches()
				if running && endpoint != "" {
					if bridgeReady {
						if a.PublishedWfs.Peek()[wf.ID] {
							openSafeHTTPURL(c, endpoint+"/?henjicc_open="+url.QueryEscape(wf.ID))
						} else {
							relPath := "workflows/痕迹AI/" + filepath.Base(status.Path)
							openSafeHTTPURL(c, endpoint+"/?henjicc_open_path="+url.QueryEscape(relPath))
						}
						c.Toast("已打开你的工作流「" + wf.Name + "」（已应用最新模型绑定，保存即同步 PS）")
					} else {
						openSafeHTTPURL(c, endpoint)
						c.Toast("请在左侧打开「痕迹AI/" + wf.Name + "」")
					}
				} else if launchAfterExport {
					finishOfflineLaunch()
				} else {
					c.Toast("已保留你的本地工作流并更新模型绑定")
				}
			})
		}()
		return
	}

	pkg, uiWf, err := a.buildCuratedPackage(wf, matches)
	if err != nil {
		c.Toast(err.Error())
		return
	}

	a.ModelsBusy.Set(true)
	go func() {
		// 1. Export clean `.json` copy into `<user/default>/workflows/痕迹AI/` and record baseline hash.
		_, exportErr := bridge.ExportUIWorkflowFile(storeDir, wf.Name, uiWf)
		if exportErr == nil {
			bridge.RecordExportedTemplateState(storeDir, wf, uiWf)
		}

		// 2. Ensure the bridge package is published so `?henjicc_open=<id>` works and PS stays in sync.
		var pubErr error
		if running && bridgeReady {
			pubErr = bridge.PublishOnline(context.Background(), endpoint, pkg)
		} else {
			pubErr = bridge.PublishOffline(storeDir, pkg)
		}

		c.Post(func() {
			a.ModelsBusy.Set(false)
			if exportErr != nil && pubErr != nil {
				c.Toast("准备画布失败：" + exportErr.Error())
				return
			}
			a.persistAndSyncComfyEndpoint(rootDir, endpoint, true)
			a.RefreshWorkflowMatches()
			if running && endpoint != "" {
				if bridgeReady && pubErr == nil {
					openSafeHTTPURL(c, endpoint+"/?henjicc_open="+url.QueryEscape(wf.ID))
					c.Toast("已在 ComfyUI 中打开「" + wf.Name + "」（保存即同步到 PS）")
				} else {
					openSafeHTTPURL(c, endpoint)
					c.Toast("已导出至左侧工作流「痕迹AI/" + wf.Name + "」")
				}
			} else if launchAfterExport {
				finishOfflineLaunch()
			} else {
				c.Toast("已保存至 ComfyUI 工作流目录「痕迹AI/" + wf.Name + "」")
			}
		})
	}()
}

func (a *App) renderOfflineOpenDialog(c *mui.Context) {
	AnimatedDialog(a.OfflineOpenDialogOpen, func(panel mui.Element) {
		panel.Style(s.Width(420))

		mui.Text("ComfyUI 当前未运行").Style(StTitle)
		mui.Text("启动 ComfyUI 后可直接打开该工作流，也可仅导出文件到工作流目录。").Style(StMuted)

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
			mui.Button("取消").Style(StBtnGhost).OnClick(func() {
				a.OfflineOpenDialogOpen.Set(false)
			})
			mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Button("仅导出文件").Style(StBtnPillSecondary).OnClick(func() {
					wf := a.OfflineOpenWf.Peek()
					matches := a.OfflineOpenMatches.Peek()
					a.OfflineOpenDialogOpen.Set(false)
					a.openWorkflowInComfyUI(c, wf, matches, false)
				})
				mui.PrimaryButton("导出并启动 ComfyUI").Style(StBtnPrimary).OnClick(func() {
					wf := a.OfflineOpenWf.Peek()
					matches := a.OfflineOpenMatches.Peek()
					a.OfflineOpenDialogOpen.Set(false)
					a.openWorkflowInComfyUI(c, wf, matches, true)
				})
			})
		})
	})
}

func (a *App) previewUpdatedTemplate(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		return
	}
	_, uiWf, err := a.buildCuratedPackage(wf, matches)
	if err != nil {
		c.Toast(err.Error())
		return
	}

	endpoint := strings.TrimRight(strings.TrimSpace(a.ComfyEndpoint.Peek()), "/")
	running := inst.Running
	bridgeReady := inst.BridgeAvailable
	storeDir := inst.WorkflowStoreDir
	ver := wf.EffectiveTemplateVersion()

	a.ModelsBusy.Set(true)
	go func() {
		relPath, exportErr := bridge.ExportPreviewUIWorkflowFile(storeDir, wf.Name, ver, uiWf)
		c.Post(func() {
			a.ModelsBusy.Set(false)
			if exportErr != nil {
				c.Toast("生成预览失败：" + exportErr.Error())
				return
			}
			if running && endpoint != "" {
				if bridgeReady {
					openSafeHTTPURL(c, endpoint+"/?henjicc_open_path="+url.QueryEscape(relPath))
					c.Toast(fmt.Sprintf("已独立打开官方新版 v%d（不影响原工作流）", ver))
				} else {
					openSafeHTTPURL(c, endpoint)
					c.Toast("已导出新版预览至「" + relPath + "」")
				}
			} else {
				c.Toast("已导出新版预览至「" + relPath + "」")
			}
		})
	}()
}

func (a *App) resetWorkflowToOfficial(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		return
	}
	pkg, uiWf, err := a.buildCuratedPackage(wf, matches)
	if err != nil {
		c.Toast(err.Error())
		return
	}

	rootDir := inst.RootDir
	endpoint := strings.TrimRight(strings.TrimSpace(a.ComfyEndpoint.Peek()), "/")
	running := inst.Running
	bridgeReady := inst.BridgeAvailable
	storeDir := inst.WorkflowStoreDir
	status := bridge.InspectLocalWorkflow(storeDir, wf)
	ver := wf.EffectiveTemplateVersion()

	a.ModelsBusy.Set(true)
	go func() {
		backedUp := false
		if status.Exists && status.UserModified {
			p, bErr := bridge.BackupLocalWorkflowFile(storeDir, wf.Name)
			if bErr != nil {
				c.Post(func() {
					a.ModelsBusy.Set(false)
					c.Toast("备份原工作流失败，已中止覆盖：" + bErr.Error())
				})
				return
			}
			if p != "" {
				backedUp = true
			}
		}
		_, exportErr := bridge.ExportUIWorkflowFile(storeDir, wf.Name, uiWf)
		if exportErr == nil {
			bridge.RecordExportedTemplateState(storeDir, wf, uiWf)
		}
		var pubErr error
		if exportErr == nil {
			if running && bridgeReady {
				pubErr = bridge.PublishOnline(context.Background(), endpoint, pkg)
			} else {
				pubErr = bridge.PublishOffline(storeDir, pkg)
			}
		}
		c.Post(func() {
			a.ModelsBusy.Set(false)
			if exportErr != nil {
				c.Toast("更新模板失败：" + exportErr.Error())
				return
			}
			if pubErr != nil {
				c.Toast("模板已更新，但同步到 PS 失败：" + pubErr.Error())
			} else {
				a.persistAndSyncComfyEndpoint(rootDir, endpoint, true)
				if backedUp {
					c.Toast(fmt.Sprintf("已备份原文件、更新至官方 v%d 并同步到 PS", ver))
				} else {
					c.Toast(fmt.Sprintf("已更新至官方 v%d 并同步到 PS", ver))
				}
			}
			a.RefreshWorkflowMatches()
		})
	}()
}

func (a *App) publishWorkflowToBridge(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil || !inst.HenjiccInstalled {
		return
	}
	rootDir := inst.RootDir
	storeDir := inst.WorkflowStoreDir
	status := bridge.InspectLocalWorkflow(storeDir, wf)
	if status.Exists && status.UserModified {
		// Offer an explicit, frictionless choice instead of blocking with a dead-end toast.
		a.SyncConflictWf.Set(wf)
		a.SyncConflictMatches.Set(append([]matcher.SlotMatchResult(nil), matches...))
		a.SyncConflictOpen.Set(true)
		return
	}

	pkg, uiWf, err := a.buildCuratedPackage(wf, matches)
	if err != nil {
		c.Toast(err.Error())
		return
	}

	endpoint := a.ComfyEndpoint.Peek()
	running := inst.Running
	bridgeReady := inst.BridgeAvailable

	a.ModelsBusy.Set(true)
	go func() {
		// Best-effort export to native ComfyUI sidebar folder alongside PS bridge sync.
		if uiWf != nil {
			if _, expErr := bridge.ExportUIWorkflowFile(storeDir, wf.Name, uiWf); expErr == nil {
				bridge.RecordExportedTemplateState(storeDir, wf, uiWf)
			}
		}
		var pubErr error
		online := running && bridgeReady
		if online {
			pubErr = bridge.PublishOnline(context.Background(), endpoint, pkg)
		} else {
			pubErr = bridge.PublishOffline(storeDir, pkg)
		}
		c.Post(func() {
			a.ModelsBusy.Set(false)
			if pubErr != nil {
				c.Toast("同步失败：" + pubErr.Error())
				return
			}
			a.persistAndSyncComfyEndpoint(rootDir, endpoint, true)
			a.RefreshWorkflowMatches()
			if online {
				c.Toast(fmt.Sprintf("已同步「%s」至 PS（v%d），立即可用", wf.Name, wf.EffectiveTemplateVersion()))
			} else {
				c.Toast(fmt.Sprintf("已离线写入工作流「%s」，启动 ComfyUI 与 Photoshop 后自动生效", wf.Name))
			}
		})
	}()
}

func (a *App) patchLocalModelsAndSync(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		return
	}
	rootDir := inst.RootDir
	storeDir := inst.WorkflowStoreDir
	endpoint := a.ComfyEndpoint.Peek()
	running := inst.Running
	bridgeReady := inst.BridgeAvailable

	a.ModelsBusy.Set(true)
	go func() {
		patchedUI, patchedBridge, err := bridge.PatchLocalWorkflowModels(context.Background(), storeDir, endpoint, running, bridgeReady, wf, matches)
		c.Post(func() {
			a.ModelsBusy.Set(false)
			if err != nil {
				c.Toast("同步模型绑定失败：" + err.Error())
				return
			}
			if patchedBridge || patchedUI {
				a.persistAndSyncComfyEndpoint(rootDir, endpoint, true)
			}
			a.RefreshWorkflowMatches()
			if patchedBridge {
				c.Toast("已将最新模型绑定同步到「" + wf.Name + "」（保留你的自定义修改）")
			} else if patchedUI {
				c.Toast("已更新本地工作流模型绑定；请在 ComfyUI 中按 Ctrl+S 同步到 PS")
			} else {
				c.Toast("未找到可更新的本地工作流文件，请点击「备份并更新同步」重建")
			}
		})
	}()
}

func (a *App) renderSyncConflictDialog(c *mui.Context) {
	AnimatedDialog(a.SyncConflictOpen, func(panel mui.Element) {
		panel.Style(s.Width(480))

		wf := a.SyncConflictWf.Peek()
		matches := a.SyncConflictMatches.Peek()
		ver := wf.EffectiveTemplateVersion()

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("同步「" + wf.Name + "」").Style(StTitle)
			mui.Button("取消").Style(StBtnSecondary).OnClick(func() { a.SyncConflictOpen.Set(false) })
		})

		mui.Text("检测到本地 ComfyUI 工作流与当前官方模板存在差异（可能是你在 ComfyUI 里改过节点，或仍是早期模板）。请选择同步方式：").Style(StMuted)

		mui.Column().Style(StSubCard, s.Gap(6)).Children(func() {
			mui.Text(fmt.Sprintf("· 备份并更新为官方新版 v%d（推荐）：原文件自动备份至 痕迹AI/备份/，同时写入最新分辨率控制与已选模型并同步 PS。", ver)).Style(s.FontSize(11), s.TextColor(ColText))
			mui.Text("· 仅同步模型绑定：保留你在 ComfyUI 中的自定义连线，仅更新模型文件名并同步到 PS。").Style(s.FontSize(11), s.TextColor(ColTextMuted))
		})

		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.End), s.Gap(8)).Children(func() {
			mui.Button("仅同步模型绑定").Style(StBtnSecondary).OnClick(func() {
				a.SyncConflictOpen.Set(false)
				a.patchLocalModelsAndSync(c, wf, matches)
			})
			mui.PrimaryButton(fmt.Sprintf("备份并更新至 v%d", ver)).Style(StBtnPrimary).OnClick(func() {
				a.SyncConflictOpen.Set(false)
				a.resetWorkflowToOfficial(c, wf, matches)
			})
		})
	})
}

func summarizeSlots(matches []matcher.SlotMatchResult) (readyReq, totalReq, fuzzyReq int, missingBytes int64) {
	for _, sm := range matches {
		if sm.Slot.Optional {
			continue
		}
		totalReq++
		switch sm.Tier {
		case matcher.TierMatched:
			readyReq++
		case matcher.TierFuzzy:
			fuzzyReq++
		case matcher.TierMissing:
			missingBytes += sm.Model.SizeBytes
		}
	}
	return readyReq, totalReq, fuzzyReq, missingBytes
}

func downloadStatusText(item DownloadItem) string {
	switch item.Status {
	case downloader.StatusDone:
		return "已完成"
	case downloader.StatusVerifying:
		return "校验中…"
	case downloader.StatusPaused:
		return "已暂停"
	case downloader.StatusFailed:
		return "失败"
	default:
		if item.SpeedBps > 0 {
			return fmt.Sprintf("%.1f MB/s", item.SpeedBps/(1024*1024))
		}
		return "下载中…"
	}
}
