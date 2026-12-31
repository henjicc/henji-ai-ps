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

func TestExtListLoadedSecretsAndPermissionCheckedFetch(t *testing.T) {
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

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"cookie":"` + r.Header.Get("Cookie") + `","ok":true}`))
	}))
	defer srv.Close()

	manifestJSON := `{"schemaVersion":1,"id":"demo-ext","name":"Demo Ext","version":"1.0.0","entry":"connector.js","auth":{"cookieDomains":["127.0.0.1"]},"permissions":{"network":["localhost"]}}`
	if err := os.WriteFile(filepath.Join(extPkgDir, "manifest.json"), []byte(manifestJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extPkgDir, "connector.js"), []byte(`module.exports = { ping: () => "pong" };`), 0o644); err != nil {
		t.Fatal(err)
	}
	regJSON := `{"extensions":[{"manifest":` + manifestJSON + `,"enabled":true,"installDir":"` + filepath.ToSlash(extPkgDir) + `"}]}`
	if err := os.WriteFile(filepath.Join(extDir, "extensions.json"), []byte(regJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, "prefs.json"), []byte(`{"ext_cfg_demo-ext":"{\"baseUrl\":\"https://example.com\"}"}`), 0o644); err != nil {
		t.Fatal(err)
	}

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

	// 1. Scoped secrets cannot cross-read or leak.
	if err := svc.ExtSetSecret("demo-ext", "apiKey", "sk-secret-123"); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.ExtGetSecret("demo-ext", "apiKey"); err != nil || got != "sk-secret-123" {
		t.Fatalf("ExtGetSecret = %q, err=%v", got, err)
	}
	if got, _ := svc.ExtGetSecret("other-ext", "apiKey"); got != "" {
		t.Fatalf("cross-extension secret read leaked: %q", got)
	}
	// Host-managed secrets cannot be read or written via ExtGetSecret/ExtSetSecret.
	for _, reserved := range []string{"oauth_token", "web_cookies", "OAUTH_TOKEN", "Web_Cookies"} {
		if err := svc.ExtSetSecret("demo-ext", reserved, "evil"); err == nil {
			t.Fatalf("expected ExtSetSecret(%q) to be denied", reserved)
		}
		if _, err := svc.ExtGetSecret("demo-ext", reserved); err == nil {
			t.Fatalf("expected ExtGetSecret(%q) to be denied", reserved)
		}
	}
	if err := svc.extSetSecretRaw("demo-ext", "web_cookies", `[{"name":"sid","value":"abc","domain":"127.0.0.1"}]`); err != nil {
		t.Fatal(err)
	}

	// 2. ExtListLoaded returns manifest + code + config + webSession status.
	loaded, err := svc.ExtListLoaded()
	if err != nil {
		t.Fatalf("ExtListLoaded: %v", err)
	}
	if len(loaded.Extensions) != 1 || loaded.Extensions[0].ID != "demo-ext" {
		t.Fatalf("unexpected loaded extensions: %+v", loaded.Extensions)
	}
	if loaded.Extensions[0].Config["baseUrl"] != "https://example.com" || !loaded.Extensions[0].HasWebSession {
		t.Fatalf("expected config & webSession hydrated: %+v", loaded.Extensions[0])
	}

	// 3. ExtFetch succeeds on declared localhost and injects session cookies.
	resp, err := svc.ExtFetch(context.Background(), ExtFetchRequest{
		ExtID:             "demo-ext",
		URL:               srv.URL + "/test",
		UseSessionCookies: true,
	})
	if err != nil {
		t.Fatalf("ExtFetch allowed localhost failed: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(resp.BodyText), &parsed); err != nil || parsed["cookie"] != "sid=abc" {
		t.Fatalf("unexpected ExtFetch response: %s", resp.BodyText)
	}

	// 4. ExtFetch blocks undeclared domain.
	_, err = svc.ExtFetch(context.Background(), ExtFetchRequest{
		ExtID: "demo-ext",
		URL:   "https://forbidden.example.com/data",
	})
	if err == nil || !strings.Contains(err.Error(), "未声明") {
		t.Fatalf("expected permission denial error, got: %v", err)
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

	// 7. Disabled extension cannot send requests (both ExecuteExtFetch and HostService.ExtFetch).
	disabledPolicy := basePolicy
	disabledPolicy.Enabled = false
	if _, err := ExecuteExtFetch(context.Background(), disabledPolicy, ExtFetchRequest{
		ExtID: "cred-ext",
		URL:   primarySrv.URL + "/ping",
	}); err == nil {
		t.Fatal("expected disabled extension ExecuteExtFetch to fail")
	}

	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "companion")
	extDir := filepath.Join(tmp, "extensions")
	extPkgDir := filepath.Join(extDir, "disabled-ext")
	_ = os.MkdirAll(cfgDir, 0o755)
	_ = os.MkdirAll(extPkgDir, 0o755)
	mJSON := `{"schemaVersion":1,"id":"disabled-ext","name":"Disabled","version":"1.0.0","permissions":{"network":["*"]}}`
	_ = os.WriteFile(filepath.Join(extPkgDir, "manifest.json"), []byte(mJSON), 0o644)
	_ = os.WriteFile(filepath.Join(extDir, "extensions.json"), []byte(`{"extensions":[{"manifest":`+mJSON+`,"enabled":false}]}`), 0o644)
	svc, err := NewHostService(Options{
		ConfigDir: cfgDir,
		DataDir:   filepath.Join(tmp, "data"),
		TempDir:   filepath.Join(tmp, "tmp"),
		HomeDir:   tmp,
		Secrets:   &memSecrets{data: map[string][]byte{}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Cleanup()
	if _, err := svc.ExtFetch(context.Background(), ExtFetchRequest{
		ExtID: "disabled-ext",
		URL:   primarySrv.URL + "/ping",
	}); err == nil || !strings.Contains(err.Error(), "停用") {
		t.Fatalf("expected disabled extension error from HostService.ExtFetch, got: %v", err)
	}
}
