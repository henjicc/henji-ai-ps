package nativeui

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
)

func TestHostSnapshotUnmarshalFromRealHeadlessRuntime(t *testing.T) {
	bundlePath := filepath.Join("..", "..", "build", "companion-headless", "host-bundle.js")
	dllPath := filepath.Join("..", "..", "build", "qjs", "henji_qjs.dll")
	bundleBytes, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Skipf("host-bundle.js not built: %v", err)
	}

	tmp := t.TempDir()
	hostSvc, err := companion.NewHostService(companion.Options{
		ConfigDir: tmp,
		DataDir:   filepath.Join(tmp, "data"),
		TempDir:   filepath.Join(tmp, "temp"),
		Locale:    "zh-CN",
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer hostSvc.Cleanup()

	snapCh := make(chan jsruntime.UIMessage, 8)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	rt, err := jsruntime.Start(ctx, jsruntime.Config{
		HostService: hostSvc,
		BundleJS:    bundleBytes,
		DLLPath:     dllPath,
		CacheDir:    filepath.Join(tmp, "cache"),
		LogFunc: func(level, msg string) {
			t.Logf("[JS %s] %s", level, msg)
		},
		OnUIMessage: func(msg jsruntime.UIMessage) {
			t.Logf("[UIMessage] kind=%s len=%d", msg.Kind, len(msg.Payload))
			if msg.Kind == "snapshot" {
				select {
				case snapCh <- msg:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("jsruntime.Start: %v", err)
	}
	defer rt.Close()

	select {
	case msg := <-snapCh:
		var snap HostSnapshot
		if err := json.Unmarshal(msg.Payload, &snap); err != nil {
			t.Fatalf("HostSnapshot json.Unmarshal failed: %v\npayload=%.500s", err, string(msg.Payload))
		}
		t.Logf("HostSnapshot OK: version=%s models=%d tools=%d tasks=%d",
			snap.PluginVersion, len(snap.AllModels), len(snap.Tools), len(snap.Tasks))
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for initial HostSnapshot from headless runtime")
	}
}
