package companion

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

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

// Proxy is a loopback-only HTTP + WebSocket proxy locked to this companion session.
// It lets the host WebView bypass browser CORS restrictions while preserving
// cancellation, streaming responses (SSE), large binary/multipart uploads, and WebSockets.
type Proxy struct {
	server   *http.Server
	listener net.Listener
	token    string
	client   *http.Client

	extraOriginsMu sync.RWMutex
	extraOrigins   map[string]bool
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
	p.server = &http.Server{Handler: mux}
	go func() {
		_ = p.server.Serve(ln)
	}()
	return p, nil
}

// BaseURL returns the loopback origin, e.g. "http://127.0.0.1:54321".
func (p *Proxy) BaseURL() string {
	return "http://" + p.listener.Addr().String()
}

// Token returns the per-session secret token required on every proxy request.
func (p *Proxy) Token() string {
	return p.token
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
	for k, vals := range r.Header {
		lk := strings.ToLower(k)
		if hopByHopHeaders[lk] || lk == "host" || lk == "origin" || lk == "referer" || strings.HasPrefix(lk, "x-henji-") {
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
