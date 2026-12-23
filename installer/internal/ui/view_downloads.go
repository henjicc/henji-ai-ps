package ui

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/matcher"
)

type slotDownloadViewKey struct {
	HasTask bool
	TaskID  string
	Status  downloader.Status
}

type workflowDownloadSummary struct {
	HasDownloading   bool
	HasQueued        bool
	HasPaused        bool
	HasFailed        bool
	ActiveBytesDone  int64
	ActiveTotalBytes int64
	ActivePct        int
}

type wfListStatusKind int

const (
	wfStatusNone wfListStatusKind = iota
	wfStatusDownloading
	wfStatusQueued
	wfStatusPaused
	wfStatusFailed
	wfStatusPublished
	wfStatusReady
	wfStatusFuzzy
	wfStatusMissing
)

func (a *App) initDownloadManager() {
	a.dlMgr = downloader.NewManager(downloader.ManagerOptions{
		MaxConcurrent: 1,
		DownloadFunc: func(ctx context.Context, req downloader.Request) error {
			dlFn := a.downloadModel
			if dlFn == nil {
				dlFn = downloader.DownloadWithFallback
			}
			return dlFn(ctx, req)
		},
		OnChange: func(_ []downloader.TaskSnapshot) {
			a.scheduleDownloadsSync()
		},
		OnComplete: func(snap downloader.TaskSnapshot) {
			a.mu.Lock()
			uiCtx := a.dlUI
			a.mu.Unlock()
			if uiCtx == nil {
				a.syncDownloadsFromManager()
				a.RefreshWorkflowMatches()
				return
			}
			uiCtx.Post(func() {
				a.syncDownloadsFromManager()
				a.RefreshWorkflowMatches()
				a.publishPendingHomeWorkflow(uiCtx)
				uiCtx.Toast("下载完成：" + snap.Filename)
			})
		},
	})
}

func (a *App) bindDownloadUIContext(c *mui.Context) {
	if c == nil {
		return
	}
	a.mu.Lock()
	a.dlUI = c
	a.mu.Unlock()
}

func (a *App) scheduleDownloadsSync() {
	if !a.dlSyncPending.CompareAndSwap(false, true) {
		return
	}
	a.mu.Lock()
	uiCtx := a.dlUI
	a.mu.Unlock()
	if uiCtx == nil {
		a.dlSyncPending.Store(false)
		a.syncDownloadsFromManager()
		return
	}
	uiCtx.Post(func() {
		a.dlSyncPending.Store(false)
		a.syncDownloadsFromManager()
	})
}

func (a *App) syncDownloadsFromManager() {
	if a.dlMgr == nil {
		return
	}
	snaps := a.dlMgr.Snapshot()
	if len(snaps) == 0 {
		a.Downloads.Set(nil)
		return
	}
	items := make([]DownloadItem, len(snaps))
	for i, sn := range snaps {
		items[i] = downloadItemFromSnapshot(sn)
	}
	a.Downloads.Set(items)
}

func downloadItemFromSnapshot(sn downloader.TaskSnapshot) DownloadItem {
	return DownloadItem{
		ID:           sn.ID,
		ModelID:      sn.ModelID,
		ModelSpec:    sn.ModelSpec,
		Filename:     sn.Filename,
		Subdir:       sn.Subdir,
		DestPath:     sn.DestPath,
		SizeBytes:    sn.SizeBytes,
		BytesDone:    sn.BytesDone,
		TotalBytes:   sn.TotalBytes,
		SpeedBps:     sn.SpeedBps,
		ActiveMirror: sn.ActiveMirror,
		Status:       sn.Status,
		Error:        sn.Error,
	}
}

