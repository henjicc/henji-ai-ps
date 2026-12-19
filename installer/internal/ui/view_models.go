package ui

import (
	"context"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/bridge"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
)

func (a *App) renderModelsModule(c *mui.Context) {
	// 1. Unified 48px draggable header
	renderModuleHeader(c, "工作流与模型", func() {
		mui.Select(a.MirrorChoice, mirrorLabels).
			Style(s.Width(164), s.Height(28)).
			Tooltip("优先下载镜像，失败时自动切换备用源")
		mui.Button("刷新").Style(StBtnSecondary).
			Tooltip("重新扫描本机与外部挂载的模型权重").
			OnClick(func() {
				a.RefreshWorkflowMatches()
				c.Toast("已重新核对权重")
			})
	})

	// 2. Quiet master-detail split
	mui.Row().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
		// Left Master Workflow List (11 official models with at-a-glance readiness)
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
						mui.Column().
							Style(
								s.Width(s.Fill),
								s.Padding(8, 10),
								s.Gap(3),
								s.Radius(6),
								s.Background(rowBg),
								s.Cursor(s.CursorPointer),
								s.Hover(s.Background(ColCard)),
							).
							OnClick(func() {
								a.SelectedWfID.Set(item.ID)
								a.RefreshWorkflowMatches()
							}).
							Children(func() {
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
					wf := a.currentWorkflow()
					if wf == nil {
						mui.Text("暂无工作流模板").Style(StMuted)
						return
					}
					matches := a.SlotMatches.Get()
					comfyInst := a.ComfyInstance.Get()
					pubMap := a.PublishedWfs.Get()
					localSt := a.LocalWfStatus.Get()[wf.ID]

					if comfyInst == nil {
						mui.Row().Style(StNoticeSubtle, s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
							renderStatusInline(ColWarning, "请先接入 ComfyUI 目录")
							mui.Button("去接入").Style(StBtnSecondary).OnClick(func() { a.ActiveTab.Set("comfy") })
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
									mui.Button("备份并更新").Style(StBtnSecondary).
										Tooltip("先备份当前文件到 痕迹AI/备份/，再替换为官方新版").
										Disabled(a.ModelsBusy.Get()).
										OnClick(func() { a.resetWorkflowToOfficial(c, *wf, matches) })
								})
							} else {
								renderStatusInline(ColLink, fmt.Sprintf("官方模板可升级至 v%d", localSt.LatestVersion))
								mui.Button("更新模板").Style(StBtnSecondary).
									Disabled(a.ModelsBusy.Get()).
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
						mui.Text("模型权重").Style(StSection)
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

	// 3. Calm dual-exit footer (Download missing + Open in ComfyUI + Sync to PS)
	mui.Row().Style(StModuleFooter).Children(func() {
		mui.Text(func() string {
			matches := a.SlotMatches.Get()
			_, _, fuzzyCnt, missingBytes := summarizeSlots(matches)
			if a.ComfyInstance.Get() == nil {
				return "接入 ComfyUI 后自动核对本机权重"
			}
			if missingBytes > 0 {
				return fmt.Sprintf("缺少必选权重 · 约 %s", formatBytesGB(missingBytes))
			}
			if fuzzyCnt > 0 {
				return fmt.Sprintf("有 %d 项同类权重待确认", fuzzyCnt)
			}
			return "权重已就绪"
		}).Style(StMeta)

		mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
			mui.Dynamic(func() {
				wf := a.currentWorkflow()
				matches := a.SlotMatches.Get()
				inst := a.ComfyInstance.Get()
				comfyOK := inst != nil
				busy := a.ModelsBusy.Get()
				_, _, fuzzyCnt, missingBytes := summarizeSlots(matches)
				allReady := comfyOK && wf != nil && fuzzyCnt == 0 && missingBytes == 0

				if comfyOK && wf != nil && missingBytes > 0 {
					mui.Button("下载缺失").Style(StBtnPillSecondary).
						Disabled(busy).
						OnClick(func() { a.enqueueAllMissing(c, *wf, matches) })
				}

				openTip := "导出可视化工作流并在 ComfyUI 中打开画布"
				if inst != nil && !inst.Running {
					openTip = "导出到 ComfyUI 工作流目录，启动后可在左侧列表直接打开"
				} else if !comfyOK {
					openTip = "请先接入 ComfyUI 目录"
				}
				mui.Button("在 ComfyUI 中打开").Style(StBtnPillSecondary).
					Tooltip(openTip).
					Disabled(!comfyOK || wf == nil || busy).
					OnClick(func() {
						if wf != nil {
							a.openWorkflowInComfyUI(c, *wf, matches)
						}
					})

				label := "同步到 PS"
				if wf != nil && a.PublishedWfs.Get()[wf.ID] {
					label = "重新同步"
				}
				syncTip := "将绑定好本机权重路径的工作流写入 PS 桥接"
				if !allReady {
					syncTip = "请先补齐或确认所有必选模型权重"
				}
				mui.PrimaryButton(label).Style(StBtnPrimary).
					Tooltip(syncTip).
					Disabled(!allReady || busy).
					OnClick(func() {
						if wf != nil {
							a.publishWorkflowToBridge(c, *wf, matches)
						}
					})
			})
		})
	})
}

