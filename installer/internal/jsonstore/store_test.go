package jsonstore

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestUpdateMapConcurrentGoroutinesPreserveAllKeys(t *testing.T) {
	path := filepath.Join(t.TempDir(), "prefs.json")
	const workers = 6
	const perWorker = 15

	var wg sync.WaitGroup
	errs := make(chan error, workers*perWorker)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				key := fmt.Sprintf("w%d_k%d", id, i)
				val := fmt.Sprintf("v_%d_%d", id, i)
				_, _, err := UpdateMap(path, DefaultLockTimeout, func(data map[string]string) (bool, error) {
					data[key] = val
					return true, nil
				})
				if err != nil {
					errs <- err
					return
				}
			}
		}(w)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("UpdateMap failed: %v", err)
	}

	got, err := ReadMap(path)
	if err != nil {
		t.Fatalf("ReadMap: %v", err)
	}
	if len(got) != workers*perWorker {
		t.Fatalf("expected %d keys, got %d", workers*perWorker, len(got))
	}
	for w := 0; w < workers; w++ {
		for i := 0; i < perWorker; i++ {
			k := fmt.Sprintf("w%d_k%d", w, i)
			want := fmt.Sprintf("v_%d_%d", w, i)
			if got[k] != want {
				t.Fatalf("key %s = %q, want %q", k, got[k], want)
			}
		}
	}
}

func TestCorruptedFilesAreNeverOverwritten(t *testing.T) {
	dir := t.TempDir()
	cases := []struct {
		name string
		raw  string
	}{
		{"invalid-json", `{"a": "1", broken`},
		{"truncated-empty", ``},
		{"wrong-type-array", `["a","b"]`},
		{"null-literal", `null`},
	}

	for _, tc := range cases {
		t.Run("map/"+tc.name, func(t *testing.T) {
			p := filepath.Join(dir, "map-"+tc.name+".json")
			if err := os.WriteFile(p, []byte(tc.raw), 0o600); err != nil {
				t.Fatal(err)
			}
			called := false
			_, _, err := UpdateMap(p, DefaultLockTimeout, func(data map[string]string) (bool, error) {
				called = true
				data["k"] = "v"
				return true, nil
			})
			if !errors.Is(err, ErrCorrupted) {
				t.Fatalf("expected ErrCorrupted, got %v", err)
			}
			if called {
				t.Fatal("mutate must not be called on corrupted file")
			}
			after, rerr := os.ReadFile(p)
			if rerr != nil {
				t.Fatal(rerr)
			}
			if string(after) != tc.raw {
				t.Fatalf("corrupted file was modified: got %q, want %q", string(after), tc.raw)
			}
		})
	}

	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"invalid-json", `["a", broken`},
		{"truncated-empty", `   `},
		{"wrong-type-object", `{"a":"1"}`},
	} {
		t.Run("set/"+tc.name, func(t *testing.T) {
			p := filepath.Join(dir, "set-"+tc.name+".json")
			if err := os.WriteFile(p, []byte(tc.raw), 0o600); err != nil {
				t.Fatal(err)
			}
			called := false
			_, err := UpdateStringSet(p, DefaultLockTimeout, func(keys map[string]bool) (bool, error) {
				called = true
				keys["k"] = true
				return true, nil
			})
			if !errors.Is(err, ErrCorrupted) {
				t.Fatalf("expected ErrCorrupted, got %v", err)
			}
			if called {
				t.Fatal("mutate must not be called on corrupted set file")
			}
			after, rerr := os.ReadFile(p)
			if rerr != nil {
				t.Fatal(rerr)
			}
			if string(after) != tc.raw {
				t.Fatalf("corrupted set file was modified: got %q, want %q", string(after), tc.raw)
			}
		})
	}
}

// TestHelperLockProcess is invoked as a child process by cross-process lock tests.
func TestHelperLockProcess(t *testing.T) {
	mode := os.Getenv("HENJI_JSONSTORE_HELPER_MODE")
	if mode == "" {
		return
	}
	target := os.Getenv("HENJI_JSONSTORE_HELPER_PATH")
	switch mode {
	case "hold":
		readyFile := os.Getenv("HENJI_JSONSTORE_READY_FILE")
		err := WithLock(target, 5*time.Second, func() error {
			_ = os.WriteFile(readyFile, []byte("locked"), 0o600)
			time.Sleep(10 * time.Second)
			return nil
		})
		if err != nil {
			t.Fatalf("helper hold failed: %v", err)
		}
	case "write":
		prefix := os.Getenv("HENJI_JSONSTORE_PREFIX")
		for i := 0; i < 20; i++ {
			k := fmt.Sprintf("%s_%d", prefix, i)
			_, _, err := UpdateMap(target, 5*time.Second, func(data map[string]string) (bool, error) {
				data[k] = "ok"
				return true, nil
			})
			if err != nil {
				t.Fatalf("helper write %s failed: %v", k, err)
			}
		}
	}
}