func (a *App) enqueueAllMissing(c *mui.Context, _ manifest.WorkflowSpec, matches []matcher.SlotMatchResult) {
	a.bindDownloadUIContext(c)
	inst := a.ComfyInstance.Peek()
	if inst == nil {
		c.Toast("请先接入 ComfyUI 目录")
		return
	}

	preferred := mirrorIDFromLabel(a.MirrorChoice.Peek())
	targetModelsDir, _ := resolveDownloadModelsRoot(inst)

	added := 0
	resumed := 0
	alreadyActive := 0
	var firstErr string

	for _, sm := range matches {
		if sm.Slot.Optional || sm.Tier != matcher.TierMissing {
			continue
		}
		sources := a.ManifestData.ResolveDownloadURLs(sm.Model, preferred)
		if len(sources) == 0 {
			if firstErr == "" {
				firstErr = "暂无可用镜像地址"
			}
			continue
		}
		destPath, err := validateModelDestPath(targetModelsDir, sm.Model.Subdir, sm.Model.Filename)
		if err != nil {
			if firstErr == "" {
				firstErr = err.Error()
			}
			continue
		}
		_, outcome := a.dlMgr.Enqueue(downloader.TaskSpec{
			ModelID:      sm.Slot.ModelID,
			ModelSpec:    sm.Model,
			Filename:     sm.Model.Filename,
			Subdir:       sm.Model.Subdir,
			DestPath:     destPath,
			Sources:      sources,
			ExpectedSize: sm.Model.SizeBytes,
			ExpectedSHA:  sm.Model.SHA256,
		})
		switch outcome {
		case downloader.EnqueueAdded:
			added++
		case downloader.EnqueueResumed:
			resumed++
		case downloader.EnqueueAlreadyActive:
			alreadyActive++
		}
	}

	a.syncDownloadsFromManager()

	if added+resumed == 0 {
		if firstErr != "" {
			c.Toast(firstErr)
		} else if alreadyActive > 0 {
			c.Toast("缺失权重均已在下载队列中")
		}
	}
}

func (a *App) enqueueSingleModel(c *mui.Context, sm matcher.SlotMatchResult) {
	a.bindDownloadUIContext(c)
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

	_, outcome := a.dlMgr.Enqueue(downloader.TaskSpec{
		ModelID:      sm.Slot.ModelID,
		ModelSpec:    sm.Model,
		Filename:     sm.Model.Filename,
		Subdir:       sm.Model.Subdir,
		DestPath:     destPath,
		Sources:      sources,
		ExpectedSize: sm.Model.SizeBytes,
		ExpectedSHA:  sm.Model.SHA256,
	})
	a.syncDownloadsFromManager()

	if outcome == downloader.EnqueueAlreadyActive {
		c.Toast(sm.Model.Filename + " 已在下载队列中")
	}
}

func (a *App) pauseDownloadByID(c *mui.Context, id string) {
	a.bindDownloadUIContext(c)
	if a.dlMgr == nil {
		return
	}
	if a.dlMgr.Pause(id) {
		a.syncDownloadsFromManager()
	}
}

func (a *App) resumeDownloadByID(c *mui.Context, id string) {
	a.bindDownloadUIContext(c)
	if a.dlMgr == nil {
		return
	}
	var spec manifest.ModelSpec
	found := false
	for _, sn := range a.dlMgr.Snapshot() {
		if sn.ID == id {
			spec = sn.ModelSpec
			found = true
			break
		}
	}
	if !found {
		return
	}

	preferred := mirrorIDFromLabel(a.MirrorChoice.Peek())
	sources := a.ManifestData.ResolveDownloadURLs(spec, preferred)
	if len(sources) == 0 {
		c.Toast("暂无可用镜像地址")
		return
	}
	if _, ok := a.dlMgr.Resume(id, sources); ok {
		a.syncDownloadsFromManager()
	}
}

func (a *App) cancelDownloadByID(c *mui.Context, id string) {
	a.bindDownloadUIContext(c)
	if a.dlMgr == nil {
		return
	}
	if a.dlMgr.Cancel(id) {
		a.syncDownloadsFromManager()
		a.RefreshWorkflowMatches()
	}
}

func expectedModelDestPath(inst *comfydetect.ComfyInstance, spec manifest.ModelSpec) string {
	if inst == nil {
		return ""
	}
	root, _ := resolveDownloadModelsRoot(inst)
	if strings.TrimSpace(root) == "" {
		return ""
	}
	dest, err := validateModelDestPath(root, spec.Subdir, spec.Filename)
	if err != nil {
		return ""
	}
	return dest
}

