package companion

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/websocket"
)

func TestProxySecurityAndHTTPFeatures(t *testing.T) {
	// Upstream mock server with streaming, redirect, upload echo, and slow cancel endpoint.
	cancelled := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			fmt.Fprint(w, "data: chunk1\n\n")
			flusher.Flush()
			time.Sleep(40 * time.Millisecond)
			fmt.Fprint(w, "data: chunk2\n\n")
			flusher.Flush()
		case "/upload":
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("X-Received-CT", r.Header.Get("Content-Type"))
			_, _ = w.Write(body)
		case "/redirect":
			http.Redirect(w, r, "/final", http.StatusFound)
		case "/final":
			if sfs := r.Header.Get("Sec-Fetch-Site"); sfs != "" {
				http.Error(w, "leaked Sec-Fetch-Site: "+sfs, http.StatusForbidden)
				return
			}
			if sfm := r.Header.Get("Sec-Fetch-Mode"); sfm != "" {
				http.Error(w, "leaked Sec-Fetch-Mode: "+sfm, http.StatusForbidden)
				return
			}
			if ch := r.Header.Get("Sec-Ch-Ua"); ch != "" {
				http.Error(w, "leaked Sec-Ch-Ua: "+ch, http.StatusForbidden)
				return
			}
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			w.Header().Set("ETag", `"etag-final"`)
			_, _ = w.Write([]byte("arrived"))
		case "/asset-b":
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			w.Header().Set("ETag", `"etag-b"`)
			_, _ = w.Write([]byte("asset-b-bytes"))
		case "/slow":
			select {
			case <-r.Context().Done():
				select {
				case cancelled <- struct{}{}:
				default:
				}
			case <-time.After(5 * time.Second):
				_, _ = w.Write([]byte("too-late"))
			}
		}
	}))
	defer upstream.Close()

	proxy, err := NewProxy()
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	// 1. Rejects missing/wrong token and foreign Origin.
	reqBadToken, _ := http.NewRequest("GET", proxy.BaseURL()+"/proxy", nil)
	reqBadToken.Header.Set("Origin", "http://mygo.localhost")
	reqBadToken.Header.Set(headerTargetURL, upstream.URL+"/final")
	reqBadToken.Header.Set(headerProxyToken, "wrong")
	resp, err := http.DefaultClient.Do(reqBadToken)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bad token status = %d, want 403", resp.StatusCode)
	}

	reqBadOrigin, _ := http.NewRequest("GET", proxy.BaseURL()+"/proxy", nil)
	reqBadOrigin.Header.Set("Origin", "https://evil.example")
	reqBadOrigin.Header.Set(headerTargetURL, upstream.URL+"/final")
	reqBadOrigin.Header.Set(headerProxyToken, proxy.Token())
	resp, err = http.DefaultClient.Do(reqBadOrigin)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bad origin status = %d, want 403", resp.StatusCode)
	}

	// 2. Streaming SSE delivers chunks incrementally.
	reqStream, _ := http.NewRequest("GET", proxy.BaseURL()+"/proxy", nil)
	reqStream.Header.Set("Origin", "http://mygo.localhost")
	reqStream.Header.Set(headerProxyToken, proxy.Token())
	reqStream.Header.Set(headerTargetURL, upstream.URL+"/stream")
	resp, err = http.DefaultClient.Do(reqStream)
	if err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(resp.Body)
	firstLine, err := reader.ReadString('\n')
	if err != nil || strings.TrimSpace(firstLine) != "data: chunk1" {
		t.Fatalf("first SSE line = %q, %v", firstLine, err)
	}
	rest, _ := io.ReadAll(reader)
	resp.Body.Close()
	if !strings.Contains(string(rest), "data: chunk2") {
		t.Fatalf("missing second SSE chunk: %q", string(rest))
	}

	// 3. Binary upload + Content-Type preservation.
	payload := bytes.Repeat([]byte{0x89, 0x50, 0x4e, 0x47}, 1024)
	reqUp, _ := http.NewRequest("POST", proxy.BaseURL()+"/proxy", bytes.NewReader(payload))
	reqUp.Header.Set("Origin", "http://mygo.localhost")
	reqUp.Header.Set(headerProxyToken, proxy.Token())
	reqUp.Header.Set(headerTargetURL, upstream.URL+"/upload")
	reqUp.Header.Set("Content-Type", "multipart/form-data; boundary=abc")
	resp, err = http.DefaultClient.Do(reqUp)
	if err != nil {
		t.Fatal(err)
	}
	gotBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !bytes.Equal(gotBody, payload) || resp.Header.Get("X-Received-CT") != "multipart/form-data; boundary=abc" {
		t.Fatalf("upload mismatch: len=%d ct=%q", len(gotBody), resp.Header.Get("X-Received-CT"))
	}

	// 4. Redirect exposes X-Henji-Final-Url and strips WebView2 Sec-Fetch-*/Sec-Ch-* headers.
	reqRedir, _ := http.NewRequest("GET", proxy.BaseURL()+"/proxy", nil)
	reqRedir.Header.Set("Origin", "http://mygo.localhost")
	reqRedir.Header.Set("Sec-Fetch-Site", "cross-site")
	reqRedir.Header.Set("Sec-Fetch-Mode", "cors")
	reqRedir.Header.Set("Sec-Fetch-Dest", "empty")
	reqRedir.Header.Set("Sec-Ch-Ua", `"Chromium";v="134"`)
	reqRedir.Header.Set(headerProxyToken, proxy.Token())
	reqRedir.Header.Set(headerTargetURL, upstream.URL+"/redirect")
	resp, err = http.DefaultClient.Do(reqRedir)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("proxied request with Sec-Fetch-Site status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get(headerFinalURL); got != upstream.URL+"/final" {
		t.Fatalf("X-Henji-Final-Url = %q, want %q", got, upstream.URL+"/final")
	}
	if cc := resp.Header.Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Fatalf("Cache-Control = %q, want no-store to prevent cross-target cache collisions", cc)
	}
	if etag := resp.Header.Get("ETag"); etag != "" {
		t.Fatalf("upstream ETag leaked through /proxy: %q", etag)
	}

	reqAssetB, _ := http.NewRequest("GET", proxy.BaseURL()+"/proxy", nil)
	reqAssetB.Header.Set("Origin", "http://mygo.localhost")
	reqAssetB.Header.Set(headerProxyToken, proxy.Token())
	reqAssetB.Header.Set(headerTargetURL, upstream.URL+"/asset-b")
	respB, err := http.DefaultClient.Do(reqAssetB)
	if err != nil {
		t.Fatal(err)
	}
	bodyB, _ := io.ReadAll(respB.Body)
	respB.Body.Close()
	if string(bodyB) != "asset-b-bytes" {
		t.Fatalf("second proxied target body = %q, want asset-b-bytes", string(bodyB))
	}

	// 5. Client cancellation aborts upstream request promptly.
	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	reqCancel, _ := http.NewRequestWithContext(ctx, "GET", proxy.BaseURL()+"/proxy", nil)
	reqCancel.Header.Set("Origin", "http://mygo.localhost")
	reqCancel.Header.Set(headerProxyToken, proxy.Token())
	reqCancel.Header.Set(headerTargetURL, upstream.URL+"/slow")
	_, _ = http.DefaultClient.Do(reqCancel)
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream request was not cancelled when client aborted")
	}
}

