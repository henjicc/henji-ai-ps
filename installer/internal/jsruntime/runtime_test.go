//go:build windows

package jsruntime

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"golang.org/x/net/websocket"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
)

type memSecrets struct {
	mu sync.Mutex
	m  map[string][]byte
}

func (s *memSecrets) Get(k string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.m[k]
	if !ok {
		return nil, mygo.ErrSecretNotFound
	}
	return append([]byte(nil), v...), nil
}
func (s *memSecrets) Set(k string, v []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[k] = append([]byte(nil), v...)
	return nil
}
func (s *memSecrets) Delete(k string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.m, k)
	return nil
}

func requireBuildArtifacts(t *testing.T) (bundleJS []byte, dllPath string) {
	t.Helper()
	bundlePath, _ := filepath.Abs(filepath.Join("..", "..", "build", "companion-headless", "host-bundle.js"))
	raw, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Skipf("host-bundle.js not built (%s); run vite build --config vite.headless.config.ts", bundlePath)
	}
	dll, _ := filepath.Abs(filepath.Join("..", "..", "build", "qjs", "henji_qjs.dll"))
	if _, err := os.Stat(dll); err != nil {
		t.Skipf("henji_qjs.dll not built (%s); run node scripts/build-qjs.mjs", dll)
	}
	return raw, dll
}