// findActiveDownloadForModel matches an incomplete download item to a model slot,
// including weights shared across multiple workflows (matched by DestPath, ModelID, or subdir+filename).
func findActiveDownloadForModel(items []DownloadItem, modelID string, spec manifest.ModelSpec, destPath string) (DownloadItem, bool) {
	normSubdir := strings.ToLower(strings.Trim(filepath.ToSlash(strings.TrimSpace(spec.Subdir)), "/"))
	normFile := strings.ToLower(strings.TrimSpace(spec.Filename))
	normModelID := strings.ToLower(strings.TrimSpace(modelID))

	for _, it := range items {
		if it.Status == downloader.StatusDone {
			continue
		}
		if destPath != "" && samePathFold(it.DestPath, destPath) {
			return it, true
		}
		if normModelID != "" && strings.ToLower(strings.TrimSpace(it.ModelID)) == normModelID {
			return it, true
		}
		itSubdir := strings.ToLower(strings.Trim(filepath.ToSlash(strings.TrimSpace(it.Subdir)), "/"))
		itFile := strings.ToLower(strings.TrimSpace(it.Filename))
		if normFile != "" && itFile == normFile && itSubdir == normSubdir {
			return it, true
		}
	}
	return DownloadItem{}, false
}

func findDownloadByID(items []DownloadItem, id string) (DownloadItem, bool) {
	for _, it := range items {
		if it.ID == id {
			return it, true
		}
	}
	return DownloadItem{}, false
}

func (a *App) summarizeWorkflowDownloads(wf manifest.WorkflowSpec, items []DownloadItem, inst *comfydetect.ComfyInstance) workflowDownloadSummary {
	var sum workflowDownloadSummary
	if len(items) == 0 {
		return sum
	}
	seenTask := make(map[string]bool)
	for _, slot := range wf.Slots {
		spec, ok := a.ManifestData.Models[slot.ModelID]
		if !ok {
			continue
		}
		destPath := expectedModelDestPath(inst, spec)
		it, matched := findActiveDownloadForModel(items, slot.ModelID, spec, destPath)
		if !matched || seenTask[it.ID] {
			continue
		}
		seenTask[it.ID] = true
		switch it.Status {
		case downloader.StatusDownloading, downloader.StatusVerifying:
			sum.HasDownloading = true
			sum.ActiveBytesDone += it.BytesDone
			sum.ActiveTotalBytes += it.TotalBytes
		case downloader.StatusQueued:
			sum.HasQueued = true
		case downloader.StatusPaused:
			sum.HasPaused = true
		case downloader.StatusFailed:
			sum.HasFailed = true
		}
	}
	if sum.ActiveTotalBytes > 0 {
		pct := int(sum.ActiveBytesDone * 100 / sum.ActiveTotalBytes)
		if pct < 0 {
			pct = 0
		}
		if pct > 100 {
			pct = 100
		}
		if pct >= 100 && sum.ActiveBytesDone < sum.ActiveTotalBytes {
			pct = 99
		}
		sum.ActivePct = pct
	}
	return sum
}

func summarizeMissingDownloadState(
	matches []matcher.SlotMatchResult,
	items []DownloadItem,
	inst *comfydetect.ComfyInstance,
) (totalMissing, activeMissing, pausedOrFailedMissing, unqueuedMissing int) {
	for _, sm := range matches {
		if sm.Slot.Optional || sm.Tier != matcher.TierMissing {
			continue
		}
		totalMissing++
		destPath := expectedModelDestPath(inst, sm.Model)
		it, matched := findActiveDownloadForModel(items, sm.Slot.ModelID, sm.Model, destPath)
		if !matched {
			unqueuedMissing++
			continue
		}
		switch it.Status {
		case downloader.StatusDownloading, downloader.StatusVerifying, downloader.StatusQueued:
			activeMissing++
		case downloader.StatusPaused, downloader.StatusFailed:
			pausedOrFailedMissing++
		default:
			unqueuedMissing++
		}
	}
	return totalMissing, activeMissing, pausedOrFailedMissing, unqueuedMissing
}