func (a *App) renderModelSlotCard(c *mui.Context, wf manifest.WorkflowSpec, sm matcher.SlotMatchResult, hasComfy bool) {
	slotKey := matcher.SlotKey(sm.Slot)

	switch sm.Tier {
	case matcher.TierMatched:
		mui.Column().Style(s.Of(StCard, s.Padding(10, 14), s.Gap(4))).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
					renderDot(ColSuccess)
					mui.Text(sm.Model.Role).Style(StMeta)
					mui.Text(sm.Model.Filename).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true)).TooltipTruncated()
				})
				mui.Text("已就绪").Style(StMeta)
			})
			if sm.BoundPath != "" && sm.BoundPath != sm.Model.Filename {
				mui.Text(sm.BoundPath).Style(s.Of(StPath, s.Padding(0, 0, 0, 14))).TooltipTruncated()
			}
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
		}
		mui.Column().Style(s.Of(StCard, s.Padding(10, 14), s.Gap(8))).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
				mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
					renderDot(ColWarning)
					mui.Text(sm.Model.Role).Style(StMeta)
					mui.Text("检测到本机同类权重").Style(s.FontSize(12), s.TextColor(ColWarningText))
				})
				mui.Text(sm.Model.Filename).Style(StMeta)
			})
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
				mui.Select(draftSig, sm.Candidates).Style(s.Grow(1), s.Width(0), s.Height(28))
				mui.Button("复用").Style(StBtnSecondary).OnClick(func() {
					chosen := draftSig.Peek()
					if chosen == "" {
						return
					}
					if a.FuzzyConfirmed[wf.ID] == nil {
						a.FuzzyConfirmed[wf.ID] = map[string]string{}
					}
					a.FuzzyConfirmed[wf.ID][slotKey] = chosen
					a.RefreshWorkflowMatches()
					c.Toast("已绑定 " + filepath.Base(chosen))
				})
				mui.Button("下载").Style(StBtnSecondary).Disabled(!hasComfy).OnClick(func() {
					a.enqueueSingleModel(c, sm)
				})
			})
		})

	default: // TierMissing
		mui.Row().Style(s.Of(StCard, s.Padding(10, 14), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8))).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(8), s.Grow(1), s.Width(0)).Children(func() {
				renderDot(ColTextSubtle)
				mui.Text(sm.Model.Role).Style(StMeta)
				mui.Text(sm.Model.Filename).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true)).TooltipTruncated()
				if sm.Slot.Optional {
					mui.Text("可选").Style(StTagMuted)
				}
			})
			dlLabel := "下载"
			if sz := formatBytesGB(sm.Model.SizeBytes); sz != "" {
				dlLabel = "下载 " + sz
			}
			mui.Button(dlLabel).Style(StBtnSecondary).
				Disabled(!hasComfy).
				OnClick(func() { a.enqueueSingleModel(c, sm) })
		})
	}
}

