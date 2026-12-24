package companion

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo"

	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
)

type memSecrets struct {
	data map[string][]byte
}

func (m *memSecrets) Get(key string) ([]byte, error) {
	v, ok := m.data[key]
	if !ok {
		return nil, mygo.ErrSecretNotFound
	}
	return append([]byte(nil), v...), nil
}

func (m *memSecrets) Set(key string, value []byte) error {
	m.data[key] = append([]byte(nil), value...)
	return nil
}

func (m *memSecrets) Delete(key string) error {
	if _, ok := m.data[key]; !ok {
		return mygo.ErrSecretNotFound
	}
	delete(m.data, key)
	return nil
}

func TestHostServicePrefsSecretsAndSandboxFS(t *testing.T) {
	root := t.TempDir()
	sec := &memSecrets{data: map[string][]byte{}}
	svc, err := NewHostService(Options{
		ConfigDir:          filepath.Join(root, "cfg"),
		DataDir:            filepath.Join(root, "cfg", "data"),
		TempDir:            filepath.Join(root, "tmp"),
		SharedInstallerDir: filepath.Join(root, "HenjiAI-PS-Installer"),
		HomeDir:            root,
		Secrets:            sec,
		EmitStatus:         func(BridgeStatus) {},
		EmitPsEvent:        func(PsEventPayload) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Cleanup()

	// 1. Prefs persist across restarts.
	if err := svc.PrefSet("ui_language", "zh"); err != nil {
		t.Fatal(err)
	}
	svc2, err := NewHostService(Options{
		ConfigDir:          filepath.Join(root, "cfg"),
		DataDir:            filepath.Join(root, "cfg", "data"),
		TempDir:            filepath.Join(root, "tmp2"),
		SharedInstallerDir: filepath.Join(root, "HenjiAI-PS-Installer"),
		HomeDir:            root,
		Secrets:            sec,
		EmitStatus:         func(BridgeStatus) {},
		EmitPsEvent:        func(PsEventPayload) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc2.Cleanup()
	if got := svc2.Init().Prefs["ui_language"]; got != "zh" {
		t.Fatalf("persisted pref = %q, want zh", got)
	}

	// 2. Secrets never write values to disk and support Clear.
	secretVal := base64.StdEncoding.EncodeToString([]byte("sk-super-secret"))
	if err := svc.SecretSet("api_key_kie", secretVal); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.SecretGet("api_key_kie"); err != nil || got != secretVal {
		t.Fatalf("SecretGet = %q, %v", got, err)
	}
	keyIndexRaw, err := os.ReadFile(filepath.Join(root, "cfg", "secret-keys.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(keyIndexRaw), "sk-super-secret") {
		t.Fatal("secret value leaked into secret-keys.json")
	}
	if err := svc.SecretClear(); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.SecretGet("api_key_kie"); err != nil || got != "" {
		t.Fatalf("after clear SecretGet = %q, %v", got, err)
	}

	// 3. Sandbox FS allows DataDir and blocks escape outside sandbox.
	fileInfo, err := svc.FsCreateFile(svc.dataDir, "hello.txt", true)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.FsWriteText(fileInfo.NativePath, "world", false); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.FsReadText(fileInfo.NativePath); err != nil || got != "world" {
		t.Fatalf("FsReadText = %q, %v", got, err)
	}
	outside := filepath.Join(root, "outside.txt")
	_ = os.WriteFile(outside, []byte("secret"), 0o600)
	if _, err := svc.FsReadText(outside); err == nil {
		t.Fatal("expected sandbox error reading outside file")
	}
	if err := svc.FsDelete(svc.dataDir); err == nil {
		t.Fatal("expected refusal deleting sandbox root")
	}

	// 4. OpenExternal rejects non-https URLs.
	if err := svc.OpenExternal("file:///C:/Windows/win.ini"); err == nil {
		t.Fatal("expected OpenExternal to reject file:// url")
	}
	if err := svc.OpenExternal("javascript:alert(1)"); err == nil {
		t.Fatal("expected OpenExternal to reject javascript: url")
	}
}

func TestParseBridgeEventAndFormatHelpers(t *testing.T) {
	name, desc := parseBridgeEvent("select")
	if name != "select" || desc != nil {
		t.Fatalf("plain event got (%q, %v)", name, desc)
	}
	rich := `{"event":"crop","descriptor":{"to":{"top":{"_unit":"pixelsUnit","_value":-50},"left":{"_unit":"pixelsUnit","_value":0},"bottom":{"_unit":"pixelsUnit","_value":600},"right":{"_unit":"pixelsUnit","_value":900}},"angle":{"_unit":"angleUnit","_value":0},"delete":false}}`
	name, desc = parseBridgeEvent(rich)
	if name != "crop" || desc == nil || desc["to"] == nil {
		t.Fatalf("rich crop event got (%q, %+v)", name, desc)
	}
	if !isWebpFile("a.webp", nil) || !isWebpFile("x.bin", []byte("RIFF\x00\x00\x00\x00WEBP")) {
		t.Fatal("expected WebP detection by extension and magic bytes")
	}
	if !isSvgOrEmptyPath("icon.SVG") || isSvgOrEmptyPath("photo.png") {
		t.Fatal("unexpected isSvgOrEmptyPath result")
	}
}

func TestWindowStatePersistenceSelectionCacheAndReconnectSignal(t *testing.T) {
	base := t.TempDir()
	svc, err := NewHostService(Options{
		ConfigDir:          filepath.Join(base, "cfg"),
		DataDir:            filepath.Join(base, "data"),
		TempDir:            filepath.Join(base, "tmp"),
		SharedInstallerDir: filepath.Join(base, "shared"),
		Secrets:            &memSecrets{data: map[string][]byte{}},
		EmitStatus:         func(BridgeStatus) {},
		EmitPsEvent:        func(PsEventPayload) {},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer svc.Cleanup()

	want := follow.WindowState{
		Width:       420,
		Height:      760,
		X:           1480,
		Y:           120,
		HasPos:      true,
		DockEdge:    follow.EdgeRight,
		DockInside:  true,
		DockOffsetY: 60,
	}
	svc.SaveWindowState(want)
	got := svc.LoadWindowState()
	if got != want {
		t.Fatalf("LoadWindowState = %+v, want %+v", got, want)
	}

	if !isSelectionOnlyEvent("expand") || isSelectionOnlyEvent("make") {
		t.Fatalf("unexpected selection-only classification")
	}
	if bridgeEventPriority("open") <= bridgeEventPriority("set") ||
		bridgeEventPriority("set") <= bridgeEventPriority("hostFocusChanged") ||
		bridgeEventPriority("open") <= bridgeEventPriority("MRUFileListChanged") {
		t.Fatalf("unexpected bridgeEventPriority ordering: open=%d set=%d focus=%d",
			bridgeEventPriority("open"), bridgeEventPriority("set"), bridgeEventPriority("hostFocusChanged"))
	}
	prev := map[string]any{
		"activeDocumentId": 10,
		"documents": []any{
			map[string]any{"id": 10, "layers": []any{map[string]any{"id": 1, "name": "BG"}}},
		},
	}
	next := map[string]any{
		"activeDocumentId": 10,
		"documents": []any{
			map[string]any{"id": 10, "layers": []any{}},
		},
	}
	mergeCachedLayersIntoState(next, prev)
	docs := next["documents"].([]any)
	layers := docs[0].(map[string]any)["layers"].([]any)
	if len(layers) != 1 {
		t.Fatalf("expected cached layer tree to be preserved, got %d layers", len(layers))
	}

	// ReconnectBridge should never block even if called repeatedly.
	svc.ReconnectBridge()
	svc.ReconnectBridge()
	select {
	case <-svc.reconnectCh:
	default:
		t.Fatalf("expected reconnectCh to be signaled")
	}

	// Regression guard: DesktopAPI must bind cleanly via mygo.BindAs without panicking on non-JSON params.
	mygo.BindAs("DesktopHostTest", svc.API())
}
