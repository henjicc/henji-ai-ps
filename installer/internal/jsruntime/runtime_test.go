//go:build windows || darwin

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
	"runtime"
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
	libName := "henji_qjs.dll"
	if runtime.GOOS == "darwin" {
		libName = "libhenji_qjs.dylib"
	}
	dll, _ := filepath.Abs(filepath.Join("..", "..", "build", "qjs", libName))
	if _, err := os.Stat(dll); err != nil {
		t.Skipf("%s not built (%s); run node scripts/build-qjs.mjs", libName, dll)
	}
	return raw, dll
}

func TestRuntimeEndToEndHeadlessHost(t *testing.T) {
	bundleJS, dllPath := requireBuildArtifacts(t)
	tmp := t.TempDir()
	cacheDir := filepath.Join(tmp, "rt-cache")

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

func TestNativeInspectAndPrePlacementEndToEnd(t *testing.T) {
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
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()

	rt, err := Start(ctx, Config{
		HostService: hostSvc,
		BundleJS:    bundleJS,
		DLLPath:     dllPath,
		CacheDir:    filepath.Join(tmp, "rt-cache"),
		OnUIMessage: func(msg UIMessage) {
			if msg.Kind == "preplace-ok" || msg.Kind == "preplace-err" {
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
	  // 1. __NATIVE__.inspectImage on opaque RGBA vs transparent RGBA PNG
	  const w = 128, h = 128;
	  const opaque = new Uint8Array(w * h * 4);
	  const transp = new Uint8Array(w * h * 4);
	  for (let y = 0; y < h; y++) {
	    for (let x = 0; x < w; x++) {
	      const i = (y * w + x) * 4;
	      const v = ((x * 5 + y * 3) ^ ((x >> 2) * 37)) & 255;
	      opaque[i] = v; opaque[i + 1] = (v * 3) & 255; opaque[i + 2] = (255 - v); opaque[i + 3] = 255;
	      transp[i] = v; transp[i + 1] = v; transp[i + 2] = v; transp[i + 3] = (x < 32 ? 0 : 255);
	    }
	  }
	  const opaquePng = __NATIVE__.encodePng(opaque, w, h, 4, 1);
	  const transpPng = __NATIVE__.encodePng(transp, w, h, 4, 1);
	  const inspOpaque = JSON.parse(__NATIVE__.inspectImage(opaquePng, "image/png"));
	  const inspTransp = JSON.parse(__NATIVE__.inspectImage(transpPng, "image/png"));
	  if (inspOpaque.format !== "png" || inspOpaque.width !== w || !inspOpaque.hasAlphaChannel || inspOpaque.hasMeaningfulAlpha) {
	    throw new Error("unexpected opaque inspect: " + JSON.stringify(inspOpaque));
	  }
	  if (!inspTransp.hasMeaningfulAlpha) {
	    throw new Error("expected meaningful alpha: " + JSON.stringify(inspTransp));
	  }

	  // 2. __HENJI_NATIVE_PREPLACE__ end-to-end on shifted + color-drifted 512x512 textured image
	  const sz = 512;
	  const refRgb = new Uint8Array(sz * sz * 3);
	  const srcRgb = new Uint8Array(sz * sz * 3);
	  const pat = (x, y) => {
	    const gx = Math.sin(x * 0.09) * 55 + Math.cos(y * 0.07) * 45 + Math.sin((x + y) * 0.05) * 35;
	    const chk = (((x >> 4) + (y >> 4)) & 1) ? 28 : -28;
	    return [
	      Math.max(10, Math.min(245, Math.round(125 + gx + chk))),
	      Math.max(10, Math.min(245, Math.round(120 + gx * 0.8 - chk * 0.5))),
	      Math.max(10, Math.min(245, Math.round(115 - gx * 0.6 + chk * 0.7))),
	    ];
	  };
	  for (let y = 0; y < sz; y++) {
	    for (let x = 0; x < sz; x++) {
	      const p = pat(x, y);
	      const o = (y * sz + x) * 3;
	      refRgb[o] = p[0]; refRgb[o + 1] = p[1]; refRgb[o + 2] = p[2];
	      // Shift by (+2, -1) and add warm color drift + gentle spatial vignette
	      const ps = pat(Math.max(0, Math.min(sz - 1, x - 2)), Math.max(0, Math.min(sz - 1, y + 1)));
	      const vx = (x / sz - 0.5) * 14;
	      srcRgb[o] = Math.max(0, Math.min(255, Math.round(ps[0] * 1.06 + 8 + vx)));
	      srcRgb[o + 1] = Math.max(0, Math.min(255, Math.round(ps[1] * 0.98 - 2)));
	      srcRgb[o + 2] = Math.max(0, Math.min(255, Math.round(ps[2] * 0.92 - 6 - vx)));
	    }
	  }
	  const srcPng = __NATIVE__.encodePng(srcRgb, sz, sz, 3, 1);
	  const meta = {
	    media: { format: "png", mimeType: "image/png", extension: "png", width: sz, height: sz, hasAlphaChannel: false, hasMeaningfulAlpha: false, hasNonSrgbIcc: false, isVector: false },
	    documentMode: "RGBColorMode",
	    documentBounds: { width: sz, height: sz },
	    targetRegion: { left: 0, top: 0, right: sz, bottom: sz, width: sz, height: sz },
	    refWidth: sz,
	    refHeight: sz,
	    refComponents: 3,
	    autoAlignmentEnabled: true,
	    colorCorrectionEnabled: true,
	    automaticMaskEnabled: false,
	    featherRadius: 0,
	    registrationProfile: {
	      quality: "balanced",
	      frameMaxEdge: 1024,
	      featureMaxEdge: 768,
	      maxKeypoints: 1800,
	      ransacIterations: 2200,
	      enableAnisotropicRefinement: true,
	      refinementSchedule: {
	        translationSteps: [4, 2, 1, 0.5, 0.25, 0.125],
	        angleStepsDegrees: [0, 0, 0, 0, 0, 0],
	        scaleSteps: [0.008, 0.004, 0.002, 0.001, 0.0005, 0.00025],
	        scoreStrides: [3, 3, 2, 2, 1, 1],
	        maxPassesPerLevel: 2,
	        translationOnlyFromLevel: 3,
	      },
	    },
	  };
	  const t0 = performance.now();
	  const res = await globalThis.__HENJI_NATIVE_PREPLACE__(JSON.stringify(meta), srcPng, refRgb, null);
	  const elapsed = Math.round(performance.now() - t0);
	  if (!res || !res.planJson) throw new Error("native preplace returned null");
	  const plan = JSON.parse(res.planJson);
	  if (plan.mode !== "in_memory") throw new Error("unexpected mode: " + plan.mode + " reason=" + plan.fallbackReason);
	  if (!plan.registrationResult || !plan.registrationResult.success) {
	    throw new Error("global registration did not succeed: " + JSON.stringify(plan.registrationResult));
	  }
	  if (plan.preBakedSmartObject && (!res.overrideBytes || res.overrideBytes.byteLength < 64 || res.overrideBytes[0] !== 137)) {
	    throw new Error("invalid prebaked overrideBytes");
	  }
	  __NATIVE__.postToUI(JSON.stringify({
	    kind: "preplace-ok",
	    message: JSON.stringify({
	      elapsedMs: elapsed,
	      tx: Number(plan.registrationResult.transform.tx.toFixed(2)),
	      ty: Number(plan.registrationResult.transform.ty.toFixed(2)),
	      preBaked: plan.preBakedSmartObject,
	      overrideLen: res.overrideBytes ? res.overrideBytes.byteLength : 0,
	      photoAccepted: plan.photometric ? plan.photometric.accepted : false,
	      spatialAccepted: plan.spatialField ? plan.spatialField.accepted : false,
	      timing: plan.timing,
	    }),
	  }));
	})().catch((e) => __NATIVE__.postToUI(JSON.stringify({ kind: "preplace-err", error: String(e) })));
	`
	if err := rt.EvalForTest(ctx, js); err != nil {
		t.Fatalf("EvalForTest: %v", err)
	}
	select {
	case msg := <-doneCh:
		if msg.Kind != "preplace-ok" {
			t.Fatalf("native preplace end-to-end failed: %s", msg.Error)
		}
		t.Logf("QuickJS -> Go -> QuickJS prePlacement E2E: %s", msg.Message)
	case <-time.After(20 * time.Second):
		t.Fatal("timed out waiting for native preplace E2E test")
	}
}

func TestNativeSuperAccelerationOpsEndToEnd(t *testing.T) {
	bundleJS, dllPath := requireBuildArtifacts(t)
	tmp := t.TempDir()
	dataDir := filepath.Join(tmp, "data")
	hostSvc, err := companion.NewHostService(companion.Options{
		ConfigDir:   filepath.Join(tmp, "cfg"),
		DataDir:     dataDir,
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

	// Echo POST server to verify zero-Base64 raw binary fetch upload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(r.Body)
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(buf.Bytes())
	}))
	defer srv.Close()

	doneCh := make(chan UIMessage, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	rt, err := Start(ctx, Config{
		HostService: hostSvc,
		BundleJS:    bundleJS,
		DLLPath:     dllPath,
		CacheDir:    filepath.Join(tmp, "rt-cache"),
		OnUIMessage: func(msg UIMessage) {
			if msg.Kind == "accel-ok" || msg.Kind == "accel-err" {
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

	testFile := filepath.Join(dataDir, "native-bin-test.bin")
	js := fmt.Sprintf(`
	(async () => {
	  // 1. C UTF-8 encode/decode roundtrip (CJK + emoji + ASCII)
	  const sampleStr = "痕迹AI 🚀 Native C UTF-8 加速测试 12345";
	  const u8 = new TextEncoder().encode(sampleStr);
	  const back = new TextDecoder().decode(u8);
	  if (back !== sampleStr) throw new Error("utf8 roundtrip mismatch: " + back);

	  // 2. Native Go SHA-256
	  const hash = __NATIVE__.sha256Hex(new TextEncoder().encode("abc"));
	  if (hash !== "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") {
	    throw new Error("sha256 mismatch: " + hash);
	  }

	  // 3. Native JPEG encode + sync PNG decode + boxDownscaleRgba + wide-gamut P3 + outpaintMirrorBlur + upscaleMask
	  const w = 128, h = 128;
	  const rgb = new Uint8Array(w * h * 3);
	  const rgba = new Uint8Array(w * h * 4);
	  for (let i = 0; i < w * h; i++) {
	    rgb[i*3] = (i * 7) & 255; rgb[i*3+1] = (i * 13) & 255; rgb[i*3+2] = (i * 19) & 255;
	    rgba[i*4] = rgb[i*3]; rgba[i*4+1] = rgb[i*3+1]; rgba[i*4+2] = rgb[i*3+2]; rgba[i*4+3] = 255;
	  }
	  const jpg = __NATIVE__.encodeJpeg(rgb, w, h, 3, 92);
	  if (!jpg || jpg[0] !== 0xff || jpg[1] !== 0xd8) throw new Error("encodeJpeg failed");

	  const png = __NATIVE__.encodePng(rgb, w, h, 3, 1);
	  const decPacked = __NATIVE__.decodePng(png, 64);
	  if (!decPacked || decPacked.byteLength !== 16 + 64 * 64 * 4) throw new Error("decodePng failed");

	  const down = __NATIVE__.boxDownscaleRgba(rgba, w, h, 64, 64);
	  if (!down || down.byteLength !== 64 * 64 * 4) throw new Error("boxDownscaleRgba failed");

	  const p3 = __NATIVE__.convertSrgbPng(png, "Display P3");
	  if (!p3 || p3.byteLength === png.byteLength) throw new Error("convertSrgbPng failed");

	  const blurred = __NATIVE__.outpaintMirrorBlur(rgba, w, h, 24, 24, 104, 104);
	  if (!blurred || blurred.byteLength !== rgba.byteLength) throw new Error("outpaintMirrorBlur failed");

	  const smallMask = new Uint8Array(32 * 32).fill(200);
	  const bigMask = __NATIVE__.upscaleMask(smallMask, 32, 32, 128, 128);
	  if (!bigMask || bigMask.byteLength !== 128 * 128 || bigMask[500] !== 200) throw new Error("upscaleMask failed");

	  // 3b. Native RestoreCanvasPixels (trimmed 64x64 RGBA white-matted onto 128x128)
	  const trimSrc = new Uint8Array(64 * 64 * 4);
	  for (let i = 0; i < trimSrc.length; i += 4) { trimSrc[i] = 0; trimSrc[i+1] = 0; trimSrc[i+2] = 0; trimSrc[i+3] = 128; }
	  const restored = __NATIVE__.restoreCanvasPixels(trimSrc, JSON.stringify({
	    srcW: 64, srcH: 64, components: 4, bitKind: 0,
	    srcBounds: [32, 32, 96, 96], level: 0, reqBounds: [0, 0, 128, 128],
	    dstW: 128, dstH: 128, whiteMat: true,
	  }));
	  if (!restored || restored[0] !== 3 || restored.byteLength !== 1 + 128 * 128 * 3 || restored[1] !== 255) {
	    throw new Error("restoreCanvasPixels failed");
	  }

	  // 4. Zero-Base64 fetch POST body roundtrip
	  const postPayload = new Uint8Array([0, 1, 2, 255, 128, 64, 42, 99]);
	  const resp = await fetch(%q, { method: "POST", body: postPayload });
	  const echoed = await resp.bytes();
	  if (echoed.length !== postPayload.length || echoed[3] !== 255 || echoed[7] !== 99) {
	    throw new Error("raw binary fetch POST mismatch");
	  }

	  // 5. Zero-Base64 FsWriteBinary / FsReadBinary roundtrip
	  const binPath = %q;
	  await globalThis.__HENJI_NATIVE_FS__.writeBinary(binPath, postPayload, false);
	  const readBack = await globalThis.__HENJI_NATIVE_FS__.readBinary(binPath);
	  if (readBack.length !== postPayload.length || readBack[3] !== 255 || readBack[6] !== 42) {
	    throw new Error("raw binary fs roundtrip mismatch");
	  }

	  __NATIVE__.postToUI(JSON.stringify({ kind: "accel-ok", message: "all 10 native ops verified" }));
	})().catch((e) => __NATIVE__.postToUI(JSON.stringify({ kind: "accel-err", error: String(e) })));
	`, srv.URL, testFile)

	if err := rt.EvalForTest(ctx, js); err != nil {
		t.Fatalf("EvalForTest: %v", err)
	}
	select {
	case msg := <-doneCh:
		if msg.Kind != "accel-ok" {
			t.Fatalf("native acceleration E2E failed: %s", msg.Error)
		}
		t.Logf("Native super-acceleration E2E: %s", msg.Message)
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for native acceleration E2E test")
	}
}

func TestLargeDataUrlSnapshotAndSelfHealingInQuickJS(t *testing.T) {
	bundleJS, dllPath := requireBuildArtifacts(t)
	if !bytes.Contains(bundleJS, []byte("__HENJI_TEST_HOOKS__")) {
		t.Skip("host-bundle.js omits __HENJI_TEST_HOOKS__ (stripped in release builds); run pnpm companion:build first")
	}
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

	var logMu sync.Mutex
	var oomErr string
	snapCh := make(chan UIMessage, 32)
	doneCh := make(chan UIMessage, 4)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	rt, err := Start(ctx, Config{
		HostService: hostSvc,
		BundleJS:    bundleJS,
		DLLPath:     dllPath,
		CacheDir:    filepath.Join(tmp, "rt-cache"),
		LogFunc: func(level, msg string) {
			if strings.Contains(msg, "out of memory") {
				logMu.Lock()
				if oomErr == "" {
					oomErr = msg
				}
				logMu.Unlock()
			}
		},
		OnUIMessage: func(msg UIMessage) {
			switch msg.Kind {
			case "snapshot":
				select {
				case snapCh <- msg:
				default:
					select {
					case <-snapCh:
					default:
					}
					select {
					case snapCh <- msg:
					default:
					}
				}
			case "step-ok", "step-err":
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

	// Drain initial snapshot from startup ready handshake.
	select {
	case <-snapCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for initial snapshot")
	}

	type snapTask struct {
		TaskID          string   `json:"taskId"`
		Status          string   `json:"status"`
		Prompt          string   `json:"prompt"`
		ResultURLs      []string `json:"resultUrls"`
		FullResultURLs  []string `json:"fullResultUrls"`
		ResultIsSVG     []bool   `json:"resultIsSvg"`
		DeferredHistory bool     `json:"deferredHistory"`
		ThumbnailsReady bool     `json:"thumbnailsReady"`
	}
	type snapPayload struct {
		Tasks []snapTask `json:"tasks"`
	}
	waitForSnapshot := func(label string, match func(raw []byte, p snapPayload) bool) (int, snapPayload) {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case msg := <-snapCh:
				var p snapPayload
				if err := json.Unmarshal(msg.Payload, &p); err != nil {
					t.Fatalf("%s: unmarshal snapshot: %v", label, err)
				}
				if match(msg.Payload, p) {
					return len(msg.Payload), p
				}
			case <-deadline:
				t.Fatalf("timed out waiting for snapshot: %s", label)
			}
		}
	}

	// 1. Inject a completed task holding a ~41.3 MiB synthetic PNG data URL (31 MiB raw PNG),
	// verifying that `new URL()` is never called on `data:` URLs and the unpersisted payload
	// is withheld from the snapshot.
	injectJS := `
	(async () => {
	  const OrigURL = globalThis.URL;
	  let dataUrlNewUrlCalls = 0;
	  globalThis.URL = class GuardedURL extends OrigURL {
	    constructor(input, base) {
	      if (typeof input === "string" && input.trimStart().slice(0, 5).toLowerCase() === "data:") {
	        dataUrlNewUrlCalls += 1;
	      }
	      super(input, base);
	    }
	  };
	  globalThis.__guardStats = () => dataUrlNewUrlCalls;

	  const basePng = __NATIVE__.encodePng(new Uint8Array(4 * 4 * 4), 4, 4, 4, 1);
	  const padLen = 31 * 1024 * 1024;
	  const iendOff = basePng.length - 12;
	  const out = new Uint8Array(basePng.length + 12 + padLen);
	  out.set(basePng.subarray(0, iendOff), 0);
	  out[iendOff] = (padLen >>> 24) & 255;
	  out[iendOff + 1] = (padLen >>> 16) & 255;
	  out[iendOff + 2] = (padLen >>> 8) & 255;
	  out[iendOff + 3] = padLen & 255;
	  out[iendOff + 4] = 116; out[iendOff + 5] = 101; out[iendOff + 6] = 83; out[iendOff + 7] = 116;
	  out.set(basePng.subarray(iendOff), iendOff + 12 + padLen);
	  const bigDataUrl = "data:image/png;base64," + __NATIVE__.bytesToBase64(out);
	  if (bigDataUrl.length < 41 * 1024 * 1024) {
	    throw new Error("expected >=41MiB data URL, got " + bigDataUrl.length);
	  }

	  const hooks = globalThis.__HENJI_TEST_HOOKS__;
	  if (!hooks) throw new Error("missing __HENJI_TEST_HOOKS__");
	  hooks.useTaskStore.setState({
	    tasks: {
	      big4k: {
	        taskId: "big4k",
	        documentId: 1,
	        documentName: "doc.psd",
	        tabType: "create",
	        modelId: "comfyui:minimax-h3",
	        prompt: "4k pending",
	        status: "completed",
	        progress: 100,
	        estimatedSeconds: 60,
	        createdAt: Date.now(),
	        completedAt: Date.now(),
	        errorMessage: "",
	        resultUrls: [bigDataUrl],
	        selectionBounds: null,
	        feather: 0,
	        maskMode: "auto",
	        lastPlacedLayerId: null,
	        currentSelectedUrl: bigDataUrl,
	        hasPendingPlacement: false,
	        isOpen: true,
	        eraseStencilLayerId: null,
	        registrationReference: null,
	        registrationQuality: "precise",
	        registrationStatus: null,
	        registrationResult: null,
	        lastPlacementSettingsKey: null,
	      },
	    },
	  });
	  __NATIVE__.postToUI(JSON.stringify({ kind: "step-ok", message: "injected" }));
	})().catch((e) => __NATIVE__.postToUI(JSON.stringify({ kind: "step-err", error: String(e) })));
	`
	if err := rt.EvalForTest(ctx, injectJS); err != nil {
		t.Fatalf("injectJS: %v", err)
	}
	if msg := <-doneCh; msg.Kind != "step-ok" {
		t.Fatalf("inject failed: %s", msg.Error)
	}

	pendingSize, pendingSnap := waitForSnapshot("unpersisted 41MiB task withheld", func(raw []byte, p snapPayload) bool {
		return len(p.Tasks) == 1 && p.Tasks[0].TaskID == "big4k" && p.Tasks[0].Prompt == "4k pending"
	})
	if pendingSize >= 1<<20 {
		t.Fatalf("expected unpersisted large data URL to be withheld from snapshot, got %d bytes", pendingSize)
	}
	if len(pendingSnap.Tasks[0].ResultURLs) != 1 || pendingSnap.Tasks[0].ResultURLs[0] != "" {
		t.Fatalf("expected empty pending preview URL, got %+v", pendingSnap.Tasks[0].ResultURLs)
	}
	if len(pendingSnap.Tasks[0].ResultIsSVG) != 1 || pendingSnap.Tasks[0].ResultIsSVG[0] {
		t.Fatalf("expected non-SVG hint, got %+v", pendingSnap.Tasks[0].ResultIsSVG)
	}

	// 2. Persist history -> triggers new snapshot with henji-asset://history/ URLs and dehydrates store.
	persistJS := `
	(async () => {
	  const hooks = globalThis.__HENJI_TEST_HOOKS__;
	  await hooks.persistTaskHistoryImmediately(hooks.useTaskStore.getState().tasks, { waitForAssets: true });
	  const task = hooks.useTaskStore.getState().tasks.big4k;
	  if (!task.deferredHistory || task.resultUrls[0] !== "") {
	    throw new Error("expected big4k dehydrated after persist: deferred=" + task.deferredHistory + " len=" + (task.resultUrls[0] || "").length);
	  }
	  if (globalThis.__guardStats() !== 0) {
	    throw new Error("new URL() was called on data: URL " + globalThis.__guardStats() + " times");
	  }
	  __NATIVE__.postToUI(JSON.stringify({ kind: "step-ok", message: "persisted" }));
	})().catch((e) => __NATIVE__.postToUI(JSON.stringify({ kind: "step-err", error: String(e) })));
	`
	if err := rt.EvalForTest(ctx, persistJS); err != nil {
		t.Fatalf("persistJS: %v", err)
	}
	if msg := <-doneCh; msg.Kind != "step-ok" {
		t.Fatalf("persist failed: %s", msg.Error)
	}

	_, persistedSnap := waitForSnapshot("persisted henji-asset snapshot", func(raw []byte, p snapPayload) bool {
		return len(p.Tasks) == 1 &&
			p.Tasks[0].TaskID == "big4k" &&
			len(p.Tasks[0].ResultURLs) == 1 &&
			strings.HasPrefix(p.Tasks[0].ResultURLs[0], "henji-asset://history/")
	})
	if !persistedSnap.Tasks[0].DeferredHistory || !persistedSnap.Tasks[0].ThumbnailsReady {
		t.Fatalf("expected deferredHistory+thumbnailsReady after persist, got %+v", persistedSnap.Tasks[0])
	}
	if len(persistedSnap.Tasks[0].FullResultURLs) != 1 || !strings.HasPrefix(persistedSnap.Tasks[0].FullResultURLs[0], "henji-asset://history/") {
		t.Fatalf("expected henji-asset fullResultUrls, got %+v", persistedSnap.Tasks[0].FullResultURLs)
	}

	// 3. Simulate a one-shot snapshot push failure and confirm self-healing retry delivers the next snapshot.
	recoverJS := `
	(() => {
	  const origPost = __NATIVE__.postToUI;
	  let failedOnce = false;
	  __NATIVE__.postToUI = function(raw) {
	    if (!failedOnce && typeof raw === "string" && raw.includes('"kind":"snapshot"')) {
	      failedOnce = true;
	      throw new Error("simulated transient snapshot failure");
	    }
	    return origPost.call(this, raw);
	  };
	  const store = globalThis.__HENJI_TEST_HOOKS__.useTaskStore;
	  const cur = store.getState().tasks.big4k;
	  store.setState({
	    tasks: {
	      big4k: { ...cur, prompt: "4k recovered" },
	    },
	  });
	})();
	`
	if err := rt.EvalForTest(ctx, recoverJS); err != nil {
		t.Fatalf("recoverJS: %v", err)
	}
	waitForSnapshot("self-healed snapshot after failure", func(raw []byte, p snapPayload) bool {
		return len(p.Tasks) == 1 && p.Tasks[0].Prompt == "4k recovered"
	})

	logMu.Lock()
	defer logMu.Unlock()
	if oomErr != "" {
		t.Fatalf("unexpected QuickJS OOM during test: %s", oomErr)
	}
}
