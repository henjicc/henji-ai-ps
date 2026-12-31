//go:build windows || darwin

package exthost

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
)

func loadTestLib(t *testing.T) *jsruntime.NativeLib {
	t.Helper()
	libName := "henji_qjs.dll"
	if runtime.GOOS == "darwin" {
		libName = "libhenji_qjs.dylib"
	}
	dllPath, err := filepath.Abs(filepath.Join("..", "..", "build", "qjs", libName))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dllPath); err != nil {
		t.Skipf("%s not found (%s); run pnpm qjs:build", libName, dllPath)
	}
	lib, err := jsruntime.LoadNativeLib(dllPath, nil, t.TempDir())
	if err != nil {
		t.Fatalf("LoadNativeLib: %v", err)
	}
	return lib
}

func TestHostStorageAtomicAndDelete(t *testing.T) {
	lib := loadTestLib(t)
	extDir := t.TempDir()

	// Reject path traversal IDs.
	if _, err := DataFilePath(extDir, "../escape"); err == nil {
		t.Fatal("expected path traversal extID to fail")
	}
	if _, err := ModelCachePath(extDir, "a/b"); err == nil {
		t.Fatal("expected slash extID to fail")
	}

	var toastMsg string
	mgr := NewManager(ManagerOptions{
		ExtDir: extDir,
		Lib:    lib,
		Toast: func(extID, msg, kind string) {
			toastMsg = extID + ":" + kind + ":" + msg
		},
	})
	defer mgr.Close()

	spec := ExtensionSpec{
		ID:       "demo.store",
		Version:  "1.0.0",
		Enabled:  true,
		Manifest: json.RawMessage(`{"id":"demo.store","name":"Demo","version":"1.0.0"}`),
		Code: `
export function useStorage(ctx) {
  ctx.storage.set("alpha", "one");
  ctx.storage.set("beta", "two");
  ctx.storage.remove("beta");
  ctx.toast("saved", "success");
  return { alpha: ctx.storage.get("alpha"), beta: ctx.storage.get("beta") };
}
`,
	}
	out, err := mgr.Invoke(context.Background(), spec, "useStorage", nil)
	if err != nil {
		t.Fatalf("Invoke useStorage: %v", err)
	}
	var res map[string]any
	if err := json.Unmarshal(out, &res); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if res["alpha"] != "one" || res["beta"] != nil {
		t.Fatalf("unexpected storage result: %+v", res)
	}
	if toastMsg != "demo.store:success:saved" {
		t.Fatalf("unexpected toast: %q", toastMsg)
	}

	// Verify file location follows <extDir>/data/<extId>.json.
	dataPath := filepath.Join(extDir, "data", "demo.store.json")
	if _, err := os.Stat(dataPath); err != nil {
		t.Fatalf("expected private storage file at %s: %v", dataPath, err)
	}

	// Concurrent atomic writes and reads must never observe half-written JSON.
	var wg sync.WaitGroup
	var parseErr atomic.Pointer[error]
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 20; i++ {
				if err := SetDataKey(extDir, "demo.store", fmt.Sprintf("k%d", id), strings.Repeat("x", 200+i)); err != nil {
					e := err
					parseErr.CompareAndSwap(nil, &e)
					return
				}
			}
		}(w)
	}
	for r := 0; r < 2; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				if _, err := ReadData(extDir, "demo.store"); err != nil {
					e := err
					parseErr.CompareAndSwap(nil, &e)
					return
				}
			}
		}()
	}
	wg.Wait()
	if ep := parseErr.Load(); ep != nil {
		t.Fatalf("concurrent atomic storage failed: %v", *ep)
	}

	// DeleteExtensionFiles removes both data and model-cache.
	if err := WriteModelCache(extDir, "demo.store", ModelCache{
		ExtVersion: "1.0.0",
		FetchedAt:  time.Now().UTC().Format(time.RFC3339),
		Models:     []ModelContrib{{ID: "m1", Name: "M1", Kind: ModelKindImage}},
	}); err != nil {
		t.Fatalf("WriteModelCache: %v", err)
	}
	if err := DeleteExtensionFiles(extDir, "demo.store"); err != nil {
		t.Fatalf("DeleteExtensionFiles: %v", err)
	}
	if _, err := os.Stat(dataPath); !os.IsNotExist(err) {
		t.Fatalf("expected data file removed, err=%v", err)
	}
	cachePath := filepath.Join(extDir, "model-cache", "demo.store.json")
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("expected model-cache file removed, err=%v", err)
	}
}

