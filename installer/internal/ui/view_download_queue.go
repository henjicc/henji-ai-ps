package ui

import (
	"fmt"
	"path/filepath"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/comfydetect"
	"github.com/henjicc/henji-ai-ps/installer/internal/downloader"
)

// downloadQueueStats aggregates the queue for its summary line and bulk actions.
type downloadQueueStats struct {
	Total, Done, Active, Paused, Failed int
	BytesDone, BytesTotal               int64
	SpeedBps                            float64
}

func queueStats(items []DownloadItem) downloadQueueStats {
	st := downloadQueueStats{Total: len(items)}
	for _, it := range items {
		size := max(it.TotalBytes, it.SizeBytes)
		st.BytesTotal += size
		switch it.Status {
		case downloader.StatusDone:
			st.Done++
			st.BytesDone += size
			continue
		case downloader.StatusPaused:
			st.Paused++
		case downloader.StatusFailed:
			st.Failed++
		default:
			st.Active++
			st.SpeedBps += it.SpeedBps
		}
		st.BytesDone += it.BytesDone
	}
	return st
}

func (st downloadQueueStats) ratio() float64 {
	if st.BytesTotal <= 0 {
		return 0
	}
	return min(float64(st.BytesDone)/float64(st.BytesTotal), 1)
}

func (st downloadQueueStats) summary() string {
	parts := []string{fmt.Sprintf("已完成 %d/%d", st.Done, st.Total)}
	if pair := formatProgressBytes(st.BytesDone, st.BytesTotal); pair != "" {
		parts = append(parts, pair)
	}
	if spd := formatSpeed(st.SpeedBps); spd != "" {
		parts = append(parts, spd)
	}
	// Paused and failed tasks are not moving, so an estimate that includes them would be wrong.
	if st.Paused+st.Failed == 0 {
		if eta := formatETA(st.BytesTotal-st.BytesDone, st.SpeedBps); eta != "" {
			parts = append(parts, eta)
		}
	}
	return strings.Join(parts, " · ")
}

func formatETA(remaining int64, bps float64) string {
	if remaining <= 0 || bps < 1024 {
		return ""
	}
	d := time.Duration(float64(remaining) / bps * float64(time.Second))
	switch {
	case d < time.Minute:
		return "剩余不到 1 分钟"
	case d < time.Hour:
		return fmt.Sprintf("剩余 %d 分钟", int(d.Minutes()))
	default:
		return fmt.Sprintf("剩余 %d 小时 %d 分钟", int(d.Hours()), int(d.Minutes())%60)
	}
}

// downloadDetailText is the line under a queue row's progress bar.
func downloadDetailText(it DownloadItem) string {
	var parts []string
	switch it.Status {
	case downloader.StatusDone:
		return strings.Trim("已完成 · "+formatBytesGB(max(it.TotalBytes, it.SizeBytes)), " ·")
	case downloader.StatusFailed:
		return "下载失败：" + strings.TrimSpace(strings.ReplaceAll(it.Error, "\n", " "))
	case downloader.StatusQueued:
		parts = append(parts, "等待下载")
	case downloader.StatusVerifying:
		parts = append(parts, "正在校验")
	case downloader.StatusPaused:
		parts = append(parts, "已暂停")
	default:
		parts = append(parts, "下载中")
	}
	if pair := formatProgressBytes(it.BytesDone, it.TotalBytes); pair != "" {
		parts = append(parts, pair)
	}
	if it.Status == downloader.StatusDownloading {
		if spd := formatSpeed(it.SpeedBps); spd != "" {
			parts = append(parts, spd)
		}
		if eta := formatETA(it.TotalBytes-it.BytesDone, it.SpeedBps); eta != "" {
			parts = append(parts, eta)
		}
		if m := strings.TrimSpace(it.ActiveMirror); m != "" {
			parts = append(parts, m)
		}
	}
	return strings.Join(parts, " · ")
}

func (a *App) renderDownloadActions(c *mui.Context, id string, st downloader.Status) {
	switch st {
	case downloader.StatusDone:
		renderIconButton(svgFolder, "打开所在目录", StBtnIcon, func() {
			if it, ok := findDownloadByID(a.Downloads.Peek(), id); ok {
				openFolderOrToast(c, filepath.Dir(it.DestPath))
			}
		})
		return
	case downloader.StatusPaused:
		renderIconButton(svgPlay, "继续", StBtnIcon, func() { a.resumeDownloadByID(c, id) })
	case downloader.StatusFailed:
		renderIconButton(svgRefresh, "重试", StBtnIcon, func() { a.resumeDownloadByID(c, id) })
	default:
		renderIconButton(svgPause, "暂停", StBtnIcon, func() { a.pauseDownloadByID(c, id) })
	}
	renderIconButton(svgClose, "取消", StBtnIconDanger, func() { a.cancelDownloadByID(c, id) })
}

func (a *App) resumeAllDownloads(c *mui.Context) {
	for _, it := range a.Downloads.Peek() {
		if it.Status == downloader.StatusPaused || it.Status == downloader.StatusFailed {
			a.resumeDownloadByID(c, it.ID)
		}
	}
}

func openFolderOrToast(c *mui.Context, dir string) {
	if err := comfydetect.OpenFolder(dir); err != nil {
		c.Toast("无法打开目录：" + err.Error())
	}
}

