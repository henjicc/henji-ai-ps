package companion

import (
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
	"golang.org/x/net/websocket"
)

const (
	headerProxyToken = "X-Henji-Proxy-Token"
	headerTargetURL  = "X-Henji-Target-Url"
	headerFinalURL   = "X-Henji-Final-Url"
	headerForwardErr = "X-Henji-Proxy-Error"
)

var allowedFrontendOrigins = map[string]bool{
	"http://mygo.localhost":  true,
	"https://mygo.localhost": true,
	"mygo://localhost":       true,
}

var hopByHopHeaders = map[string]bool{
	"connection":          true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
}

// All external URLs share the single /proxy path (differentiated only by X-Henji-Target-Url),
// so forwarding upstream HTTP cache validators causes WebView2/WKWebView to serve cached bytes
// from one URL (e.g. layer 0) for subsequent requests to completely different URLs (layers 1..N).
var strippedResponseCacheHeaders = map[string]bool{
	"cache-control": true,
	"etag":          true,
	"expires":       true,
	"last-modified": true,
	"pragma":        true,
	"age":           true,
	"vary":          true,
}

type cachedThumb struct {
	contentType string
	data        []byte
	lastUsed    int64
}

const maxThumbCacheEntries = 128

// Proxy is a loopback-only HTTP + WebSocket proxy locked to this companion session.
// It lets the host WebView bypass browser CORS restrictions while preserving
// cancellation, streaming responses (SSE), large binary/multipart uploads, WebSockets,
// and fast downscaled local task-history thumbnails.
type Proxy struct {
	server   *http.Server
	listener net.Listener
	token    string
	client   *http.Client

	extraOriginsMu sync.RWMutex
	extraOrigins   map[string]bool

	historyDirMu sync.RWMutex
	historyDir   string

	thumbCacheMu  sync.Mutex
	thumbCache    map[string]*cachedThumb
	thumbCacheSeq int64
}

// NewProxy starts an ephemeral loopback HTTP+WS proxy on 127.0.0.1:0.
func NewProxy() (*Proxy, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	p := &Proxy{
		listener:     ln,
		token:        hex.EncodeToString(raw[:]),
		extraOrigins: map[string]bool{},
		thumbCache:   map[string]*cachedThumb{},
		client: &http.Client{
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				DialContext:           (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
				ForceAttemptHTTP2:     true,
				MaxIdleConns:          64,
				IdleConnTimeout:       90 * time.Second,
				TLSHandshakeTimeout:   15 * time.Second,
				ExpectContinueTimeout: 2 * time.Second,
			},
		},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/proxy", p.handleHTTP)
	mux.HandleFunc("/ws", p.handleWS)
	mux.HandleFunc("/local-asset", p.handleLocalAsset)
	p.server = &http.Server{Handler: mux}
	go func() {
		_ = p.server.Serve(ln)
	}()
	return p, nil
}

// SetHistoryDir configures the sandboxed task-history directory served by /local-asset.
func (p *Proxy) SetHistoryDir(dir string) {
	p.historyDirMu.Lock()
	p.historyDir = filepath.Clean(strings.TrimSpace(dir))
	p.historyDirMu.Unlock()
}

// BaseURL returns the loopback origin, e.g. "http://127.0.0.1:54321".
func (p *Proxy) BaseURL() string {
	return "http://" + p.listener.Addr().String()
}

// Token returns the per-session secret token required on every proxy request.
func (p *Proxy) Token() string {
	return p.token
}

// Client returns the shared HTTP client (with system proxy & HTTP/2 pooling) used for outbound fetches.
func (p *Proxy) Client() *http.Client {
	return p.client
}

// AllowOrigin registers an additional trusted frontend origin (primarily for tests).
func (p *Proxy) AllowOrigin(origin string) {
	p.extraOriginsMu.Lock()
	p.extraOrigins[strings.ToLower(strings.TrimSpace(origin))] = true
	p.extraOriginsMu.Unlock()
}

// Close shuts down the loopback proxy listener.
func (p *Proxy) Close() error {
	if p == nil || p.server == nil {
		return nil
	}
	return p.server.Close()
}

func (p *Proxy) isAllowedOrigin(origin string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(origin))
	if trimmed == "" {
		return true
	}
	if allowedFrontendOrigins[trimmed] {
		return true
	}
	p.extraOriginsMu.RLock()
	ok := p.extraOrigins[trimmed]
	p.extraOriginsMu.RUnlock()
	return ok
}

