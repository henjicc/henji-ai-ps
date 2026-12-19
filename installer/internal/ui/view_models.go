package ui

import (
	"context"
	"fmt"
	"path/filepath"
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
		// Left Master Workflow List (flat quiet rows, no heavy card borders)
		mui.ScrollView().Style(
			s.Width(220), s.Height(s.Fill),
			s.Background(ColHeaderFooter),
			s.BorderWidth(0, 1, 0, 0), s.BorderColor(ColDivider),
		).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Padding(10), s.Gap(4)).Children(func() {
				mui.Dynamic(func() {
					selID := a.SelectedWfID.Get()
					pubMap := a.PublishedWfs.Get()
					for _, wf := range a.ManifestData.Workflows {
						item := wf
						active := item.ID == selID
						rowBg := s.Transparent
						if active {
							rowBg = ColCard
						}
						mui.Column().
							Style(
								s.Width(s.Fill),
								s.Padding(9, 10),
								s.Gap(4),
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
								mui.Text(item.Name).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(titleCol))
								mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
									mui.Text(fmt.Sprintf("%dG 显存", item.MinVramGB)).Style(StMeta)
									if pubMap[item.ID] {
										renderStatusInline(ColSuccess, "已同步")
									} else if len(item.Tags) > 0 {
										mui.Text(item.Tags[0]).Style(StMeta)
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

					if comfyInst == nil {
						mui.Row().Style(StNoticeSubtle, s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
							renderStatusInline(ColWarning, "请先接入 ComfyUI 目录")
							mui.Button("去接入").Style(StBtnSecondary).OnClick(func() { a.ActiveTab.Set("comfy") })
						})
					}

					// Borderless airy workflow heading
					mui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
							mui.Row().Style(s.Align(s.Center), s.Gap(8)).Children(func() {
								mui.Text(wf.Name).Style(StTitle)
								mui.Text(fmt.Sprintf("≥ %d GB", wf.MinVramGB)).Style(StTagMuted)
							})
							if pubMap[wf.ID] {
								renderStatusInline(ColSuccess, "已同步到 PS")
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

	// 3. Calm footer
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
				comfyOK := a.ComfyInstance.Get() != nil
				_, _, fuzzyCnt, missingBytes := summarizeSlots(matches)
				allReady := comfyOK && wf != nil && fuzzyCnt == 0 && missingBytes == 0

				if comfyOK && wf != nil && missingBytes > 0 {
					mui.Button("下载缺失").Style(StBtnPillSecondary).
						OnClick(func() { a.enqueueAllMissing(c, *wf, matches) })
				}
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
					Disabled(!allReady || a.ModelsBusy.Get()).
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
					mui.Text(sm.Model.Filename).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true))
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
				mui.Text(sm.Model.Filename).Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true))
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

func (a *App) publishWorkflowToBridge(c *mui.Context, wf manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		return
	}
	tmpl, err := manifest.LoadTemplateJSON(wf, a.DevCfg)
	if err != nil {
		c.Toast("读取模板失败：" + err.Error())
		return
	}
	pkg, err := bridge.BuildWorkflowPackage(wf, tmpl, matches)
	if err != nil {
		c.Toast("构建工作流失败：" + err.Error())
		return
	}

	a.ModelsBusy.Set(true)
	go func() {
		var pubErr error
		if inst.Running && inst.BridgeAvailable {
			pubErr = bridge.PublishOnline(context.Background(), a.ComfyEndpoint.Peek(), pkg)
		} else {
			pubErr = bridge.PublishOffline(inst.WorkflowStoreDir, pkg)
		}
		c.Post(func() {
			a.ModelsBusy.Set(false)
			if pubErr != nil {
				c.Toast("同步失败：" + pubErr.Error())
				return
			}
			pub := make(map[string]bool)
			for k, v := range a.PublishedWfs.Peek() {
				pub[k] = v
			}
			pub[wf.ID] = true
			a.PublishedWfs.Set(pub)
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