func TestRefreshModelsSanitizeAndPreserveCacheOnFailure(t *testing.T) {
	lib := loadTestLib(t)
	extDir := t.TempDir()

	mgr := NewManager(ManagerOptions{
		ExtDir: extDir,
		Lib:    lib,
	})
	defer mgr.Close()

	manifest := json.RawMessage(`{"id":"demo.models","name":"Models","version":"1.2.0"}`)
	code := `
export async function listModels(ctx) {
  const mode = ctx.config.mode || "mixed";
  if (mode === "empty") return [];
  if (mode === "only-invalid") return [{ id: "bad", name: "Bad", kind: "video" }, { id: "", name: "NoID" }];
  if (mode === "throw") throw new Error("upstream 503");
  if (mode === "overflow") {
    const out = [];
    for (let i = 0; i < 260; i++) {
      out.push({ id: "m-" + i, name: "Model " + i });
    }
    return out;
  }
  return [
    { id: "org/flux:dev", name: "Flux Dev", supportedRatios: ["1:1", "16:9", "1:1"] },
    { id: "org/flux:dev", name: "Duplicate Should Be Dropped", kind: "upscale" },
    { id: "up-4x", name: "Upscale 4x", kind: "UPSCALE" },
    { id: "out-1", name: "Outpaint", kind: "outpaint" },
    { id: "er-1", name: "Erase", kind: "erase" },
    { id: "bad-kind", name: "Video Model", kind: "video" },
    { id: "", name: "Missing ID" },
    { id: "no-name", name: "   " },
    { id: "x".repeat(200), name: "Too Long ID" },
    { id: "long-name", name: "N".repeat(200) },
  ];
}
`
	spec := ExtensionSpec{
		ID:       "demo.models",
		Manifest: manifest,
		Code:     code,
		Config:   map[string]string{"mode": "mixed"},
		Enabled:  true,
	}

	cache, err := mgr.RefreshModels(context.Background(), spec)
	if err != nil {
		t.Fatalf("RefreshModels(mixed): %v", err)
	}
	if cache.ExtVersion != "1.2.0" || cache.FetchedAt == "" {
		t.Fatalf("unexpected cache metadata: %+v", cache)
	}
	if len(cache.Models) != 5 {
		t.Fatalf("expected 5 sanitized models, got %d: %+v", len(cache.Models), cache.Models)
	}
	// Verify default kind, slash/colon ID preservation, deduplication, and long name truncation.
	if cache.Models[0].ID != "org/flux:dev" || cache.Models[0].Name != "Flux Dev" || cache.Models[0].Kind != ModelKindImage {
		t.Fatalf("unexpected first model: %+v", cache.Models[0])
	}
	if len(cache.Models[0].SupportedRatios) != 2 {
		t.Fatalf("expected deduped ratios, got %+v", cache.Models[0].SupportedRatios)
	}
	if cache.Models[1].Kind != ModelKindUpscale || cache.Models[2].Kind != ModelKindOutpaint || cache.Models[3].Kind != ModelKindErase {
		t.Fatalf("unexpected kinds: %+v", cache.Models[1:4])
	}
	if cache.Models[4].ID != "long-name" || len([]rune(cache.Models[4].Name)) != MaxModelNameRunes {
		t.Fatalf("expected truncated name length %d, got %d", MaxModelNameRunes, len([]rune(cache.Models[4].Name)))
	}
	if cache.IsStale("1.2.0") || !cache.IsStale("1.3.0") {
		t.Fatalf("IsStale check failed for version %q", cache.ExtVersion)
	}

	// MergeModels: dynamic overrides static on same id.
	merged := MergeModels(
		[]ModelContrib{
			{ID: "org/flux:dev", Name: "Static Old"},
			{ID: "static-only", Name: "Static Only"},
		},
		cache.Models,
	)
	if len(merged) != 6 || merged[0].Name != "Flux Dev" || merged[1].ID != "static-only" {
		t.Fatalf("MergeModels unexpected: %+v", merged)
	}

	// Empty / all-invalid / error responses must fail AND preserve existing disk cache.
	for _, failMode := range []string{"empty", "only-invalid", "throw"} {
		badSpec := spec
		badSpec.Config = map[string]string{"mode": failMode}
		if _, err := mgr.RefreshModels(context.Background(), badSpec); err == nil {
			t.Fatalf("expected RefreshModels(%s) to fail", failMode)
		}
		diskCache, err := ReadModelCache(extDir, "demo.models")
		if err != nil || diskCache == nil || len(diskCache.Models) != 5 || diskCache.Models[0].ID != "org/flux:dev" {
			t.Fatalf("old cache was not preserved after %s failure: cache=%+v err=%v", failMode, diskCache, err)
		}
	}

	// Overflow list is capped at MaxModelsPerExtension.
	overSpec := spec
	overSpec.Config = map[string]string{"mode": "overflow"}
	overCache, err := mgr.RefreshModels(context.Background(), overSpec)
	if err != nil {
		t.Fatalf("RefreshModels(overflow): %v", err)
	}
	if len(overCache.Models) != MaxModelsPerExtension {
		t.Fatalf("expected %d capped models, got %d", MaxModelsPerExtension, len(overCache.Models))
	}

	// DeleteModelCache clears cache (logout flow).
	if err := DeleteModelCache(extDir, "demo.models"); err != nil {
		t.Fatalf("DeleteModelCache: %v", err)
	}
	afterDel, err := ReadModelCache(extDir, "demo.models")
	if err != nil || afterDel != nil {
		t.Fatalf("expected nil cache after delete, got cache=%+v err=%v", afterDel, err)
	}
}

