package nativeui

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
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

func startFakeBridgeForSnapshotTest(t *testing.T, fullStateJSON string) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "hb-nativeui-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	ln, err := net.Listen("unix", filepath.Join(dir, "1.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	writeFrame := func(w io.Writer, kind byte, id uint32, payload []byte) error {
		var hdr [9]byte
		binary.LittleEndian.PutUint32(hdr[0:4], uint32(5+len(payload)))
		hdr[4] = kind
		binary.LittleEndian.PutUint32(hdr[5:9], id)
		if _, err := w.Write(hdr[:]); err != nil {
			return err
		}
		if len(payload) == 0 {
			return nil
		}
		_, err := w.Write(payload)
		return err
	}
	readFrame := func(r io.Reader) (byte, uint32, []byte, error) {
		var sz [4]byte
		if _, err := io.ReadFull(r, sz[:]); err != nil {
			return 0, 0, nil, err
		}
		body := make([]byte, binary.LittleEndian.Uint32(sz[:]))
		if _, err := io.ReadFull(r, body); err != nil {
			return 0, 0, nil, err
		}
		return body[0], binary.LittleEndian.Uint32(body[1:5]), body[5:], nil
	}

	manifest := psbridge.PinnedManifest()
	hello := fmt.Appendf(nil, `{"protocol":%d,"version":%q,"pid":1}`, manifest.Protocol, manifest.Version)
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_ = writeFrame(conn, 6, 0, hello) // frameHello
				for {
					kind, id, payload, err := readFrame(conn)
					if err != nil {
						return
					}
					if kind == 8 { // frameControl
						continue
					}
					if strings.HasPrefix(string(payload), `henji.call("fullState"`) {
						_ = writeFrame(conn, 2, id, []byte(`{"ok":`+fullStateJSON+`}`))
					} else {
						_ = writeFrame(conn, 2, id, []byte("ok"))
					}
				}
			}()
		}
	}()
	return dir
}

func TestAttachRuntimeReplaysEarlyConnectedDocumentID(t *testing.T) {
	bundlePath := filepath.Join("..", "..", "build", "companion-headless", "host-bundle.js")
	dllPath := filepath.Join("..", "..", "build", "qjs", "henji_qjs.dll")
	bundleBytes, err := os.ReadFile(bundlePath)
	if err != nil {
		t.Skipf("host-bundle.js not built: %v", err)
	}
	if _, err := os.Stat(dllPath); err != nil {
		t.Skipf("henji_qjs.dll not built: %v", err)
	}

	fullState := `{"version":"25.0.0","theme":"darkest","activeDocumentId":42,"documents":[{"id":42,"name":"demo.psd","width":1024,"height":768,"layers":[]}]}`
	sockDir := startFakeBridgeForSnapshotTest(t, fullState)

	tmp := t.TempDir()
	var appPtr atomic.Pointer[AppState]
	earlyConnectCh := make(chan struct{}, 1)
	hostSvc, err := companion.NewHostService(companion.Options{
		ConfigDir:       filepath.Join(tmp, "cfg"),
		DataDir:         filepath.Join(tmp, "data"),
		TempDir:         filepath.Join(tmp, "temp"),
		BridgeSocketDir: sockDir,
		Locale:          "zh-CN",
		EmitStatus: func(st companion.BridgeStatus) {
			if a := appPtr.Load(); a != nil {
				a.HandleBridgeStatus(st)
			}
		},
		EmitPsEvent: func(ev companion.PsEventPayload) {
			if a := appPtr.Load(); a != nil {
				a.HandlePsEvent(ev)
			}
			if ev.Event == "connect" {
				select {
				case earlyConnectCh <- struct{}{}:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer hostSvc.Cleanup()

	appState := NewAppState(nil, hostSvc, nil)
	appPtr.Store(appState)

	// Start JS runtime while HostService has not connected yet (matching Init() before bridge connect).
	snapCh := make(chan HostSnapshot, 16)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	rt, err := jsruntime.Start(ctx, jsruntime.Config{
		HostService: hostSvc,
		BundleJS:    bundleBytes,
		DLLPath:     dllPath,
		CacheDir:    filepath.Join(tmp, "cache"),
		OnUIMessage: func(msg jsruntime.UIMessage) {
			appState.HandleUIMessage(msg)
			if msg.Kind == "snapshot" {
				var snap HostSnapshot
				if json.Unmarshal(msg.Payload, &snap) == nil {
					select {
					case snapCh <- snap:
					default:
					}
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("jsruntime.Start: %v", err)
	}
	defer rt.Close()

	// Confirm initial snapshot starts with nil ActiveDocumentID.
	select {
	case initial := <-snapCh:
		if initial.ActiveDocumentID != nil {
			t.Fatalf("expected initial ActiveDocumentID=nil before bridge connect, got %d", *initial.ActiveDocumentID)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for initial snapshot")
	}

	// Now connect fake bridge and wait for "connect" PsEvent BEFORE AttachRuntime(rt).
	go hostSvc.RunBridgeLoop(nil, nil)
	select {
	case <-earlyConnectCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for early bridge connect")
	}

	// Attaching the runtime must replay both status and cached document state into JS.
	appState.AttachRuntime(rt)

	deadline := time.After(5 * time.Second)
	for {
		select {
		case snap := <-snapCh:
			if snap.ActiveDocumentID != nil && *snap.ActiveDocumentID == 42 {
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for HostSnapshot with ActiveDocumentID=42 after AttachRuntime")
		}
	}
}
