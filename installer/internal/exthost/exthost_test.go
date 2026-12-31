//go:build windows || darwin

package exthost

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
