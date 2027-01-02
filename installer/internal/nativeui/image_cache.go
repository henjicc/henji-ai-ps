package nativeui

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"github.com/egoist/mygo/ui"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
)

const (
	maxImageCacheEntries = 180
	maxImageCacheBytes   = 96 << 20 // 96 MiB GPU/RAM texture budget
)

// CachedImage holds either a GPU *ui.Bitmap or a vector *ui.SVG plus natural dimensions.
type CachedImage struct {
	Bitmap   *ui.Bitmap
	SVG      *ui.SVG
	Width    int
	Height   int
	Err      error
	sizeByte int64
	lastUsed int64
}

// ThumbnailTrace captures the latest thumbnail decode outcome for one task.
type ThumbnailTrace struct {
	Ts         int64
	DurationMs int64
	Width      int
	Height     int
	RawBytes   int64
	Err        string
}

// ImageCache asynchronously decodes and caches images (henji-asset://history/, blob:henji/,
// data:, http(s)://, local files) into MyGo GPU bitmaps with bounded concurrency & LRU eviction.
type ImageCache struct {
	rt         *jsruntime.Runtime
	historyDir string
	httpClient *http.Client

	mu          sync.Mutex
	entries     map[string]*CachedImage
	inFlight    map[string]bool
	thumbTraces map[string]ThumbnailTrace
	totalBytes  int64
	seq         int64
	sem         chan struct{}

	version atomic.Uint64
	onReady func()
}

// NewImageCache creates an async GPU texture cache backed by jsruntime + historyDir + HTTP client.
func NewImageCache(rt *jsruntime.Runtime, historyDir string, httpClient *http.Client) *ImageCache {
	if httpClient == nil {
		httpClient = companion.NewSharedHTTPClient()
	}
	return &ImageCache{
		rt:          rt,
		historyDir:  historyDir,
		httpClient:  httpClient,
		entries:     map[string]*CachedImage{},
		inFlight:    map[string]bool{},
		thumbTraces: map[string]ThumbnailTrace{},
		sem:         make(chan struct{}, 4),
	}
}

// SetRuntime binds or updates the jsruntime used to read blob:henji/ URLs.
func (c *ImageCache) SetRuntime(rt *jsruntime.Runtime) {
	c.mu.Lock()
	c.rt = rt
	c.mu.Unlock()
}

// SetOnReady registers a callback invoked on the UI thread (caller dispatches) when any image finishes decoding.
func (c *ImageCache) SetOnReady(fn func()) {
	c.mu.Lock()
	c.onReady = fn
	c.mu.Unlock()
}

// Version increments every time a decode completes, letting reactive views re-read newly decoded bitmaps.
func (c *ImageCache) Version() uint64 {
	return c.version.Load()
}

func imageCacheKey(rawURI string, maxEdge int) string {
	return fmt.Sprintf("%d|%s", maxEdge, rawURI)
}

// Lookup returns a cached decoded image immediately, or triggers an async background decode
// and returns (nil, true) while loading.
func (c *ImageCache) Lookup(rawURI string, maxEdge int) (*CachedImage, bool) {
	if c == nil || strings.TrimSpace(rawURI) == "" {
		return nil, false
	}
	key := imageCacheKey(rawURI, maxEdge)
	c.mu.Lock()
	if entry, ok := c.entries[key]; ok {
		c.seq++
		entry.lastUsed = c.seq
		c.mu.Unlock()
		return entry, false
	}
	if c.inFlight[key] {
		c.mu.Unlock()
		return nil, true
	}
	c.inFlight[key] = true
	c.mu.Unlock()

	go c.loadAsync(key, rawURI, maxEdge)
	return nil, true
}

// Evict removes entries matching rawURI (e.g. after cache invalidation or history reload).
func (c *ImageCache) Evict(rawURI string) {
	if c == nil || rawURI == "" {
		return
	}
	c.mu.Lock()
	for k, v := range c.entries {
		if strings.HasSuffix(k, "|"+rawURI) {
			c.totalBytes -= v.sizeByte
			delete(c.entries, k)
		}
	}
	c.mu.Unlock()
}