func (a *App) renderWorkflowListStatus(
	wf manifest.WorkflowSpec,
	comfyInst *comfydetect.ComfyInstance,
	published bool,
	r WorkflowReadiness,
) {
	mui.DynamicOn(func() wfListStatusKind {
		dls := a.Downloads.Get()
		sum := a.summarizeWorkflowDownloads(wf, dls, comfyInst)
		switch {
		case sum.HasDownloading:
			return wfStatusDownloading
		case sum.HasQueued:
			return wfStatusQueued
		case sum.HasPaused:
			return wfStatusPaused
		case sum.HasFailed:
			return wfStatusFailed
		case published:
			return wfStatusPublished
		case comfyInst != nil && r.TotalReq > 0 && r.MissingReq == 0 && r.FuzzyReq == 0:
			return wfStatusReady
		case comfyInst != nil && r.MissingReq == 0 && r.FuzzyReq > 0:
			return wfStatusFuzzy
		case comfyInst != nil && r.MissingReq > 0:
			return wfStatusMissing
		default:
			return wfStatusNone
		}
	}, func(kind wfListStatusKind) {
		switch kind {
		case wfStatusDownloading:
			mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
				renderDot(ColLink)
				mui.Text(func() string {
					sum := a.summarizeWorkflowDownloads(wf, a.Downloads.Get(), comfyInst)
					if sum.ActiveTotalBytes > 0 {
						return fmt.Sprintf("下载中 %d%%", sum.ActivePct)
					}
					return "下载中"
				}).Style(s.FontSize(11), s.TextColor(ColLink), s.NoWrap(true))
			})
		case wfStatusQueued:
			renderStatusInline(ColLink, "等待下载")
		case wfStatusPaused:
			mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
				renderDot(ColWarning)
				mui.Text("已暂停").Style(s.FontSize(11), s.TextColor(ColWarningText), s.NoWrap(true))
			})
		case wfStatusFailed:
			mui.Row().Style(s.Align(s.Center), s.Gap(5)).Children(func() {
				renderDot(ColDanger)
				mui.Text("下载失败").Style(s.FontSize(11), s.TextColor(ColDangerText), s.NoWrap(true))
			})
		case wfStatusPublished:
			renderStatusInline(ColSuccess, "已同步")
		case wfStatusReady:
			renderStatusInline(ColSuccess, "就绪")
		case wfStatusFuzzy:
			renderStatusInline(ColWarning, "待确认")
		case wfStatusMissing:
			mui.Text(fmt.Sprintf("缺 %d 项", r.MissingReq)).Style(StMeta)
		}
	})
}

func (a *App) renderModelSlotWithDownload(
	c *mui.Context,
	sm matcher.SlotMatchResult,
	comfyInst *comfydetect.ComfyInstance,
	renderIdle func(),
) {
	destPath := expectedModelDestPath(comfyInst, sm.Model)
	mui.DynamicOn(func() slotDownloadViewKey {
		it, ok := findActiveDownloadForModel(a.Downloads.Get(), sm.Slot.ModelID, sm.Model, destPath)
		if !ok {
			return slotDownloadViewKey{}
		}
		return slotDownloadViewKey{
			HasTask: true,
			TaskID:  it.ID,
			Status:  it.Status,
		}
	}, func(k slotDownloadViewKey) {
		if !k.HasTask {
			renderIdle()
			return
		}
		a.renderModelSlotDownloadCard(c, sm, k)
	})
}