func TestManagerConfigChangeDoesNotKillInFlightCall(t *testing.T) {
	lib := loadTestLib(t)
	extDir := t.TempDir()

	reqArrived := make(chan struct{}, 1)
	releaseSlow := make(chan struct{})
	var reqAborted atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case reqArrived <- struct{}{}:
		default:
		}
		select {
		case <-releaseSlow:
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"finished"}`))
		case <-r.Context().Done():
			reqAborted.Store(true)
		}
	}))
	defer srv.Close()

	mgr := NewManager(ManagerOptions{
		ExtDir: extDir,
		Lib:    lib,
	})
	defer mgr.Close()

	manifest := json.RawMessage(`{
		"id": "demo.gen",
		"name": "Gen",
		"version": "1.0.0",
		"permissions": { "network": ["*"] }
	}`)
	code := `
let counter = 0;
export function state(ctx) {
  counter += 1;
  return { tag: ctx.config.tag, counter };
}
export async function slowGen(ctx, url) {
  const res = await ctx.http.fetchJson(url);
  return { tag: ctx.config.tag, status: res.status };
}
`
	specV1 := ExtensionSpec{
		ID:       "demo.gen",
		Version:  "1.0.0",
		Manifest: manifest,
		Code:     code,
		Config:   map[string]string{"tag": "v1"},
		Enabled:  true,
	}

	// Same spec reuses the same instance (counter increments 1 -> 2).
	for want := 1; want <= 2; want++ {
		raw, err := mgr.Invoke(context.Background(), specV1, "state", nil)
		if err != nil {
			t.Fatalf("state #%d: %v", want, err)
		}
		var st struct {
			Tag     string `json:"tag"`
			Counter int    `json:"counter"`
		}
		_ = json.Unmarshal(raw, &st)
		if st.Tag != "v1" || st.Counter != want {
			t.Fatalf("state #%d = %+v, want tag=v1 counter=%d", want, st, want)
		}
	}

	// Capture pointer to v1 managedInstance so we can assert it closes only after in-flight finishes.
	mgr.mu.Lock()
	oldEntry := mgr.entries["demo.gen"]
	mgr.mu.Unlock()
	if oldEntry == nil {
		t.Fatal("expected cached v1 instance")
	}

	// Start an in-flight slow call on v1.
	type slowResult struct {
		raw json.RawMessage
		err error
	}
	slowCh := make(chan slowResult, 1)
	go func() {
		args, _ := json.Marshal([]string{srv.URL + "/gen"})
		raw, err := mgr.Invoke(context.Background(), specV1, "slowGen", args)
		slowCh <- slowResult{raw: raw, err: err}
	}()

	select {
	case <-reqArrived:
	case <-time.After(3 * time.Second):
		t.Fatal("slowGen did not reach server")
	}

	// Change config -> triggers rebuild to v2 while v1 call is still running.
	specV2 := specV1
	specV2.Config = map[string]string{"tag": "v2"}
	v2Raw, err := mgr.Invoke(context.Background(), specV2, "state", nil)
	if err != nil {
		t.Fatalf("Invoke v2 state: %v", err)
	}
	var v2State struct {
		Tag     string `json:"tag"`
		Counter int    `json:"counter"`
	}
	_ = json.Unmarshal(v2Raw, &v2State)
	if v2State.Tag != "v2" || v2State.Counter != 1 {
		t.Fatalf("expected fresh v2 instance with counter=1, got %+v", v2State)
	}

	// Verify old instance is NOT closed yet and its HTTP request was NOT aborted.
	select {
	case <-oldEntry.doneCh:
		t.Fatal("old instance closed prematurely while slowGen was still running")
	case <-time.After(50 * time.Millisecond):
	}
	if reqAborted.Load() {
		t.Fatal("in-flight HTTP request on old instance was aborted by config change")
	}

	// Release slow call; it must succeed with v1 config and then close oldEntry.
	close(releaseSlow)
	select {
	case res := <-slowCh:
		if res.err != nil {
			t.Fatalf("in-flight slowGen failed after config change: %v", res.err)
		}
		var out struct {
			Tag    string `json:"tag"`
			Status string `json:"status"`
		}
		_ = json.Unmarshal(res.raw, &out)
		if out.Tag != "v1" || out.Status != "finished" {
			t.Fatalf("unexpected slowGen output: %+v", out)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("slowGen did not finish")
	}

	select {
	case <-oldEntry.doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("old instance was not closed after its last in-flight call finished")
	}
}

func TestEvictStopsCancelCleanupImmediately(t *testing.T) {
	lib := loadTestLib(t)
	extDir := t.TempDir()

	inFlightStarted := make(chan struct{}, 1)
	cleanupStarted := make(chan struct{}, 1)
	cleanupAborted := make(chan struct{}, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/gen":
			select {
			case inFlightStarted <- struct{}{}:
			default:
			}
			<-r.Context().Done()
		case "/cancel":
			select {
			case cleanupStarted <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				select {
				case cleanupAborted <- struct{}{}:
				default:
				}
			case <-time.After(10 * time.Second):
				w.WriteHeader(200)
			}
		}
	}))
	defer srv.Close()

	mgr := NewManager(ManagerOptions{
		ExtDir: extDir,
		Lib:    lib,
	})
	defer mgr.Close()

	spec := ExtensionSpec{
		ID:       "demo.evict",
		Version:  "1.0.0",
		Enabled:  true,
		Manifest: json.RawMessage(`{"id":"demo.evict","name":"Evict","version":"1.0.0","permissions":{"network":["127.0.0.1"]}}`),
		Code: `
