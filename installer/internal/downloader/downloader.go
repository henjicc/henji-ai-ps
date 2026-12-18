package downloader

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
)

type Status string

const (
	StatusQueued      Status = "queued"
	StatusDownloading Status = "downloading"
	StatusPaused      Status = "paused"
	StatusVerifying   Status = "verifying"
	StatusDone        Status = "done"
	StatusFailed      Status = "failed"
)

type Progress struct {
	BytesDone    int64
	TotalBytes   int64
	SpeedBps     float64
	ActiveMirror string
	Status       Status
	Error        string
}

type Request struct {
	Sources      []manifest.ResolvedMirrorURL
	DestPath     string
	ExpectedSize int64
	ExpectedSHA  string // Optional 64-char hex sha256; verified when non-empty
	Client       *http.Client
	OnProgress   func(Progress)
}

// DownloadWithFallback downloads a weight file with China-friendly multi-mirror
// fallback, HTTP Range resume via `.part` file, and optional SHA-256 verification.
func DownloadWithFallback(ctx context.Context, req Request) error {
	if len(req.Sources) == 0 {
		return errors.New("该模型暂无可用下载地址")
	}
	if err := os.MkdirAll(filepath.Dir(req.DestPath), 0o755); err != nil {
		return fmt.Errorf("无法创建目标模型目录：%w", err)
	}

	client := req.Client
	if client == nil {
		client = &http.Client{
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				ResponseHeaderTimeout: 30 * time.Second,
			},
		}
	}

	partPath := req.DestPath + ".part"
	var lastErr error

	for _, src := range req.Sources {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		err := downloadSingleMirror(ctx, client, src, partPath, req.ExpectedSize, req.OnProgress)
		if err == nil {
			if req.ExpectedSHA != "" {
				if req.OnProgress != nil {
					req.OnProgress(Progress{
						BytesDone:    req.ExpectedSize,
						TotalBytes:   req.ExpectedSize,
						ActiveMirror: src.Provider,
						Status:       StatusVerifying,
					})
				}
				if verr := verifyFileSHA256(partPath, req.ExpectedSHA); verr != nil {
					_ = os.Remove(partPath)
					lastErr = verr
					continue
				}
			}
			if err := os.Rename(partPath, req.DestPath); err != nil {
				return fmt.Errorf("落盘模型文件失败：%w", err)
			}
			if req.OnProgress != nil {
				st, _ := os.Stat(req.DestPath)
				sz := req.ExpectedSize
				if st != nil {
					sz = st.Size()
				}
				req.OnProgress(Progress{
					BytesDone:    sz,
					TotalBytes:   sz,
					ActiveMirror: src.Provider,
					Status:       StatusDone,
				})
			}
			return nil
		}
		if errors.Is(err, context.Canceled) {
			return err
		}
		lastErr = err
	}

	if lastErr == nil {
		lastErr = errors.New("全部镜像源下载失败")
	}
	return lastErr
}

func downloadSingleMirror(
	ctx context.Context,
	client *http.Client,
	src manifest.ResolvedMirrorURL,
	partPath string,
	expectedSize int64,
	onProgress func(Progress),
) error {
	var offset int64
	if st, err := os.Stat(partPath); err == nil && !st.IsDir() {
		offset = st.Size()
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, src.URL, nil)
	if err != nil {
		return err
	}
	httpReq.Header.Set("User-Agent", "HenjiAI-PS-Installer/1.0")
	if offset > 0 {
		httpReq.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}

	resp, err := client.Do(httpReq)
	if err != nil {
		return fmt.Errorf("[%s] 连接失败：%w", src.Provider, err)
	}
	defer resp.Body.Close()

	// Handle Range Not Satisfiable (e.g. file already complete or stale .part).
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && offset > 0 {
		_ = os.Remove(partPath)
		return fmt.Errorf("[%s] 断点范围失效，需重新尝试", src.Provider)
	}

	var out *os.File
	total := expectedSize

	switch resp.StatusCode {
	case http.StatusPartialContent:
		if resp.ContentLength > 0 {
			total = offset + resp.ContentLength
		}
		out, err = os.OpenFile(partPath, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644)
	case http.StatusOK:
		offset = 0
		if resp.ContentLength > 0 {
			total = resp.ContentLength
		}
		out, err = os.OpenFile(partPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	default:
		return fmt.Errorf("[%s] 返回状态码 HTTP %d", src.Provider, resp.StatusCode)
	}
	if err != nil {
		return err
	}
	defer out.Close()

	buf := make([]byte, 256*1024)
	done := offset
	lastTick := time.Now()
	lastBytes := done

	if onProgress != nil {
		onProgress(Progress{
			BytesDone:    done,
			TotalBytes:   total,
			ActiveMirror: src.Provider,
			Status:       StatusDownloading,
		})
	}

	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := out.Write(buf[:n]); werr != nil {
				return werr
			}
			done += int64(n)
			now := time.Now()
			if onProgress != nil && now.Sub(lastTick) >= 200*time.Millisecond {
				dt := now.Sub(lastTick).Seconds()
				speed := float64(done-lastBytes) / max(dt, 0.001)
				onProgress(Progress{
					BytesDone:    done,
					TotalBytes:   total,
					SpeedBps:     speed,
					ActiveMirror: src.Provider,
					Status:       StatusDownloading,
				})
				lastTick = now
				lastBytes = done
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return rerr
		}
	}

	return out.Sync()
}

func verifyFileSHA256(path, expectedHex string) error {
	want := strings.ToLower(strings.TrimSpace(expectedHex))
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != want {
		return fmt.Errorf("SHA-256 校验失败：期望 %s，实际 %s", want[:12], got[:12])
	}
	return nil
}