func TestCrossProcessLockTimeoutAndCrashRecovery(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "prefs.json")
	readyFile := filepath.Join(dir, "ready")

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestHelperLockProcess$")
	cmd.Env = append(os.Environ(),
		"HENJI_JSONSTORE_HELPER_MODE=hold",
		"HENJI_JSONSTORE_HELPER_PATH="+target,
		"HENJI_JSONSTORE_READY_FILE="+readyFile,
	)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start holder subprocess: %v", err)
	}
	defer func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(readyFile); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := os.Stat(readyFile); err != nil {
		t.Fatalf("holder subprocess never signaled lock ready: %v", err)
	}

	// While child holds the lock, another process must time out cleanly with ErrLockTimeout.
	_, _, err = UpdateMap(target, 150*time.Millisecond, func(data map[string]string) (bool, error) {
		data["should_not_write"] = "1"
		return true, nil
	})
	if !errors.Is(err, ErrLockTimeout) {
		t.Fatalf("expected ErrLockTimeout while child holds lock, got %v", err)
	}

	// Simulate abrupt crash of lock holder: OS releases the kernel lock immediately.
	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("kill holder subprocess: %v", err)
	}
	_ = cmd.Wait()

	_, _, err = UpdateMap(target, 2*time.Second, func(data map[string]string) (bool, error) {
		data["after_crash"] = "recovered"
		return true, nil
	})
	if err != nil {
		t.Fatalf("UpdateMap after holder crash failed: %v", err)
	}
	got, err := ReadMap(target)
	if err != nil {
		t.Fatalf("ReadMap after recovery: %v", err)
	}
	if got["after_crash"] != "recovered" {
		t.Fatalf("unexpected map after recovery: %+v", got)
	}
}

func TestCrossProcessConcurrentWritersPreserveAllKeys(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "prefs.json")

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	runChild := func(prefix string) *exec.Cmd {
		c := exec.Command(exe, "-test.run=^TestHelperLockProcess$")
		c.Env = append(os.Environ(),
			"HENJI_JSONSTORE_HELPER_MODE=write",
			"HENJI_JSONSTORE_HELPER_PATH="+target,
			"HENJI_JSONSTORE_PREFIX="+prefix,
		)
		return c
	}

	c1 := runChild("procA")
	c2 := runChild("procB")
	if err := c1.Start(); err != nil {
		t.Fatal(err)
	}
	if err := c2.Start(); err != nil {
		t.Fatal(err)
	}
	if err := c1.Wait(); err != nil {
		t.Fatalf("procA failed: %v", err)
	}
	if err := c2.Wait(); err != nil {
		t.Fatalf("procB failed: %v", err)
	}

	got, err := ReadMap(target)
	if err != nil {
		t.Fatalf("ReadMap: %v", err)
	}
	if len(got) != 40 {
		t.Fatalf("expected 40 merged keys from 2 processes, got %d", len(got))
	}
}

func TestWithLockContextDistinguishesCtxDeadlineFromLockTimeout(t *testing.T) {
	path := filepath.Join(t.TempDir(), "prefs.json")
	locked := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)

	go func() {
		done <- WithLock(path, 5*time.Second, func() error {
			close(locked)
			<-release
			return nil
		})
	}()
	<-locked
	defer func() {
		close(release)
		if err := <-done; err != nil {
			t.Errorf("holder failed: %v", err)
		}
	}()

	// Context expiration must always return context.DeadlineExceeded, never ErrLockTimeout.
	for i := 0; i < 5; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		err := WithLockContext(ctx, path, 5*time.Second, func() error { return nil })
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("iter %d: expected context.DeadlineExceeded, got %v", i, err)
		}
		if errors.Is(err, ErrLockTimeout) {
			t.Fatalf("iter %d: must not wrap ErrLockTimeout on ctx expiration: %v", i, err)
		}
	}

	// Only lock's own timeout (with non-expiring ctx) returns ErrLockTimeout.
	err := WithLockContext(context.Background(), path, 25*time.Millisecond, func() error { return nil })
	if !errors.Is(err, ErrLockTimeout) {
		t.Fatalf("expected ErrLockTimeout when lock timeout expires, got %v", err)
	}
}
