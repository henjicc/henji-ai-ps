package downloader

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
	"github.com/henjicc/henji-ai-ps/installer/internal/updater"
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
// fallback, HTTP Range resume via `.part` file, integrity checks, and optional SHA-256 verification.
func DownloadWithFallback(ctx context.Context, req Request) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(req.Sources) == 0 {
		return errors.New("该模型暂无可用下载地址")
	}
	if err := os.MkdirAll(filepath.Dir(req.DestPath), 0o755); err != nil {
		return fmt.Errorf("无法创建目标模型目录：%w", err)
	}

	client := req.Client
	requireHTTPS := client == nil
	if client == nil {
		client = updater.NewSafeHTTPClient(15*time.Second, 30*time.Second, true, "HenjiAI-PS-Installer/1.0")
	}

	partPath := req.DestPath + ".part"
	var lastErr error

	for _, src := range req.Sources {
		if err := ctx.Err(); err != nil {
			return err
		}
		if requireHTTPS && !strings.HasPrefix(strings.ToLower(strings.TrimSpace(src.URL)), "https://") {
			lastErr = fmt.Errorf("[%s] 拒绝非 HTTPS 模型下载地址", src.Provider)
			continue
		}
		err := downloadSingleMirror(ctx, client, src, partPath, req.DestPath, req.ExpectedSize, req.OnProgress, true)
		if err == nil {
			if err := ctx.Err(); err != nil {
				return err
			}
			if verr := verifySafetensorsHeaderIfApplicable(partPath, req.DestPath); verr != nil {
				_ = os.Remove(partPath)
				lastErr = fmt.Errorf("[%s] %w", src.Provider, verr)
				continue
			}
			if req.ExpectedSHA != "" {
				if err := ctx.Err(); err != nil {
					return err
				}
				if req.OnProgress != nil && ctx.Err() == nil {
					req.OnProgress(Progress{
						BytesDone:    req.ExpectedSize,
						TotalBytes:   req.ExpectedSize,
						ActiveMirror: src.Provider,
						Status:       StatusVerifying,
					})
				}
				if verr := verifyFileSHA256Context(ctx, partPath, req.ExpectedSHA); verr != nil {
					if ctx.Err() != nil {
						return ctx.Err()
					}
					if errors.Is(verr, context.Canceled) || errors.Is(verr, context.DeadlineExceeded) {
						return verr
					}
					_ = os.Remove(partPath)
					lastErr = verr
					continue
				}
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := os.Rename(partPath, req.DestPath); err != nil {
				return fmt.Errorf("落盘模型文件失败：%w", err)
			}
			if req.OnProgress != nil && ctx.Err() == nil {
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
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		lastErr = err
	}

	if ctx.Err() != nil {
		return ctx.Err()
	}
	if lastErr == nil {
		lastErr = errors.New("全部镜像源下载失败")
	}
	return lastErr
}

func isDisallowedContentType(ct string) bool {
	ct = strings.ToLower(strings.TrimSpace(ct))
	if idx := strings.Index(ct, ";"); idx >= 0 {
		ct = strings.TrimSpace(ct[:idx])
	}
	switch ct {
	case "text/html", "application/json", "text/plain", "text/xml", "application/xml", "application/xhtml+xml":
		return true
	default:
		return strings.HasPrefix(ct, "text/html") || strings.HasPrefix(ct, "application/json") || strings.HasPrefix(ct, "text/plain")
	}
}

func parseContentRange(header string) (start, end, total int64, ok bool) {
	// Format: "bytes <start>-<end>/<total>" or "bytes <start>-<end>/*"
	header = strings.TrimSpace(header)
	if !strings.HasPrefix(strings.ToLower(header), "bytes ") {
		return 0, 0, 0, false
	}
	rest := strings.TrimSpace(header[len("bytes "):])
	slash := strings.IndexByte(rest, '/')
	if slash <= 0 {
		return 0, 0, 0, false
	}
	rangePart := strings.TrimSpace(rest[:slash])
	totalPart := strings.TrimSpace(rest[slash+1:])
	dash := strings.IndexByte(rangePart, '-')
	if dash <= 0 {
		return 0, 0, 0, false
	}
	s, err1 := strconv.ParseInt(rangePart[:dash], 10, 64)
	e, err2 := strconv.ParseInt(rangePart[dash+1:], 10, 64)
	if err1 != nil || err2 != nil || s < 0 || e < s {
		return 0, 0, 0, false
	}
	var tot int64
	if totalPart != "*" {
		t, err3 := strconv.ParseInt(totalPart, 10, 64)
		if err3 != nil || t <= e {
			return 0, 0, 0, false
		}
		tot = t
	}
	return s, e, tot, true
}

func downloadSingleMirror(
	ctx context.Context,
	client *http.Client,
	src manifest.ResolvedMirrorURL,
	partPath string,
	destPath string,
	expectedSize int64,
	onProgress func(Progress),
	allowRetry416 bool,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	var offset int64
	if st, err := os.Stat(partPath); err == nil && !st.IsDir() {
		offset = st.Size()
		if expectedSize > 0 && offset > expectedSize {
			_ = os.Remove(partPath)
			offset = 0
		} else if expectedSize > 0 && offset == expectedSize {
			if verifySafetensorsHeaderIfApplicable(partPath, destPath) == nil {
				if err := ctx.Err(); err != nil {
					return err
				}
				return nil
			}
			_ = os.Remove(partPath)
			offset = 0
		}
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
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("[%s] 连接失败：%w", src.Provider, err)
	}
	// Proactively close the response stream on context cancellation so a blocked
	// resp.Body.Read unblocks immediately instead of waiting on TCP read timeouts.
	stopClose := context.AfterFunc(ctx, func() {
		_ = resp.Body.Close()
	})
	defer func() {
		stopClose()
		_ = resp.Body.Close()
	}()

	// Handle Range Not Satisfiable by discarding stale .part and retrying the same mirror once from 0.
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && offset > 0 {
		stopClose()
		_ = resp.Body.Close()
		if err := ctx.Err(); err != nil {
			return err
		}
		_ = os.Remove(partPath)
		if allowRetry416 {
			return downloadSingleMirror(ctx, client, src, partPath, destPath, expectedSize, onProgress, false)
		}
		return fmt.Errorf("[%s] 断点范围失效，需重新尝试", src.Provider)
	}

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("[%s] 返回状态码 HTTP %d", src.Provider, resp.StatusCode)
	}

	ct := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	if isDisallowedContentType(ct) {
		return fmt.Errorf("[%s] 返回了非模型文件类型（%s）", src.Provider, ct)
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	var out *os.File
	total := expectedSize

	switch resp.StatusCode {
	case http.StatusPartialContent:
		cr := strings.TrimSpace(resp.Header.Get("Content-Range"))
		if cr == "" {
			_ = os.Remove(partPath)
			return fmt.Errorf("[%s] 断点续传响应缺少 Content-Range 头", src.Provider)
		}
		start, _, crTotal, ok := parseContentRange(cr)
		if !ok || start != offset {
			_ = os.Remove(partPath)
			return fmt.Errorf("[%s] 断点响应头不匹配（%s）", src.Provider, cr)
		}
		if crTotal > 0 {
			if expectedSize > 0 && crTotal != expectedSize {
				_ = os.Remove(partPath)
				return fmt.Errorf("[%s] 远端体积不匹配：期望 %d 字节，实际 %d 字节", src.Provider, expectedSize, crTotal)
			}
			total = crTotal
		}
		if resp.ContentLength > 0 && total == 0 {
			total = offset + resp.ContentLength
		}
		out, err = os.OpenFile(partPath, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644)
	case http.StatusOK:
		offset = 0
		if resp.ContentLength > 0 {
			if expectedSize > 0 && resp.ContentLength != expectedSize {
				return fmt.Errorf("[%s] 远端体积不匹配：期望 %d 字节，实际 %d 字节", src.Provider, expectedSize, resp.ContentLength)
			}
			total = resp.ContentLength
		}
		out, err = os.OpenFile(partPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	}
	if err != nil {
		return err
	}

	buf := make([]byte, 256*1024)
	done := offset
	lastTick := time.Now()
	lastBytes := done

	if onProgress != nil && ctx.Err() == nil {
		onProgress(Progress{
			BytesDone:    done,
			TotalBytes:   total,
			ActiveMirror: src.Provider,
			Status:       StatusDownloading,
		})
	}

	var readErr error
	for {
		if err := ctx.Err(); err != nil {
			readErr = err
			break
		}
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if expectedSize > 0 && done+int64(n) > expectedSize {
				_ = out.Close()
				_ = os.Remove(partPath)
				return fmt.Errorf("[%s] 响应流超出预期体积（期望 %d 字节）", src.Provider, expectedSize)
			}
			if _, werr := out.Write(buf[:n]); werr != nil {
				_ = out.Close()
				if ctx.Err() != nil {
					return ctx.Err()
				}
				return werr
			}
			done += int64(n)
			now := time.Now()
			if onProgress != nil && ctx.Err() == nil && now.Sub(lastTick) >= 200*time.Millisecond {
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
			readErr = rerr
			break
		}
	}

	syncErr := out.Sync()
	closeErr := out.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	if readErr != nil {
		return readErr
	}
	if syncErr != nil {
		return syncErr
	}
	if closeErr != nil {
		return closeErr
	}
	if expectedSize > 0 && done != expectedSize {
		// Discard mismatched partial output so subsequent fallback mirrors never append to corrupt bytes.
		_ = os.Remove(partPath)
		return fmt.Errorf("[%s] 文件体积不匹配：期望 %d 字节，实际 %d 字节", src.Provider, expectedSize, done)
	}
	return nil
}

// verifySafetensorsHeaderIfApplicable rejects obvious error pages / Git LFS pointer files
// that slipped past Content-Type checks by verifying the 8-byte little-endian JSON header prefix.
func verifySafetensorsHeaderIfApplicable(partPath, destPath string) error {
	if !strings.EqualFold(filepath.Ext(destPath), ".safetensors") {
		return nil
	}
	f, err := os.Open(partPath)
	if err != nil {
		return err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if st.Size() < 16 {
		return errors.New("safetensors 文件头无效（文件过小）")
	}
	var hdr [10]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		return fmt.Errorf("读取 safetensors 文件头失败：%w", err)
	}
	headerLen := binary.LittleEndian.Uint64(hdr[:8])
	if headerLen < 2 || headerLen > 64*1024*1024 || int64(8+headerLen) > st.Size() {
		return errors.New("safetensors 文件头校验失败（可能下载了错误页面或 LFS 指针）")
	}
	if hdr[8] != '{' {
		return errors.New("safetensors 元数据不是合法 JSON（文件可能已损坏）")
	}
	return nil
}

func shortHex(s string) string {
	if len(s) <= 12 {
		return s
	}
	return s[:12]
}

func verifyFileSHA256Context(ctx context.Context, path, expectedHex string) error {
	want := strings.ToLower(strings.TrimSpace(expectedHex))
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	h := sha256.New()
	buf := make([]byte, 256*1024)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, rerr := f.Read(buf)
		if n > 0 {
			_, _ = h.Write(buf[:n])
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return rerr
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != want {
		return fmt.Errorf("SHA-256 校验失败：期望 %s，实际 %s", shortHex(want), shortHex(got))
	}
	return nil
}