export async function run(ctx, req) {
  try {
    await ctx.http.fetch(req.genUrl);
  } catch (e) {
    if (req.isCancelled()) {
      await ctx.http.fetch(req.cancelUrl);
    }
  }
}
`,
	}

	callCtx, cancel := context.WithCancel(context.Background())
	args, _ := json.Marshal([]any{map[string]string{
		"genUrl":    srv.URL + "/gen",
		"cancelUrl": srv.URL + "/cancel",
	}})
	doneCh := make(chan error, 1)
	go func() {
		_, err := mgr.Invoke(callCtx, spec, "run", args)
		doneCh <- err
	}()

	select {
	case <-inFlightStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("in-flight request did not start")
	}
	cancel()
	<-doneCh

	select {
	case <-cleanupStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("cleanup request did not start")
	}

	// Disabling / uninstalling calls Evict, which must immediately abort the background cleanup task.
	t0 := time.Now()
	mgr.Evict("demo.evict")
	if elapsed := time.Since(t0); elapsed > 2*time.Second {
		t.Fatalf("Evict took too long to terminate cleanup: %v", elapsed)
	}
	select {
	case <-cleanupAborted:
	case <-time.After(2 * time.Second):
		t.Fatal("cleanup request was not aborted when extension was evicted")
	}
}

func TestOAuthRefreshCancelReturnsImmediatelyAndCloseSavesInBackground(t *testing.T) {
	lib := loadTestLib(t)
	extDir := t.TempDir()

	var refreshCount atomic.Int32
	var tokenSeq atomic.Int32
	var activeRefresh atomic.Value
	var expectedAccess atomic.Value
	activeRefresh.Store("rt-1")
	expectedAccess.Store("at-1")

	refreshStarted := make(chan struct{}, 4)
	var gateMu sync.Mutex
	refreshGate := make(chan struct{})
	resetGate := func() {
		gateMu.Lock()
		refreshGate = make(chan struct{})
		gateMu.Unlock()
	}
	openGate := func() {
		gateMu.Lock()
		ch := refreshGate
		gateMu.Unlock()
		close(ch)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			_ = r.ParseForm()
			gotRT := r.FormValue("refresh_token")
			wantRT := activeRefresh.Load().(string)
			select {
			case refreshStarted <- struct{}{}:
			default:
			}
			gateMu.Lock()
			ch := refreshGate
			gateMu.Unlock()
			select {
			case <-ch:
			case <-r.Context().Done():
				return
			}
			if gotRT != wantRT {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
				return
			}
			refreshCount.Add(1)
			seq := tokenSeq.Add(1)
			nextAT := fmt.Sprintf("at-new-%d", seq)
			nextRT := fmt.Sprintf("rt-new-%d", seq)
			activeRefresh.Store(nextRT)
			expectedAccess.Store(nextAT)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  nextAT,
				"refresh_token": nextRT,
				"expires_in":    3600,
			})
		case "/api":
			if r.Header.Get("Authorization") != "Bearer "+expectedAccess.Load().(string) {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{
				"auth": r.Header.Get("Authorization"),
			})
		}
	}))
	defer srv.Close()

	var secMu sync.Mutex
	secrets := map[string]string{}
	savedCh := make(chan string, 4)
	setExpired := func(at, rt string) {
		b, _ := json.Marshal(map[string]any{
			"accessToken":   at,
			"refreshToken":  rt,
			"expiresAt":     time.Now().Unix() - 10,
			"clientId":      "cid-1",
			"tokenEndpoint": srv.URL + "/token",
		})
		secMu.Lock()
		secrets["oauth_token"] = string(b)
		secMu.Unlock()
	}
	setExpired("at-expired-1", "rt-1")

	mgr := NewManager(ManagerOptions{
		ExtDir: extDir,
		Lib:    lib,
		GetSecret: func(ctx context.Context, _, key string) (string, error) {
			if err := ctx.Err(); err != nil {
				return "", err
			}
			secMu.Lock()
			defer secMu.Unlock()
			return secrets[key], nil
		},
		SetSecret: func(ctx context.Context, _, key, value string) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			secMu.Lock()
			secrets[key] = value
			secMu.Unlock()
			if key == "oauth_token" {
				select {
				case savedCh <- value:
				default:
				}
			}
			return nil
		},
	})
	defer mgr.Close()

	manifest, _ := json.Marshal(map[string]any{
		"id":      "oauth.e2e",
		"name":    "OAuth E2E",
		"version": "1.0.0",
		"auth": map[string]any{
			"type":     "oauth",
			"loginUrl": srv.URL + "/login",
		},
		"permissions": map[string]any{
			"network": []string{"127.0.0.1"},
		},
	})
	spec := ExtensionSpec{
		ID:       "oauth.e2e",
		Version:  "1.0.0",
		Enabled:  true,
		Manifest: manifest,
		Code: `
