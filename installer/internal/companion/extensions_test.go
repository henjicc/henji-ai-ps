package companion

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestIsHostAllowedByExtensionManifest(t *testing.T) {
	cases := []struct {
		host     string
		patterns []string
		want     bool
	}{
		{"api.openai.com", []string{"api.openai.com"}, true},
		{"sub.example.com", []string{"*.example.com"}, true},
		{"example.com", []string{"*.example.com"}, true},
		{"evil-example.com", []string{"*.example.com"}, false},
		{"127.0.0.1", []string{"localhost"}, true},
		{"api.other.com", []string{"api.openai.com"}, false},
		{"anything.org", []string{"*"}, true},
	}
	for _, tc := range cases {
		if got := isHostAllowedByExtensionManifest(tc.host, tc.patterns); got != tc.want {
			t.Errorf("isHostAllowed(%q, %v) = %v, want %v", tc.host, tc.patterns, got, tc.want)
		}
	}
}

func TestExtRevisionScopedAndListLoadedOmitsCodeAndConfig(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	extDir := filepath.Join(tmp, "extensions")
	extPkgDir := filepath.Join(extDir, "demo-ext")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(extPkgDir, 0o755); err != nil {
		t.Fatal(err)
	}

	manifestJSON := `{"schemaVersion":1,"id":"demo-ext","name":"Demo Ext","version":"1.0.0","entry":"connector.js","auth":{"type":"webLogin","cookieDomains":["127.0.0.1"]},"permissions":{"network":["localhost"]},"contributes":{"provider":{"id":"demo-ext","name":"Demo Ext"},"models":[{"id":"m1","name":"Model 1"}]}}`
	if err := os.WriteFile(filepath.Join(extPkgDir, "manifest.json"), []byte(manifestJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extPkgDir, "connector.js"), []byte(`module.exports = { generateImage: () => ["ok"] };`), 0o644); err != nil {
		t.Fatal(err)
	}
	regJSON := `{"extensions":[{"manifest":` + manifestJSON + `,"enabled":true,"installDir":"` + filepath.ToSlash(extPkgDir) + `"}]}`
	if err := os.WriteFile(filepath.Join(extDir, "extensions.json"), []byte(regJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	writePrefs := func(m map[string]string) {
		t.Helper()
		b, _ := json.Marshal(m)
		if err := os.WriteFile(filepath.Join(cfgDir, "prefs.json"), b, 0o644); err != nil {
			t.Fatal(err)
		}
		// Ensure mtime advances on filesystems with coarse timestamp granularity.
		future := time.Now().Add(time.Second)
		_ = os.Chtimes(filepath.Join(cfgDir, "prefs.json"), future, future)
	}
	writePrefs(map[string]string{
		"ui_language":      "zh",
		"ext_cfg_demo-ext": `{"baseUrl":"https://example.com"}`,
	})

	memSec := &memSecrets{data: map[string][]byte{}}
	svc, err := NewHostService(Options{
		ConfigDir: cfgDir,
		DataDir:   filepath.Join(tmp, "data"),
		TempDir:   filepath.Join(tmp, "tmp"),
		HomeDir:   tmp,
		Secrets:   memSec,
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer svc.Cleanup()

	// 1. ExtListLoaded JSON payload must NOT expose code or config to main JS.
	loaded, err := svc.ExtListLoaded()
	if err != nil {
		t.Fatalf("ExtListLoaded: %v", err)
	}
	if len(loaded.Extensions) != 1 || loaded.Extensions[0].ID != "demo-ext" {
		t.Fatalf("unexpected loaded extensions: %+v", loaded.Extensions)
	}
	wireJSON, _ := json.Marshal(loaded)
	if strings.Contains(string(wireJSON), "connector.js") && strings.Contains(string(wireJSON), "generateImage") {
		t.Fatalf("ExtListLoaded leaked source code: %s", string(wireJSON))
	}
	if strings.Contains(string(wireJSON), "https://example.com") {
		t.Fatalf("ExtListLoaded leaked user config: %s", string(wireJSON))
	}

	// 2. Removed desktop methods must be rejected by DispatchDesktopCall.
	for _, removed := range []string{"DesktopHost.ExtGetSecret", "DesktopHost.ExtSetSecret", "DesktopHost.ExtFetch"} {
		if _, err := svc.DispatchDesktopCall(context.Background(), removed, []byte(`[]`)); err == nil {
			t.Fatalf("expected removed method %s to fail", removed)
		}
	}

	// 3. ExtRevision stays unchanged when unrelated prefs or unrelated provider secrets change.
	rev0 := svc.ExtRevision()
	writePrefs(map[string]string{
		"ui_language":      "en",
		"hidden_models":    `["openai-gpt-image-1"]`,
		"ext_cfg_demo-ext": `{"baseUrl":"https://example.com"}`,
	})
	if err := svc.SecretSet("api_key_openai", "c2stb3RoZXI="); err != nil {
		t.Fatal(err)
	}
	if revAfterUnrelated := svc.ExtRevision(); revAfterUnrelated != rev0 {
		t.Fatalf("ExtRevision changed on unrelated prefs/secret: %q -> %q", rev0, revAfterUnrelated)
	}

	// 4. ExtRevision changes when extension config changes.
	writePrefs(map[string]string{
		"ui_language":      "en",
		"ext_cfg_demo-ext": `{"baseUrl":"https://changed.example.com"}`,
	})
	revAfterCfg := svc.ExtRevision()
	if revAfterCfg == rev0 {
		t.Fatal("ExtRevision did not change when ext_cfg_demo-ext changed")
	}

	// 5. ExtRevision changes when extension login state changes.
	if err := svc.SetExtensionSecretRaw("demo-ext", "web_cookies", `[{"name":"sid","value":"1","domain":"127.0.0.1"}]`); err != nil {
		t.Fatal(err)
	}
	revAfterLogin := svc.ExtRevision()
	if revAfterLogin == revAfterCfg {
		t.Fatal("ExtRevision did not change when extension login state changed")
	}

	// 6. ExtRevision changes when model-cache/<extId>.json changes.
	cacheDir := filepath.Join(extDir, "model-cache")
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, "demo-ext.json"), []byte(`{"extVersion":"1.0.0","models":[{"id":"dyn","name":"Dyn"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	revAfterCache := svc.ExtRevision()
	if revAfterCache == revAfterLogin {
		t.Fatal("ExtRevision did not change when model-cache changed")
	}
}

func TestExtFetchCredentialRulesAndRedirects(t *testing.T) {
	var otherHits int
	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		otherHits++
		_ = json.NewEncoder(w).Encode(map[string]string{
			"auth":   r.Header.Get("Authorization"),
			"cookie": r.Header.Get("Cookie"),
		})
	}))
	defer otherSrv.Close()

	mcpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{
			"auth":   r.Header.Get("Authorization"),
			"cookie": r.Header.Get("Cookie"),
		})
	}))
	defer mcpSrv.Close()

	var primarySrv *httptest.Server
	primarySrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect-other":
			http.Redirect(w, r, otherSrv.URL+"/landed", http.StatusFound)
			return
		case "/redirect-same":
			http.Redirect(w, r, primarySrv.URL+"/same-target", http.StatusFound)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"auth":   r.Header.Get("Authorization"),
			"cookie": r.Header.Get("Cookie"),
		})
	}))
	defer primarySrv.Close()

	secrets := map[string]string{
		"oauth_token": `{"accessToken":"tok-secret-999"}`,
		"web_cookies": "raw_sid=manual-cookie-123",
	}
	getRaw := func(k string) (string, error) { return secrets[k], nil }

	basePolicy := ExtFetchPolicy{
		ExtID:   "cred-ext",
		Enabled: true,
		Manifest: ExtManifestPolicy{
			ID:            "cred-ext",
			Network:       []string{"*"}, // wildcard allows access, NOT credentials
			LoginURL:      primarySrv.URL + "/oauth/login",
			CookieDomains: []string{"127.0.0.1"},
		},
		Config: map[string]string{
			"mcpUrl": mcpSrv.URL + "/mcp",
		},
		GetRawSecret: getRaw,
	}

	// 1. OAuth token sent to loginUrl same-origin.
	resp, err := ExecuteExtFetch(context.Background(), basePolicy, ExtFetchRequest{
		ExtID:         "cred-ext",
		URL:           primarySrv.URL + "/api/v1",
		UseOAuthToken: true,
	})
	if err != nil {
		t.Fatalf("OAuth to loginUrl origin failed: %v", err)
	}
	var got map[string]string
	_ = json.Unmarshal([]byte(resp.BodyText), &got)
	if got["auth"] != "Bearer tok-secret-999" {
		t.Fatalf("expected OAuth token on loginUrl origin, got %q", got["auth"])
	}

	// 2. OAuth token sent to user-configured mcpUrl same-origin.
	resp, err = ExecuteExtFetch(context.Background(), basePolicy, ExtFetchRequest{
		ExtID:         "cred-ext",
		URL:           mcpSrv.URL + "/tools",
		UseOAuthToken: true,
	})
	if err != nil {
		t.Fatalf("OAuth to mcpUrl origin failed: %v", err)
	}
	got = map[string]string{}
	_ = json.Unmarshal([]byte(resp.BodyText), &got)
	if got["auth"] != "Bearer tok-secret-999" {
		t.Fatalf("expected OAuth token on mcpUrl origin, got %q", got["auth"])
	}

	// 3. OAuth token to other origin (even with network: ["*"]) must fail and NOT send request.
	otherHits = 0
	if _, err := ExecuteExtFetch(context.Background(), basePolicy, ExtFetchRequest{
		ExtID:         "cred-ext",
		URL:           otherSrv.URL + "/steal",
		UseOAuthToken: true,
	}); err == nil {
		t.Fatal("expected OAuth request to untrusted origin to fail")
	}
	if otherHits != 0 {
		t.Fatalf("untrusted origin must never receive OAuth request, got %d hits", otherHits)
	}

	// 4. Cross-origin redirect strips both Authorization and Cookie.
	otherHits = 0
	resp, err = ExecuteExtFetch(context.Background(), basePolicy, ExtFetchRequest{
		ExtID:             "cred-ext",
		URL:               primarySrv.URL + "/redirect-other",
		UseOAuthToken:     true,
		UseSessionCookies: true,
	})
	if err != nil {
		t.Fatalf("cross-origin redirect request failed: %v", err)
	}
	if otherHits != 1 {
		t.Fatalf("expected 1 redirected request to otherSrv, got %d", otherHits)
	}
	got = map[string]string{}
	_ = json.Unmarshal([]byte(resp.BodyText), &got)
	if got["auth"] != "" || got["cookie"] != "" {
		t.Fatalf("cross-origin redirect leaked credentials: auth=%q cookie=%q", got["auth"], got["cookie"])
	}

	// 5. Same-origin redirect retains credentials.
	resp, err = ExecuteExtFetch(context.Background(), basePolicy, ExtFetchRequest{
		ExtID:             "cred-ext",
		URL:               primarySrv.URL + "/redirect-same",
		UseOAuthToken:     true,
		UseSessionCookies: true,
	})
	if err != nil {
		t.Fatalf("same-origin redirect failed: %v", err)
	}
	got = map[string]string{}
	_ = json.Unmarshal([]byte(resp.BodyText), &got)
	if got["auth"] != "Bearer tok-secret-999" || got["cookie"] != "raw_sid=manual-cookie-123" {
		t.Fatalf("expected same-origin redirect to keep credentials, got %+v", got)
	}

	// 6. Manual cookie string is NOT sent when cookieDomains is empty, wildcard "*", or mismatched.
	for _, domains := range [][]string{nil, {"*"}, {"example.com"}} {
		p := basePolicy
		p.Manifest.CookieDomains = domains
		resp, err := ExecuteExtFetch(context.Background(), p, ExtFetchRequest{
			ExtID:             "cred-ext",
			URL:               primarySrv.URL + "/check-cookie",
			UseSessionCookies: true,
		})
		if err != nil {
			t.Fatalf("cookieDomains=%v fetch failed: %v", domains, err)
		}
		got = map[string]string{}
		_ = json.Unmarshal([]byte(resp.BodyText), &got)
		if got["cookie"] != "" {
			t.Fatalf("cookieDomains=%v leaked manual cookie: %q", domains, got["cookie"])
		}
	}

	// 7. Disabled extension cannot send requests.
	disabledPolicy := basePolicy
	disabledPolicy.Enabled = false
	if _, err := ExecuteExtFetch(context.Background(), disabledPolicy, ExtFetchRequest{
		ExtID: "cred-ext",
		URL:   primarySrv.URL + "/ping",
	}); err == nil {
		t.Fatal("expected disabled extension ExecuteExtFetch to fail")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestOAuthConcurrentRefresh401ProtocolAndRetry(t *testing.T) {
	extDir := t.TempDir()

	// 1. Two concurrent expired-token calls serialize refresh and only hit token endpoint once
	//    (rotating refresh token: a second call using the old refresh token would return 400).
	var refreshCount atomic.Int32
	var tokenSeq atomic.Int32
	var apiHits atomic.Int32
	var activeRefresh atomic.Value
	var expectedAccess atomic.Value
	activeRefresh.Store("rt-v1")
	expectedAccess.Store("at-v1")

	var oauthSrv *httptest.Server
	oauthSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			_ = r.ParseForm()
			gotRT := r.FormValue("refresh_token")
			wantRT := activeRefresh.Load().(string)
			time.Sleep(80 * time.Millisecond)
			if gotRT != wantRT {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
				return
			}
			refreshCount.Add(1)
			seq := tokenSeq.Add(1)
			nextRT := fmt.Sprintf("rt-next-%d", seq)
			nextAT := fmt.Sprintf("at-next-%d", seq)
			activeRefresh.Store(nextRT)
			expectedAccess.Store(nextAT)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  nextAT,
				"refresh_token": nextRT,
				"expires_in":    3600,
			})
		case "/api":
			apiHits.Add(1)
			wantAT := expectedAccess.Load().(string)
			if r.Header.Get("Authorization") != "Bearer "+wantAT {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{
				"auth": r.Header.Get("Authorization"),
				"body": string(body),
			})
		case "/always-401":
			apiHits.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"still_unauthorized"}`))
		case "/forbidden":
			apiHits.Add(1)
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"forbidden"}`))
		}
	}))
	defer oauthSrv.Close()

	var secMu sync.Mutex
	storedSecret := func() string {
		b, _ := json.Marshal(extOAuthSession{
			AccessToken:   "at-expired",
			RefreshToken:  "rt-v1",
			ExpiresAt:     time.Now().Unix() - 10,
			ClientID:      "cid-1",
			TokenEndpoint: oauthSrv.URL + "/token",
		})
		return string(b)
	}()

	policy := ExtFetchPolicy{
		ExtID:   "oauth-conc",
		Enabled: true,
		ExtDir:  extDir,
		Manifest: ExtManifestPolicy{
			ID:       "oauth-conc",
			Network:  []string{"127.0.0.1"},
			LoginURL: oauthSrv.URL + "/login",
		},
		GetRawSecret: func(key string) (string, error) {
			if key != "oauth_token" {
				return "", nil
			}
			secMu.Lock()
			defer secMu.Unlock()
			return storedSecret, nil
		},
		SetRawSecret: func(key, value string) error {
			if key != "oauth_token" {
				return nil
			}
			secMu.Lock()
			storedSecret = value
			secMu.Unlock()
			return nil
		},
	}

	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			resp, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
				ExtID:         "oauth-conc",
				URL:           oauthSrv.URL + "/api",
				Method:        http.MethodPost,
				BodyText:      `{"ping":1}`,
				UseOAuthToken: true,
			})
			if err != nil {
				errs <- err
				return
			}
			if resp.Status != 200 || !strings.Contains(resp.BodyText, `"auth":"Bearer at-next-1"`) {
				errs <- errors.New("unexpected response: " + resp.BodyText)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent refresh call failed: %v", err)
	}
	if got := refreshCount.Load(); got != 1 {
		t.Fatalf("expected exactly 1 upstream refresh call, got %d", got)
	}

	// 2. Active token rejected with 401 by resource server: forces refresh and replays POST body ONCE.
	refreshCount.Store(0)
	apiHits.Store(0)
	activeRefresh.Store("rt-for-401")
	secMu.Lock()
	b401, _ := json.Marshal(extOAuthSession{
		AccessToken:   "at-revoked-early",
		RefreshToken:  "rt-for-401",
		ExpiresAt:     time.Now().Unix() + 3600,
		ClientID:      "cid-1",
		TokenEndpoint: oauthSrv.URL + "/token",
	})
	storedSecret = string(b401)
	secMu.Unlock()

	resp, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID:         "oauth-conc",
		URL:           oauthSrv.URL + "/api",
		Method:        http.MethodPost,
		BodyText:      `{"replay":"yes"}`,
		UseOAuthToken: true,
	})
	if err != nil {
		t.Fatalf("401 force refresh retry failed: %v", err)
	}
	if resp.Status != 200 || !strings.Contains(resp.BodyText, `\"replay\":\"yes\"`) {
		t.Fatalf("expected replayed POST body after 401 refresh, got status=%d body=%s", resp.Status, resp.BodyText)
	}
	if refreshCount.Load() != 1 || apiHits.Load() != 2 {
		t.Fatalf("expected 1 refresh + 2 api attempts, got refresh=%d api=%d", refreshCount.Load(), apiHits.Load())
	}

	// 3. Persistent 401 only retries once; 403 does not trigger refresh or retry.
	refreshCount.Store(0)
	apiHits.Store(0)
	resp, err = ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID:         "oauth-conc",
		URL:           oauthSrv.URL + "/always-401",
		UseOAuthToken: true,
	})
	if err != nil || resp.Status != 401 {
		t.Fatalf("expected final 401 response without error, got resp=%+v err=%v", resp, err)
	}
	if refreshCount.Load() != 1 || apiHits.Load() != 2 {
		t.Fatalf("expected at most 1 retry on persistent 401, got refresh=%d api=%d", refreshCount.Load(), apiHits.Load())
	}

	refreshCount.Store(0)
	apiHits.Store(0)
	resp, err = ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID:         "oauth-conc",
		URL:           oauthSrv.URL + "/forbidden",
		UseOAuthToken: true,
	})
	if err != nil || resp.Status != 403 {
		t.Fatalf("expected 403 passthrough, got resp=%+v err=%v", resp, err)
	}
	if refreshCount.Load() != 0 || apiHits.Load() != 1 {
		t.Fatalf("403 must not refresh or retry, got refresh=%d api=%d", refreshCount.Load(), apiHits.Load())
	}

	// 4. Failed token save must return error and never leak tokens in error text.
	failSavePolicy := policy
	failSavePolicy.SetRawSecret = func(_, _ string) error {
		curAT := expectedAccess.Load().(string)
		curRT := activeRefresh.Load().(string)
		return errors.New("keychain write failed for " + curAT + " " + curRT)
	}
	activeRefresh.Store("rt-savefail")
	secMu.Lock()
	bSave, _ := json.Marshal(extOAuthSession{
		AccessToken:   "at-old-secret",
		RefreshToken:  "rt-savefail",
		ExpiresAt:     time.Now().Unix() - 10,
		ClientID:      "cid-1",
		TokenEndpoint: oauthSrv.URL + "/token",
	})
	storedSecret = string(bSave)
	secMu.Unlock()
	if _, err := ExecuteExtFetch(context.Background(), failSavePolicy, ExtFetchRequest{
		ExtID:         "oauth-conc",
		URL:           oauthSrv.URL + "/api",
		UseOAuthToken: true,
	}); err == nil {
		t.Fatal("expected error when saving refreshed OAuth token fails")
	} else if strings.Contains(err.Error(), "at-next-") || strings.Contains(err.Error(), "rt-next-") || strings.Contains(err.Error(), "rt-savefail") {
		t.Fatalf("OAuth token leaked in save error: %v", err)
	}

	// 5. Missing credentials or refresh 400/401 -> status 401 response; 5xx / network error -> normal error.
	emptyPolicy := policy
	emptyPolicy.GetRawSecret = func(string) (string, error) { return "", nil }
	resp, err = ExecuteExtFetch(context.Background(), emptyPolicy, ExtFetchRequest{
		ExtID:         "oauth-conc",
		URL:           oauthSrv.URL + "/api",
		UseOAuthToken: true,
	})
	if err != nil || resp.Status != 401 {
		t.Fatalf("missing oauth_token should return status 401 response, got resp=%+v err=%v", resp, err)
	}

	cookieHits := 0
	cookieSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookieHits++
		w.WriteHeader(200)
	}))
	defer cookieSrv.Close()
	noCookiePolicy := emptyPolicy
	noCookiePolicy.Manifest.CookieDomains = []string{"127.0.0.1"}
	resp, err = ExecuteExtFetch(context.Background(), noCookiePolicy, ExtFetchRequest{
		ExtID:             "oauth-conc",
		URL:               cookieSrv.URL + "/me",
		UseSessionCookies: true,
	})
	if err != nil || resp.Status != 401 || cookieHits != 0 {
		t.Fatalf("missing session cookies should return 401 without hitting server, got resp=%+v err=%v hits=%d", resp, err, cookieHits)
	}

	statusPolicy := func(refreshStatus int, netErr error) ExtFetchPolicy {
		p := policy
		p.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if netErr != nil {
				return nil, netErr
			}
			return &http.Response{
				StatusCode: refreshStatus,
				Status:     http.StatusText(refreshStatus),
				Header:     make(http.Header),
				Body:       io.NopCloser(strings.NewReader(`{"error":"test"}`)),
				Request:    r,
			}, nil
		})
		b, _ := json.Marshal(extOAuthSession{
			AccessToken:   "at-expired",
			RefreshToken:  "rt-bad",
			ExpiresAt:     time.Now().Unix() - 10,
			ClientID:      "cid-1",
			TokenEndpoint: oauthSrv.URL + "/token",
		})
		p.GetRawSecret = func(key string) (string, error) {
			if key == "oauth_token" {
				return string(b), nil
			}
			return "", nil
		}
		return p
	}

	for _, rejStatus := range []int{http.StatusBadRequest, http.StatusUnauthorized} {
		resp, err := ExecuteExtFetch(context.Background(), statusPolicy(rejStatus, nil), ExtFetchRequest{
			ExtID:         "oauth-conc",
			URL:           oauthSrv.URL + "/api",
			UseOAuthToken: true,
		})
		if err != nil || resp == nil || resp.Status != 401 {
			t.Fatalf("refresh HTTP %d should yield status 401 response, got resp=%+v err=%v", rejStatus, resp, err)
		}
	}

	if resp, err := ExecuteExtFetch(context.Background(), statusPolicy(http.StatusBadGateway, nil), ExtFetchRequest{
		ExtID:         "oauth-conc",
		URL:           oauthSrv.URL + "/api",
		UseOAuthToken: true,
	}); err == nil || resp != nil {
		t.Fatalf("refresh HTTP 502 must throw normal error, got resp=%+v err=%v", resp, err)
	}

	if resp, err := ExecuteExtFetch(context.Background(), statusPolicy(0, errors.New("dial tcp: connection refused")), ExtFetchRequest{
		ExtID:         "oauth-conc",
		URL:           oauthSrv.URL + "/api",
		UseOAuthToken: true,
	}); err == nil || resp != nil {
		t.Fatalf("refresh network error must throw normal error, got resp=%+v err=%v", resp, err)
	}
}