func TestProxyWebSocketTextAndBinaryRelay(t *testing.T) {
	wsServer := httptest.NewServer(websocket.Handler(func(conn *websocket.Conn) {
		defer conn.Close()
		var msg string
		if err := websocket.Message.Receive(conn, &msg); err != nil {
			return
		}
		_ = websocket.Message.Send(conn, "echo:"+msg)
		var bin []byte
		if err := websocket.Message.Receive(conn, &bin); err != nil {
			return
		}
		_ = websocket.Message.Send(conn, append([]byte{0x00, 0x01}, bin...))
	}))
	defer wsServer.Close()

	proxy, err := NewProxy()
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	wsTarget := "ws" + strings.TrimPrefix(wsServer.URL, "http")
	proxyWSURL := "ws" + strings.TrimPrefix(proxy.BaseURL(), "http") +
		"/ws?token=" + url.QueryEscape(proxy.Token()) +
		"&target=" + url.QueryEscape(wsTarget)
	cfg, err := websocket.NewConfig(proxyWSURL, "http://mygo.localhost")
	if err != nil {
		t.Fatal(err)
	}
	conn, err := websocket.DialConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	if err := websocket.Message.Send(conn, "hello-comfy"); err != nil {
		t.Fatal(err)
	}
	var textReply string
	if err := websocket.Message.Receive(conn, &textReply); err != nil || textReply != "echo:hello-comfy" {
		t.Fatalf("text reply = %q, %v", textReply, err)
	}

	rawIn := []byte{0xff, 0xd8, 0xff, 0xe0}
	if err := websocket.Message.Send(conn, rawIn); err != nil {
		t.Fatal(err)
	}
	var binReply []byte
	if err := websocket.Message.Receive(conn, &binReply); err != nil || !bytes.Equal(binReply, append([]byte{0x00, 0x01}, rawIn...)) {
		t.Fatalf("bin reply = %x, %v", binReply, err)
	}
}