func (a *App) renderModelSlotDownloadCard(c *mui.Context, sm matcher.SlotMatchResult, k slotDownloadViewKey) {
	taskID := k.TaskID
	st := k.Status

	borderCol := ColBorder
	if st == downloader.StatusDownloading || st == downloader.StatusVerifying {
		borderCol = ColCardSelBorder
	}

	mui.Column().Style(s.Of(StCard, s.Padding(10, 14), s.Gap(6), s.BorderColor(borderCol))).Children(func() {
		// Row 1: role + optional badge on the left, compact actions on the right (never crowds filename)
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
			mui.Row().Style(s.Align(s.Center), s.Gap(6), s.Grow(1), s.Width(0)).Children(func() {
				renderDot(downloadStatusColor(st))
				mui.Text(sm.Model.Role).Style(StMeta, s.NoWrap(true))
				if sm.Slot.Optional {
					mui.Text("可选").Style(StTagMuted, s.NoWrap(true))
				}
			})

			mui.Row().Style(s.Shrink(0), s.Align(s.Center), s.Gap(6)).Children(func() {
				switch st {
				case downloader.StatusDownloading, downloader.StatusVerifying, downloader.StatusQueued:
					mui.Button("暂停").Style(StBtnInlineSecondary).
						OnClick(func() { a.pauseDownloadByID(c, taskID) })
					mui.Button("取消").Style(StBtnInlineDanger).
						OnClick(func() { a.cancelDownloadByID(c, taskID) })
				case downloader.StatusPaused:
					mui.Button("继续").Style(StBtnInlineSecondary).
						OnClick(func() { a.resumeDownloadByID(c, taskID) })
					mui.Button("取消").Style(StBtnInlineDanger).
						OnClick(func() { a.cancelDownloadByID(c, taskID) })
				case downloader.StatusFailed:
					mui.Button("重试").Style(StBtnInlineSecondary).
						OnClick(func() { a.resumeDownloadByID(c, taskID) })
					mui.Button("取消").Style(StBtnInlineDanger).
						OnClick(func() { a.cancelDownloadByID(c, taskID) })
				}
			})
		})

		// Row 2: full-width model filename
		mui.Text(sm.Model.Filename).
			Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true), s.Width(s.Fill)).
			TooltipTruncated()

		// Row 3: compact progress bar for downloading / verifying / paused
		if st == downloader.StatusDownloading || st == downloader.StatusVerifying || st == downloader.StatusPaused {
			mui.ProgressBar(func() float64 {
				it, ok := findDownloadByID(a.Downloads.Get(), taskID)
				if !ok {
					return 0
				}
				return downloadProgressRatio(it)
			}).Style(s.Width(s.Fill), s.Height(3), s.TextColor(downloadProgressBarColor(st)))
		}

		// Row 4: compact single-line transfer state
		metaCol := ColTextMuted
		if st == downloader.StatusFailed {
			metaCol = ColDangerText
		}
		metaEl := mui.Text(func() string {
			it, ok := findDownloadByID(a.Downloads.Get(), taskID)
			if !ok {
				return ""
			}
			return formatSlotDownloadMeta(it)
		}).Style(s.FontSize(11), s.TextColor(metaCol), s.NoWrap(true), s.Width(s.Fill))
		if st == downloader.StatusFailed {
			metaEl.Tooltip(func() string {
				if it, ok := findDownloadByID(a.Downloads.Get(), taskID); ok {
					return it.Error
				}
				return ""
			})
		} else {
			metaEl.TooltipTruncated()
		}
	})
}

