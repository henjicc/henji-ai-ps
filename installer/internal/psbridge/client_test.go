package psbridge

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// serve runs a minimal bridge; handle returns the reply for one script.
func serve(t *testing.T, protocol int, version string, handle func(script string) (byte, string)) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "hb") // t.TempDir can exceed the socket path limit
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	ln, err := net.Listen("unix", filepath.Join(dir, "1.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				var hello []byte
				if version == "" {
					hello = fmt.Appendf(nil, `{"protocol":%d,"pid":1}`, protocol)
				} else {
					hello = fmt.Appendf(nil, `{"protocol":%d,"version":%q,"pid":1}`, protocol, version)
				}
				_ = writeFrame(conn, frameHello, 0, hello)
				for {
					kind, id, script, err := readFrame(conn)
					if err != nil || string(script) == "hangup" {
						return
					}
					if kind == frameControl {
						continue
					}
					rkind, text := handle(string(script))
					_ = writeFrame(conn, rkind, id, []byte(text))
				}
			}()
		}
	}()
	return dir
}

func TestEvalWaitsOutDialogsAndReportsScriptErrors(t *testing.T) {
	busy := 2
	dir := serve(t, protocolVersion, minBridgeVersion, func(s string) (byte, string) {
		switch {
		case s == "bad":
			return frameError, "boom"
		case s == "modal":
			return frameBusy, ""
		case busy > 0:
			busy--
			return frameBusy, ""
		}
		return frameResult, s
	})
	c, err := Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if got, err := c.Eval(ctx, "选区"); err != nil || got != "选区" {
		t.Fatalf("got %q, %v", got, err)
	}
	var se *ScriptError
	if _, err := c.Eval(ctx, "bad"); !errors.As(err, &se) || se.Message != "boom" {
		t.Fatalf("got %v", err)
	}
	short, cancelShort := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancelShort()
	if _, err := c.Eval(short, "modal"); !errors.Is(err, ErrBusy) {
		t.Fatalf("got %v", err)
	}
	if _, err := c.Eval(ctx, "hangup"); !errors.Is(err, ErrClosed) {
		t.Fatalf("got %v", err)
	}
}