// ThumbnailTraceForTask returns the recorded thumbnail decode trace for taskID, if any.
func (c *ImageCache) ThumbnailTraceForTask(taskID string) (ThumbnailTrace, bool) {
	if c == nil || strings.TrimSpace(taskID) == "" {
		return ThumbnailTrace{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	tr, ok := c.thumbTraces[taskID]
	return tr, ok
}

func extractHistoryAssetTaskID(rawURI string) string {
	if !strings.HasPrefix(rawURI, "henji-asset://history/") {
		return ""
	}
	u, err := url.Parse(rawURI)
	if err != nil {
		return ""
	}
	name := strings.TrimPrefix(u.Path, "/")
	idx := strings.Index(name, "_result_")
	if idx <= 0 {
		return ""
	}
	return name[:idx]
}

// Clear drops all cached bitmaps (e.g. on memory pressure or shutdown).
func (c *ImageCache) Clear() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.entries = map[string]*CachedImage{}
	c.totalBytes = 0
	c.mu.Unlock()
}

func (c *ImageCache) loadAsync(key, rawURI string, maxEdge int) {
	c.sem <- struct{}{}
	defer func() {
		<-c.sem
	}()

	start := time.Now()
	entry := c.decodeNow(rawURI, maxEdge)
	durMs := time.Since(start).Milliseconds()
	taskIDHint := extractHistoryAssetTaskID(rawURI)

	c.mu.Lock()
	delete(c.inFlight, key)
	if taskIDHint != "" {
		if len(c.thumbTraces) >= 120 {
			for k := range c.thumbTraces {
				delete(c.thumbTraces, k)
				break
			}
		}
		tr := ThumbnailTrace{
			Ts:         time.Now().UnixMilli(),
			DurationMs: durMs,
			Width:      entry.Width,
			Height:     entry.Height,
		}
		if entry.Err != nil {
			tr.Err = entry.Err.Error()
		}
		c.thumbTraces[taskIDHint] = tr
	}
	c.seq++
	entry.lastUsed = c.seq
	if prev, exists := c.entries[key]; exists {
		c.totalBytes -= prev.sizeByte
		delete(c.entries, key)
	}
	for len(c.entries) >= maxImageCacheEntries || (len(c.entries) > 0 && c.totalBytes+entry.sizeByte > maxImageCacheBytes) {
		var oldestKey string
		var oldestSeq int64
		first := true
		for k, v := range c.entries {
			if first || v.lastUsed < oldestSeq {
				first = false
				oldestKey = k
				oldestSeq = v.lastUsed
			}
		}
		if oldestKey == "" {
			break
		}
		c.totalBytes -= c.entries[oldestKey].sizeByte
		delete(c.entries, oldestKey)
	}
	c.entries[key] = entry
	c.totalBytes += entry.sizeByte
	cb := c.onReady
	c.mu.Unlock()

	c.version.Add(1)
	if cb != nil {
		cb()
	}
}

func (c *ImageCache) decodeNow(rawURI string, maxEdge int) *CachedImage {
	rawBytes, mime, err := c.fetchRawBytes(rawURI)
	if err != nil {
		return &CachedImage{Err: err}
	}
	if len(rawBytes) == 0 {
		return &CachedImage{Err: errors.New("empty image data")}
	}
	if mime == "" {
		mime = companion.SniffImageContentType(rawBytes)
	}
	if strings.Contains(strings.ToLower(mime), "svg") {
		svg, serr := ui.ParseSVG(rawBytes)
		if serr != nil {
			return &CachedImage{Err: serr}
		}
		return &CachedImage{
			SVG:      svg,
			Width:    512,
			Height:   512,
			sizeByte: int64(len(rawBytes)),
		}
	}

	src, _, derr := image.Decode(bytes.NewReader(rawBytes))
	if derr != nil {
		return &CachedImage{Err: derr}
	}
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		return &CachedImage{Err: errors.New("invalid image dimensions")}
	}

	dw, dh := sw, sh
	if maxEdge > 0 && (sw > maxEdge || sh > maxEdge) {
		if sw >= sh {
			dw = maxEdge
			dh = max(1, (sh*maxEdge+sw/2)/sw)
		} else {
			dh = maxEdge
			dw = max(1, (sw*maxEdge+sh/2)/sh)
		}
	}
	var finalImg image.Image = src
	if dw != sw || dh != sh {
		dst := image.NewNRGBA(image.Rect(0, 0, dw, dh))
		xdraw.BiLinear.Scale(dst, dst.Bounds(), src, sb, xdraw.Src, nil)
		finalImg = dst
	}
	bmp := ui.NewBitmap(finalImg)
	return &CachedImage{
		Bitmap:   bmp,
		Width:    sw,
		Height:   sh,
		sizeByte: int64(dw) * int64(dh) * 4,
	}
}

func (c *ImageCache) fetchRawBytes(rawURI string) ([]byte, string, error) {
	switch {
	case strings.HasPrefix(rawURI, "henji-asset://history/"):
		return c.readHistoryAsset(rawURI)
	case strings.HasPrefix(rawURI, "blob:"):
		c.mu.Lock()
		rt := c.rt
		c.mu.Unlock()
		if rt == nil {
			return nil, "", errors.New("jsruntime unavailable for blob URL")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return rt.ReadBlob(ctx, rawURI)
	case strings.HasPrefix(rawURI, "data:"):
		return decodeDataURL(rawURI)
	case strings.HasPrefix(rawURI, "http://") || strings.HasPrefix(rawURI, "https://"):
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURI, nil)
		if err != nil {
			return nil, "", err
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return nil, "", err
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, "", fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 48<<20))
		if err != nil {
			return nil, "", err
		}
		return raw, resp.Header.Get("Content-Type"), nil
	default:
		// Direct local file path (e.g. drag-and-drop reference image preview).
		raw, err := os.ReadFile(rawURI)
		if err != nil {
			return nil, "", err
		}
		return raw, companion.SniffImageContentType(raw), nil
	}
}