func (a *App) renderDownloadQueueDialog(c *mui.Context) {
	mui.Dialog(a.QueueOpen, func(panel mui.Element) {
		panel.Style(
			s.Width(460), s.Padding(16), s.Gap(12),
			s.Background(ColCard), s.BorderWidth(1), s.BorderColor(ColBorderStrong), s.Radius(8),
		)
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

	destPath := filepath.Join(inst.ModelsDir, sm.Model.Subdir, sm.Model.Filename)
	ctx, cancel := context.WithCancel(context.Background())
	dlID := fmt.Sprintf("dl-%d-%s", time.Now().UnixNano(), sm.Slot.ModelID)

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

	a.mu.Lock()
	cur := append([]DownloadItem(nil), a.Downloads.Peek()...)
	cur = append([]DownloadItem{entry}, cur...)
	a.Downloads.Set(cur)
	a.mu.Unlock()

	a.QueueOpen.Set(true)
	a.startDownloadWorker(c, ctx, dlID, sm.Model, sources, destPath)
}

func (a *App) resumeDownloadItem(c *mui.Context, item DownloadItem) {
	preferred := mirrorIDFromLabel(a.MirrorChoice.Peek())
	sources := a.ManifestData.ResolveDownloadURLs(item.ModelSpec, preferred)
	if len(sources) == 0 {
		c.Toast("暂无可用镜像地址")
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	a.updateDownloadItem(item.ID, func(it *DownloadItem) {
		it.Status = downloader.StatusDownloading
		it.Error = ""
		it.ActiveMirror = sources[0].Provider
		it.Cancel = cancel
	})
	a.startDownloadWorker(c, ctx, item.ID, item.ModelSpec, sources, item.DestPath)
}

func (a *App) startDownloadWorker(
	c *mui.Context,
	ctx context.Context,
	dlID string,
	model manifest.ModelSpec,
	sources []manifest.ResolvedMirrorURL,
	destPath string,
) {
	go func() {
		err := downloader.DownloadWithFallback(ctx, downloader.Request{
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
				})
				return
			}
			a.updateDownloadItem(dlID, func(it *DownloadItem) {
				it.Status = downloader.StatusDone
				it.Error = ""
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

func (a *App) openWorkflowInComfyUI(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		return
	}

	endpoint := strings.TrimRight(strings.TrimSpace(a.ComfyEndpoint.Peek()), "/")
	running := inst.Running
	bridgeReady := inst.BridgeAvailable
	storeDir := inst.WorkflowStoreDir

	// Protect user-modified local workflows: never overwrite their file or PS bridge copy.
	status := bridge.InspectLocalWorkflow(storeDir, wf)
	if status.Exists && status.UserModified {
		if running && endpoint != "" {
			if bridgeReady {
				if a.PublishedWfs.Peek()[wf.ID] {
					c.OpenURL(endpoint + "/?henjicc_open=" + url.QueryEscape(wf.ID))
				} else {
					relPath := "workflows/痕迹AI/" + filepath.Base(status.Path)
					c.OpenURL(endpoint + "/?henjicc_open_path=" + url.QueryEscape(relPath))
				}
				c.Toast("已打开你的工作流「" + wf.Name + "」（保存后自动同步到 PS）")
			} else {
				c.OpenURL(endpoint)
				c.Toast("请在左侧打开「痕迹AI/" + wf.Name + "」")
			}
		} else {
			c.Toast("已保留你的本地工作流「痕迹AI/" + wf.Name + "」")
		}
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
			a.RefreshWorkflowMatches()
			if running && endpoint != "" {
				if bridgeReady && pubErr == nil {
					c.OpenURL(endpoint + "/?henjicc_open=" + url.QueryEscape(wf.ID))
					c.Toast("已在 ComfyUI 中打开「" + wf.Name + "」（保存即同步到 PS）")
				} else {
					c.OpenURL(endpoint)
					c.Toast("已导出至左侧工作流「痕迹AI/" + wf.Name + "」")
				}
			} else {
				c.Toast("已保存至 ComfyUI 工作流目录「痕迹AI/" + wf.Name + "」")
			}
		})
	}()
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
					c.OpenURL(endpoint + "/?henjicc_open_path=" + url.QueryEscape(relPath))
					c.Toast(fmt.Sprintf("已独立打开官方新版 v%d（不影响原工作流）", ver))
				} else {
					c.OpenURL(endpoint)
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
			if p, bErr := bridge.BackupLocalWorkflowFile(storeDir, wf.Name); bErr == nil && p != "" {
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
			} else if backedUp {
				c.Toast(fmt.Sprintf("已备份原文件并更新至官方 v%d", ver))
			} else {
				c.Toast(fmt.Sprintf("已更新为官方模板 v%d", ver))
			}
			a.RefreshWorkflowMatches()
		})
	}()
}

func (a *App) publishWorkflowToBridge(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		return
	}
	storeDir := inst.WorkflowStoreDir
	status := bridge.InspectLocalWorkflow(storeDir, wf)
	if status.Exists && status.UserModified {
		c.Toast("检测到本地已修改，请在 ComfyUI 中按 Ctrl+S 保存自动同步到 PS")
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
		if running && bridgeReady {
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
			a.RefreshWorkflowMatches()
			c.Toast("已同步「" + wf.Name + "」到 PS")
		})
	}()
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