func makeTestPNG(t *testing.T, w, h int, c color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestProxyLocalAssetThumbnailsAndValidation(t *testing.T) {
	dir := t.TempDir()
	opaquePNG := makeTestPNG(t, 800, 400, color.NRGBA{R: 40, G: 120, B: 220, A: 255})
	alphaPNG := makeTestPNG(t, 600, 600, color.NRGBA{R: 255, G: 80, B: 80, A: 128})
	if err := os.WriteFile(filepath.Join(dir, "task_opaque.bin"), opaquePNG, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "task_alpha.bin"), alphaPNG, 0o600); err != nil {
		t.Fatal(err)
	}

	proxy, err := NewProxy()
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	proxy.SetHistoryDir(dir)

	// 1. Rejects wrong token and path traversal.
	resp, err := http.Get(proxy.BaseURL() + "/local-asset?token=bad&file=task_opaque.bin")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bad token status = %d, want 403", resp.StatusCode)
	}

	resp, err = http.Get(proxy.BaseURL() + "/local-asset?token=" + url.QueryEscape(proxy.Token()) + "&file=../secret.bin")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("traversal status = %d, want 400", resp.StatusCode)
	}

	// 2. Opaque image downscales to 256x128 JPEG and supports 304 ETag revalidation.
	thumbURL := proxy.BaseURL() + "/local-asset?token=" + url.QueryEscape(proxy.Token()) + "&file=task_opaque.bin&maxEdge=256"
	resp, err = http.Get(thumbURL)
	if err != nil {
		t.Fatal(err)
	}
	thumbBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("opaque thumb status = %d, want 200", resp.StatusCode)
	}
	if gotCT := resp.Header.Get("Content-Type"); gotCT != "image/jpeg" {
		t.Fatalf("opaque thumb content-type = %q, want image/jpeg", gotCT)
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(thumbBytes))
	if err != nil || cfg.Width != 256 || cfg.Height != 128 {
		t.Fatalf("opaque thumb dims = %dx%d err=%v, want 256x128", cfg.Width, cfg.Height, err)
	}
	etag := resp.Header.Get("ETag")
	if etag == "" {
		t.Fatal("missing ETag header on thumbnail response")
	}

	req304, _ := http.NewRequest("GET", thumbURL, nil)
	req304.Header.Set("If-None-Match", etag)
	resp304, err := http.DefaultClient.Do(req304)
	if err != nil {
		t.Fatal(err)
	}
	resp304.Body.Close()
	if resp304.StatusCode != http.StatusNotModified {
		t.Fatalf("conditional ETag status = %d, want 304", resp304.StatusCode)
	}

	// 3. Transparent image preserves alpha as PNG.
	alphaURL := proxy.BaseURL() + "/local-asset?token=" + url.QueryEscape(proxy.Token()) + "&file=task_alpha.bin&maxEdge=256"
	resp, err = http.Get(alphaURL)
	if err != nil {
		t.Fatal(err)
	}
	alphaBytes, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Header.Get("Content-Type") != "image/png" {
		t.Fatalf("alpha thumb content-type = %q, want image/png", resp.Header.Get("Content-Type"))
	}
	cfg, _, err = image.DecodeConfig(bytes.NewReader(alphaBytes))
	if err != nil || cfg.Width != 256 || cfg.Height != 256 {
		t.Fatalf("alpha thumb dims = %dx%d err=%v, want 256x256", cfg.Width, cfg.Height, err)
	}

	// 4. Dimension mismatch returns 409 Conflict to trigger cache self-healing.
	mismatchURL := proxy.BaseURL() + "/local-asset?token=" + url.QueryEscape(proxy.Token()) + "&file=task_opaque.bin&maxEdge=256&expectedW=1943&expectedH=2158"
	resp, err = http.Get(mismatchURL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("dimension mismatch status = %d, want 409", resp.StatusCode)
	}
}
