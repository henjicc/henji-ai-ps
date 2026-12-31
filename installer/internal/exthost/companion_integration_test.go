//go:build windows || darwin

package exthost

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/extruntime"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

type testMemSecrets struct {
	mu   sync.Mutex
	data map[string][]byte
}

func (m *testMemSecrets) Get(key string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.data[key]
	if !ok {
		return nil, os.ErrNotExist
	}
	return append([]byte(nil), v...), nil
}

func (m *testMemSecrets) Set(key string, val []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.data[key] = append([]byte(nil), val...)
	return nil
}

func (m *testMemSecrets) Delete(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.data, key)
	return nil
}

type fakePsBridge struct {
	mu               sync.Mutex
	fullState        any
	layersResp       any
	getLayersCalls   int
	batchPlayDescs   [][]any
	batchPlayHistory []string
	exportResp       *psbridge.ExportDataURLResult
	placedReqs       []companion.PlaceCompoundRequest
	placedImgLengths []int
}

func (f *fakePsBridge) PsFullState(_ context.Context) (any, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.fullState, nil
}

func (f *fakePsBridge) PsGetLayers(_ context.Context) (any, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.getLayersCalls++
	if f.layersResp != nil {
		return f.layersResp, nil
	}
	if st, ok := f.fullState.(map[string]any); ok {
		if docs, ok := st["documents"].([]any); ok && len(docs) > 0 {
			if dm, ok := docs[0].(map[string]any); ok {
				return map[string]any{
					"activeLayerIds": dm["activeLayerIds"],
					"layers":         dm["layers"],
				}, nil
			}
		}
	}
	return map[string]any{"activeLayerIds": []any{}, "layers": []any{}}, nil
}

func (f *fakePsBridge) PsBatchPlay(ctx context.Context, descriptors []any, withState bool) (any, error) {
	return f.PsBatchPlayWithOptions(ctx, descriptors, withState, "")
}

func (f *fakePsBridge) PsBatchPlayWithOptions(_ context.Context, descriptors []any, _ bool, historyName string) (any, error) {
	f.mu.Lock()
	f.batchPlayDescs = append(f.batchPlayDescs, descriptors)
	f.batchPlayHistory = append(f.batchPlayHistory, historyName)
	f.mu.Unlock()
	return map[string]any{
		"results": []any{map[string]any{"ok": true, "count": len(descriptors), "historyName": historyName}},
	}, nil
}

func (f *fakePsBridge) PsExportLayerDataUrl(_ context.Context, _ psbridge.ExportLayerDataURLRequest) (*psbridge.ExportDataURLResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.exportResp, nil
}

func (f *fakePsBridge) PsPlaceCompoundRaw(_ context.Context, req companion.PlaceCompoundRequest, rawImg, _ []byte) (any, error) {
	f.mu.Lock()
	f.placedReqs = append(f.placedReqs, req)
	f.placedImgLengths = append(f.placedImgLengths, len(rawImg))
	f.mu.Unlock()
	return map[string]any{
		"layerId":      42,
		"layerName":    req.LayerName,
		"nativeWidth":  2,
		"nativeHeight": 2,
		"rect":         []float64{0, 0, 2, 2},
		"state":        map[string]any{"shouldBeStripped": true},
	}, nil
}

func makeSampleJPEGDataURL(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, G: 0, B: 0, A: 255})
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func installFakeExt(t *testing.T, extDir, extID, manifestJSON, code string) {
	t.Helper()
	pkgDir := filepath.Join(extDir, extID)
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "manifest.json"), []byte(manifestJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "connector.js"), []byte(code), 0o644); err != nil {
		t.Fatal(err)
	}
}