func (p *Proxy) validToken(candidate string) bool {
	if len(candidate) != len(p.token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(candidate), []byte(p.token)) == 1
}

func (p *Proxy) writeCORSHeaders(w http.ResponseWriter, origin string) {
	if origin != "" && p.isAllowedOrigin(origin) {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Vary", "Origin")
	}
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "*")
	w.Header().Set("Access-Control-Expose-Headers", "*")
}

func (p *Proxy) handleHTTP(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if !p.isAllowedOrigin(origin) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	p.writeCORSHeaders(w, origin)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if !p.validToken(r.Header.Get(headerProxyToken)) {
		http.Error(w, "unauthorized proxy request", http.StatusForbidden)
		return
	}

	rawTarget := strings.TrimSpace(r.Header.Get(headerTargetURL))
	targetURL, err := parseHTTPTarget(rawTarget)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	upstreamReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL.String(), r.Body)
	if err != nil {
		http.Error(w, fmt.Sprintf("invalid upstream request: %v", err), http.StatusBadRequest)
		return
	}
	if r.ContentLength >= 0 {
		upstreamReq.ContentLength = r.ContentLength
	}
	// Strip browser-hop metadata (Origin/Referer/Sec-Fetch-*/Sec-Ch-*) so WebView2's
	// cross-site fetch to the loopback proxy never triggers CSRF 403 on local servers
	// such as ComfyUI-Henjicc's Henji Bridge.
	for k, vals := range r.Header {
		lk := strings.ToLower(k)
		if hopByHopHeaders[lk] ||
			lk == "host" ||
			lk == "origin" ||
			lk == "referer" ||
			lk == "priority" ||
			strings.HasPrefix(lk, "x-henji-") ||
			strings.HasPrefix(lk, "sec-fetch-") ||
			strings.HasPrefix(lk, "sec-ch-") {
			continue
		}
		for _, v := range vals {
			upstreamReq.Header.Add(k, v)
		}
	}

	resp, err := p.client.Do(upstreamReq)
	if err != nil {
		if errors.Is(err, r.Context().Err()) {
			return
		}
		w.Header().Set(headerForwardErr, err.Error())
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	for k, vals := range resp.Header {
		lk := strings.ToLower(k)
		if hopByHopHeaders[lk] || strippedResponseCacheHeaders[lk] || strings.HasPrefix(lk, "access-control-") {
			continue
		}
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
	w.Header().Set("Pragma", "no-cache")
	if resp.Request != nil && resp.Request.URL != nil {
		w.Header().Set(headerFinalURL, resp.Request.URL.String())
	} else {
		w.Header().Set(headerFinalURL, targetURL.String())
	}
	w.WriteHeader(resp.StatusCode)

	flusher, canFlush := w.(http.Flusher)
	buf := make([]byte, 32*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		}
		if readErr != nil {
			return
		}
	}
}

func (p *Proxy) handleWS(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if !p.isAllowedOrigin(origin) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	q := r.URL.Query()
	if !p.validToken(q.Get("token")) {
		http.Error(w, "unauthorized websocket proxy request", http.StatusForbidden)
		return
	}
	targetURL, err := parseWSTarget(q.Get("target"))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	originScheme := "http"
	if targetURL.Scheme == "wss" {
		originScheme = "https"
	}
	upstreamOrigin := fmt.Sprintf("%s://%s", originScheme, targetURL.Host)
	cfg, err := websocket.NewConfig(targetURL.String(), upstreamOrigin)
	if err != nil {
		http.Error(w, fmt.Sprintf("invalid websocket target: %v", err), http.StatusBadRequest)
		return
	}
	if auth := strings.TrimSpace(q.Get("authorization")); auth != "" {
		cfg.Header.Set("Authorization", auth)
	}

	upstream, err := cfg.DialContext(r.Context())
	if err != nil {
		http.Error(w, fmt.Sprintf("upstream websocket dial failed: %v", err), http.StatusBadGateway)
		return
	}

	srv := websocket.Server{
		Handshake: func(_ *websocket.Config, _ *http.Request) error { return nil },
		Handler: func(client *websocket.Conn) {
			defer upstream.Close()
			defer client.Close()
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				relayWSFrames(client, upstream)
				_ = upstream.Close()
			}()
			go func() {
				defer wg.Done()
				relayWSFrames(upstream, client)
				_ = client.Close()
			}()
			wg.Wait()
		},
	}
	srv.ServeHTTP(w, r)
}