func TestUserURLSettingAllowlistSubdomainDeniedAndNoCredentialExpansion(t *testing.T) {
	manifestRaw := json.RawMessage(`{
		"id": "custom-url-ext",
		"name": "Custom URL",
		"version": "1.0.0",
		"auth": {
			"type": "oauth",
			"loginUrl": "https://auth.official.example/login",
			"cookieDomains": ["auth.official.example"]
		},
		"settings": [
			{"id": "baseUrl", "type": "url", "default": "https://default.api.example/v1"},
			{"id": "enableFlag", "type": "boolean", "default": true}
		],
		"permissions": {
			"network": ["auth.official.example"]
		}
	}`)
	manifestPolicy, err := ParseExtManifestPolicy(manifestRaw)
	if err != nil {
		t.Fatalf("ParseExtManifestPolicy: %v", err)
	}

	var hits []string
	var lastCookie string
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		hits = append(hits, r.URL.String())
		lastCookie = r.Header.Get("Cookie")
		if r.URL.Host == "auth.official.example" && r.URL.Path == "/redir-custom" {
			return &http.Response{
				StatusCode: http.StatusFound,
				Header:     http.Header{"Location": []string{"https://custom.relay.example/landed"}},
				Body:       io.NopCloser(strings.NewReader("")),
				Request:    r,
			}, nil
		}
		if r.URL.Host == "auth.official.example" && r.URL.Path == "/redir-sub" {
			return &http.Response{
				StatusCode: http.StatusFound,
				Header:     http.Header{"Location": []string{"https://sub.custom.relay.example/landed"}},
				Body:       io.NopCloser(strings.NewReader("")),
				Request:    r,
			}, nil
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Status:     "200 OK",
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
			Request:    r,
		}, nil
	})

	secrets := map[string]string{
		"oauth_token": `{"accessToken":"tok-official"}`,
		"web_cookies": `[{"name":"sid","value":"cookie-official","domain":"auth.official.example"}]`,
	}
	policy := ExtFetchPolicy{
		ExtID:    "custom-url-ext",
		Enabled:  true,
		Manifest: manifestPolicy,
		Config:   map[string]string{"baseUrl": "https://custom.relay.example:8443/v1"},
		GetRawSecret: func(key string) (string, error) {
			return secrets[key], nil
		},
		Transport: transport,
	}

	// 1. User-configured URL host is allowed.
	resp, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID: "custom-url-ext",
		URL:   "https://custom.relay.example:8443/v1/models",
	})
	if err != nil || resp.Status != 200 {
		t.Fatalf("expected user-configured URL host allowed, got resp=%+v err=%v", resp, err)
	}

	// 2. Subdomain of user-configured URL host is NOT allowed.
	if _, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID: "custom-url-ext",
		URL:   "https://sub.custom.relay.example/v1/models",
	}); err == nil {
		t.Fatal("expected subdomain of user-configured URL host to be rejected")
	}

	// 3. Default URL host is allowed when user has not overridden it, and denied once overridden.
	if _, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID: "custom-url-ext",
		URL:   "https://default.api.example/v1/models",
	}); err == nil {
		t.Fatal("expected overridden default host to be denied")
	}
	defaultPolicy := policy
	defaultPolicy.Config = map[string]string{}
	if resp, err := ExecuteExtFetch(context.Background(), defaultPolicy, ExtFetchRequest{
		ExtID: "custom-url-ext",
		URL:   "https://default.api.example/v1/models",
	}); err != nil || resp.Status != 200 {
		t.Fatalf("expected default URL host allowed when config empty, got resp=%+v err=%v", resp, err)
	}

	// 4. Redirect to user-configured host succeeds; redirect to its subdomain is blocked by the same check.
	if resp, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID: "custom-url-ext",
		URL:   "https://auth.official.example/redir-custom",
	}); err != nil || resp.Status != 200 {
		t.Fatalf("expected redirect to configured host allowed, got resp=%+v err=%v", resp, err)
	}
	if _, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID: "custom-url-ext",
		URL:   "https://auth.official.example/redir-sub",
	}); err == nil {
		t.Fatal("expected redirect to subdomain of configured host to be denied")
	}

	// 5. OAuth token and web login cookies are NOT expanded to user-configured URL host.
	hitsBefore := len(hits)
	if _, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID:         "custom-url-ext",
		URL:           "https://custom.relay.example:8443/v1/steal",
		UseOAuthToken: true,
	}); err == nil {
		t.Fatal("expected OAuth token to user-configured baseUrl to be rejected")
	}
	if len(hits) != hitsBefore {
		t.Fatalf("OAuth request to user-configured baseUrl must not leave host, hits=%v", hits[hitsBefore:])
	}

	lastCookie = "sentinel"
	resp, err = ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID:             "custom-url-ext",
		URL:               "https://custom.relay.example:8443/v1/check-cookie",
		UseSessionCookies: true,
	})
	if err != nil || resp.Status != 200 {
		t.Fatalf("cookie request to custom host failed: resp=%+v err=%v", resp, err)
	}
	if lastCookie != "" {
		t.Fatalf("session cookies leaked to user-configured URL host: %q", lastCookie)
	}
}

