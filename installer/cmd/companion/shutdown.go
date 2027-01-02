package main

import (
	"os"
	"strings"
	"sync"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
)

const (
	defaultShutdownTimeout = 8 * time.Second
	shutdownFlushTimeout   = 1200 * time.Millisecond
	shutdownCloseTimeout   = 2500 * time.Millisecond
)

// shutdownGuard enforces a hard upper bound on the entire shutdown lifecycle.
// Once Begin is called, normal cleanup proceeds as usual; if MarkDone is not
// reached before timeout, it logs an error and forces process termination.
type shutdownGuard struct {
	timeout   time.Duration
	forceExit func(int)

	mu      sync.Mutex
	reason  string
	started bool
	done    bool
	timer   *time.Timer
}

func newShutdownGuard(timeout time.Duration, forceExit func(int)) *shutdownGuard {
	if timeout <= 0 {
		timeout = defaultShutdownTimeout
	}
	if forceExit == nil {
		forceExit = os.Exit
	}
	return &shutdownGuard{
		timeout:   timeout,
		forceExit: forceExit,
	}
}

// SetReason records the first non-empty exit reason without starting the watchdog.
func (g *shutdownGuard) SetReason(reason string) {
	r := strings.TrimSpace(reason)
	if r == "" {
		return
	}
	g.mu.Lock()
	if g.reason == "" {
		g.reason = r
	}
	g.mu.Unlock()
}

// Begin records the exit reason and arms the global shutdown watchdog once.
// Returns true on the first call so callers can guard one-time cleanup work.
func (g *shutdownGuard) Begin(reason string) bool {
	r := strings.TrimSpace(reason)
	g.mu.Lock()
	if r != "" && g.reason == "" {
		g.reason = r
	}
	if g.reason == "" {
		g.reason = "app_exit"
	}
	if g.started || g.done {
		g.mu.Unlock()
		return false
	}
	g.started = true
	activeReason := g.reason
	timeout := g.timeout
	g.timer = time.AfterFunc(timeout, func() {
		g.mu.Lock()
		if g.done {
			g.mu.Unlock()
			return
		}
		g.done = true
		finalReason := g.reason
		g.mu.Unlock()

		applog.Error("shutdown", "shutdown timed out after %v, forcing exit reason=%s", timeout, finalReason)
		g.forceExit(1)
	})
	g.mu.Unlock()

	applog.Info("shutdown", "begin reason=%s timeout=%v", activeReason, timeout)
	return true
}

// MarkDone disarms the shutdown watchdog and logs the clean exit with its reason.
func (g *shutdownGuard) MarkDone(fallbackReason string) {
	g.mu.Lock()
	if g.done {
		g.mu.Unlock()
		return
	}
	g.done = true
	if g.reason == "" {
		g.reason = strings.TrimSpace(fallbackReason)
	}
	if g.reason == "" {
		g.reason = "app_exit"
	}
	if g.timer != nil {
		g.timer.Stop()
		g.timer = nil
	}
	finalReason := g.reason
	g.mu.Unlock()

	applog.Info("shutdown", "companion exited cleanly reason=%s", finalReason)
}

func runBoundedStep(name string, timeout time.Duration, fn func()) bool {
	if fn == nil {
		return true
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
		return true
	case <-time.After(timeout):
		applog.Warn("shutdown", "%s timed out after %v", name, timeout)
		return false
	}
}
