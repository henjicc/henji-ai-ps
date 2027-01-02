package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
)

const (
	defaultOpenUITimeout        = 5 * time.Second
	defaultOpenRelaunchCooldown = 10 * time.Second
)

type openAttempt struct {
	done     bool
	timedOut bool
	timer    *time.Timer
}

// openWatchdog guards Photoshop-menu henjiOpen handling: if the UI thread does
// not run the posted toggle within timeout, it expires the pending toggle (so a
// late UI execution will not double-toggle after wake) and launches this binary
// once so the single-instance logic can wake or take over cleanly.
type openWatchdog struct {
	timeout  time.Duration
	cooldown time.Duration
	postUI   func(func()) bool
	relaunch func() error
	now      func() time.Time

	mu             sync.Mutex
	stopped        bool
	active         *openAttempt
	relaunchActive bool
	lastRelaunch   time.Time
}

func newOpenWatchdog(timeout, cooldown time.Duration, postUI func(func()) bool, relaunch func() error) *openWatchdog {
	if timeout <= 0 {
		timeout = defaultOpenUITimeout
	}
	if cooldown <= 0 {
		cooldown = defaultOpenRelaunchCooldown
	}
	if relaunch == nil {
		relaunch = relaunchSelfExecutable
	}
	return &openWatchdog{
		timeout:  timeout,
		cooldown: cooldown,
		postUI:   postUI,
		relaunch: relaunch,
		now:      time.Now,
	}
}

func (w *openWatchdog) Trigger(toggle func()) {
	if w == nil || toggle == nil {
		return
	}
	w.mu.Lock()
	if w.stopped || w.active != nil {
		w.mu.Unlock()
		return
	}
	attempt := &openAttempt{}
	w.active = attempt
	attempt.timer = time.AfterFunc(w.timeout, func() {
		w.onTimeout(attempt)
	})
	postUI := w.postUI
	w.mu.Unlock()

	if postUI == nil {
		w.onTimeout(attempt)
		return
	}

	posted := postUI(func() {
		w.mu.Lock()
		if attempt.timedOut || attempt.done || w.stopped {
			w.mu.Unlock()
			return
		}
		attempt.done = true
		if attempt.timer != nil {
			attempt.timer.Stop()
			attempt.timer = nil
		}
		if w.active == attempt {
			w.active = nil
		}
		w.mu.Unlock()

		toggle()
	})
	if !posted {
		w.onTimeout(attempt)
	}
}

// CancelPending expires any in-flight henjiOpen toggle so a Wake present cannot
// be immediately inverted by a queued toggle that ran late.
func (w *openWatchdog) CancelPending() {
	if w == nil {
		return
	}
	w.mu.Lock()
	if w.active != nil {
		w.active.timedOut = true
		if w.active.timer != nil {
			w.active.timer.Stop()
			w.active.timer = nil
		}
		w.active = nil
	}
	w.mu.Unlock()
}

func (w *openWatchdog) Stop() {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.stopped = true
	if w.active != nil {
		w.active.timedOut = true
		if w.active.timer != nil {
			w.active.timer.Stop()
			w.active.timer = nil
		}
		w.active = nil
	}
	w.mu.Unlock()
}

func (w *openWatchdog) onTimeout(attempt *openAttempt) {
	w.mu.Lock()
	if attempt.done || attempt.timedOut || w.stopped {
		w.mu.Unlock()
		return
	}
	attempt.timedOut = true
	if attempt.timer != nil {
		attempt.timer.Stop()
		attempt.timer = nil
	}
	if w.active == attempt {
		w.active = nil
	}

	now := w.now()
	if w.relaunchActive || (!w.lastRelaunch.IsZero() && now.Sub(w.lastRelaunch) < w.cooldown) {
		w.mu.Unlock()
		applog.Info("instance", "henjiOpen UI timeout suppressed duplicate relaunch")
		return
	}
	w.relaunchActive = true
	w.lastRelaunch = now
	relaunchFn := w.relaunch
	w.mu.Unlock()

	applog.Warn("instance", "henjiOpen UI handler did not run within %v; relaunching self for single-instance recovery", w.timeout)
	go func() {
		defer func() {
			w.mu.Lock()
			w.relaunchActive = false
			w.mu.Unlock()
		}()
		if relaunchFn == nil {
			return
		}
		if err := relaunchFn(); err != nil {
			applog.Error("instance", "relaunch self failed: %v", err)
		}
	}()
}

func relaunchSelfExecutable() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(filepath.Clean(exe))
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() {
		_ = cmd.Wait()
	}()
	return nil
}