func (a *App) renderDownloadQueueDialog(c *mui.Context) {
	AnimatedDialog(a.QueueOpen, func(panel mui.Element) {
		// A share of the window, so the list keeps its size whatever it holds.
		panel.Style(s.Width(s.Percent(76)), s.Height(s.Percent(80)), s.Padding(0), s.Gap(0))
		stats := mui.NewMemo(func() downloadQueueStats { return queueStats(a.Downloads.Get()) })

		mui.Row().Style(s.Width(s.Fill), s.Height(52), s.Padding(0, 12, 0, 20), s.Align(s.Center), s.Gap(2), s.NoShrink(true)).Children(func() {
			mui.Text("下载队列").Style(StTitle, s.Grow(1), s.Width(0))
			mui.Show(func() bool { return stats.Get().Paused+stats.Get().Failed > 0 }, func() {
				renderIconButton(svgPlay, "全部继续", StBtnIcon, func() { a.resumeAllDownloads(c) })
			})
			mui.Show(func() bool { return stats.Get().Active > 0 }, func() {
				renderIconButton(svgPause, "全部暂停", StBtnIcon, func() {
					a.dlMgr.PauseAll()
					a.syncDownloadsFromManager()
				})
			})
			mui.Show(func() bool { return stats.Get().Done > 0 }, func() {
				renderIconButton(svgClearDone, "清除已完成", StBtnIcon, func() {
					a.dlMgr.ClearCompleted()
					a.syncDownloadsFromManager()
				})
			})
			renderIconButton(svgClose, "关闭", StBtnIcon, func() { a.QueueOpen.Set(false) })
		})

		mui.Show(func() bool { return stats.Get().Total > 0 }, func() {
			mui.Column().Style(s.Width(s.Fill), s.Padding(0, 20, 14, 20), s.Gap(8), s.NoShrink(true)).Children(func() {
				mui.ProgressBar(func() float64 { return stats.Get().ratio() }).
					Style(s.Width(s.Fill), s.Height(5), s.TextColor(ColAccent))
				mui.Text(func() string { return stats.Get().summary() }).Style(StMeta, s.NoWrap(true))
			})
		})
		renderDivider()

		mui.Show(func() bool { return stats.Get().Total == 0 }, func() {
			mui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Align(s.Center), s.Justify(s.Center), s.Gap(10)).Children(func() {
				mui.Icon(svgDownload).Style(s.Width(26), s.Height(26), s.TextColor(ColTextSubtle))
				mui.Text("暂无下载任务").Style(StMuted)
			})
		}, func() {
			mui.ScrollView().Style(s.Width(s.Fill), s.Grow(1), s.Height(0)).Children(func() {
				mui.Column().Style(s.Width(s.Fill), s.Padding(4, 12, 4, 20)).Children(func() {
					// Key rows by task ID with ForStore so 200ms progress ticks update text/bars
					// in place without destroying action buttons mid-click.
					mui.ForStore(a.Downloads, func(it DownloadItem) string { return it.ID }, func(item *mui.Store[DownloadItem]) {
						a.renderDownloadRow(c, item)
					})
				})
			})
		})

		renderDivider()
		mui.Row().Style(s.Width(s.Fill), s.Height(48), s.Padding(0, 12, 0, 20), s.Align(s.Center), s.Gap(10), s.NoShrink(true)).Children(func() {
			mui.Text("下载源").Style(StMeta, s.NoWrap(true))
			mui.Select(a.MirrorChoice, mirrorLabels).Label("下载源").Style(s.Width(170), s.Height(28))
			mui.Dynamic(func() {
				inst := a.ComfyInstance.Get()
				if inst == nil {
					return
				}
				root, _ := resolveDownloadModelsRoot(inst)
				if root == "" {
					return
				}
				mui.Text(root).Style(StPath, s.NoWrap(true), s.Grow(1), s.Width(0), s.TextAlign(s.End)).TooltipTruncated()
				renderIconButton(svgFolder, "打开模型目录", StBtnIcon, func() { openFolderOrToast(c, root) })
			})
		})
	})
}

func (a *App) renderDownloadRow(c *mui.Context, item *mui.Store[DownloadItem]) {
	id := item.Peek().ID
	status := item.Select(func(it *DownloadItem) downloader.Status { return it.Status })

	mui.Row().Style(s.Width(s.Fill), s.Padding(10, 0), s.Align(s.Center), s.Gap(12)).Children(func() {
		mui.Column().Style(s.Grow(1), s.Width(0), s.Gap(6)).Children(func() {
			mui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(10)).Children(func() {
				mui.Text(item.Peek().Filename).
					Style(s.FontSize(13), s.TextColor(ColText), s.NoWrap(true), s.Grow(1), s.Width(0)).
					TooltipTruncated()
				mui.Text(func() string { return fmt.Sprintf("%d%%", downloadProgressPct(item.Get())) }).
					Style(s.FontSize(12), s.TextColor(ColTextMuted), s.NoWrap(true))
			})
			mui.ProgressBar(func() float64 { return downloadProgressRatio(item.Get()) }).
				Style(s.Width(s.Fill), s.Height(4), s.TextColor(func() s.Color { return downloadProgressBarColor(status.Get()) }))
			mui.Text(func() string { return downloadDetailText(item.Get()) }).
				Style(s.FontSize(11), s.NoWrap(true), s.Width(s.Fill), s.TextColor(func() s.Color {
					if status.Get() == downloader.StatusFailed {
						return ColDangerText
					}
					return ColTextMuted
				})).
				TooltipTruncated()
		})
		mui.DynamicOn(status.Get, func(st downloader.Status) {
			mui.Row().Style(s.Width(58), s.NoShrink(true), s.Align(s.Center), s.Justify(s.End), s.Gap(2)).Children(func() {
				a.renderDownloadActions(c, id, st)
			})
		})
	})
}
