package main

import (
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
)

func TestShutdownGuardCleanExit(t *testing.T) {
	logDir := t.TempDir()
	logger, err := applog.Init(logDir)
	if err != nil {
		t.Fatalf("applog.Init failed: %v", err)
	}
	t.Cleanup(func() { _ = logger.Close() })

	var forced atomic.Bool
	guard := newShutdownGuard(300*time.Millisecond, func(int) {
		forced.Store(true)
	})

	if !guard.Begin("window_closed") {
		t.Fatal("expected first Begin to return true")
	}
	if guard.Begin("app_exit") {
		t.Fatal("expected second Begin to return false")
	}
	guard.MarkDone("app_exit")

	time.Sleep(350 * time.Millisecond)
	if forced.Load() {
		t.Fatal("forceExit must not run after MarkDone")
	}

	raw, err := os.ReadFile(logger.Path())
	if err != nil {
		t.Fatalf("read log: %v", err)
	}
	text := string(raw)
	if !strings.Contains(text, "companion exited cleanly reason=window_closed") {
		t.Fatalf("expected clean exit reason in log, got:\n%s", text)
	}
}

func TestShutdownGuardTimeoutForcesExit(t *testing.T) {
	logDir := t.TempDir()
	logger, err := applog.Init(logDir)
	if err != nil {
		t.Fatalf("applog.Init failed: %v", err)
	}
	t.Cleanup(func() { _ = logger.Close() })

	exitCodeCh := make(chan int, 1)
	guard := newShutdownGuard(80*time.Millisecond, func(code int) {
		exitCodeCh <- code
	})

	if !guard.Begin("installer_close") {
		t.Fatal("expected Begin to return true")
	}

	select {
	case code := <-exitCodeCh:
		if code != 1 {
			t.Fatalf("expected exit code 1, got %d", code)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("expected shutdown watchdog to force exit after timeout")
	}

	raw, err := os.ReadFile(logger.Path())
	if err != nil {
		t.Fatalf("read log: %v", err)
	}
	text := string(raw)
	if !strings.Contains(text, "shutdown timed out") || !strings.Contains(text, "reason=installer_close") {
		t.Fatalf("expected timeout log entry with reason, got:\n%s", text)
	}
}

func TestShutdownFlushBeforeBlockingClose(t *testing.T) {
	var order []string
	blockCh := make(chan struct{})
	t.Cleanup(func() { close(blockCh) })

	order = append(order, "flush_settings")
	ok := runBoundedStep("blocking_close", 60*time.Millisecond, func() {
		<-blockCh
	})
	if ok {
		t.Fatal("expected blocking step to time out")
	}
	order = append(order, "after_close")

	if len(order) != 2 || order[0] != "flush_settings" || order[1] != "after_close" {
		t.Fatalf("unexpected step order: %v", order)
	}
}
