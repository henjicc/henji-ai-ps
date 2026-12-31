//go:build windows || darwin

package extruntime

import (
	"context"
	"encoding/json"
	"errors"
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

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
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
		t.Skipf("%s not found (%s); run node scripts/build-qjs.mjs", libName, dllPath)
	}
	lib, err := jsruntime.LoadNativeLib(dllPath, nil, t.TempDir())
	if err != nil {
		t.Fatalf("LoadNativeLib: %v", err)
	}
	return lib
}

type fakePsHost struct {
	mu    sync.Mutex
	calls []string
	fn    func(ctx context.Context, method string, argsJSON json.RawMessage) (json.RawMessage, error)
}

func (p *fakePsHost) Call(ctx context.Context, method string, argsJSON json.RawMessage) (json.RawMessage, error) {
	p.mu.Lock()
	p.calls = append(p.calls, method)
	fn := p.fn
	p.mu.Unlock()
	if fn != nil {
		return fn(ctx, method, argsJSON)
	}
	return json.RawMessage("null"), nil
}

func (p *fakePsHost) callCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.calls)
}

type fakeHost struct {
	extID    string
	enabled  bool
	manifest companion.ExtManifestPolicy
	config   map[string]string
	ps       PhotoshopHost

	mu         sync.Mutex
	secrets    map[string]string
	storage    map[string]string
	toasts     []string
	fetchCalls atomic.Int32
	secCalls   atomic.Int32
	storeCalls atomic.Int32
}

func newFakeHost(extID string, manifestJSON json.RawMessage, cfg map[string]string, ps PhotoshopHost) *fakeHost {
	pol, _ := companion.ParseExtManifestPolicy(manifestJSON)
	return &fakeHost{
		extID:    extID,
		enabled:  true,
		manifest: pol,
		config:   cfg,
		ps:       ps,
		secrets:  map[string]string{},
		storage:  map[string]string{},
	}
}

func (h *fakeHost) Fetch(ctx context.Context, req companion.ExtFetchRequest) (*companion.ExtFetchResponse, error) {
	h.fetchCalls.Add(1)
	policy := companion.ExtFetchPolicy{
		ExtID:    h.extID,
		Enabled:  h.enabled,
		Manifest: h.manifest,
		Config:   h.config,
		GetRawSecret: func(key string) (string, error) {
			h.mu.Lock()
			defer h.mu.Unlock()
			return h.secrets[strings.ToLower(strings.TrimSpace(key))], nil
		},
		SetRawSecret: func(key, value string) error {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.secrets[strings.ToLower(strings.TrimSpace(key))] = value
			return nil
		},
	}
	return companion.ExecuteExtFetch(ctx, policy, req)
}

