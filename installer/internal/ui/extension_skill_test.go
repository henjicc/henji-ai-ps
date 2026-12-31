package ui

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
	"github.com/henjicc/henji-ai-ps/installer/internal/exthost"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func loadSkillTestQuickJS(t *testing.T) *jsruntime.NativeLib {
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
		t.Skipf("%s not found (%s); build quickjs native library first", libName, dllPath)
	}
	lib, err := jsruntime.LoadNativeLib(dllPath, nil, t.TempDir())
	if err != nil {
		t.Fatalf("LoadNativeLib: %v", err)
	}
	return lib
}

func extractFencedBlockAfterHeading(doc, heading, lang string) (string, bool) {
	idx := strings.Index(doc, heading)
	if idx < 0 {
		return "", false
	}
	rest := doc[idx+len(heading):]
	re := regexp.MustCompile("(?s)```" + regexp.QuoteMeta(lang) + "\\r?\\n(.*?)\\r?\\n```")
	m := re.FindStringSubmatch(rest)
	if len(m) < 2 {
		return "", false
	}
	return strings.TrimSpace(m[1]), true
}

func TestExtensionSkillExampleManifestAndIsolatedExecution(t *testing.T) {
	manifestJSON, ok := extractFencedBlockAfterHeading(extensionSkillPromptTemplate, "### `manifest.json`", "json")
	if !ok {
		t.Fatal("failed to extract example manifest.json code block from extension_skill.md")
	}
	connectorJS, ok := extractFencedBlockAfterHeading(extensionSkillPromptTemplate, "### `connector.js`", "js")
	if !ok {
		t.Fatal("failed to extract example connector.js code block from extension_skill.md")
	}

	// 1. Validate manifest through real .hjps archive inspection.
	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, &testMemSecrets{data: map[string][]byte{}})
	archivePath := makeTestHJPSArchive(t, tmp, "skill-example.hjps", manifestJSON, connectorJS)

	preview, err := store.InspectArchive(archivePath)
	if err != nil {
		t.Fatalf("InspectArchive failed for skill example: %v", err)
	}
	for _, host := range preview.Manifest.Permissions.Network {
		if strings.TrimSpace(host) == "*" {
			t.Fatalf("skill example manifest must not declare wildcard network permission")
		}
	}

	// 2. Load and execute the exact example code in an isolated QuickJS runtime with stubbed HTTP.
	lib := loadSkillTestQuickJS(t)
	apiKey := "sk-demo-valid"
	tinyPNG := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
		0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
		0x42, 0x60, 0x82,
	}

	jsonResp := func(status int, body string) *http.Response {
		return &http.Response{
			StatusCode: status,
			Status:     http.StatusText(status),
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}
	}

	downloadedImage := false
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method == http.MethodGet && r.URL.Path == "/v1/files/out.png" {
			downloadedImage = true
			if auth := r.Header.Get("Authorization"); auth != "" {
				t.Errorf("example image download request must not send Authorization header, got %q", auth)
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Status:     "200 OK",
				Header:     http.Header{"Content-Type": []string{"image/png"}},
				Body:       io.NopCloser(bytes.NewReader(tinyPNG)),
			}, nil
		}
		if r.Header.Get("Authorization") != "Bearer sk-demo-valid" {
			return jsonResp(http.StatusUnauthorized, `{"error":"unauthorized"}`), nil
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			return jsonResp(http.StatusOK, `{"models":[{"id":"demo-v2","name":"Demo V2","kind":"image"},{"id":"demo-up","name":"Demo Upscale","kind":"upscale"}]}`), nil
		case r.Method == http.MethodGet && r.URL.Path == "/v1/account/balance":
			return jsonResp(http.StatusOK, `{"balance":128}`), nil
		case r.Method == http.MethodPost && r.URL.Path == "/v1/tasks":
			return jsonResp(http.StatusOK, `{"taskId":"job-1"}`), nil
		case r.Method == http.MethodGet && r.URL.Path == "/v1/tasks/job-1":
			return jsonResp(http.StatusOK, `{"status":"succeeded","images":["https://api.example.com/v1/files/out.png"]}`), nil
		default:
			return jsonResp(http.StatusNotFound, `{"error":"not found"}`), nil
		}
	})

	mgr := exthost.NewManager(exthost.ManagerOptions{
		ExtDir:    extDir,
		Lib:       lib,
		Transport: transport,
		GetSecret: func(_ context.Context, _, key string) (string, error) {
			if strings.EqualFold(key, "apiKey") {
				return apiKey, nil
			}
			return "", nil
		},
	})
	defer mgr.Close()

	spec := exthost.ExtensionSpec{
		ID:       preview.Manifest.ID,
		Version:  preview.Manifest.Version,
		Manifest: json.RawMessage(manifestJSON),
		Code:     connectorJS,
		Enabled:  true,
	}

	// listModels via RefreshModels
	cache, err := mgr.RefreshModels(context.Background(), spec)
	if err != nil {
		t.Fatalf("RefreshModels failed: %v", err)
	}
	if len(cache.Models) != 2 || cache.Models[0].ID != "demo-v2" || cache.Models[1].Kind != "upscale" {
		t.Fatalf("unexpected dynamic models: %+v", cache.Models)
	}

	// runProviderAction success
	actRaw, err := mgr.Invoke(context.Background(), spec, "runProviderAction", json.RawMessage(`["balance"]`))
	if err != nil {
		t.Fatalf("runProviderAction(balance) failed: %v", err)
	}
	var actRes struct {
		Success     bool `json:"success"`
		AuthExpired bool `json:"authExpired"`
		Details     []struct {
			Label string `json:"label"`
			Value string `json:"value"`
		} `json:"details"`
	}
	if err := json.Unmarshal(actRaw, &actRes); err != nil {
		t.Fatalf("unmarshal runProviderAction: %v", err)
	}
	if !actRes.Success || len(actRes.Details) == 0 || actRes.Details[0].Value != "128" {
		t.Fatalf("unexpected runProviderAction result: %s", string(actRaw))
	}

	// generateImage (submit -> poll -> download temporary URL to PNG data URL)
	genRaw, err := mgr.Invoke(
		context.Background(),
		spec,
		"generateImage",
		json.RawMessage(`[{"modelId":"demo-v2","task":"image","prompt":"a red apple","aspectRatio":"1:1","inputImages":[]}]`),
	)
	if err != nil {
		t.Fatalf("generateImage failed: %v", err)
	}
	var images []string
	if err := json.Unmarshal(genRaw, &images); err != nil {
		t.Fatalf("unmarshal generateImage output: %v", err)
	}
	if len(images) != 1 || !strings.HasPrefix(images[0], "data:image/png;base64,") {
		t.Fatalf("expected PNG data URL from generateImage, got %v", images)
	}
	if !downloadedImage {
		t.Fatal("expected example generateImage to download the temporary image URL")
	}

	// runProviderAction with invalid key must report structured authExpired: true on HTTP 401
	apiKey = "sk-expired"
	expRaw, err := mgr.Invoke(context.Background(), spec, "runProviderAction", json.RawMessage(`["balance"]`))
	if err != nil {
		t.Fatalf("runProviderAction(401) failed: %v", err)
	}
	actRes = struct {
		Success     bool `json:"success"`
		AuthExpired bool `json:"authExpired"`
		Details     []struct {
			Label string `json:"label"`
			Value string `json:"value"`
		} `json:"details"`
	}{}
	if err := json.Unmarshal(expRaw, &actRes); err != nil {
		t.Fatalf("unmarshal 401 action result: %v", err)
	}
	if actRes.Success || !actRes.AuthExpired {
		t.Fatalf("expected authExpired=true on 401, got %s", string(expRaw))
	}
}