func TestDiscoverReportsIncompatibleProtocolAndOutdatedBridge(t *testing.T) {
	t.Run("newer protocol", func(t *testing.T) {
		dir := serve(t, protocolVersion+1, minBridgeVersion, nil)
		if err := os.WriteFile(filepath.Join(dir, "2.sock"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		var ve *BridgeVersionError
		if _, err := Discover(dir); !errors.As(err, &ve) || !ve.TooNew {
			t.Fatalf("expected TooNew BridgeVersionError, got %v", err)
		}
	})

	t.Run("missing version legacy prototype", func(t *testing.T) {
		dir := serve(t, protocolVersion, "", nil)
		var ve *BridgeVersionError
		if _, err := Discover(dir); !errors.As(err, &ve) || ve.TooNew || ve.FoundVersion != "" {
			t.Fatalf("expected outdated BridgeVersionError without version, got %v", err)
		}
	})

	t.Run("older bridge version", func(t *testing.T) {
		dir := serve(t, protocolVersion, "0.1.0", nil)
		var ve *BridgeVersionError
		if _, err := Discover(dir); !errors.As(err, &ve) || ve.TooNew || ve.FoundVersion != "0.1.0" {
			t.Fatalf("expected outdated BridgeVersionError for 0.1.0, got %v", err)
		}
	})

	t.Run("newer minor bridge version accepted", func(t *testing.T) {
		dir := serve(t, protocolVersion, "0.9.0", func(s string) (byte, string) { return frameResult, s })
		c, err := Discover(dir)
		if err != nil {
			t.Fatalf("expected compatible bridge, got %v", err)
		}
		defer c.Close()
		if c.BridgeVersion != "0.9.0" {
			t.Fatalf("BridgeVersion = %q, want 0.9.0", c.BridgeVersion)
		}
	})

	t.Run("only stale sockets returns ErrNotExist", func(t *testing.T) {
		dir, err := os.MkdirTemp("", "hb-stale")
		if err != nil {
			t.Fatal(err)
		}
		defer os.RemoveAll(dir)
		if err := os.WriteFile(filepath.Join(dir, "2.sock"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Discover(dir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("got %v, want os.ErrNotExist", err)
		}
	})
}

// Runs the real plugin inside the fake host. Set HENJI_PS_BRIDGE_BUILD to its build output directory.
func TestRealPluginInFakeHost(t *testing.T) {
	build := os.Getenv("HENJI_PS_BRIDGE_BUILD")
	if build == "" {
		t.Skip("HENJI_PS_BRIDGE_BUILD is not set")
	}
	hostBin := filepath.Join(build, "fake_host.exe")
	pluginBin := filepath.Join(build, "HenjiBridge.8li")
	if runtime.GOOS == "darwin" {
		hostBin = filepath.Join(build, "fake_host")
		pluginBin = filepath.Join(build, "HenjiBridge.plugin", "Contents", "MacOS", "HenjiBridge")
	}
	cmd := exec.Command(hostBin, pluginBin, "4000")
	var out strings.Builder
	cmd.Stdout = &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	dir, _ := SocketDir()
	path := filepath.Join(dir, fmt.Sprintf("%d.sock", cmd.Process.Pid))
	var c *Client
	for i := 0; i < 40; i++ {
		var err error
		if c, err = Dial(path); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if c == nil {
		t.Fatal("cannot connect: ", out.String())
	}
	if c.BridgeVersion != PinnedManifest().Version {
		t.Errorf("BridgeVersion = %q, want %q", c.BridgeVersion, PinnedManifest().Version)
	}
	if !c.SupportsActivationShield() {
		t.Errorf("expected real v%s bridge to support activation shield", c.BridgeVersion)
	}
	if err := c.RegisterCompanion(uint32(os.Getpid()), 1234, 0x1000); err != nil {
		t.Errorf("RegisterCompanion failed: %v", err)
	}
	if err := c.ArmActivationShield(); err != nil {
		t.Errorf("ArmActivationShield failed: %v", err)
	}
	if err := c.ReleaseActivationShield(5678); err != nil {
		t.Errorf("ReleaseActivationShield failed: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s := fmt.Sprintf("脚本 %d", i)
			if got, err := c.Eval(ctx, s); err != nil || got != s {
				t.Errorf("got %q, %v", got, err)
			}
		}()
	}
	wg.Wait()
	big := strings.Repeat("大", 1<<20)
	if got, err := c.Eval(ctx, big); err != nil || got != big {
		t.Errorf("large script: %d bytes, %v", len(got), err)
	}
	var se *ScriptError
	if _, err := c.Eval(ctx, "throw x"); !errors.As(err, &se) {
		t.Errorf("got %v", err)
	}
	if e := <-c.Events; e != "select" { // 'Fake' is raised during scripts and must not arrive
		t.Errorf("event %q", e)
	}
	second, err := Dial(path)
	if err != nil {
		t.Fatal(err)
	}
	<-c.Done()
	sawReplaced := false
	for {
		select {
		case ev := <-c.Events:
			if ev == "henjiReplaced" {
				sawReplaced = true
			}
		default:
			goto doneDrain
		}
	}
doneDrain:
	if !sawReplaced {
		t.Errorf("expected henjiReplaced event on displaced client")
	}
	if got, err := second.Eval(ctx, "again"); err != nil || got != "again" {
		t.Errorf("after reconnect: %q, %v", got, err)
	}
	if err := cmd.Wait(); err != nil || !strings.Contains(out.String(), "clean shutdown") {
		t.Errorf("host: %v\n%s", err, out.String())
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Errorf("socket left behind: %v", err)
	}
}

func TestActivationShieldControlFramesAndCompat(t *testing.T) {
	// Bridge 0.4.0 does not support activation shield -> safe no-op.
	oldDir := serve(t, protocolVersion, "0.4.0", func(s string) (byte, string) { return frameResult, s })
	oldClient, err := Discover(oldDir)
	if err != nil {
		t.Fatal(err)
	}
	defer oldClient.Close()
	if oldClient.SupportsActivationShield() {
		t.Fatal("0.4.0 should not report SupportsActivationShield")
	}
	if err := oldClient.RegisterCompanion(1, 2, 3); err != nil {
		t.Fatalf("old bridge RegisterCompanion should no-op cleanly, got %v", err)
	}

	// Bridge 0.5.0 supports activation shield -> sends frameControl without blocking Eval.
	newDir := serve(t, protocolVersion, "0.5.0", func(s string) (byte, string) { return frameResult, s })
	newClient, err := Discover(newDir)
	if err != nil {
		t.Fatal(err)
	}
	defer newClient.Close()
	if !newClient.SupportsActivationShield() {
		t.Fatal("0.5.0 must report SupportsActivationShield")
	}
	if err := newClient.RegisterCompanion(100, 200, 300); err != nil {
		t.Fatalf("RegisterCompanion failed: %v", err)
	}
	if err := newClient.ArmActivationShield(); err != nil {
		t.Fatalf("ArmActivationShield failed: %v", err)
	}
	if err := newClient.ReleaseActivationShield(999); err != nil {
		t.Fatalf("ReleaseActivationShield failed: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if got, err := newClient.Eval(ctx, "ok"); err != nil || got != "ok" {
		t.Fatalf("Eval after control frames = (%q, %v), want (ok, nil)", got, err)
	}
}