func relayWSFrames(src, dst *websocket.Conn) {
	for {
		fr, err := src.NewFrameReader()
		if err != nil {
			return
		}
		payloadType := fr.PayloadType()
		data, err := io.ReadAll(fr)
		if err != nil {
			return
		}
		if payloadType == websocket.CloseFrame {
			return
		}
		if payloadType != websocket.TextFrame && payloadType != websocket.BinaryFrame {
			continue
		}
		fw, err := dst.NewFrameWriter(payloadType)
		if err != nil {
			return
		}
		if _, err := fw.Write(data); err != nil {
			_ = fw.Close()
			return
		}
		if err := fw.Close(); err != nil {
			return
		}
	}
}

func parseHTTPTarget(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil {
		return nil, errors.New("invalid target url")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("unsupported target scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return nil, errors.New("missing target host")
	}
	return u, nil
}

func parseWSTarget(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil {
		return nil, errors.New("invalid websocket target url")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "ws" && scheme != "wss" {
		return nil, fmt.Errorf("unsupported websocket scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return nil, errors.New("missing websocket host")
	}
	return u, nil
}

func isSafeSingleFileName(name string) bool {
	if name == "" || name == "." || name == ".." || len(name) > 200 {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.' {
			continue
		}
		return false
	}
	return true
}

func sniffImageContentType(raw []byte) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) >= 4 {
		prefix := strings.ToLower(string(trimmed[:min(len(trimmed), 256)]))
		if strings.Contains(prefix, "<svg") {
			return "image/svg+xml"
		}
	}
	if len(raw) >= 8 && bytes.Equal(raw[:8], []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}) {
		return "image/png"
	}
	if len(raw) >= 3 && raw[0] == 0xff && raw[1] == 0xd8 && raw[2] == 0xff {
		return "image/jpeg"
	}
	if len(raw) >= 12 && string(raw[:4]) == "RIFF" && string(raw[8:12]) == "WEBP" {
		return "image/webp"
	}
	if len(raw) >= 6 && (string(raw[:6]) == "GIF87a" || string(raw[:6]) == "GIF89a") {
		return "image/gif"
	}
	return http.DetectContentType(raw)
}

func imageHasTransparency(img *image.NRGBA) bool {
	pix := img.Pix
	for i := 3; i < len(pix); i += 4 {
		if pix[i] < 252 {
			return true
		}
	}
	return false
}

func renderDownscaledThumb(raw []byte, maxEdge int) (contentType string, out []byte, err error) {
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return "", nil, err
	}
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		return "", nil, errors.New("empty image bounds")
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

	var buf bytes.Buffer
	if imageHasTransparency(dst) {
		enc := png.Encoder{CompressionLevel: png.BestSpeed}
		if err := enc.Encode(&buf, dst); err != nil {
			return "", nil, err
		}
		return "image/png", buf.Bytes(), nil
	}
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 82}); err != nil {
		return "", nil, err
	}
	return "image/jpeg", buf.Bytes(), nil
}

func (p *Proxy) getCachedThumb(key string) (*cachedThumb, bool) {
	p.thumbCacheMu.Lock()
	defer p.thumbCacheMu.Unlock()
	entry, ok := p.thumbCache[key]
	if !ok {
		return nil, false
	}
	p.thumbCacheSeq++
	entry.lastUsed = p.thumbCacheSeq
	return entry, true
}