func (c *ImageCache) readHistoryAsset(rawURI string) ([]byte, string, error) {
	u, err := url.Parse(rawURI)
	if err != nil || strings.ToLower(u.Host) != "history" {
		return nil, "", errors.New("invalid history asset URI")
	}
	fileName := strings.TrimPrefix(u.Path, "/")
	if !companion.IsSafeSingleFileName(fileName) {
		return nil, "", errors.New("unsafe history file name")
	}
	absHist, _ := filepath.Abs(c.historyDir)
	absFull, _ := filepath.Abs(filepath.Join(c.historyDir, fileName))
	rel, rerr := filepath.Rel(absHist, absFull)
	if rerr != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return nil, "", errors.New("path outside history dir")
	}
	raw, err := os.ReadFile(absFull)
	if err != nil {
		return nil, "", err
	}
	q := u.Query()
	expW, _ := strconv.Atoi(q.Get("expectedW"))
	expH, _ := strconv.Atoi(q.Get("expectedH"))
	if expW > 0 && expH > 0 {
		if cfg, _, cfgErr := image.DecodeConfig(bytes.NewReader(raw)); cfgErr == nil {
			if cfg.Width != expW || cfg.Height != expH {
				return nil, "", errors.New("cached history dimensions mismatch")
			}
		}
	}
	return raw, companion.SniffImageContentType(raw), nil
}

func decodeDataURL(rawURI string) ([]byte, string, error) {
	comma := strings.IndexByte(rawURI, ',')
	if comma < 0 {
		return nil, "", errors.New("malformed data URL")
	}
	meta := rawURI[5:comma]
	data := rawURI[comma+1:]
	isB64 := strings.HasSuffix(strings.ToLower(meta), ";base64")
	mime := strings.TrimSuffix(meta, ";base64")
	mime = strings.TrimSuffix(mime, ";BASE64")
	if isB64 {
		b, err := base64.StdEncoding.DecodeString(data)
		if err != nil {
			// Handle raw base64 without padding gracefully.
			b, err = base64.RawStdEncoding.DecodeString(strings.TrimRight(data, "="))
		}
		return b, mime, err
	}
	unesc, err := url.PathUnescape(data)
	if err != nil {
		return []byte(data), mime, nil
	}
	return []byte(unesc), mime, nil
}

// EncodeImageBytesToRefDataURL normalizes raw image bytes (file drop / clipboard paste)
// into a compact PNG/JPEG data URL resized to maxEdge (matching reference-image-resize.ts).
func EncodeImageBytesToRefDataURL(raw []byte, maxEdge int) (string, error) {
	if len(raw) == 0 {
		return "", errors.New("empty image")
	}
	mime := companion.SniffImageContentType(raw)
	if mime == "image/svg+xml" {
		return "", errors.New("SVG is not supported as reference image")
	}
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		return "", errors.New("invalid image bounds")
	}
	dw, dh := sw, sh
	if maxEdge > 0 && (sw > maxEdge || sh > maxEdge) {
		if sw >= sh {
			dw = maxEdge
			dh = max(1, (sh*maxEdge+sw/2)/sw)
		} else {
			dh = maxEdge
			dw = max(1, (sw*maxEdge+sh/2)/sh)
		}
	}
	dst := image.NewNRGBA(image.Rect(0, 0, dw, dh))
	if dw == sw && dh == sh {
		xdraw.Copy(dst, image.Point{}, src, sb, xdraw.Src, nil)
	} else {
		xdraw.BiLinear.Scale(dst, dst.Bounds(), src, sb, xdraw.Src, nil)
	}
	hasAlpha := false
	for i := 3; i < len(dst.Pix); i += 4 {
		if dst.Pix[i] < 252 {
			hasAlpha = true
			break
		}
	}
	var buf bytes.Buffer
	if hasAlpha {
		enc := png.Encoder{CompressionLevel: png.BestSpeed}
		if err := enc.Encode(&buf, dst); err != nil {
			return "", err
		}
		return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), nil
	}
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 90}); err != nil {
		return "", err
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), nil
}

// LoadLocalImageFileAsRefDataURL reads an image file from disk and encodes it as a ref data URL.
func LoadLocalImageFileAsRefDataURL(path string, maxEdge int) (string, string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", "", err
	}
	dataURL, err := EncodeImageBytesToRefDataURL(raw, maxEdge)
	if err != nil {
		return "", "", err
	}
	return dataURL, filepath.Base(path), nil
}