func TestExecuteExtFetch_NilResponseRequest(t *testing.T) {
	var hits int
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		hits++
		if r.URL.Path == "/token" {
			t.Fatalf("unexpected OAuth refresh request when Response.Request is nil")
		}
		if r.URL.Path == "/unauth" {
			return &http.Response{
				StatusCode: http.StatusUnauthorized,
				Status:     "401 Unauthorized",
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"error":"expired"}`)),
			}, nil
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Status:     "200 OK",
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
		}, nil
	})

	tokJSON, _ := json.Marshal(extOAuthSession{
		AccessToken:   "tok-active",
		RefreshToken:  "rt-active",
		ExpiresAt:     time.Now().Unix() + 3600,
		ClientID:      "cid-1",
		TokenEndpoint: "https://api.nilreq.example/token",
	})
	policy := ExtFetchPolicy{
		ExtID:   "nil-req-ext",
		Enabled: true,
		ExtDir:  t.TempDir(),
		Manifest: ExtManifestPolicy{
			ID:       "nil-req-ext",
			Network:  []string{"api.nilreq.example"},
			LoginURL: "https://api.nilreq.example/login",
		},
		GetRawSecret: func(key string) (string, error) {
			if key == "oauth_token" {
				return string(tokJSON), nil
			}
			return "", nil
		},
		SetRawSecret: func(key, value string) error {
			t.Fatalf("unexpected SetRawSecret call when Response.Request is nil")
			return nil
		},
		Transport: transport,
	}

	resp, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID: "nil-req-ext",
		URL:   "https://api.nilreq.example/ok",
	})
	if err != nil || resp.Status != http.StatusOK || resp.BodyText != `{"ok":true}` {
		t.Fatalf("expected 200 with nil Response.Request, got resp=%+v err=%v", resp, err)
	}

	hitsBefore := hits
	resp, err = ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID:         "nil-req-ext",
		URL:           "https://api.nilreq.example/unauth",
		UseOAuthToken: true,
	})
	if err != nil {
		t.Fatalf("expected original 401 without error, got err=%v", err)
	}
	if resp.Status != http.StatusUnauthorized || resp.BodyText != `{"error":"expired"}` {
		t.Fatalf("expected original 401 response, got resp=%+v", resp)
	}
	if hits-hitsBefore != 1 {
		t.Fatalf("expected no retry when Response.Request is nil, got %d attempt(s)", hits-hitsBefore)
	}
}

func TestOAuthRefreshCompletesOnCancelAndWaitLockRemainsCancellable(t *testing.T) {
	extDir := t.TempDir()

	var refreshCount atomic.Int32
	var apiHits atomic.Int32
	var activeRefresh atomic.Value
	var expectedAccess atomic.Value
	activeRefresh.Store("rt-v1")
	expectedAccess.Store("at-v1")

	refreshStarted := make(chan struct{}, 2)
	refreshRelease := make(chan struct{})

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
			select {
			case <-refreshRelease:
			case <-r.Context().Done():
				return
			}
			if gotRT != wantRT {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
				return
			}
			refreshCount.Add(1)
			activeRefresh.Store("rt-v2")
			expectedAccess.Store("at-v2")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "at-v2",
				"refresh_token": "rt-v2",
				"expires_in":    3600,
			})
		case "/api":
			apiHits.Add(1)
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
	initialBytes, _ := json.Marshal(extOAuthSession{
		AccessToken:   "at-expired",
		RefreshToken:  "rt-v1",
		ExpiresAt:     time.Now().Unix() - 10,
		ClientID:      "cid-1",
		TokenEndpoint: srv.URL + "/token",
	})
	storedSecret := string(initialBytes)

	var saveCtxWasCancelled atomic.Bool
	policy := ExtFetchPolicy{
		ExtID:   "oauth-cancel",
		Enabled: true,
		ExtDir:  extDir,
		Manifest: ExtManifestPolicy{
			ID:       "oauth-cancel",
			Network:  []string{"127.0.0.1"},
			LoginURL: srv.URL + "/login",
		},
		GetRawSecret: func(key string) (string, error) {
			if key != "oauth_token" {
				return "", nil
			}
			secMu.Lock()
			defer secMu.Unlock()
			return storedSecret, nil
		},
		SetRawSecretContext: func(saveCtx context.Context, key, value string) error {
			if saveCtx.Err() != nil {
				saveCtxWasCancelled.Store(true)
				return saveCtx.Err()
			}
			if key != "oauth_token" {
				return nil
			}
			secMu.Lock()
			storedSecret = value
			secMu.Unlock()
			return nil
		},
	}

	// 1. Start refresh, then cancel caller mid-refresh.
	ctx1, cancel1 := context.WithCancel(context.Background())
	call1Err := make(chan error, 1)
	go func() {
		_, err := ExecuteExtFetch(ctx1, policy, ExtFetchRequest{
			ExtID:         "oauth-cancel",
			URL:           srv.URL + "/api",
			UseOAuthToken: true,
		})
		call1Err <- err
	}()

	select {
	case <-refreshStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("OAuth refresh did not start")
	}

	// While call1 holds the refresh lock, a waiter trying to acquire the lock must remain cancellable.
	waitCtx, cancelWait := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancelWait()
	waitStart := time.Now()
	_, waitErr := ExecuteExtFetch(waitCtx, policy, ExtFetchRequest{
		ExtID:         "oauth-cancel",
		URL:           srv.URL + "/api",
		UseOAuthToken: true,
	})
	if !errors.Is(waitErr, context.DeadlineExceeded) {
		t.Fatalf("expected waiting caller to cancel while waiting for lock, got %v", waitErr)
	}
	if time.Since(waitStart) > 500*time.Millisecond {
		t.Fatalf("lock waiter did not cancel promptly: %v", time.Since(waitStart))
	}

	// Cancel call1 while /token is still blocked, then release /token.
	cancel1()
	close(refreshRelease)

	select {
	case err := <-call1Err:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected cancelled caller to receive context.Canceled, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("call1 did not return after refresh completed")
	}

	if saveCtxWasCancelled.Load() {
		t.Fatal("SetRawSecretContext received a cancelled context during detached OAuth refresh")
	}
	if apiHits.Load() != 0 {
		t.Fatalf("cancelled caller should not invoke resource API, got %d hits", apiHits.Load())
	}

	// Verify rotated token was persisted.
	secMu.Lock()
	var saved extOAuthSession
	_ = json.Unmarshal([]byte(storedSecret), &saved)
	secMu.Unlock()
	if saved.AccessToken != "at-v2" || saved.RefreshToken != "rt-v2" {
		t.Fatalf("expected rotated tokens saved despite cancel, got %+v", saved)
	}

	// 2. Subsequent call directly uses the saved new token and server only refreshed once.
	resp, err := ExecuteExtFetch(context.Background(), policy, ExtFetchRequest{
		ExtID:         "oauth-cancel",
		URL:           srv.URL + "/api",
		UseOAuthToken: true,
	})
	if err != nil {
		t.Fatalf("subsequent call with saved token failed: %v", err)
	}
	if resp.Status != http.StatusOK || !strings.Contains(resp.BodyText, `"auth":"Bearer at-v2"`) {
		t.Fatalf("expected subsequent call to use new token at-v2, got status=%d body=%s", resp.Status, resp.BodyText)
	}
	if got := refreshCount.Load(); got != 1 {
		t.Fatalf("expected server refresh count == 1, got %d", got)
	}
}

func TestExtListLoadedPreservesModelControls(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	extDir := filepath.Join(tmp, "extensions")
	extPkgDir := filepath.Join(extDir, "ctrl-ext")
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(extPkgDir, 0o755); err != nil {
		t.Fatal(err)
	}

	manifestJSON := `{
		"schemaVersion": 1,
		"id": "ctrl-ext",
		"name": "Ctrl Ext",
		"version": "1.0.0",
		"entry": "connector.js",
		"contributes": {
			"provider": { "id": "ctrl-ext", "name": "Ctrl Ext" },
			"models": [
				{
					"id": "m1",
					"name": "Model 1",
					"controls": [
						{
							"id": "style",
							"label": "风格",
							"type": "picker",
							"default": "photo",
							"options": ["photo", { "value": "anime", "label": "动漫" }]
						},
						{
							"id": "detail",
							"label": "细节",
							"type": "slider",
							"placement": "advanced",
							"min": 1,
							"max": 10,
							"default": 5,
							"visibleWhen": { "style": "anime" }
						}
					]
				}
			]
		}
	}`
	if err := os.WriteFile(filepath.Join(extPkgDir, "manifest.json"), []byte(manifestJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extPkgDir, "connector.js"), []byte(`module.exports = {};`), 0o644); err != nil {
		t.Fatal(err)
	}
	regJSON := `{"extensions":[{"manifest":` + manifestJSON + `,"enabled":true,"installDir":"` + filepath.ToSlash(extPkgDir) + `"}]}`
	if err := os.WriteFile(filepath.Join(extDir, "extensions.json"), []byte(regJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := NewHostService(Options{
		ConfigDir: cfgDir,
		Secrets:   &memSecrets{data: map[string][]byte{}},
	})
	if err != nil {
		t.Fatal(err)
	}
	resp, err := svc.ExtListLoaded()
	if err != nil {
		t.Fatalf("ExtListLoaded: %v", err)
	}
	if len(resp.Extensions) != 1 || len(resp.Extensions[0].Models) != 1 {
		t.Fatalf("unexpected loaded extensions: %+v", resp.Extensions)
	}
	wantCtrls := []map[string]any{
		{
			"id":      "style",
			"label":   "风格",
			"type":    "picker",
			"default": "photo",
			"options": []any{"photo", map[string]any{"value": "anime", "label": "动漫"}},
		},
		{
			"id":          "detail",
			"label":       "细节",
			"type":        "slider",
			"placement":   "advanced",
			"min":         float64(1),
			"max":         float64(10),
			"default":     float64(5),
			"visibleWhen": map[string]any{"style": "anime"},
		},
	}
	ctrls := resp.Extensions[0].Models[0].Controls
	if !reflect.DeepEqual(ctrls, wantCtrls) {
		t.Fatalf("ExtListLoaded altered model controls:\ngot:  %#v\nwant: %#v", ctrls, wantCtrls)
	}

	// Shared ParseModelControlsJSON drops entire list when count or total size cap is exceeded.
	overCount := make([]any, MaxModelControlsCount+1)
	for i := range overCount {
		overCount[i] = map[string]any{"id": fmt.Sprintf("k%d", i), "type": "toggle"}
	}
	if raw, err := json.Marshal(overCount); err != nil || ParseModelControlsJSON(raw) != nil {
		t.Fatalf("expected over-count controls to be dropped entirely (err=%v)", err)
	}
	overBytes := []any{
		map[string]any{"id": "small", "type": "toggle"},
		map[string]any{"id": "big", "type": "textfield", "default": strings.Repeat("x", MaxModelControlsBytes+1)},
	}
	if raw, err := json.Marshal(overBytes); err != nil || ParseModelControlsJSON(raw) != nil {
		t.Fatalf("expected over-size controls to be dropped entirely (err=%v)", err)
	}
}