func (p *Proxy) putCachedThumb(key, contentType string, data []byte) {
	p.thumbCacheMu.Lock()
	defer p.thumbCacheMu.Unlock()
	p.thumbCacheSeq++
	if len(p.thumbCache) >= maxThumbCacheEntries {
		var oldestKey string
		var oldestSeq int64
		first := true
		for k, v := range p.thumbCache {
			if first || v.lastUsed < oldestSeq {
				first = false
				oldestKey = k
				oldestSeq = v.lastUsed
			}
		}
		if oldestKey != "" {
			delete(p.thumbCache, oldestKey)
		}
	}
	p.thumbCache[key] = &cachedThumb{
		contentType: contentType,
		data:        data,
		lastUsed:    p.thumbCacheSeq,
	}
}

func (p *Proxy) handleLocalAsset(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if !p.isAllowedOrigin(origin) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	p.writeCORSHeaders(w, origin)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	q := r.URL.Query()
	if !p.validToken(q.Get("token")) {
		http.Error(w, "unauthorized local asset request", http.StatusForbidden)
		return
	}

	p.historyDirMu.RLock()
	historyDir := p.historyDir
	p.historyDirMu.RUnlock()
	if historyDir == "" {
		http.Error(w, "local asset directory unavailable", http.StatusNotFound)
		return
	}

	fileName := strings.TrimSpace(q.Get("file"))
	if !isSafeSingleFileName(fileName) {
		http.Error(w, "invalid file name", http.StatusBadRequest)
		return
	}
	fullPath := filepath.Join(historyDir, fileName)
	if !isWithinDir(historyDir, fullPath) {
		http.Error(w, "path outside sandbox", http.StatusForbidden)
		return
	}

	info, err := os.Stat(fullPath)
	if err != nil || info.IsDir() {
		http.Error(w, "asset not found", http.StatusNotFound)
		return
	}

	expectedW, _ := strconv.Atoi(q.Get("expectedW"))
	expectedH, _ := strconv.Atoi(q.Get("expectedH"))
	if expectedW > 0 && expectedH > 0 {
		f, openErr := os.Open(fullPath)
		if openErr != nil {
			http.Error(w, "asset not found", http.StatusNotFound)
			return
		}
		cfg, _, cfgErr := image.DecodeConfig(f)
		_ = f.Close()
		if cfgErr == nil && (cfg.Width != expectedW || cfg.Height != expectedH) {
			http.Error(w, "cached image dimensions mismatch", http.StatusConflict)
			return
		}
	}

	maxEdge, _ := strconv.Atoi(q.Get("maxEdge"))
	if maxEdge < 0 {
		maxEdge = 0
	} else if maxEdge > 0 {
		if maxEdge < 32 {
			maxEdge = 32
		} else if maxEdge > 1024 {
			maxEdge = 1024
		}
	}

	etag := fmt.Sprintf("\"%d-%d-%d\"", info.Size(), info.ModTime().UnixNano(), maxEdge)
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	if maxEdge > 0 {
		cacheKey := fmt.Sprintf("%s|%d|%d|%d", fileName, info.Size(), info.ModTime().UnixNano(), maxEdge)
		if cached, ok := p.getCachedThumb(cacheKey); ok {
			w.Header().Set("Content-Type", cached.contentType)
			w.Header().Set("Content-Length", strconv.Itoa(len(cached.data)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(cached.data)
			}
			return
		}

		raw, readErr := os.ReadFile(fullPath)
		if readErr != nil {
			http.Error(w, "failed to read asset", http.StatusInternalServerError)
			return
		}
		ct := sniffImageContentType(raw)
		if ct == "image/svg+xml" {
			w.Header().Set("Content-Type", ct)
			w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(raw)
			}
			return
		}
		thumbCT, thumbBytes, thumbErr := renderDownscaledThumb(raw, maxEdge)
		if thumbErr != nil {
			w.Header().Set("Content-Type", ct)
			w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(raw)
			}
			return
		}
		p.putCachedThumb(cacheKey, thumbCT, thumbBytes)
		w.Header().Set("Content-Type", thumbCT)
		w.Header().Set("Content-Length", strconv.Itoa(len(thumbBytes)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(thumbBytes)
		}
		return
	}

	raw, readErr := os.ReadFile(fullPath)
	if readErr != nil {
		http.Error(w, "failed to read asset", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", sniffImageContentType(raw))
	w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(raw)
	}
}