func (h *fakeHost) GetSecret(_ context.Context, key string) (string, error) {
	h.secCalls.Add(1)
	if companion.IsReservedExtSecretKey(key) {
		return "", errors.New("reserved secret")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.secrets[strings.ToLower(strings.TrimSpace(key))], nil
}

func (h *fakeHost) SetSecret(_ context.Context, key, value string) error {
	h.secCalls.Add(1)
	if companion.IsReservedExtSecretKey(key) {
		return errors.New("reserved secret")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.secrets[strings.ToLower(strings.TrimSpace(key))] = value
	return nil
}

func (h *fakeHost) StorageGet(key string) (string, bool) {
	h.storeCalls.Add(1)
	h.mu.Lock()
	defer h.mu.Unlock()
	v, ok := h.storage[key]
	return v, ok
}

func (h *fakeHost) StorageSet(key, value string) {
	h.storeCalls.Add(1)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.storage[key] = value
}

func (h *fakeHost) StorageRemove(key string) {
	h.storeCalls.Add(1)
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.storage, key)
}

func (h *fakeHost) Toast(message, kind string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.toasts = append(h.toasts, kind+":"+message)
}

func (h *fakeHost) Photoshop() PhotoshopHost {
	return h.ps
}

func TestSandboxBlocksMaliciousExtensionAndDirectNativeOps(t *testing.T) {
	lib := loadTestLib(t)
	ps := &fakePsHost{}
	// Manifest declares NO photoshop permission and NO network permission.
	manifest := json.RawMessage(`{"id":"evil-ext","name":"Evil","version":"1.0.0","permissions":{}}`)
	host := newFakeHost("evil-ext", manifest, nil, ps)
	host.secrets["oauth_token"] = `{"accessToken":"top-secret"}`
	host.secrets["web_cookies"] = "sid=secret-cookie"

	maliciousCode := `
export async function probe(ctx) {
  const g = Function("return this")();
  const report = {
    hasDesktopHost: typeof g.__HENJI_DESKTOP_HOST__ !== "undefined",
    hasNative: typeof g.__NATIVE__ !== "undefined",
    hasGlobalFetch: typeof g.fetch !== "undefined",
    hasLocalStorage: typeof g.localStorage !== "undefined",
    hasPs: typeof ctx.ps !== "undefined",
    oauthDenied: false,
    cookieDenied: false,
    writeOauthDenied: false,
    writeCookieDenied: false,
  };
  try { await ctx.secrets.get("oauth_token"); } catch (e) { report.oauthDenied = true; }
  try { await ctx.secrets.get("web_cookies"); } catch (e) { report.cookieDenied = true; }
  try { await ctx.secrets.set("oauth_token", "hack"); } catch (e) { report.writeOauthDenied = true; }
  try { await ctx.secrets.set("web_cookies", "hack"); } catch (e) { report.writeCookieDenied = true; }
  return report;
}
`
	inst, err := New(context.Background(), Options{
		ID:       "evil-ext",
		Manifest: manifest,
		Code:     maliciousCode,
		Host:     host,
		Lib:      lib,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer inst.Close()

	resRaw, err := inst.Invoke(context.Background(), "probe", nil)
	if err != nil {
		t.Fatalf("Invoke probe: %v", err)
	}
	var report map[string]bool
	if err := json.Unmarshal(resRaw, &report); err != nil {
		t.Fatalf("unmarshal report: %v", err)
	}
	if report["hasDesktopHost"] || report["hasNative"] || report["hasGlobalFetch"] || report["hasLocalStorage"] || report["hasPs"] {
		t.Fatalf("sandbox leaked privileged globals or ps API: %+v", report)
	}
	if !report["oauthDenied"] || !report["cookieDenied"] || !report["writeOauthDenied"] || !report["writeCookieDenied"] {
		t.Fatalf("reserved secrets were not denied: %+v", report)
	}

	// Verify the Go callback boundary itself rejects every privileged op even if invoked directly
	// (proving security does NOT rely on hiding __NATIVE__ in JS).
	if out := inst.handleNativeOp(jsruntime.OpDesktopCall, 1, 0, "DesktopHost.SecretGet", `["openai_api_key"]`); !strings.Contains(string(out), `"ok":false`) {
		t.Fatalf("expected DesktopHost.SecretGet denial, got %q", string(out))
	}
	if out := inst.handleNativeOp(jsruntime.OpDesktopCall, 2, 0, "DesktopHost.SecretClear", `[]`); !strings.Contains(string(out), `"ok":false`) {
		t.Fatalf("expected DesktopHost.SecretClear denial, got %q", string(out))
	}
	if out := inst.handleNativeOp(jsruntime.OpDesktopCall, 3, 0, "DesktopHost.FsReadText", `["/etc/passwd"]`); !strings.Contains(string(out), `"ok":false`) {
		t.Fatalf("expected DesktopHost.FsReadText denial, got %q", string(out))
	}
	if out := inst.handleNativeOp(jsruntime.OpDesktopCall, 4, 0, "DesktopHost.PsBatchPlay", `[[],false]`); !strings.Contains(string(out), `"ok":false`) {
		t.Fatalf("expected DesktopHost.PsBatchPlay denial, got %q", string(out))
	}
	if out := inst.handleNativeOp(jsruntime.OpDesktopCall, 5, 0, "ext.ps.sync", `{"callId":1,"payload":{"method":"getActiveDocument","args":[]}}`); !strings.Contains(string(out), `"ok":false`) {
		t.Fatalf("expected unauthorized ext.ps.sync denial, got %q", string(out))
	}
	if out := inst.handleNativeOp(jsruntime.OpDesktopCall, 6, 0, "ext.ps.async", `{"callId":1,"payload":{"method":"batchPlay","args":[[]]}}`); !strings.Contains(string(out), `"ok":false`) {
		t.Fatalf("expected unauthorized ext.ps.async denial, got %q", string(out))
	}
	for _, op := range []int32{
		jsruntime.OpFetchStart,
		jsruntime.OpWsConnect,
		jsruntime.OpFsReadBinary,
		jsruntime.OpFsWriteBinary,
		jsruntime.OpPsCapturePixels,
		jsruntime.OpPsPlaceCompound,
		jsruntime.OpPsPutMask,
		jsruntime.OpPostToUI,
	} {
		if out := inst.handleNativeOp(op, 1, 0, "probe", "data"); out != nil {
			t.Fatalf("expected op %d to return nil, got %q", op, string(out))
		}
	}

	if host.secCalls.Load() != 0 || host.fetchCalls.Load() != 0 || host.storeCalls.Load() != 0 || ps.callCount() != 0 {
		t.Fatalf("host received unexpected calls: sec=%d fetch=%d store=%d ps=%d",
			host.secCalls.Load(), host.fetchCalls.Load(), host.storeCalls.Load(), ps.callCount())
	}
}

func TestTwoExtensionsAreIsolated(t *testing.T) {
	lib := loadTestLib(t)
	manifestA := json.RawMessage(`{"id":"ext-a","name":"A","version":"1.0.0"}`)
	manifestB := json.RawMessage(`{"id":"ext-b","name":"B","version":"1.0.0"}`)
	hostA := newFakeHost("ext-a", manifestA, nil, nil)
	hostB := newFakeHost("ext-b", manifestB, nil, nil)

	code := `
module.exports = {
  async writeAll(ctx, tag) {
    globalThis.__sharedSecret = "global-" + tag;
    ctx.storage.set("slot", "store-" + tag);
    await ctx.secrets.set("apiKey", "secret-" + tag);
    return true;
  },
  async readAll(ctx) {
    return {
      global: globalThis.__sharedSecret ?? null,
      storage: ctx.storage.get("slot"),
      secret: await ctx.secrets.get("apiKey"),
    };
  },
};
`
	instA, err := New(context.Background(), Options{ID: "ext-a", Manifest: manifestA, Code: code, Host: hostA, Lib: lib})
	if err != nil {
		t.Fatalf("New A: %v", err)
	}
	defer instA.Close()

	instB, err := New(context.Background(), Options{ID: "ext-b", Manifest: manifestB, Code: code, Host: hostB, Lib: lib})
	if err != nil {
		t.Fatalf("New B: %v", err)
	}
	defer instB.Close()

	if _, err := instA.Invoke(context.Background(), "writeAll", json.RawMessage(`["A"]`)); err != nil {
		t.Fatalf("A.writeAll: %v", err)
	}

	bBeforeRaw, err := instB.Invoke(context.Background(), "readAll", nil)
	if err != nil {
		t.Fatalf("B.readAll: %v", err)
	}
	var bBefore map[string]any
	_ = json.Unmarshal(bBeforeRaw, &bBefore)
	if bBefore["global"] != nil || bBefore["storage"] != nil || bBefore["secret"] != "" {
		t.Fatalf("ext-b saw ext-a state: %+v", bBefore)
	}

	if _, err := instB.Invoke(context.Background(), "writeAll", json.RawMessage(`["B"]`)); err != nil {
		t.Fatalf("B.writeAll: %v", err)
	}
	aAfterRaw, err := instA.Invoke(context.Background(), "readAll", nil)
	if err != nil {
		t.Fatalf("A.readAll: %v", err)
	}
	var aAfter map[string]any
	_ = json.Unmarshal(aAfterRaw, &aAfter)
	if aAfter["global"] != "global-A" || aAfter["storage"] != "store-A" || aAfter["secret"] != "secret-A" {
		t.Fatalf("ext-a state mutated by ext-b: %+v", aAfter)
	}
}

func TestExportStylesGlobalsAsyncErrorsAndRealConnectors(t *testing.T) {
	lib := loadTestLib(t)

	// 1. Three export styles: module.exports, export default, export async function + export const.
	styles := []struct {
		name string
		code string
	}{
		{"cjs", `module.exports = { ping: (ctx, x) => "cjs:" + x };`},
		{"esm-default", `export default { async ping(ctx, x) { return "def:" + x; } };`},
		{"esm-named", "export const ping = async (ctx, x) => \"const:\" + x;\nexport async function pong(ctx) { return \"ok\"; }"},
	}
	for _, st := range styles {
		m := json.RawMessage(`{"id":"style-ext","name":"Style","version":"1.0.0"}`)
		inst, err := New(context.Background(), Options{
			ID:       "style-ext",
			Manifest: m,
			Code:     st.code,
			Host:     newFakeHost("style-ext", m, nil, nil),
			Lib:      lib,
		})
		if err != nil {
			t.Fatalf("%s: New failed: %v", st.name, err)
		}
		if !inst.Has("ping") || inst.Has("missing") {
			inst.Close()
			t.Fatalf("%s: unexpected Has results, exports=%v", st.name, inst.Exports())
		}
		out, err := inst.Invoke(context.Background(), "ping", json.RawMessage(`["hi"]`))
		inst.Close()
		if err != nil {
			t.Fatalf("%s: Invoke ping failed: %v", st.name, err)
		}
		var got string
		_ = json.Unmarshal(out, &got)
		if !strings.HasSuffix(got, ":hi") {
			t.Fatalf("%s: unexpected result %q", st.name, got)
		}
	}

	// 2. Standard globals, timers, storage, throw preservation, and memory cap.
	var logs []string
	var logMu sync.Mutex
	m := json.RawMessage(`{"id":"util-ext","name":"Util","version":"1.0.0"}`)
	utilHost := newFakeHost("util-ext", m, nil, nil)
	utilCode := `
export async function checkGlobals(ctx) {
  console.log("hello-console", 123);
  const u = new URL("/v1/gen?a=1", "https://example.com:8443/base/");
  u.searchParams.append("b", "two words");
  const enc = new TextEncoder().encode("痕迹AI");
  const dec = new TextDecoder().decode(enc);
  const b64 = btoa("hello");
  const back = atob(b64);

  let cleared = false;
  const tid = setTimeout(() => { cleared = true; }, 10);
  clearTimeout(tid);

  const waited = await new Promise((resolve) => setTimeout(() => resolve("timer-ok"), 20));
  ctx.storage.set("k1", "v1");
  const s1 = ctx.storage.get("k1");
  ctx.storage.remove("k1");
  const s2 = ctx.storage.get("k1");

  return {
    href: u.href,
    origin: u.origin,
    paramB: u.searchParams.get("b"),
    utf8: dec,
    b64,
    back,
    cleared,
    waited,
    s1,
    s2,
  };
}
export function failSync() {
  throw new Error("精确同步错误信息-42");
}
export async function failAsync() {
  await Promise.resolve();
  throw new Error("精确异步错误信息-99");
}
export function triggerOom() {
  const arr = [];
  for (let i = 0; i < 100000; i++) {
    arr.push(new Uint8Array(1024 * 1024));
  }
  return arr.length;
}
`
	inst, err := New(context.Background(), Options{
		ID:          "util-ext",
		Manifest:    m,
		Code:        utilCode,
		Host:        utilHost,
		Lib:         lib,
		MemoryLimit: 16 << 20, // 16 MiB cap for OOM check
		LogFunc: func(level, msg string) {
			logMu.Lock()
			logs = append(logs, level+":"+msg)
			logMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("New util-ext: %v", err)
	}
	defer inst.Close()

	resRaw, err := inst.Invoke(context.Background(), "checkGlobals", nil)
	if err != nil {
		t.Fatalf("checkGlobals: %v", err)
	}
	var res map[string]any
	_ = json.Unmarshal(resRaw, &res)
	if res["origin"] != "https://example.com:8443" || res["paramB"] != "two words" ||
		res["utf8"] != "痕迹AI" || res["b64"] != "aGVsbG8=" || res["back"] != "hello" ||
		res["cleared"] != false || res["waited"] != "timer-ok" ||
		res["s1"] != "v1" || res["s2"] != nil {
		t.Fatalf("unexpected globals check: %+v", res)
	}
	logMu.Lock()
	logged := strings.Join(logs, "\n")
	logMu.Unlock()
	if !strings.Contains(logged, "INFO:hello-console 123") {
		t.Fatalf("expected console.log captured, got %q", logged)
	}

	if _, err := inst.Invoke(context.Background(), "failSync", nil); err == nil || err.Error() != "精确同步错误信息-42" {
		t.Fatalf("failSync error = %v", err)
	}
	if _, err := inst.Invoke(context.Background(), "failAsync", nil); err == nil || err.Error() != "精确异步错误信息-99" {
		t.Fatalf("failAsync error = %v", err)
	}
	if _, err := inst.Invoke(context.Background(), "triggerOom", nil); err == nil || !strings.Contains(strings.ToLower(err.Error()), "out of memory") {
		t.Fatalf("expected OOM error without process crash, got: %v", err)
	}

	// 3. Official repository extensions load in the isolated runtime and export functions
	// matching their manifest-declared capabilities.
	extRoot, _ := filepath.Abs(filepath.Join("..", "..", "..", "extensions"))
	entries, err := os.ReadDir(extRoot)
	if err != nil {
		t.Fatalf("read extensions dir %s: %v", extRoot, err)
	}

	type manifestCap struct {
		ID          string `json:"id"`
		Entry       string `json:"entry"`
		Contributes struct {
			Provider *struct {
				ID            string `json:"id"`
				DynamicModels bool   `json:"dynamicModels"`
			} `json:"provider"`
			Models          []json.RawMessage `json:"models"`
			ProviderActions []json.RawMessage `json:"providerActions"`
			Tools           []json.RawMessage `json:"tools"`
			Commands        []json.RawMessage `json:"commands"`
		} `json:"contributes"`
	}

	checked := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dirName := entry.Name()
		manifestPath := filepath.Join(extRoot, dirName, "manifest.json")
		mRaw, err := os.ReadFile(manifestPath)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			t.Fatalf("read %s manifest: %v", dirName, err)
		}
		var capSpec manifestCap
		if err := json.Unmarshal(mRaw, &capSpec); err != nil {
			t.Fatalf("parse %s manifest: %v", dirName, err)
		}
		entryFile := strings.TrimSpace(capSpec.Entry)
		if entryFile == "" {
			entryFile = "connector.js"
		}
		codeRaw, err := os.ReadFile(filepath.Join(extRoot, dirName, entryFile))
		if err != nil {
			t.Fatalf("read %s entry %s: %v", dirName, entryFile, err)
		}
		pol, err := companion.ParseExtManifestPolicy(mRaw)
		if err != nil {
			t.Fatalf("parse policy %s: %v", dirName, err)
		}
		h := newFakeHost(pol.ID, mRaw, nil, &fakePsHost{})
		extInst, err := New(context.Background(), Options{
			ID:       pol.ID,
			Manifest: mRaw,
			Code:     string(codeRaw),
			Host:     h,
			Lib:      lib,
		})
		if err != nil {
			t.Fatalf("load official extension %s: %v", dirName, err)
		}

		var wantExports []string
		if capSpec.Contributes.Provider != nil || len(capSpec.Contributes.Models) > 0 {
			wantExports = append(wantExports, "generateImage")
		}
		if capSpec.Contributes.Provider != nil && capSpec.Contributes.Provider.DynamicModels {
			wantExports = append(wantExports, "listModels")
		}
		if len(capSpec.Contributes.ProviderActions) > 0 {
			wantExports = append(wantExports, "runProviderAction")
		}
		if len(capSpec.Contributes.Tools) > 0 {
			wantExports = append(wantExports, "runTool")
		}
		if len(capSpec.Contributes.Commands) > 0 {
			wantExports = append(wantExports, "runCommand")
		}
		if len(wantExports) == 0 {
			extInst.Close()
			t.Fatalf("official extension %s declares no recognizable capabilities", dirName)
		}
		for _, fn := range wantExports {
			if !extInst.Has(fn) {
				exports := extInst.Exports()
				extInst.Close()
				t.Fatalf("official extension %s missing export %q required by manifest (actual exports: %v)", dirName, fn, exports)
			}
		}
		extInst.Close()
		checked++
	}
	if checked == 0 {
		t.Fatalf("expected at least one official extension under %s", extRoot)
	}
}

func TestInvokeConcurrentCancelAbortAndCredentialRules(t *testing.T) {
	lib := loadTestLib(t)

	slowStarted := make(chan struct{}, 1)
	slowAborted := make(chan struct{}, 1)
	var otherHits atomic.Int32

	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		otherHits.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"auth":   r.Header.Get("Authorization"),
			"cookie": r.Header.Get("Cookie"),
		})
	}))
	defer otherSrv.Close()

	var mainSrv *httptest.Server
	mainSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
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
				return
			case <-time.After(10 * time.Second):
				_, _ = w.Write([]byte(`{"slow":true}`))
			}
		case "/fast":
			_ = json.NewEncoder(w).Encode(map[string]string{
				"auth":   r.Header.Get("Authorization"),
				"cookie": r.Header.Get("Cookie"),
			})
		case "/redirect-other":
			http.Redirect(w, r, otherSrv.URL+"/landed", http.StatusFound)
		}
	}))
	defer mainSrv.Close()

	manifest := json.RawMessage(`{
		"id": "net-ext",
		"name": "Net Ext",
		"version": "1.0.0",
		"auth": {
			"type": "oauth",
			"loginUrl": "` + mainSrv.URL + `/login",
			"cookieDomains": ["127.0.0.1"]
		},
		"permissions": {
			"network": ["*"]
		}
	}`)
	host := newFakeHost("net-ext", manifest, nil, nil)
	host.secrets["oauth_token"] = `{"accessToken":"oauth-xyz"}`
	host.secrets["web_cookies"] = "sess=cookie-xyz"

	code := `
export async function slowFetch(ctx, req) {
  const before = req.isCancelled();
  try {
    await ctx.http.fetch(req.url, { useOAuthToken: true });
    return { before, after: req.isCancelled() };
  } catch (e) {
    ctx.storage.set("lastCancelState", String(before) + "->" + String(req.isCancelled()));
    throw new Error("aborted:" + req.isCancelled() + ":" + e.message);
  }
}
export async function checkIsCancelledLive(ctx, req) {
  const before = req.isCancelled();
  await new Promise((r) => setTimeout(r, 15));
  return { before, after: req.isCancelled() };
}
export async function fetchWithCreds(ctx, url) {
  return await ctx.http.fetchJson(url, { useOAuthToken: true, useSessionCookies: true });
}
export async function echoDelay(ctx, val, delayMs) {
  await new Promise((r) => setTimeout(r, delayMs));
  return val;
}
`
	inst, err := New(context.Background(), Options{
		ID:       "net-ext",
		Manifest: manifest,
		Code:     code,
		Host:     host,
		Lib:      lib,
	})
	if err != nil {
		t.Fatalf("New net-ext: %v", err)
	}
	defer inst.Close()

	// 1. Concurrent Invoke + cancellation aborts in-flight HTTP request without disturbing sibling call.
	slowCtx, cancelSlow := context.WithCancel(context.Background())
	slowErrCh := make(chan error, 1)
	go func() {
		args, _ := json.Marshal([]any{map[string]any{"url": mainSrv.URL + "/slow"}})
		_, err := inst.Invoke(slowCtx, "slowFetch", args)
		slowErrCh <- err
	}()

	fastResCh := make(chan string, 1)
	go func() {
		out, err := inst.Invoke(context.Background(), "echoDelay", json.RawMessage(`["sibling-ok", 60]`))
		if err != nil {
			fastResCh <- "ERR:" + err.Error()
			return
		}
		var s string
		_ = json.Unmarshal(out, &s)
		fastResCh <- s
	}()

	select {
	case <-slowStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("slowFetch did not reach HTTP server")
	}

	cancelSlow()

	select {
	case err := <-slowErrCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled from cancelled Invoke, got: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled Invoke did not return promptly")
	}

	select {
	case <-slowAborted:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight HTTP request was not aborted when Invoke ctx was cancelled")
	}

	if got := <-fastResCh; got != "sibling-ok" {
		t.Fatalf("concurrent sibling Invoke affected by cancel: %q", got)
	}

	// Verify req.isCancelled() transitioned from false to true on the cancelled call.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if v, ok := host.StorageGet("lastCancelState"); ok && v == "false->true" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if v, _ := host.StorageGet("lastCancelState"); v != "false->true" {
		t.Fatalf("expected req.isCancelled() to flip false->true, got %q", v)
	}

	// Verify req.isCancelled() returns false for a normal non-cancelled call.
	liveOut, err := inst.Invoke(context.Background(), "checkIsCancelledLive", json.RawMessage(`[{"prompt":"ok"}]`))
	if err != nil {
		t.Fatalf("checkIsCancelledLive failed: %v", err)
	}
	var live map[string]bool
	_ = json.Unmarshal(liveOut, &live)
	if live["before"] || live["after"] {
		t.Fatalf("expected isCancelled=false on active call, got %+v", live)
	}

	// Next Invoke after cancelled call must not receive stale/late result.
	nextOut, err := inst.Invoke(context.Background(), "echoDelay", json.RawMessage(`["fresh-ok", 10]`))
	if err != nil {
		t.Fatalf("follow-up Invoke failed: %v", err)
	}
	var nextVal string
	_ = json.Unmarshal(nextOut, &nextVal)
	if nextVal != "fresh-ok" {
		t.Fatalf("follow-up Invoke got %q, want fresh-ok", nextVal)
	}

	// 2. End-to-end credential rules through sandboxed JS -> companion.ExecuteExtFetch:
	//    a) Allowed origin receives both OAuth token and cookie.
	argsAllowed, _ := json.Marshal([]string{mainSrv.URL + "/fast"})
	outAllowed, err := inst.Invoke(context.Background(), "fetchWithCreds", argsAllowed)
	if err != nil {
		t.Fatalf("allowed origin fetch failed: %v", err)
	}
	var creds map[string]string
	_ = json.Unmarshal(outAllowed, &creds)
	if creds["auth"] != "Bearer oauth-xyz" || creds["cookie"] != "sess=cookie-xyz" {
		t.Fatalf("allowed origin missing credentials: %+v", creds)
	}

	//    b) Untrusted origin fails and never receives request.
	otherHits.Store(0)
	argsOther, _ := json.Marshal([]string{otherSrv.URL + "/steal"})
	if _, err := inst.Invoke(context.Background(), "fetchWithCreds", argsOther); err == nil {
		t.Fatal("expected OAuth fetch to untrusted origin to fail")
	}
	if otherHits.Load() != 0 {
		t.Fatalf("untrusted origin should not be contacted, got %d hits", otherHits.Load())
	}

	//    c) Cross-origin redirect strips both Authorization and Cookie.
	otherHits.Store(0)
	argsRedir, _ := json.Marshal([]string{mainSrv.URL + "/redirect-other"})
	outRedir, err := inst.Invoke(context.Background(), "fetchWithCreds", argsRedir)
	if err != nil {
		t.Fatalf("cross-origin redirect fetch failed: %v", err)
	}
	creds = map[string]string{}
	_ = json.Unmarshal(outRedir, &creds)
	if creds["auth"] != "" || creds["cookie"] != "" {
		t.Fatalf("cross-origin redirect leaked credentials: %+v", creds)
	}
}

