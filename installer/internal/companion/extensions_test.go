package companion

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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