func writeRegistry(t *testing.T, extDir string, entries []map[string]any) {
	t.Helper()
	if err := os.MkdirAll(extDir, 0o755); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(map[string]any{"extensions": entries})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extDir, "extensions.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestCompanionIsolatedExtensionEndToEnd(t *testing.T) {
	lib := loadTestLib(t)
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	extDir := filepath.Join(tmp, "extensions")

	slowStarted := make(chan struct{}, 1)
	slowAborted := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/gen":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"urls": []string{"https://cdn.example/out.png"},
				"auth": r.Header.Get("Authorization"),
			})
		case "/slow":
			select {
			case slowStarted <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				select {
				case slowAborted <- struct{}{}:
				default:
				}
			case <-time.After(10 * time.Second):
			}
		}
	}))
	defer srv.Close()

	manifestJSON := `{"schemaVersion":1,"id":"iso-ext","name":"Iso Ext","version":"1.0.0","entry":"connector.js","permissions":{"network":["localhost"]},"contributes":{"provider":{"id":"iso-ext","name":"Iso Ext"},"models":[{"id":"m1","name":"M1"}],"tools":[{"id":"t1","name":"T1"}]}}`
	code := `
export async function generateImage(ctx, req) {
  if (typeof globalThis.__HENJI_DESKTOP_HOST__ !== "undefined") {
    throw new Error("leaked __HENJI_DESKTOP_HOST__");
  }
  if (typeof globalThis.__NATIVE__ !== "undefined") {
    throw new Error("leaked __NATIVE__");
  }
  // Must not read other provider secrets stored in the same credential backend.
  const leakedOpenAI = await ctx.secrets.get("api_key_openai");
  if (leakedOpenAI) {
    throw new Error("leaked other provider secret");
  }
  if (req.prompt === "slow") {
    await ctx.http.fetch(ctx.config.endpoint + "/slow");
    return ["https://should-not-complete.example/x.png"];
  }
  const apiKey = await ctx.secrets.get("apiKey");
  const res = await ctx.http.fetchJson(ctx.config.endpoint + "/gen", {
    method: "POST",
    headers: { Authorization: "Bearer " + apiKey },
    body: { prompt: req.prompt },
  });
  if (res.auth !== "Bearer ext-own-key") {
    throw new Error("missing own secret: " + res.auth);
  }
  return res.urls;
}

export async function runTool(ctx, toolId, params) {
  if (params && params.needConfirm && !params._confirmed) {
    return { success: true, confirm: { message: "删除 2 个图层？", label: "确认删除" } };
  }
  ctx.toast("额外提示", "info");
  ctx.toast("处理完成", "success");
  return { success: true, message: "处理完成" };
}
`
	installFakeExt(t, extDir, "iso-ext", manifestJSON, code)
	writeRegistry(t, extDir, []map[string]any{
		{"manifest": json.RawMessage(manifestJSON), "enabled": true, "installDir": filepath.Join(extDir, "iso-ext")},
	})

	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	prefsBytes, _ := json.Marshal(map[string]string{
		"ext_cfg_iso-ext": `{"endpoint":"` + srv.URL + `"}`,
	})
	if err := os.WriteFile(filepath.Join(cfgDir, "prefs.json"), prefsBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	memSec := &testMemSecrets{data: map[string][]byte{
		"api_key_openai":             []byte("sk-super-secret-openai"),
		"ext_secret_iso-ext_apikey": []byte("ext-own-key"),
	}}
	var toastMu sync.Mutex
	var toasts []string
	svc, err := companion.NewHostService(companion.Options{
		ConfigDir: cfgDir,
		DataDir:   filepath.Join(tmp, "data"),
		TempDir:   filepath.Join(tmp, "tmp"),
		HomeDir:   tmp,
		Secrets:   memSec,
		ExtensionToastHandler: func(extID, message, kind string) {
			toastMu.Lock()
			toasts = append(toasts, extID+":"+kind+":"+message)
			toastMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Cleanup()

	mgr := NewManager(ManagerOptions{
		ExtDir: extDir,
		Lib:    lib,
		GetSecret: func(_ context.Context, extID, key string) (string, error) {
			return svc.GetExtensionSecretRaw(extID, key)
		},
		SetSecret: func(_ context.Context, extID, key, value string) error {
			return svc.SetExtensionSecretRaw(extID, key, value)
		},
		Toast: svc.HandleExtensionToast,
	})
	defer mgr.Close()
	svc.SetExtensionRunner(NewCompanionRunner(mgr, extDir))

	// 1. generateImage succeeds inside isolated engine without access to host globals or other provider secrets.
	genRaw, err := svc.ExtInvoke(context.Background(), companion.ExtInvokeRequest{
		ExtID:    "iso-ext",
		FnName:   "generateImage",
		ArgsJSON: json.RawMessage(`[{"modelId":"m1","prompt":"hello"}]`),
		CallID:   "call-gen-1",
	})
	if err != nil {
		t.Fatalf("ExtInvoke generateImage failed: %v", err)
	}
	var urls []string
	if err := json.Unmarshal(genRaw, &urls); err != nil || len(urls) != 1 || urls[0] != "https://cdn.example/out.png" {
		t.Fatalf("unexpected generateImage result: %s (err=%v)", string(genRaw), err)
	}

	// 2. runTool confirm round-trip preserves confirm object verbatim.
	confirmRaw, err := svc.ExtInvoke(context.Background(), companion.ExtInvokeRequest{
		ExtID:    "iso-ext",
		FnName:   "runTool",
		ArgsJSON: json.RawMessage(`["t1",{"needConfirm":true}]`),
		CallID:   "call-tool-confirm",
	})
	if err != nil {
		t.Fatalf("ExtInvoke runTool confirm failed: %v", err)
	}
	var confirmRes struct {
		Success bool `json:"success"`
		Confirm *struct {
			Message string `json:"message"`
			Label   string `json:"label"`
		} `json:"confirm"`
	}
	if err := json.Unmarshal(confirmRaw, &confirmRes); err != nil || !confirmRes.Success || confirmRes.Confirm == nil ||
		confirmRes.Confirm.Message != "删除 2 个图层？" || confirmRes.Confirm.Label != "确认删除" {
		t.Fatalf("unexpected confirm payload: %s", string(confirmRaw))
	}

	// 3. runTool deduplicates ctx.toast identical to returned message while preserving distinct toast.
	toolRaw, err := svc.ExtInvoke(context.Background(), companion.ExtInvokeRequest{
		ExtID:    "iso-ext",
		FnName:   "runTool",
		ArgsJSON: json.RawMessage(`["t1",{"_confirmed":true}]`),
		CallID:   "call-tool-2",
	})
	if err != nil {
		t.Fatalf("ExtInvoke runTool failed: %v", err)
	}
	if !strings.Contains(string(toolRaw), `"处理完成"`) {
		t.Fatalf("unexpected tool result: %s", string(toolRaw))
	}
	toastMu.Lock()
	gotToasts := append([]string(nil), toasts...)
	toastMu.Unlock()
	if len(gotToasts) != 1 || gotToasts[0] != "iso-ext:info:额外提示" {
		t.Fatalf("expected duplicate toast suppressed and distinct toast kept, got %v", gotToasts)
	}

	// 4. ExtCancel aborts in-flight HTTP request and terminates ExtInvoke promptly.
	errCh := make(chan error, 1)
	go func() {
		_, callErr := svc.ExtInvoke(context.Background(), companion.ExtInvokeRequest{
			ExtID:    "iso-ext",
			FnName:   "generateImage",
			ArgsJSON: json.RawMessage(`[{"modelId":"m1","prompt":"slow"}]`),
			CallID:   "call-slow-cancel",
		})
		errCh <- callErr
	}()

	select {
	case <-slowStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("slow extension request did not reach HTTP server")
	}

	if !svc.ExtCancel("call-slow-cancel") {
		t.Fatal("expected ExtCancel to find active call")
	}

	select {
	case callErr := <-errCh:
		if !errors.Is(callErr, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", callErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled ExtInvoke did not return promptly")
	}

	select {
	case <-slowAborted:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight HTTP request was not aborted after ExtCancel")
	}
}

func TestCompanionPhotoshopPermissionsAndProtocol(t *testing.T) {
	lib := loadTestLib(t)
	psFake := &fakePsBridge{
		fullState: map[string]any{
			"activeDocumentId": 7,
			"documents": []any{
				map[string]any{
					"id":             7,
					"title":          "Hero.psd",
					"width":          800,
					"height":         600,
					"activeLayerIds": []any{12},
					"layers": []any{
						map[string]any{
							"id":      10,
							"name":    "Group A",
							"kind":    "group",
							"visible": true,
							"bounds":  map[string]any{"left": 0, "top": 0, "right": 800, "bottom": 600, "width": 800, "height": 600},
							"layers": []any{
								map[string]any{
									"id":         12,
									"name":       "Child 1",
									"kind":       "pixel",
									"visible":    true,
									"locked":     true,
									"clipped":    true,
									"hasMask":    true,
									"hasEffects": true,
									"isEmpty":    true,
									"bounds":     map[string]any{"left": 0, "top": 0, "right": 0, "bottom": 0, "width": 0, "height": 0},
								},
							},
						},
						map[string]any{
							"id":                1,
							"name":              "Background",
							"kind":              "pixel",
							"visible":           true,
							"isBackgroundLayer": true,
							"bounds":            map[string]any{"left": 0, "top": 0, "right": 800, "bottom": 600, "width": 800, "height": 600},
						},
					},
				},
			},
		},
		exportResp: &psbridge.ExportDataURLResult{
			DataURL: makeSampleJPEGDataURL(t),
			Width:   2,
			Height:  2,
		},
	}
	psHost := NewCompanionPhotoshopHost(psFake)

	// 1. Extension WITHOUT photoshop permission has no ctx.ps.
	noPermHost, err := NewHost(HostOptions{
		ExtID:     "no-ps",
		Enabled:   true,
		Photoshop: psHost,
	})
	if err != nil {
		t.Fatal(err)
	}
	noPermInst, err := extruntime.New(context.Background(), extruntime.Options{
		ID:       "no-ps",
		Manifest: json.RawMessage(`{"id":"no-ps","name":"No PS","version":"1.0.0"}`),
		Code:     `export function check(ctx) { return { hasPs: Boolean(ctx.ps) }; }`,
		Host:     noPermHost,
		Lib:      lib,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer noPermInst.Close()
	out, err := noPermInst.Invoke(context.Background(), "check", nil)
	if err != nil || !strings.Contains(string(out), `"hasPs":false`) {
		t.Fatalf("expected no ctx.ps without permission, got %s err=%v", string(out), err)
	}

	// 2. Extension with ONLY "read" permission can read/export, but batchPlay & placeImage are denied.
	readManifest := json.RawMessage(`{"id":"read-ps","name":"Read PS","version":"1.0.0","permissions":{"photoshop":["read"]}}`)
	readPolicy, _ := companion.ParseExtManifestPolicy(readManifest)
	readHost, err := NewHost(HostOptions{
		ExtID:     "read-ps",
		Enabled:   true,
		Manifest:  readPolicy,
		Photoshop: psHost,
	})
	if err != nil {
		t.Fatal(err)
	}
	readInst, err := extruntime.New(context.Background(), extruntime.Options{
		ID:       "read-ps",
		Manifest: readManifest,
		Code: `
export async function inspect(ctx) {
  const doc = ctx.ps.getActiveDocument();
  const layers = await ctx.ps.getLayers();
  const exported = await ctx.ps.exportLayer(12);
  return {
    doc,
    layers,
    exportedIsPng: typeof exported === "string" && exported.startsWith("data:image/png;base64,"),
    hasBatchPlay: typeof ctx.ps.batchPlay === "function",
    hasPlaceImage: typeof ctx.ps.placeImage === "function",
  };
}
`,
		Host: readHost,
		Lib:  lib,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer readInst.Close()
	readOut, err := readInst.Invoke(context.Background(), "inspect", nil)
	if err != nil {
		t.Fatalf("read-ps inspect failed: %v", err)
	}
	var readRes struct {
		Doc struct {
			ID               int   `json:"id"`
			SelectedLayerIDs []int `json:"selectedLayerIds"`
		} `json:"doc"`
		Layers []struct {
			ID           int  `json:"id"`
			ParentID     *int `json:"parentId"`
			Depth        int  `json:"depth"`
			Selected     bool `json:"selected"`
			IsBackground bool `json:"isBackground"`
			Locked       bool `json:"locked"`
			Clipped      bool `json:"clipped"`
			HasMask      bool `json:"hasMask"`
			HasEffects   bool `json:"hasEffects"`
			IsEmpty      bool `json:"isEmpty"`
		} `json:"layers"`
		ExportedIsPng bool `json:"exportedIsPng"`
		HasBatchPlay  bool `json:"hasBatchPlay"`
		HasPlaceImage bool `json:"hasPlaceImage"`
	}
	if err := json.Unmarshal(readOut, &readRes); err != nil {
		t.Fatalf("unmarshal readOut: %v", err)
	}
	if readRes.Doc.ID != 7 || len(readRes.Doc.SelectedLayerIDs) != 1 || readRes.Doc.SelectedLayerIDs[0] != 12 {
		t.Fatalf("unexpected doc summary: %+v", readRes.Doc)
	}
	if psFake.getLayersCalls != 1 {
		t.Fatalf("expected getLayers to call PsGetLayers once, got %d", psFake.getLayersCalls)
	}
	if len(readRes.Layers) != 3 || readRes.Layers[1].ParentID == nil || *readRes.Layers[1].ParentID != 10 ||
		readRes.Layers[1].Depth != 1 || !readRes.Layers[1].Selected ||
		!readRes.Layers[1].Locked || !readRes.Layers[1].Clipped || !readRes.Layers[1].HasMask ||
		!readRes.Layers[1].HasEffects || !readRes.Layers[1].IsEmpty ||
		!readRes.Layers[2].IsBackground || !readRes.Layers[2].Locked {
		t.Fatalf("unexpected flattened layers: %+v", readRes.Layers)
	}
	if !readRes.ExportedIsPng {
		t.Fatal("expected exportLayer to return PNG data URL")
	}
	if readRes.HasBatchPlay || readRes.HasPlaceImage {
		t.Fatalf("read-only extension must not get batchPlay or placeImage: %+v", readRes)
	}

	// 3. Extension with ["read", "write"] can run batchPlay and placeImage.
	rwManifest := json.RawMessage(`{"id":"rw-ps","name":"RW PS","version":"1.0.0","permissions":{"photoshop":["read","write"]}}`)
	rwPolicy, _ := companion.ParseExtManifestPolicy(rwManifest)
	rwHost, err := NewHost(HostOptions{
		ExtID:     "rw-ps",
		Enabled:   true,
		Manifest:  rwPolicy,
		Photoshop: psHost,
	})
	if err != nil {
		t.Fatal(err)
	}
	sampleDataURL := makeSampleJPEGDataURL(t)
	rwInst, err := extruntime.New(context.Background(), extruntime.Options{
		ID:       "rw-ps",
		Manifest: rwManifest,
		Code: `
export async function mutate(ctx, dataUrl) {
  const bpNoHist = await ctx.ps.batchPlay([{ _obj: "get", _target: [{ _ref: "layer", _id: 12 }] }]);
  const bp = await ctx.ps.batchPlay([{ _obj: "hide" }], { historyName: "Batch Hide" });
  const placed = await ctx.ps.placeImage(dataUrl, { name: "Ext Layer" });
  return { bpNoHist, bp, placed };
}
`,
		Host: rwHost,
		Lib:  lib,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer rwInst.Close()
	argJSON, _ := json.Marshal([]any{sampleDataURL})
	rwOut, err := rwInst.Invoke(context.Background(), "mutate", argJSON)
	if err != nil {
		t.Fatalf("rw-ps mutate failed: %v", err)
	}
	if !strings.Contains(string(rwOut), `"layerId":42`) || strings.Contains(string(rwOut), "shouldBeStripped") {
		t.Fatalf("unexpected mutate output: %s", string(rwOut))
	}
	if len(psFake.batchPlayHistory) != 2 || psFake.batchPlayHistory[0] != "" || psFake.batchPlayHistory[1] != "Batch Hide" {
		t.Fatalf("unexpected batchPlay historyNames: %+v", psFake.batchPlayHistory)
	}
	if len(psFake.placedReqs) != 1 || psFake.placedReqs[0].LayerName != "Ext Layer" || psFake.placedReqs[0].DocumentID != 7 {
		t.Fatalf("unexpected placedReqs: %+v", psFake.placedReqs)
	}
}

func TestDynamicModelsBackgroundRefreshLoginAndNoRetryOnFailure(t *testing.T) {
	lib := loadTestLib(t)
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	extDir := filepath.Join(tmp, "extensions")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}

	var listCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := listCalls.Add(1)
		if r.URL.Query().Get("fail") == "1" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode([]map[string]any{
			{"id": "dyn-1", "name": "Dynamic One", "kind": "image"},
			{"id": "static-1", "name": "Overridden Static", "kind": "upscale"},
		})
		_ = n
	}))
	defer srv.Close()

	manifestJSON := `{"schemaVersion":1,"id":"dyn-ext","name":"Dyn Ext","version":"2.0.0","entry":"connector.js","auth":{"type":"webLogin"},"permissions":{"network":["localhost"]},"contributes":{"provider":{"id":"dyn-ext","name":"Dyn Ext","dynamicModels":true},"models":[{"id":"static-1","name":"Static One","kind":"image"}]}}`
	code := `
export async function listModels(ctx) {
  return await ctx.http.fetchJson(ctx.config.url);
}
`
	installFakeExt(t, extDir, "dyn-ext", manifestJSON, code)
	writeRegistry(t, extDir, []map[string]any{
		{"manifest": json.RawMessage(manifestJSON), "enabled": true},
	})

	// Seed a stale version 1.0.0 cache so old cached models are immediately usable before refresh.
	if err := WriteModelCache(extDir, "dyn-ext", ModelCache{
		ExtVersion: "1.0.0",
		FetchedAt:  "2026-01-01T00:00:00Z",
		Models:     []ModelContrib{{ID: "old-cached", Name: "Old Cached", Kind: "image"}},
	}); err != nil {
		t.Fatal(err)
	}

	writePrefs := func(endpoint string) {
		b, _ := json.Marshal(map[string]string{
			"ext_cfg_dyn-ext": `{"url":"` + endpoint + `"}`,
		})
		if err := os.WriteFile(filepath.Join(cfgDir, "prefs.json"), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writePrefs(srv.URL + "/models?fail=1")

	memSec := &testMemSecrets{data: map[string][]byte{}}
	svc, err := companion.NewHostService(companion.Options{
		ConfigDir: cfgDir,
		DataDir:   filepath.Join(tmp, "data"),
		TempDir:   filepath.Join(tmp, "tmp"),
		HomeDir:   tmp,
		Secrets:   memSec,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Cleanup()

	mgr := NewManager(ManagerOptions{
		ExtDir: extDir,
		Lib:    lib,
		GetSecret: func(_ context.Context, extID, key string) (string, error) {
			return svc.GetExtensionSecretRaw(extID, key)
		},
		SetSecret: func(_ context.Context, extID, key, value string) error {
			return svc.SetExtensionSecretRaw(extID, key, value)
		},
	})
	defer mgr.Close()
	svc.SetExtensionRunner(NewCompanionRunner(mgr, extDir))

	// 1. Not logged in: must still return merged stale cache + static, and MUST NOT refresh.
	loaded, err := svc.ExtListLoaded()
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Extensions) != 1 || len(loaded.Extensions[0].Models) != 2 {
		t.Fatalf("expected static + stale cached models, got %+v", loaded.Extensions)
	}
	time.Sleep(150 * time.Millisecond)
	if listCalls.Load() != 0 {
		t.Fatalf("expected no refresh while logged out, got %d calls", listCalls.Load())
	}

	// 2. Log in with failing endpoint: refreshes ONCE and does NOT retry repeatedly on subsequent ExtListLoaded calls.
	if err := svc.SetExtensionSecretRaw("dyn-ext", "web_cookies", "sid=1"); err != nil {
		t.Fatal(err)
	}
	_, _ = svc.ExtListLoaded()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && listCalls.Load() == 0 {
		time.Sleep(20 * time.Millisecond)
	}
	if listCalls.Load() != 1 {
		t.Fatalf("expected 1 failed refresh attempt, got %d", listCalls.Load())
	}
	// Wait briefly for goroutine cleanup then call ExtListLoaded again: must NOT retry.
	time.Sleep(100 * time.Millisecond)
	_, _ = svc.ExtListLoaded()
	time.Sleep(150 * time.Millisecond)
	if listCalls.Load() != 1 {
		t.Fatalf("failed refresh must not retry repeatedly, got %d calls", listCalls.Load())
	}

	// 3. Re-login (new auth state) with working endpoint: refreshes once and updates cache.
	writePrefs(srv.URL + "/models")
	_ = os.Chtimes(filepath.Join(cfgDir, "prefs.json"), time.Now().Add(2*time.Second), time.Now().Add(2*time.Second))
	if err := svc.SetExtensionSecretRaw("dyn-ext", "web_cookies", "sid=2"); err != nil {
		t.Fatal(err)
	}
	_, _ = svc.ExtListLoaded()
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		c, _ := ReadModelCache(extDir, "dyn-ext")
		if c != nil && c.ExtVersion == "2.0.0" {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	loaded2, err := svc.ExtListLoaded()
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded2.Extensions[0].Models) != 2 || loaded2.Extensions[0].Models[0].Name != "Overridden Static" {
		t.Fatalf("expected refreshed dynamic models merged with precedence, got %+v", loaded2.Extensions[0].Models)
	}
}