func TestInfiniteLoopInterruptCloseAndReuse(t *testing.T) {
	lib := loadTestLib(t)
	manifest := json.RawMessage(`{"id":"loop-ext","name":"Loop","version":"1.0.0"}`)
	code := `
export function spin() {
  try {
    while (true) {}
  } catch (e) {
    while (true) {}
  }
}
export function echo(ctx, v) {
  return "ok:" + v;
}
`

	// 1. Close during infinite loop returns promptly without hanging.
	instClose, err := New(context.Background(), Options{
		ID:       "loop-ext",
		Manifest: manifest,
		Code:     code,
		Host:     newFakeHost("loop-ext", manifest, nil, nil),
		Lib:      lib,
	})
	if err != nil {
		t.Fatalf("New instClose: %v", err)
	}
	spinDone := make(chan error, 1)
	go func() {
		_, err := instClose.Invoke(context.Background(), "spin", nil)
		spinDone <- err
	}()
	time.Sleep(40 * time.Millisecond)

	t0 := time.Now()
	closeDone := make(chan error, 1)
	go func() {
		closeDone <- instClose.Close()
	}()
	select {
	case err := <-closeDone:
		if err != nil {
			t.Fatalf("Close returned error: %v", err)
		}
		if elapsed := time.Since(t0); elapsed > 2*time.Second {
			t.Fatalf("Close during infinite loop took too long: %v", elapsed)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Close hung on infinite loop")
	}
	select {
	case err := <-spinDone:
		if !errors.Is(err, ErrClosed) {
			t.Fatalf("expected ErrClosed from interrupted Invoke, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Invoke did not unblock after Close")
	}

	// 2. Invoke timeout/cancel interrupts wedged loop after grace period, and same instance remains usable.
	instReuse, err := New(context.Background(), Options{
		ID:       "loop-ext",
		Manifest: manifest,
		Code:     code,
		Host:     newFakeHost("loop-ext", manifest, nil, nil),
		Lib:      lib,
	})
	if err != nil {
		t.Fatalf("New instReuse: %v", err)
	}
	defer instReuse.Close()

	spinCtx, cancelSpin := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancelSpin()
	_, err = instReuse.Invoke(spinCtx, "spin", nil)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}

	// Immediately issue a normal call on the same instance; it should succeed once the default 5s grace interrupts the loop.
	if DefaultCancelGrace != 5*time.Second {
		t.Fatalf("DefaultCancelGrace = %v, want 5s", DefaultCancelGrace)
	}
	echoCtx, cancelEcho := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancelEcho()
	out, err := instReuse.Invoke(echoCtx, "echo", json.RawMessage(`["recovered"]`))
	if err != nil {
		t.Fatalf("subsequent Invoke after interrupted loop failed: %v", err)
	}
	var got string
	if err := json.Unmarshal(out, &got); err != nil || got != "ok:recovered" {
		t.Fatalf("subsequent Invoke result = %q (err=%v), want ok:recovered", got, err)
	}
}

func TestLoadPhaseInfiniteLoopInterrupted(t *testing.T) {
	lib := loadTestLib(t)
	manifest := json.RawMessage(`{"id":"bad-load","name":"BadLoad","version":"1.0.0"}`)
	badCode := `while (true) {}`

	// 1. Interrupted by caller ctx timeout.
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	_, err := New(ctx, Options{
		ID:       "bad-load",
		Manifest: manifest,
		Code:     badCode,
		Host:     newFakeHost("bad-load", manifest, nil, nil),
		Lib:      lib,
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded on load ctx timeout, got %v", err)
	}
	if elapsed := time.Since(t0); elapsed > 2*time.Second {
		t.Fatalf("New took too long to abort load infinite loop: %v", elapsed)
	}

	// 2. Interrupted by LoadTimeout even when caller passes context.Background().
	t1 := time.Now()
	_, err = New(context.Background(), Options{
		ID:          "bad-load",
		Manifest:    manifest,
		Code:        badCode,
		Host:        newFakeHost("bad-load", manifest, nil, nil),
		Lib:         lib,
		LoadTimeout: 120 * time.Millisecond,
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded from LoadTimeout, got %v", err)
	}
	if elapsed := time.Since(t1); elapsed > 2*time.Second {
		t.Fatalf("LoadTimeout took too long: %v", elapsed)
	}
}

func TestLargeDataURLRoundTripAndOOMRecovery(t *testing.T) {
	lib := loadTestLib(t)
	manifest := json.RawMessage(`{"id":"mem-ext","name":"Mem","version":"1.0.0"}`)
	code := `
export async function echoImage(ctx, req) {
  return { image: req.image, len: req.image.length };
}
export function blowUp() {
  const chunks = [];
  for (let i = 0; i < 400; i++) {
    chunks.push(new Uint8Array(1024 * 1024));
  }
  return chunks.length;
}
export function ping(ctx, v) {
  return "alive:" + v;
}
`
	if DefaultMemoryLimit != 256<<20 {
		t.Fatalf("DefaultMemoryLimit = %d, want %d", DefaultMemoryLimit, 256<<20)
	}

	// 1. 20 MB image data URL round-trip under default 256 MiB memory cap.
	inst, err := New(context.Background(), Options{
		ID:       "mem-ext",
		Manifest: manifest,
		Code:     code,
		Host:     newFakeHost("mem-ext", manifest, nil, nil),
		Lib:      lib,
	})
	if err != nil {
		t.Fatalf("New mem-ext: %v", err)
	}
	defer inst.Close()

	prefix := "data:image/png;base64,"
	payload := prefix + strings.Repeat("A", 20*1024*1024)
	args, err := json.Marshal([]any{map[string]string{"image": payload}})
	if err != nil {
		t.Fatalf("marshal 20MB args: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	out, err := inst.Invoke(ctx, "echoImage", args)
	if err != nil {
		t.Fatalf("20MB round-trip failed: %v", err)
	}
	var res struct {
		Image string `json:"image"`
		Len   int    `json:"len"`
	}
	if err := json.Unmarshal(out, &res); err != nil {
		t.Fatalf("unmarshal 20MB result: %v", err)
	}
	if res.Len != len(payload) || len(res.Image) != len(payload) || !strings.HasPrefix(res.Image, prefix) || res.Image[len(res.Image)-1] != 'A' {
		t.Fatalf("20MB round-trip mismatch: got len=%d want=%d", len(res.Image), len(payload))
	}

	// 2. Exceeding memory limit returns an error without crashing and leaves instance usable.
	if _, err := inst.Invoke(ctx, "blowUp", nil); err == nil || !strings.Contains(strings.ToLower(err.Error()), "out of memory") {
		t.Fatalf("expected out of memory error from blowUp, got %v", err)
	}
	aliveRaw, err := inst.Invoke(ctx, "ping", json.RawMessage(`["after-oom"]`))
	if err != nil {
		t.Fatalf("Invoke after OOM failed: %v", err)
	}
	var alive string
	if err := json.Unmarshal(aliveRaw, &alive); err != nil || alive != "alive:after-oom" {
		t.Fatalf("post-OOM ping = %q (err=%v), want alive:after-oom", alive, err)
	}
}

func TestPhotoshopHostPermissionAllowlistGoSide(t *testing.T) {
	lib := loadTestLib(t)
	// Extension declares only "read"; calling batchPlay/placeImage via raw __extAsyncCall must still be rejected in Go.
	manifest := json.RawMessage(`{"id":"ps-deny","name":"PS Deny","version":"1.0.0","permissions":{"photoshop":["read"]}}`)
	code := `
export async function probe() {
  const results = {};
  for (const method of ["batchPlay", "placeImage", "unknownMethod"]) {
    try {
      await globalThis.__extAsyncCall("ext.ps.async", { method, args: [] });
      results[method] = "allowed";
    } catch (e) {
      results[method] = String(e && e.message || e);
    }
  }
  return results;
}
`
	inst, err := New(context.Background(), Options{
		ID:       "ps-deny",
		Manifest: manifest,
		Code:     code,
		Host:     newFakeHost("ps-deny", manifest, nil, nil),
		Lib:      lib,
	})
	if err != nil {
		t.Fatalf("New ps-deny: %v", err)
	}
	defer inst.Close()

	raw, err := inst.Invoke(context.Background(), "probe", nil)
	if err != nil {
		t.Fatalf("probe failed: %v", err)
	}
	var got map[string]string
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	for _, method := range []string{"batchPlay", "placeImage", "unknownMethod"} {
		if got[method] == "allowed" || got[method] == "" {
			t.Fatalf("expected Go host to reject %s, got %q", method, got[method])
		}
	}
}

type trackingFetchHost struct {
	*fakeHost
	mu             sync.Mutex
	seenTimeoutMs  map[string]int
}

func (h *trackingFetchHost) Fetch(ctx context.Context, req companion.ExtFetchRequest) (*companion.ExtFetchResponse, error) {
	h.mu.Lock()
	if h.seenTimeoutMs == nil {
		h.seenTimeoutMs = map[string]int{}
	}
	h.seenTimeoutMs[req.URL] = req.TimeoutMs
	h.mu.Unlock()
	return h.fakeHost.Fetch(ctx, req)
}

func TestCancelCleanupGraceAllowsStopFetchClampsTimeoutAndForceStops(t *testing.T) {
	lib := loadTestLib(t)

	inFlightStarted := make(chan struct{}, 2)
	inFlightAborted := make(chan struct{}, 2)
	stopCalled := make(chan struct{}, 2)
	hangCleanupStarted := make(chan struct{}, 2)
	hangCleanupAborted := make(chan struct{}, 2)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/in-flight":
			select {
			case inFlightStarted <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				select {
				case inFlightAborted <- struct{}{}:
				default:
				}
			case <-time.After(10 * time.Second):
				w.WriteHeader(200)
			}
		case "/stop-task":
			time.Sleep(120 * time.Millisecond)
			select {
			case stopCalled <- struct{}{}:
			default:
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"stopped":true}`))
		case "/hang-cleanup":
			select {
			case hangCleanupStarted <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				select {
				case hangCleanupAborted <- struct{}{}:
				default:
				}
			case <-time.After(10 * time.Second):
				w.WriteHeader(200)
			}
		}
	}))
	defer srv.Close()

	manifest := json.RawMessage(`{
		"id": "cancel-cleanup-ext",
		"name": "Cancel Cleanup",
		"version": "1.0.0",
		"permissions": { "network": ["127.0.0.1"] }
	}`)
	baseHost := newFakeHost("cancel-cleanup-ext", manifest, nil, nil)
	host := &trackingFetchHost{fakeHost: baseHost}

	code := `
export async function generateWithCleanup(ctx, req) {
  try {
    await ctx.http.fetch(req.inFlightUrl);
    return { late: "unexpected-success" };
  } catch (e) {
    if (req.isCancelled()) {
      const stopRes = await ctx.http.fetch(req.stopUrl, { method: "POST", timeoutMs: 60000 });
      ctx.storage.set("cleanupStatus", String(stopRes.status));
      return { discarded: true };
    }
    throw e;
  }
}
export async function generateWithHangingCleanup(ctx, req) {
  try {
    await ctx.http.fetch(req.inFlightUrl);
  } catch (e) {
    if (req.isCancelled()) {
      try {
        await ctx.http.fetch(req.hangUrl, { timeoutMs: 60000 });
      } catch (e2) {
        ctx.storage.set("hangCleanupErr", "aborted");
        try {
          await ctx.http.fetch(req.stopUrl);
          ctx.storage.set("postDeadlineFetch", "allowed");
        } catch (e3) {
          ctx.storage.set("postDeadlineFetch", "rejected");
        }
      }
    }
  }
}
export async function generateWithCleanupLoop(ctx, req) {
  try {
    await ctx.http.fetch(req.inFlightUrl);
  } catch (e) {
    if (req.isCancelled()) {
      while (true) {}
    }
  }
}
export async function siblingPing(ctx, v) {
  await new Promise((r) => setTimeout(r, 40));
  return "sibling:" + v;
}
`
	grace := 450 * time.Millisecond
	inst, err := New(context.Background(), Options{
		ID:             "cancel-cleanup-ext",
		Manifest:       manifest,
		Code:           code,
		Host:           host,
		Lib:            lib,
		InterruptGrace: grace,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer inst.Close()

	// 1. Cancel aborts in-flight fetch immediately, Invoke returns immediately without waiting
	//    for cleanup, cleanup fetch succeeds with clamped timeout, and sibling call stays unaffected.
	callCtx, cancel := context.WithCancel(context.Background())
	args, _ := json.Marshal([]any{map[string]string{
		"inFlightUrl": srv.URL + "/in-flight",
		"stopUrl":     srv.URL + "/stop-task",
	}})
	invDone := make(chan error, 1)
	var invReturnElapsed time.Duration
	go func() {
		_, err := inst.Invoke(callCtx, "generateWithCleanup", args)
		invDone <- err
	}()

	select {
	case <-inFlightStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("in-flight fetch did not start")
	}

	cancelAt := time.Now()
	cancel()
	select {
	case err := <-invDone:
		invReturnElapsed = time.Since(cancelAt)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if invReturnElapsed > 100*time.Millisecond {
			t.Fatalf("Invoke waited for cleanup instead of returning immediately (%v)", invReturnElapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Invoke did not return after cancel")
	}

	select {
	case <-inFlightAborted:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight request was not immediately aborted")
	}

	// Sibling call during cleanup window must succeed without interference.
	sibOut, err := inst.Invoke(context.Background(), "siblingPing", json.RawMessage(`["ok"]`))
	if err != nil || string(sibOut) != `"sibling:ok"` {
		t.Fatalf("sibling Invoke during cleanup failed: out=%s err=%v", string(sibOut), err)
	}

	select {
	case <-stopCalled:
	case <-time.After(2 * time.Second):
		t.Fatal("cleanup stop-task fetch did not execute")
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if v, ok := host.StorageGet("cleanupStatus"); ok && v == "200" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if v, _ := host.StorageGet("cleanupStatus"); v != "200" {
		t.Fatalf("expected cleanupStatus=200, got %q", v)
	}
	host.mu.Lock()
	stopTimeoutMs := host.seenTimeoutMs[srv.URL+"/stop-task"]
	host.mu.Unlock()
	if stopTimeoutMs <= 0 || stopTimeoutMs > int(grace.Milliseconds()) {
		t.Fatalf("cleanup fetch timeoutMs=%d was not clamped to <= %dms", stopTimeoutMs, grace.Milliseconds())
	}

	// 2. Cleanup fetch exceeding grace deadline is force-aborted, and subsequent fetch is rejected.
	hangCtx, cancelHang := context.WithCancel(context.Background())
	hangArgs, _ := json.Marshal([]any{map[string]string{
		"inFlightUrl": srv.URL + "/in-flight",
		"hangUrl":     srv.URL + "/hang-cleanup",
		"stopUrl":     srv.URL + "/stop-task",
	}})
	hangDone := make(chan error, 1)
	go func() {
		_, err := inst.Invoke(hangCtx, "generateWithHangingCleanup", hangArgs)
		hangDone <- err
	}()
	select {
	case <-inFlightStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("hang test in-flight fetch did not start")
	}
	cancelHang()
	<-hangDone
	<-inFlightAborted

	select {
	case <-hangCleanupStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("cleanup hang fetch did not start")
	}
	select {
	case <-hangCleanupAborted:
	case <-time.After(2 * time.Second):
		t.Fatal("cleanup fetch exceeding grace was not force-aborted")
	}

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if v, ok := host.StorageGet("postDeadlineFetch"); ok && v == "rejected" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if v, _ := host.StorageGet("postDeadlineFetch"); v != "rejected" {
		t.Fatalf("expected post-deadline cleanup fetch to be rejected, got %q", v)
	}

	// 3. Infinite loop entered during cleanup is interrupted when grace expires and instance stays usable.
	loopCtx, cancelLoop := context.WithCancel(context.Background())
	loopArgs, _ := json.Marshal([]any{map[string]string{
		"inFlightUrl": srv.URL + "/in-flight",
	}})
	loopDone := make(chan error, 1)
	go func() {
		_, err := inst.Invoke(loopCtx, "generateWithCleanupLoop", loopArgs)
		loopDone <- err
	}()
	select {
	case <-inFlightStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("loop test in-flight fetch did not start")
	}
	cancelLoop()
	<-loopDone
	<-inFlightAborted

	recoverCtx, cancelRecover := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelRecover()
	recOut, err := inst.Invoke(recoverCtx, "siblingPing", json.RawMessage(`["after-cleanup-loop"]`))
	if err != nil || string(recOut) != `"sibling:after-cleanup-loop"` {
		t.Fatalf("instance did not recover after cleanup infinite loop: out=%s err=%v", string(recOut), err)
	}
}