export async function callApi(ctx, req) {
  const res = await ctx.http.fetch(req.apiUrl, { useOAuthToken: true });
  return { status: res.status, body: res.text };
}
`,
	}
	args, _ := json.Marshal([]any{map[string]string{"apiUrl": srv.URL + "/api"}})

	// 1. Cancel Invoke mid-refresh: Invoke must return immediately while refresh finishes and persists.
	ctx1, cancel1 := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		_, err := mgr.Invoke(ctx1, spec, "callApi", args)
		errCh <- err
	}()

	select {
	case <-refreshStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("first OAuth refresh did not start")
	}

	cancelAt := time.Now()
	cancel1()
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if elapsed := time.Since(cancelAt); elapsed > 200*time.Millisecond {
			t.Fatalf("Invoke did not return immediately on cancel: %v", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Invoke blocked on in-flight OAuth refresh after cancel")
	}

	openGate()
	select {
	case raw := <-savedCh:
		if !strings.Contains(raw, `"accessToken":"at-new-1"`) || !strings.Contains(raw, `"refreshToken":"rt-new-1"`) {
			t.Fatalf("unexpected saved token after cancel: %s", raw)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("refreshed token was not saved after Invoke cancel")
	}

	// Subsequent call directly uses saved token; server only refreshed once.
	out, err := mgr.Invoke(context.Background(), spec, "callApi", args)
	if err != nil {
		t.Fatalf("subsequent Invoke failed: %v", err)
	}
	if !strings.Contains(string(out), "Bearer at-new-1") {
		t.Fatalf("expected subsequent Invoke to use at-new-1, got %s", string(out))
	}
	if got := refreshCount.Load(); got != 1 {
		t.Fatalf("expected exactly 1 server refresh, got %d", got)
	}

	// 2. Close instance mid-refresh: Close must not wait for refresh, yet background refresh finishes and saves safely.
	resetGate()
	setExpired("at-expired-2", "rt-new-1")

	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()
	go func() {
		_, _ = mgr.Invoke(ctx2, spec, "callApi", args)
	}()

	select {
	case <-refreshStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("second OAuth refresh did not start")
	}

	closeAt := time.Now()
	if err := mgr.Close(); err != nil {
		t.Fatalf("mgr.Close: %v", err)
	}
	if elapsed := time.Since(closeAt); elapsed > 500*time.Millisecond {
		t.Fatalf("mgr.Close waited for background OAuth refresh: %v", elapsed)
	}

	openGate()
	select {
	case raw := <-savedCh:
		if !strings.Contains(raw, `"accessToken":"at-new-2"`) || !strings.Contains(raw, `"refreshToken":"rt-new-2"`) {
			t.Fatalf("unexpected saved token after Close: %s", raw)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("in-flight OAuth refresh did not finish and save in background after Close")
	}
}

func TestModelContribDefaultHiddenSanitizeMergeAndCache(t *testing.T) {
	raw := []byte(`[
		{"id":"new-v2","name":"New V2","kind":"image","defaultHidden":false},
		{"id":"old-v1","name":"Old V1","kind":"image","defaultHidden":true},
		{"id":"old-up","name":"Old Upscale","kind":"upscale","defaultHidden":true},
		{"id":"bad-str","name":"Bad Str","defaultHidden":"true"},
		{"id":"bad-num","name":"Bad Num","defaultHidden":1},
		{"id":"bad-obj","name":"Bad Obj","defaultHidden":{}}
	]`)
	var parsed []ModelContrib
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("Unmarshal with non-bool defaultHidden must not fail: %v", err)
	}
	cleaned := SanitizeModels(parsed)
	if len(cleaned) != 6 {
		t.Fatalf("expected 6 sanitized models, got %d", len(cleaned))
	}
	if cleaned[0].DefaultHidden || !cleaned[1].DefaultHidden || !cleaned[2].DefaultHidden {
		t.Fatalf("unexpected defaultHidden flags: %+v", cleaned[:3])
	}
	if cleaned[3].DefaultHidden || cleaned[4].DefaultHidden || cleaned[5].DefaultHidden {
		t.Fatalf("non-bool defaultHidden must be ignored (false): %+v", cleaned[3:])
	}

	// Merge preserves dynamic defaultHidden precedence and static defaultHidden.
	merged := MergeModels(
		[]ModelContrib{
			{ID: "old-v1", Name: "Static V1", DefaultHidden: false},
			{ID: "static-old", Name: "Static Old", DefaultHidden: true},
		},
		cleaned,
	)
	byID := map[string]ModelContrib{}
	for _, m := range merged {
		byID[m.ID] = m
	}
	if !byID["old-v1"].DefaultHidden || !byID["static-old"].DefaultHidden || byID["new-v2"].DefaultHidden {
		t.Fatalf("unexpected merged defaultHidden flags: %+v", byID)
	}

	// Model cache roundtrip preserves defaultHidden.
	extDir := t.TempDir()
	if err := WriteModelCache(extDir, "demo.ext", ModelCache{
		ExtVersion: "2.1.0",
		FetchedAt:  "2026-01-01T00:00:00Z",
		Models:     merged,
	}); err != nil {
		t.Fatalf("WriteModelCache: %v", err)
	}
	diskCache, err := ReadModelCache(extDir, "demo.ext")
	if err != nil || diskCache == nil {
		t.Fatalf("ReadModelCache: cache=%+v err=%v", diskCache, err)
	}
	roundtrip := toExthostModelsFromCompanion(fromExthostModels(diskCache.Models))
	rtByID := map[string]ModelContrib{}
	for _, m := range roundtrip {
		rtByID[m.ID] = m
	}
	if !rtByID["old-v1"].DefaultHidden || !rtByID["old-up"].DefaultHidden || rtByID["new-v2"].DefaultHidden {
		t.Fatalf("roundtrip lost defaultHidden: %+v", rtByID)
	}
}

func TestDomainDeniedLogsWarnWithExtIDAndHostOnly(t *testing.T) {
	lib := loadTestLib(t)
	extDir := t.TempDir()

	type logEntry struct {
		extID string
		level string
		msg   string
	}
	var logMu sync.Mutex
	var logs []logEntry

	mgr := NewManager(ManagerOptions{
		ExtDir: extDir,
		Lib:    lib,
		LogFunc: func(extID, level, msg string) {
			logMu.Lock()
			logs = append(logs, logEntry{extID: extID, level: level, msg: msg})
			logMu.Unlock()
		},
	})
	defer mgr.Close()

	spec := ExtensionSpec{
		ID:       "demo.netlog",
		Version:  "1.0.0",
		Enabled:  true,
		Manifest: json.RawMessage(`{"id":"demo.netlog","name":"NetLog","version":"1.0.0","permissions":{"network":["allowed.example"]}}`),
		Code: `