func (a *App) renderDownloadQueueDialog(c *mui.Context) {
	AnimatedDialog(a.QueueOpen, func(panel mui.Element) {
		panel.Style(s.Width(480), s.Padding(16))
		mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
			mui.Text("下载队列").Style(StTitle)
			mui.Button("关闭").Style(StBtnSecondary).OnClick(func() { a.QueueOpen.Set(false) })
		})

		mui.ScrollView().Style(s.Width(s.Fill), s.MaxHeight(300)).Children(func() {
			mui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
				mui.Show(func() bool { return len(a.Downloads.Get()) == 0 }, func() {
					mui.Text("暂无下载任务").Style(StMuted)
				}, func() {
					// Key rows by task ID with ForStore so 200ms progress ticks update text/bars
					// in place without destroying action buttons mid-click.
					mui.ForStore(a.Downloads, func(it DownloadItem) string { return it.ID }, func(item *mui.Store[DownloadItem]) {
						id := item.Peek().ID
						filename := item.Peek().Filename
						statusMemo := item.Select(func(it *DownloadItem) downloader.Status { return it.Status })
						errMemo := item.Select(func(it *DownloadItem) string { return it.Error })

						mui.Column().Style(StSubCard, s.Gap(6)).Children(func() {
							mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
								mui.Text(filename).
									Style(s.FontSize(12), s.TextColor(ColText), s.NoWrap(true), s.Grow(1), s.Width(0)).
									TooltipTruncated()
								mui.Text(func() string {
									return downloadStatusText(item.Get())
								}).Style(s.FontSize(11), s.NoWrap(true), s.TextColor(func() s.Color {
									return downloadStatusColor(statusMemo.Get())
								}))
							})

							mui.ProgressBar(func() float64 {
								return downloadProgressRatio(item.Get())
							}).Style(s.Width(s.Fill), s.Height(4), s.TextColor(func() s.Color {
								return downloadProgressBarColor(statusMemo.Get())
							}))

							mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
								mui.Text(func() string {
									return downloadQueueMetaText(item.Get())
								}).Style(StMeta, s.NoWrap(true), s.Grow(1), s.Width(0))

								mui.DynamicOn(statusMemo.Get, func(st downloader.Status) {
									mui.Row().Style(s.Shrink(0), s.Align(s.Center), s.Gap(6)).Children(func() {
										switch st {
										case downloader.StatusDownloading, downloader.StatusVerifying, downloader.StatusQueued:
											mui.Button("暂停").Style(StBtnInlineSecondary).
												OnClick(func() { a.pauseDownloadByID(c, id) })
											mui.Button("取消").Style(StBtnInlineDanger).
												OnClick(func() { a.cancelDownloadByID(c, id) })
										case downloader.StatusPaused:
											mui.Button("继续").Style(StBtnInlineSecondary).
												OnClick(func() { a.resumeDownloadByID(c, id) })
											mui.Button("取消").Style(StBtnInlineDanger).
												OnClick(func() { a.cancelDownloadByID(c, id) })
										case downloader.StatusFailed:
											mui.Button("重试").Style(StBtnInlineSecondary).
												OnClick(func() { a.resumeDownloadByID(c, id) })
											mui.Button("取消").Style(StBtnInlineDanger).
												OnClick(func() { a.cancelDownloadByID(c, id) })
										}
									})
								})
							})

							mui.DynamicOn(errMemo.Get, func(errText string) {
								if errText == "" {
									return
								}
								mui.Text(errText).
									Style(s.FontSize(11), s.TextColor(ColDangerText), s.NoWrap(true), s.Width(s.Fill)).
									Tooltip(errText)
							})
						})
					})
				})
			})
		})
	})
}

func downloadProgressPct(item DownloadItem) int {
	if item.Status == downloader.StatusDone {
		return 100
	}
	if item.TotalBytes <= 0 {
		return 0
	}
	pct := int(item.BytesDone * 100 / item.TotalBytes)
	if pct < 0 {
		return 0
	}
	if pct > 100 {
		return 100
	}
	if (item.Status == downloader.StatusDownloading || item.Status == downloader.StatusPaused) &&
		pct >= 100 && item.BytesDone < item.TotalBytes {
		return 99
	}
	return pct
}

func downloadProgressRatio(item DownloadItem) float64 {
	if item.Status == downloader.StatusDone {
		return 1.0
	}
	if item.TotalBytes <= 0 {
		return 0.0
	}
	r := float64(item.BytesDone) / float64(item.TotalBytes)
	if r < 0 {
		return 0
	}
	if r > 1 {
		return 1
	}
	return r
}

func downloadStatusColor(st downloader.Status) s.Color {
	switch st {
	case downloader.StatusDone:
		return ColSuccess
	case downloader.StatusPaused:
		return ColWarningText
	case downloader.StatusFailed:
		return ColDangerText
	case downloader.StatusQueued:
		return ColTextMuted
	default:
		return ColLink
	}
}

func downloadProgressBarColor(st downloader.Status) s.Color {
	switch st {
	case downloader.StatusDone:
		return ColSuccess
	case downloader.StatusPaused:
		return ColTextSubtle
	case downloader.StatusFailed:
		return ColDanger
	default:
		return ColAccent
	}
}

func formatSpeed(bps float64) string {
	if bps <= 0 {
		return ""
	}
	mb := bps / (1024 * 1024)
	if mb >= 1.0 {
		return fmt.Sprintf("%.1f MB/s", mb)
	}
	kb := bps / 1024
	if kb >= 1.0 {
		return fmt.Sprintf("%.0f KB/s", kb)
	}
	return fmt.Sprintf("%.0f B/s", bps)
}