func TestOpenAICompatibleExtensionManifestAndIsolatedExecution(t *testing.T) {
	extDirSrc, err := filepath.Abs(filepath.Join("..", "..", "..", "extensions", "openai-compatible"))
	if err != nil {
		t.Fatal(err)
	}
	manifestBytes, err := os.ReadFile(filepath.Join(extDirSrc, "manifest.json"))
	if err != nil {
		t.Fatalf("read openai-compatible manifest.json: %v", err)
	}
	codeBytes, err := os.ReadFile(filepath.Join(extDirSrc, "connector.js"))
	if err != nil {
		t.Fatalf("read openai-compatible connector.js: %v", err)
	}

	var rawMap map[string]any
	if err := json.Unmarshal(manifestBytes, &rawMap); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	if _, hasTrust := rawMap["trust"]; hasTrust {
		t.Fatal("openai-compatible manifest must not contain deprecated trust field")
	}

	tmp := t.TempDir()
	extDir := filepath.Join(tmp, "extensions")
	store := companionsync.NewStore(filepath.Join(tmp, "companion"), extDir, &testMemSecrets{data: map[string][]byte{}})
	archivePath := makeTestHJPSArchive(t, tmp, "openai-compatible.hjps", string(manifestBytes), string(codeBytes))
	preview, err := store.InspectArchive(archivePath)
	if err != nil {
		t.Fatalf("InspectArchive failed: %v", err)
	}
	if len(preview.Manifest.Permissions.Network) != 1 || preview.Manifest.Permissions.Network[0] != "api.openai.com" {
		t.Fatalf("expected openai-compatible permissions.network to be [api.openai.com], got %v", preview.Manifest.Permissions.Network)
	}
	if len(preview.Manifest.Contributes.Models) == 0 || preview.Manifest.Contributes.Models[0].Kind != exthost.ModelKindImage {
		t.Fatalf("expected openai-compatible model kind=%q, got %+v", exthost.ModelKindImage, preview.Manifest.Contributes.Models)
	}

	lib := loadSkillTestQuickJS(t)
	apiKey := "sk-valid"
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/v1/images/generations" {
			return &http.Response{
				StatusCode: http.StatusNotFound,
				Status:     "404 Not Found",
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"error":{"message":"not found"}}`)),
			}, nil
		}
		if r.Header.Get("Authorization") != "Bearer sk-valid" {
			return &http.Response{
				StatusCode: http.StatusUnauthorized,
				Status:     "401 Unauthorized",
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"error":{"message":"bad key"}}`)),
			}, nil
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Status:     "200 OK",
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"data":[{"url":"https://api.openai.com/v1/out.png"}]}`)),
		}, nil
	})

	mgr := exthost.NewManager(exthost.ManagerOptions{
		ExtDir:    extDir,
		Lib:       lib,
		Transport: transport,
		GetSecret: func(_ context.Context, _, key string) (string, error) {
			if strings.EqualFold(key, "apiKey") {
				return apiKey, nil
			}
			return "", nil
		},
	})
	defer mgr.Close()

	spec := exthost.ExtensionSpec{
		ID:       preview.Manifest.ID,
		Version:  preview.Manifest.Version,
		Manifest: json.RawMessage(manifestBytes),
		Code:     string(codeBytes),
		Enabled:  true,
	}

	out, err := mgr.Invoke(
		context.Background(),
		spec,
		"generateImage",
		json.RawMessage(`[{"modelId":"custom-image","task":"image","prompt":"a red cube","aspectRatio":"16:9"}]`),
	)
	if err != nil {
		t.Fatalf("generateImage failed: %v", err)
	}
	var urls []string
	if err := json.Unmarshal(out, &urls); err != nil {
		t.Fatalf("unmarshal output: %v", err)
	}
	if len(urls) != 1 || urls[0] != "https://api.openai.com/v1/out.png" {
		t.Fatalf("unexpected output: %v", urls)
	}

	apiKey = "sk-invalid"
	if _, err := mgr.Invoke(
		context.Background(),
		spec,
		"generateImage",
		json.RawMessage(`[{"modelId":"custom-image","task":"image","prompt":"a red cube"}]`),
	); err == nil {
		t.Fatal("expected error on HTTP 401")
	}
}
