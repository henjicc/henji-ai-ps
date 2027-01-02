package companion

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"

	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsonstore"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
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

func TestPrefPollChangesExternalSyncNoSelfLoopAndPrefClear(t *testing.T) {
	base := t.TempDir()
	cfgDir := filepath.Join(base, "cfg")
	sec := &memSecrets{data: map[string][]byte{}}
	svc, err := NewHostService(Options{
		ConfigDir:          cfgDir,
		DataDir:            filepath.Join(base, "data"),
		TempDir:            filepath.Join(base, "tmp"),
		SharedInstallerDir: filepath.Join(base, "shared"),
		Secrets:            sec,
		EmitStatus:         func(BridgeStatus) {},
		EmitPsEvent:        func(PsEventPayload) {},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer svc.Cleanup()

	_ = svc.Init()

	// 1. Self-writes must never trigger a feedback diff on PrefPollChanges.
	if err := svc.PrefSet("ui_language", "zh"); err != nil {
		t.Fatalf("PrefSet: %v", err)
	}
	if diff := svc.PrefPollChanges(); diff.Changed {
		t.Fatalf("self PrefSet triggered feedback diff: %+v", diff)
	}

	// 2. External update on disk is detected once, then stabilizes.
	prefsPath := filepath.Join(cfgDir, "prefs.json")
	_, _, err = jsonstore.UpdateMap(prefsPath, jsonstore.DefaultLockTimeout, func(m map[string]string) (bool, error) {
		m["provider_enabled_fal"] = "true"
		m["hidden_models"] = `["m1"]`
		return true, nil
	})
	if err != nil {
		t.Fatalf("external UpdateMap: %v", err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(prefsPath, future, future)

	diff := svc.PrefPollChanges()
	if !diff.Changed || diff.Set["provider_enabled_fal"] != "true" || diff.Set["hidden_models"] != `["m1"]` {
		t.Fatalf("expected external diff, got %+v", diff)
	}
	if diff2 := svc.PrefPollChanges(); diff2.Changed {
		t.Fatalf("second poll should be empty, got %+v", diff2)
	}

	// 3. External edit BEFORE a self-write on a different key: self-write preserves external key
	//    AND marks external dirty so the next poll still syncs the external key to main JS.
	_, _, err = jsonstore.UpdateMap(prefsPath, jsonstore.DefaultLockTimeout, func(m map[string]string) (bool, error) {
		m["provider_enabled_kie"] = "false"
		delete(m, "hidden_models")
		return true, nil
	})
	if err != nil {
		t.Fatalf("external UpdateMap 2: %v", err)
	}
	if err := svc.PrefSet("default_model", "gpt-image-1"); err != nil {
		t.Fatalf("PrefSet default_model: %v", err)
	}
	diff3 := svc.PrefPollChanges()
	if !diff3.Changed || diff3.Set["provider_enabled_kie"] != "false" || len(diff3.Removed) != 1 || diff3.Removed[0] != "hidden_models" {
		t.Fatalf("expected dirty external diff after self-write, got %+v", diff3)
	}
	if _, hasSelf := diff3.Set["default_model"]; hasSelf {
		t.Fatalf("self-written key must not echo back in diff: %+v", diff3)
	}

	// 4. PrefClear preserves plugin reset semantics and does not echo back.
	if err := svc.PrefClear(); err != nil {
		t.Fatalf("PrefClear: %v", err)
	}
	if diff4 := svc.PrefPollChanges(); diff4.Changed {
		t.Fatalf("PrefClear triggered feedback diff: %+v", diff4)
	}
	diskAfterClear, err := jsonstore.ReadMap(prefsPath)
	if err != nil || len(diskAfterClear) != 0 {
		t.Fatalf("expected empty prefs after PrefClear, got %+v err=%v", diskAfterClear, err)
	}
	if err := svc.PrefSet("henji_last_reset_at", "123456"); err != nil {
		t.Fatalf("PrefSet after PrefClear: %v", err)
	}
	diskAfterResetStamp, err := jsonstore.ReadMap(prefsPath)
	if err != nil || diskAfterResetStamp["henji_last_reset_at"] != "123456" {
		t.Fatalf("expected post-reset key persisted, got %+v err=%v", diskAfterResetStamp, err)
	}

	// 5. Corrupted prefs.json is never overwritten by normal writes, while PrefClear backs it up and resets to {}.
	corruptRaw := `{"broken":`
	if err := os.WriteFile(prefsPath, []byte(corruptRaw), 0o600); err != nil {
		t.Fatal(err)
	}
	future2 := time.Now().Add(4 * time.Second)
	_ = os.Chtimes(prefsPath, future2, future2)
	if diff5 := svc.PrefPollChanges(); diff5.Changed {
		t.Fatalf("corrupted prefs must not emit diff: %+v", diff5)
	}
	if err := svc.PrefSet("any", "val"); !errors.Is(err, jsonstore.ErrCorrupted) {
		t.Fatalf("expected ErrCorrupted on PrefSet, got %v", err)
	}
	if err := svc.PrefRemove("any"); !errors.Is(err, jsonstore.ErrCorrupted) {
		t.Fatalf("expected ErrCorrupted on PrefRemove, got %v", err)
	}
	rawCheck, _ := os.ReadFile(prefsPath)
	if string(rawCheck) != corruptRaw {
		t.Fatalf("corrupted prefs.json was modified by normal write: %q", string(rawCheck))
	}
	if err := svc.PrefClear(); err != nil {
		t.Fatalf("PrefClear should recover corrupted prefs.json, got %v", err)
	}
	backups, err := filepath.Glob(prefsPath + ".corrupt-*")
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected 1 corrupted backup file, got %v err=%v", backups, err)
	}
	backupRaw, err := os.ReadFile(backups[0])
	if err != nil || string(backupRaw) != corruptRaw {
		t.Fatalf("corrupted backup content = %q (err=%v), want %q", string(backupRaw), err, corruptRaw)
	}
	diskAfterRecover, err := jsonstore.ReadMap(prefsPath)
	if err != nil || len(diskAfterRecover) != 0 {
		t.Fatalf("expected empty prefs after PrefClear recovery, got %+v err=%v", diskAfterRecover, err)
	}
	if err := svc.PrefSet("recovered_key", "ok"); err != nil {
		t.Fatalf("PrefSet after recovery failed: %v", err)
	}
	diskAfterWrite, err := jsonstore.ReadMap(prefsPath)
	if err != nil || diskAfterWrite["recovered_key"] != "ok" {
		t.Fatalf("expected recovered_key persisted, got %+v err=%v", diskAfterWrite, err)
	}

	// 6. SecretClear reads disk keys too and always clears both RunningHub site keys.
	secPath := filepath.Join(cfgDir, "secret-keys.json")
	if err := sec.Set("api_key_ext", []byte("val")); err != nil {
		t.Fatal(err)
	}
	if err := sec.Set("api_key_runninghub", []byte("rh-cn")); err != nil {
		t.Fatal(err)
	}
	if err := sec.Set("api_key_runninghub-intl", []byte("rh-intl")); err != nil {
		t.Fatal(err)
	}
	_, err = jsonstore.UpdateStringSet(secPath, jsonstore.DefaultLockTimeout, func(keys map[string]bool) (bool, error) {
		keys["api_key_ext"] = true
		return true, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.SecretClear(); err != nil {
		t.Fatalf("SecretClear: %v", err)
	}
	if _, gerr := sec.Get("api_key_ext"); gerr == nil {
		t.Fatal("expected externally indexed secret to be cleared by SecretClear")
	}
	if _, gerr := sec.Get("api_key_runninghub"); gerr == nil {
		t.Fatal("expected api_key_runninghub to be cleared by SecretClear")
	}
	if _, gerr := sec.Get("api_key_runninghub-intl"); gerr == nil {
		t.Fatal("expected api_key_runninghub-intl to be cleared by SecretClear")
	}
}

func startFakeBridgeServer(t *testing.T, fullStateJSON string) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "hb-companion-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	ln, err := net.Listen("unix", filepath.Join(dir, "1.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	writeBridgeFrame := func(w io.Writer, kind byte, id uint32, payload []byte) error {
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
	readBridgeFrame := func(r io.Reader) (byte, uint32, []byte, error) {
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
				_ = writeBridgeFrame(conn, 6, 0, hello) // frameHello
				for {
					kind, id, payload, err := readBridgeFrame(conn)
					if err != nil {
						return
					}
					if kind == 8 { // frameControl
						continue
					}
					script := string(payload)
					if strings.HasPrefix(script, `henji.call("fullState"`) {
						_ = writeBridgeFrame(conn, 2, id, []byte(`{"ok":`+fullStateJSON+`}`)) // frameResult
					} else {
						_ = writeBridgeFrame(conn, 2, id, []byte("ok"))
					}
				}
			}()
		}
	}()
	return dir
}

func TestReplayBridgeStateAfterEarlyConnect(t *testing.T) {
	fullState := `{"version":"25.0.0","theme":"darkest","activeDocumentId":42,"documents":[{"id":42,"name":"demo.psd","width":1024,"height":768}]}`
	sockDir := startFakeBridgeServer(t, fullState)

	base := t.TempDir()
	earlyConnectCh := make(chan PsEventPayload, 1)
	svc, err := NewHostService(Options{
		ConfigDir:          filepath.Join(base, "cfg"),
		DataDir:            filepath.Join(base, "data"),
		TempDir:            filepath.Join(base, "tmp"),
		SharedInstallerDir: filepath.Join(base, "shared"),
		BridgeSocketDir:    sockDir,
		Secrets:            &memSecrets{data: map[string][]byte{}},
		EmitStatus:         func(BridgeStatus) {},
		EmitPsEvent: func(ev PsEventPayload) {
			if ev.Event == "connect" {
				select {
				case earlyConnectCh <- ev:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatalf("NewHostService: %v", err)
	}
	defer svc.Cleanup()

	// 1. Bridge connects and emits initial "connect" BEFORE runtime attaches.
	go svc.RunBridgeLoop(nil, nil)
	select {
	case <-earlyConnectCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for initial bridge connect event")
	}

	// 2. Runtime attaches afterwards and must receive both connection status and cached document state.
	var (
		attached  bool
		gotStatus BridgeStatus
		gotEvent  *PsEventPayload
	)
	svc.ReplayBridgeState(
		func() { attached = true },
		func(st BridgeStatus) { gotStatus = st },
		func(ev PsEventPayload) { cp := ev; gotEvent = &cp },
	)
	if !attached {
		t.Fatal("expected attach callback to run")
	}
	if !gotStatus.Connected || gotStatus.PSVersion != "25.0.0" || gotStatus.Theme != "darkest" {
		t.Fatalf("unexpected replayed status: %+v", gotStatus)
	}
	if gotEvent == nil || gotEvent.Event != "connect" {
		t.Fatalf("expected replayed connect event, got %+v", gotEvent)
	}
	stateMap, ok := gotEvent.State.(map[string]any)
	if !ok || intFromAny(stateMap["activeDocumentId"]) != 42 {
		t.Fatalf("expected activeDocumentId=42 in replayed state, got %#v", gotEvent.State)
	}

	// 3. Disconnected service replays disconnected status and emits no PsEvent.
	offlineSvc, err := NewHostService(Options{
		ConfigDir:          filepath.Join(base, "cfg2"),
		DataDir:            filepath.Join(base, "data2"),
		TempDir:            filepath.Join(base, "tmp2"),
		SharedInstallerDir: filepath.Join(base, "shared2"),
		Secrets:            &memSecrets{data: map[string][]byte{}},
		EmitStatus:         func(BridgeStatus) {},
		EmitPsEvent:        func(PsEventPayload) {},
	})
	if err != nil {
		t.Fatalf("NewHostService offline: %v", err)
	}
	defer offlineSvc.Cleanup()

	var offlineStatus BridgeStatus
	var offlineEventCalled bool
	offlineSvc.ReplayBridgeState(
		nil,
		func(st BridgeStatus) { offlineStatus = st },
		func(PsEventPayload) { offlineEventCalled = true },
	)
	if offlineStatus.Connected {
		t.Fatalf("expected offline status Connected=false, got %+v", offlineStatus)
	}
	if offlineEventCalled {
		t.Fatal("expected no PsEvent when Photoshop is disconnected")
	}
}