func TestRuntimeEndToEndHeadlessHost(t *testing.T) {
	bundleJS, dllPath := requireBuildArtifacts(t)
	tmp := t.TempDir()
	cacheDir := filepath.Join(tmp, "rt-cache")

	hostSvc, err := companion.NewHostService(companion.Options{
		ConfigDir: filepath.Join(tmp, "cfg"),
		DataDir:   filepath.Join(tmp, "data"),
		TempDir:   filepath.Join(tmp, "tmp"),
		HomeDir:   tmp,
		Locale:    "zh-CN",
		Secrets:   &memSecrets{m: map[string][]byte{}},
		EmitStatus: func(companion.BridgeStatus) {},
		EmitPsEvent: func(companion.PsEventPayload) {},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer hostSvc.Cleanup()

	snapCh := make(chan UIMessage, 8)
	themeCh := make(chan UIMessage, 4)
	testDone := make(chan UIMessage, 1)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 1. Cold start (compiles & writes .qbc bytecode cache)
	rt, err := Start(ctx, Config{
		HostService: hostSvc,
		BundleJS:    bundleJS,
		DLLPath:     dllPath,
		CacheDir:    cacheDir,
		OnUIMessage: func(msg UIMessage) {
			switch msg.Kind {
			case "snapshot":
				select {
				case snapCh <- msg:
				default:
				}
			case "theme":
				select {
				case themeCh <- msg:
				default:
				}
			case "test-ok", "test-err":
				select {
				case testDone <- msg:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("Start cold: %v", err)
	}
	t.Logf("Cold boot duration: %v (warm=%v)", rt.BootDuration, rt.WarmBytecode)

	// Verify initial theme & HostSnapshot pushed after "ready" handshake.
	select {
	case tm := <-themeCh:
		if !strings.Contains(string(tm.Payload), `"theme"`) {
			t.Fatalf("unexpected theme payload: %s", string(tm.Payload))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for initial theme push")
	}

	select {
	case sm := <-snapCh:
		var snap struct {
			PluginVersion string `json:"pluginVersion"`
			Providers     []any  `json:"providers"`
		}
		if err := json.Unmarshal(sm.Payload, &snap); err != nil {
			t.Fatalf("unmarshal snapshot: %v", err)
		}
		if snap.PluginVersion == "" || len(snap.Providers) == 0 {
			t.Fatalf("invalid snapshot: %+v", snap)
		}
		t.Logf("HostSnapshot OK: v=%s providers=%d", snap.PluginVersion, len(snap.Providers))
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for initial HostSnapshot")
	}

	// 2. Typed RPC: i18n.getCatalog & promptOpt.getState
	var catalog map[string]map[string]string
	if err := rt.Call(ctx, "i18n.getCatalog", nil, &catalog); err != nil {
		t.Fatalf("i18n.getCatalog: %v", err)
	}
	if catalog["zh"]["tab_create"] != "创作" || catalog["en"]["tab_create"] == "" {
		t.Fatalf("unexpected i18n catalog: zh=%q en=%q", catalog["zh"]["tab_create"], catalog["en"]["tab_create"])
	}

	var promptOpt struct {
		Presets []any `json:"presets"`
	}
	if err := rt.Call(ctx, "promptOpt.getState", nil, &promptOpt); err != nil {
		t.Fatalf("promptOpt.getState: %v", err)
	}
	if len(promptOpt.Presets) == 0 {
		t.Fatal("expected non-empty promptOpt presets")
	}

	// 3. Zero-base64 C Blob read (`ReadBlob`)
	if err := rt.EvalForTest(ctx, `globalThis.__testBlobUrl = URL.createObjectURL(new Blob([new Uint8Array([10,20,30,40,50])], { type: "image/png" }));`); err != nil {
		t.Fatalf("create blob in JS: %v", err)
	}
	var blobURL string
	if err := rt.EvalForTest(ctx, `globalThis.__HOST_EVENTS__.onUIMessage(JSON.stringify({ kind: "noop" }));`); err != nil {
		t.Fatalf("noop: %v", err)
	}
	// Read the generated blob:henji/1 directly!
	blobURL = "blob:henji/1"
	blobBytes, blobMime, err := rt.ReadBlob(ctx, blobURL)
	if err != nil {
		t.Fatalf("ReadBlob(%s): %v", blobURL, err)
	}
	if blobMime != "image/png" || !bytes.Equal(blobBytes, []byte{10, 20, 30, 40, 50}) {
		t.Fatalf("ReadBlob mismatch: mime=%q bytes=%v", blobMime, blobBytes)
	}

	// 4. Local history asset fetch (`henji-asset://history/...`) + SSE streaming fetch + WebSocket
	histDir := hostSvc.HistoryDir()
	if err := os.MkdirAll(histDir, 0o700); err != nil {
		t.Fatal(err)
	}
	img := image.NewNRGBA(image.Rect(0, 0, 12, 8))
	img.SetNRGBA(0, 0, color.NRGBA{R: 255, G: 0, B: 0, A: 255})
	var pngBuf bytes.Buffer
	_ = png.Encode(&pngBuf, img)
	if err := os.WriteFile(filepath.Join(histDir, "sample.png"), pngBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/sse", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		fmt.Fprint(w, "data: alpha\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		time.Sleep(15 * time.Millisecond)
		fmt.Fprint(w, "data: beta\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	})
	mux.Handle("/ws", websocket.Handler(func(conn *websocket.Conn) {
		var txt string
		if err := websocket.Message.Receive(conn, &txt); err == nil {
			_ = websocket.Message.Send(conn, "echo:"+txt)
		}
		var bin []byte
		if err := websocket.Message.Receive(conn, &bin); err == nil {
			_ = websocket.Message.Send(conn, append([]byte{0xFF}, bin...))
		}
	}))
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	verifyJS := fmt.Sprintf(`
	(async () => {
	  const localRes = await fetch("henji-asset://history/sample.png?expectedW=12&expectedH=8");
	  if (localRes.status !== 200) throw new Error("local asset status " + localRes.status);
	  const localBytes = await localRes.bytes();
	  if (localBytes.length !== %d) throw new Error("local asset len " + localBytes.length);

	  const badRes = await fetch("henji-asset://history/sample.png?expectedW=99&expectedH=99");
	  if (badRes.status !== 409) throw new Error("expected 409 got " + badRes.status);

	  const sseRes = await fetch(%q);
	  let sseText = "";
	  for await (const chunk of sseRes.body.pipeThrough(new TextDecoderStream())) {
	    sseText += chunk;
	  }
	  if (!sseText.includes("alpha") || !sseText.includes("beta")) {
	    throw new Error("bad sse: " + sseText);
	  }

	  await new Promise((resolve, reject) => {
	    const ws = new WebSocket(%q);
	    ws.binaryType = "arraybuffer";
	    let step = 0;
	    ws.onopen = () => ws.send("hello");
	    ws.onmessage = (ev) => {
	      if (step === 0) {
	        if (ev.data !== "echo:hello") return reject(new Error("ws text: " + ev.data));
	        step = 1;
	        ws.send(new Uint8Array([1, 2, 3]));
	      } else {
	        const u8 = new Uint8Array(ev.data);
	        if (u8.length !== 4 || u8[0] !== 255 || u8[3] !== 3) return reject(new Error("ws bin mismatch"));
	        ws.close();
	        resolve();
	      }
	    };
	    ws.onerror = () => reject(new Error("ws error"));
	  });
	  __NATIVE__.postToUI(JSON.stringify({ kind: "test-ok" }));
	})().catch((e) => __NATIVE__.postToUI(JSON.stringify({ kind: "test-err", error: String(e) })));
	`, pngBuf.Len(), srv.URL+"/sse", wsURL)

	if err := rt.EvalForTest(ctx, verifyJS); err != nil {
		t.Fatalf("EvalForTest: %v", err)
	}
	select {
	case res := <-testDone:
		if res.Kind != "test-ok" {
			t.Fatalf("JS I/O verification failed: %s", res.Error)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for JS I/O verification")
	}

	// 5. FlushPersistence + Close
	if err := rt.FlushPersistence(ctx); err != nil {
		t.Fatalf("FlushPersistence: %v", err)
	}
	if err := rt.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Wait briefly for async .qbc bytecode cache write, then test warm bytecode boot!
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		matches, _ := filepath.Glob(filepath.Join(cacheDir, "host-bundle-*.qbc"))
		if len(matches) > 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	rtWarm, err := Start(ctx, Config{
		HostService: hostSvc,
		BundleJS:    bundleJS,
		DLLPath:     dllPath,
		CacheDir:    cacheDir,
	})
	if err != nil {
		t.Fatalf("Start warm: %v", err)
	}
	defer rtWarm.Close()
	t.Logf("Warm bytecode boot duration: %v (warm=%v)", rtWarm.BootDuration, rtWarm.WarmBytecode)
	if !rtWarm.WarmBytecode {
		t.Fatal("expected second Start to hit QuickJS bytecode cache")
	}
}

func TestNativeFastCodecsAndBinaryDecode(t *testing.T) {
	bundleJS, dllPath := requireBuildArtifacts(t)
	tmp := t.TempDir()
	hostSvc, err := companion.NewHostService(companion.Options{
		ConfigDir:   filepath.Join(tmp, "cfg"),
		DataDir:     filepath.Join(tmp, "data"),
		TempDir:     filepath.Join(tmp, "tmp"),
		HomeDir:     tmp,
		Locale:      "zh-CN",
		Secrets:     &memSecrets{m: map[string][]byte{}},
		EmitStatus:  func(companion.BridgeStatus) {},
		EmitPsEvent: func(companion.PsEventPayload) {},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer hostSvc.Cleanup()

	doneCh := make(chan UIMessage, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	rt, err := Start(ctx, Config{
		HostService: hostSvc,
		BundleJS:    bundleJS,
		DLLPath:     dllPath,
		CacheDir:    filepath.Join(tmp, "rt-cache"),
		OnUIMessage: func(msg UIMessage) {
			if msg.Kind == "codec-ok" || msg.Kind == "codec-err" {
				select {
				case doneCh <- msg:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer rt.Close()

	js := `
	(async () => {
	  // 1. Native C Base64 roundtrip on 2048x2048 RGB (12MB)
	  const w = 2048, h = 2048, ch = 3;
	  const pix = new Uint8Array(w * h * ch);
	  for (let i = 0; i < pix.length; i += 97) pix[i] = (i * 31) & 255;

	  const t0 = performance.now();
	  const b64 = __NATIVE__.bytesToBase64(pix);
	  const t1 = performance.now();
	  const dec = __NATIVE__.base64ToBytes(b64);
	  const t2 = performance.now();
	  if (dec.length !== pix.length || dec[0] !== pix[0] || dec[97] !== pix[97] || dec[pix.length - 1] !== pix[pix.length - 1]) {
	    throw new Error("base64 roundtrip mismatch");
	  }

	  // 2. Native Go PNG encode (level 1 compressed) on 2048x2048 RGB (12MB)
	  const t3 = performance.now();
	  const png1 = __NATIVE__.encodePng(pix, w, h, ch, 1);
	  const t4 = performance.now();
	  if (!png1 || png1.length < 64 || png1[0] !== 137 || png1[1] !== 80 || png1[2] !== 78 || png1[3] !== 71) {
	    throw new Error("encodePng invalid signature");
	  }

	  // 3. Direct binary decodeImage roundtrip (no base64)
	  const t5 = performance.now();
	  const img = await new Promise((resolve) => {
	    const orig = __HOST_EVENTS__.onDecodeImageDoneRaw;
	    __HOST_EVENTS__.onDecodeImageDoneRaw = (reqId, ok, dw, dh, sw, sh, rgba) => {
	      __HOST_EVENTS__.onDecodeImageDoneRaw = orig;
	      resolve({ ok, dw, dh, sw, sh, rgba });
	    };
	    __NATIVE__.decodeImage(9991, png1, "image/png", 0);
	  });
	  const t6 = performance.now();
	  if (!img.ok || img.dw !== w || img.dh !== h || !img.rgba || img.rgba.length !== w * h * 4) {
	    throw new Error("decodeImage binary roundtrip failed");
	  }
	  if (img.rgba[0] !== pix[0] || img.rgba[1] !== pix[1] || img.rgba[2] !== pix[2] || img.rgba[3] !== 255) {
	    throw new Error("decodeImage pixel mismatch");
	  }

	  __NATIVE__.postToUI(JSON.stringify({
	    kind: "codec-ok",
	    message: JSON.stringify({
	      b64EncMs: Math.round(t1 - t0),
	      b64DecMs: Math.round(t2 - t1),
	      pngEncMs: Math.round(t4 - t3),
	      pngBytes: png1.length,
	      decodeMs: Math.round(t6 - t5),
	    }),
	  }));
	})().catch((e) => __NATIVE__.postToUI(JSON.stringify({ kind: "codec-err", error: String(e) })));
	`
	if err := rt.EvalForTest(ctx, js); err != nil {
		t.Fatalf("EvalForTest: %v", err)
	}
	select {
	case msg := <-doneCh:
		if msg.Kind != "codec-ok" {
			t.Fatalf("native codec test failed: %s", msg.Error)
		}
		t.Logf("2048x2048 native codec timings: %s", msg.Message)
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for native codec test")
	}
}
