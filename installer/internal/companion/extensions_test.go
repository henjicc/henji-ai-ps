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

	manifestJSON := `{"schemaVersion":1,"id":"demo-ext","name":"Demo Ext","version":"1.0.0","entry":"connector.js","permissions":{"network":["localhost"]}}`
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
	_ = svc.ExtSetSecret("demo-ext", "web_cookies", `[{"name":"sid","value":"abc","domain":"127.0.0.1"}]`)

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