export async function probe(ctx) {
  await ctx.http.fetch("https://blocked.example/upload/v1/secret-path?sig=topsecret123", {
    method: "POST",
    headers: { Authorization: "Bearer secret-header-val", "X-Custom": "hdr-leak" },
  });
}
`,
	}

	if _, err := mgr.Invoke(context.Background(), spec, "probe", nil); err == nil {
		t.Fatal("expected request to undeclared domain to fail")
	}

	logMu.Lock()
	got := append([]logEntry(nil), logs...)
	logMu.Unlock()

	if len(got) != 1 {
		t.Fatalf("expected 1 warn log entry, got %d: %+v", len(got), got)
	}
	entry := got[0]
	if entry.extID != "demo.netlog" || !strings.EqualFold(entry.level, "WARN") {
		t.Fatalf("unexpected log metadata: %+v", entry)
	}
	if !strings.Contains(entry.msg, "demo.netlog") || !strings.Contains(entry.msg, "blocked.example") {
		t.Fatalf("warn log must contain extID and host, got: %q", entry.msg)
	}
	for _, forbidden := range []string{"/upload/v1", "secret-path", "sig=", "topsecret123", "Authorization", "secret-header-val", "X-Custom", "hdr-leak"} {
		if strings.Contains(entry.msg, forbidden) {
			t.Fatalf("warn log leaked %q: %q", forbidden, entry.msg)
		}
	}
}

func TestModelContribControlsSanitizeMergeAndCache(t *testing.T) {
	longVal := strings.Repeat("v", 256)
	longLabel := strings.Repeat("L", 100)
	expectedDynControls := []map[string]any{
		{
			"id":      "__proto__",
			"type":    "textfield",
			"default": "kept-verbatim-for-ts",
			"extra":   map[string]any{"nested": true},
		},
		{
			"id":      "style",
			"label":   longLabel,
			"type":    "segments",
			"default": longVal,
			"options": []any{
				"photo",
				map[string]any{"value": longVal, "label": "动漫"},
			},
		},
		{
			"id":          "strength",
			"label":       "强度",
			"type":        "slider",
			"placement":   "advanced",
			"min":         float64(0),
			"max":         float64(10),
			"step":        0.5,
			"default":     7.5,
			"visibleWhen": map[string]any{"style": []any{longVal, "photo"}},
		},
	}

	rawControls := append([]any{"not-an-object", 123, nil}, expectedDynControls[0], expectedDynControls[1], expectedDynControls[2])
	raw, err := json.Marshal([]map[string]any{
		{
			"id":       "m-dyn",
			"name":     "Dynamic Model",
			"kind":     "image",
			"controls": rawControls,
		},
		{
			"id":       "m-bad-ctrl",
			"name":     "Bad Controls Field",
			"controls": "not-an-array",
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	var parsed []ModelContrib
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("Unmarshal with controls must not fail: %v", err)
	}
	cleaned := SanitizeModels(parsed)
	if len(cleaned) != 2 {
		t.Fatalf("expected 2 sanitized models, got %d", len(cleaned))
	}
	if !reflect.DeepEqual(cleaned[0].Controls, expectedDynControls) {
		t.Fatalf("Go altered controls instead of keeping verbatim:\ngot:  %#v\nwant: %#v", cleaned[0].Controls, expectedDynControls)
	}
	if len(cleaned[1].Controls) != 0 {
		t.Fatalf("expected malformed controls to be ignored, got %+v", cleaned[1].Controls)
	}

	staticControls := []map[string]any{
		{"id": "enhance", "type": "toggle", "default": true},
	}
	merged := MergeModels(
		[]ModelContrib{
			{
				ID:       "m-static",
				Name:     "Static Model",
				Controls: staticControls,
			},
			{
				ID:   "m-dyn",
				Name: "Static Shadowed",
				Controls: []map[string]any{
					{"id": "old", "type": "toggle", "default": false},
				},
			},
		},
		cleaned,
	)

	extDir := t.TempDir()
	if err := WriteModelCache(extDir, "demo.ctrl", ModelCache{
		ExtVersion: "1.0.0",
		FetchedAt:  "2026-01-01T00:00:00Z",
		Models:     merged,
	}); err != nil {
		t.Fatalf("WriteModelCache: %v", err)
	}
	diskCache, err := ReadModelCache(extDir, "demo.ctrl")
	if err != nil || diskCache == nil {
		t.Fatalf("ReadModelCache: cache=%+v err=%v", diskCache, err)
	}
	roundtrip := toExthostModelsFromCompanion(fromExthostModels(diskCache.Models))
	byID := map[string]ModelContrib{}
	for _, m := range roundtrip {
		byID[m.ID] = m
	}

	if !reflect.DeepEqual(byID["m-dyn"].Controls, expectedDynControls) {
		t.Fatalf("controls changed on cache/companion roundtrip:\ngot:  %#v\nwant: %#v", byID["m-dyn"].Controls, expectedDynControls)
	}
	if !reflect.DeepEqual(byID["m-static"].Controls, staticControls) {
		t.Fatalf("static controls changed on merge/cache roundtrip:\ngot:  %#v\nwant: %#v", byID["m-static"].Controls, staticControls)
	}

	// Exactly 24 valid objects + non-object entries keeps all 24 objects.
	exact24 := make([]any, 0, 26)
	exact24 = append(exact24, "skip-str", nil)
	for i := 0; i < 24; i++ {
		exact24 = append(exact24, map[string]any{"id": fmt.Sprintf("c%d", i), "type": "toggle"})
	}
	// 25 objects exceeds count limit -> entire controls dropped (not truncated to 24).
	overCount := make([]any, 0, 25)
	for i := 0; i < 25; i++ {
		overCount = append(overCount, map[string]any{"id": fmt.Sprintf("c%d", i), "type": "toggle"})
	}
	// Total size > 128 KiB -> entire controls dropped (even the first small item is not kept).
	overBytes := []any{
		map[string]any{"id": "first", "type": "toggle", "default": true},
		map[string]any{"id": "huge", "type": "textfield", "default": strings.Repeat("a", 129<<10)},
	}
	limitRaw, err := json.Marshal([]map[string]any{
		{"id": "exact24", "name": "Exact 24", "controls": exact24},
		{"id": "over-count", "name": "Over Count", "controls": overCount},
		{"id": "over-bytes", "name": "Over Bytes", "controls": overBytes},
	})
	if err != nil {
		t.Fatal(err)
	}
	var limitParsed []ModelContrib
	if err := json.Unmarshal(limitRaw, &limitParsed); err != nil {
		t.Fatalf("Unmarshal limit cases: %v", err)
	}
	limitCleaned := SanitizeModels(limitParsed)
	if len(limitCleaned) != 3 {
		t.Fatalf("expected 3 models, got %d", len(limitCleaned))
	}
	if len(limitCleaned[0].Controls) != 24 {
		t.Fatalf("expected 24 controls kept when non-objects are dropped, got %d", len(limitCleaned[0].Controls))
	}
	if limitCleaned[1].Controls != nil {
		t.Fatalf("expected over-count controls to be dropped entirely, got %d items", len(limitCleaned[1].Controls))
	}
	if limitCleaned[2].Controls != nil {
		t.Fatalf("expected over-size controls to be dropped entirely, got %d items", len(limitCleaned[2].Controls))
	}

	// Direct in-memory SanitizeModels also drops entire controls on count/size overflow.
	inMemOverBytes := []ModelContrib{
		{
			ID:   "mem-over-bytes",
			Name: "Mem Over Bytes",
			Controls: []map[string]any{
				{"id": "a", "type": "toggle"},
				{"id": "b", "type": "textfield", "default": strings.Repeat("b", 129<<10)},
			},
		},
	}
	inMemCleaned := SanitizeModels(inMemOverBytes)
	if len(inMemCleaned) != 1 || inMemCleaned[0].Controls != nil {
		t.Fatalf("expected in-memory over-size controls dropped entirely, got %+v", inMemCleaned)
	}
}
