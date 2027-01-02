package main

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestOpenWatchdogNormalAndHungRelaunch(t *testing.T) {
	t.Run("normal toggle does not relaunch", func(t *testing.T) {
		var relaunches atomic.Int32
		var toggles atomic.Int32
		uiCh := make(chan func(), 4)
		done := make(chan struct{})
		go func() {
			defer close(done)
			for fn := range uiCh {
				fn()
			}
		}()

		w := newOpenWatchdog(80*time.Millisecond, 2*time.Second, func(fn func()) bool {
			uiCh <- fn
			return true
		}, func() error {
			relaunches.Add(1)
			return nil
		})
		t.Cleanup(func() {
			w.Stop()
			close(uiCh)
			<-done
		})

		toggleDone := make(chan struct{}, 2)
		w.Trigger(func() {
			toggles.Add(1)
			toggleDone <- struct{}{}
		})
		select {
		case <-toggleDone:
		case <-time.After(time.Second):
			t.Fatal("first toggle did not run")
		}
		w.Trigger(func() {
			toggles.Add(1)
			toggleDone <- struct{}{}
		})
		select {
		case <-toggleDone:
		case <-time.After(time.Second):
			t.Fatal("second toggle did not run")
		}
		time.Sleep(120 * time.Millisecond)

		if toggles.Load() != 2 {
			t.Fatalf("expected 2 normal toggles, got %d", toggles.Load())
		}
		if relaunches.Load() != 0 {
			t.Fatalf("expected 0 relaunches on healthy UI, got %d", relaunches.Load())
		}
	})

	t.Run("hung UI relaunches once and late callback does not double toggle", func(t *testing.T) {
		var relaunches atomic.Int32
		var toggles atomic.Int32
		relaunchCh := make(chan struct{}, 4)
		uiQueue := make(chan func(), 4)

		w := newOpenWatchdog(60*time.Millisecond, 5*time.Second, func(fn func()) bool {
			uiQueue <- fn
			return true
		}, func() error {
			relaunches.Add(1)
			relaunchCh <- struct{}{}
			return nil
		})
		t.Cleanup(w.Stop)

		// Trigger twice while UI is stuck: second trigger while pending must be ignored.
		w.Trigger(func() { toggles.Add(1) })
		w.Trigger(func() { toggles.Add(1) })

		select {
		case <-relaunchCh:
		case <-time.After(time.Second):
			t.Fatal("expected relaunch after UI timeout")
		}

		// Another henjiOpen right after timeout must not spawn a duplicate relaunch within cooldown.
		w.Trigger(func() { toggles.Add(1) })
		time.Sleep(120 * time.Millisecond)
		if relaunches.Load() != 1 {
			t.Fatalf("expected single guarded relaunch, got %d", relaunches.Load())
		}

		// Even if the UI thread later unblocks and drains queued callbacks, timed-out toggles must not run.
		for len(uiQueue) > 0 {
			fn := <-uiQueue
			fn()
		}
		if toggles.Load() != 0 {
			t.Fatalf("expected expired toggles not to run after relaunch, got %d", toggles.Load())
		}
	})
}