func formatProgressBytes(done, total int64) string {
	const (
		kb = 1024.0
		mb = 1024.0 * 1024.0
		gb = 1024.0 * 1024.0 * 1024.0
	)
	if total >= int64(gb) {
		return fmt.Sprintf("%.1f/%.1f GB", float64(done)/gb, float64(total)/gb)
	}
	if total >= int64(mb) {
		return fmt.Sprintf("%.0f/%.0f MB", float64(done)/mb, float64(total)/mb)
	}
	if total >= int64(kb) {
		return fmt.Sprintf("%.0f/%.0f KB", float64(done)/kb, float64(total)/kb)
	}
	if total > 0 {
		return fmt.Sprintf("%d/%d B", done, total)
	}
	if done > 0 {
		return formatBytesGB(done)
	}
	return ""
}

func formatSlotDownloadMeta(item DownloadItem) string {
	switch item.Status {
	case downloader.StatusQueued:
		if item.BytesDone > 0 && item.TotalBytes > 0 {
			return fmt.Sprintf("等待下载 · %d%% · %s", downloadProgressPct(item), formatProgressBytes(item.BytesDone, item.TotalBytes))
		}
		if sz := formatBytesGB(item.TotalBytes); sz != "" {
			return "等待下载 · " + sz
		}
		return "等待下载"
	case downloader.StatusVerifying:
		if sz := formatBytesGB(item.TotalBytes); sz != "" {
			return "校验中… · " + sz
		}
		return "校验中…"
	case downloader.StatusPaused:
		parts := []string{"已暂停"}
		if item.TotalBytes > 0 {
			parts = append(parts, fmt.Sprintf("%d%%", downloadProgressPct(item)))
		}
		if pair := formatProgressBytes(item.BytesDone, item.TotalBytes); pair != "" {
			parts = append(parts, pair)
		}
		return strings.Join(parts, " · ")
	case downloader.StatusFailed:
		msg := strings.TrimSpace(strings.ReplaceAll(item.Error, "\n", " "))
		if msg != "" {
			return "失败 · " + msg
		}
		return "下载失败"
	case downloader.StatusDone:
		return "已完成"
	default: // StatusDownloading
		var parts []string
		if item.TotalBytes > 0 {
			parts = append(parts, fmt.Sprintf("%d%%", downloadProgressPct(item)))
		} else {
			parts = append(parts, "下载中")
		}
		if spd := formatSpeed(item.SpeedBps); spd != "" {
			parts = append(parts, spd)
		}
		if pair := formatProgressBytes(item.BytesDone, item.TotalBytes); pair != "" {
			parts = append(parts, pair)
		}
		return strings.Join(parts, " · ")
	}
}

func downloadQueueMetaText(item DownloadItem) string {
	var parts []string
	if m := strings.TrimSpace(item.ActiveMirror); m != "" {
		parts = append(parts, m)
	}
	if item.Status == downloader.StatusDone {
		if sz := formatBytesGB(item.TotalBytes); sz != "" {
			parts = append(parts, sz)
		}
	} else if pair := formatProgressBytes(item.BytesDone, item.TotalBytes); pair != "" {
		parts = append(parts, pair)
	} else if sz := formatBytesGB(item.TotalBytes); sz != "" {
		parts = append(parts, sz)
	}
	return strings.Join(parts, " · ")
}

func downloadStatusText(item DownloadItem) string {
	switch item.Status {
	case downloader.StatusDone:
		return "已完成"
	case downloader.StatusQueued:
		return "等待下载"
	case downloader.StatusVerifying:
		return "校验中…"
	case downloader.StatusPaused:
		if item.TotalBytes > 0 {
			return fmt.Sprintf("已暂停 · %d%%", downloadProgressPct(item))
		}
		return "已暂停"
	case downloader.StatusFailed:
		return "失败"
	default:
		spd := formatSpeed(item.SpeedBps)
		if item.TotalBytes > 0 {
			pct := downloadProgressPct(item)
			if spd != "" {
				return fmt.Sprintf("%d%% · %s", pct, spd)
			}
			return fmt.Sprintf("%d%%", pct)
		}
		if spd != "" {
			return spd
		}
		return "下载中…"
	}
}
