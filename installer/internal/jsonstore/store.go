package jsonstore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultLockTimeout caps waiting for cross-process file lock acquisition.
	DefaultLockTimeout = 5 * time.Second
)

var (
	// ErrLockTimeout indicates another process or goroutine held the lock past the timeout.
	ErrLockTimeout = errors.New("file lock timeout")
	// ErrCorrupted indicates an existing JSON file on disk could not be parsed as the expected type.
	ErrCorrupted = errors.New("corrupted json file")
)

var inProcLocks sync.Map // canonical lockPath -> chan struct{} (cap 1)

func canonicalPath(path string) string {
	clean := filepath.Clean(strings.TrimSpace(path))
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

func inProcessSemaphore(lockPath string) chan struct{} {
	key := canonicalPath(lockPath)
	if v, ok := inProcLocks.Load(key); ok {
		return v.(chan struct{})
	}
	sem := make(chan struct{}, 1)
	actual, _ := inProcLocks.LoadOrStore(key, sem)
	return actual.(chan struct{})
}

func acquireInProcessLock(ctx context.Context, lockPath string, deadline time.Time) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	sem := inProcessSemaphore(lockPath)
	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	default:
	}
	remaining := time.Until(deadline)
	if remaining <= 0 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("lock %s: %w", lockPath, ErrLockTimeout)
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-timer.C:
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("lock %s: %w", lockPath, ErrLockTimeout)
	}
}

// LockPath returns the sidecar lock file path for a JSON store file.
// The lock file is intentionally left in place after unlock so inode-based flock / LockFileEx
// locks remain race-free across processes.
func LockPath(path string) string {
	return path + ".lock"
}

// WithLock serializes access to path across goroutines and OS processes using a kernel file lock
// (LockFileEx on Windows, flock on Unix). Kernel locks are released automatically by the OS if
// the holding process crashes or is killed.
func WithLock(path string, timeout time.Duration, fn func() error) error {
	return WithLockContext(context.Background(), path, timeout, fn)
}

// WithLockContext is like WithLock but also stops waiting when ctx is cancelled or expires.
func WithLockContext(ctx context.Context, path string, timeout time.Duration, fn func() error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if strings.TrimSpace(path) == "" {
		return errors.New("empty path")
	}
	if timeout <= 0 {
		timeout = DefaultLockTimeout
	}
	lockPath := LockPath(path)
	// Keep timeout deadline independent from ctx.Deadline() so ctx expiration always
	// resolves via ctx.Done() with ctx.Err() rather than racing with ErrLockTimeout.
	deadline := time.Now().Add(timeout)

	releaseInProc, err := acquireInProcessLock(ctx, lockPath, deadline)
	if err != nil {
		return err
	}
	defer releaseInProc()

	releaseOS, err := acquireOSLock(ctx, lockPath, deadline)
	if err != nil {
		return err
	}
	defer releaseOS()

	return fn()
}

// FileStamp returns a cheap modtime+size signature for detecting external file updates.
// Missing files return "", nil.
func FileStamp(path string) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	return strconv.FormatInt(info.ModTime().UnixNano(), 10) + ":" + strconv.FormatInt(info.Size(), 10), nil
}

func readFileWithRetry(path string) ([]byte, error) {
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		raw, err := os.ReadFile(path)
		if err == nil || os.IsNotExist(err) {
			return raw, err
		}
		lastErr = err
		if runtime.GOOS != "windows" {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 5 * time.Millisecond)
	}
	return nil, lastErr
}

func readMapWithExistence(path string) (map[string]string, bool, error) {
	raw, err := readFileWithRetry(path)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]string{}, false, nil
		}
		return nil, false, err
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, true, fmt.Errorf("parse %s: %w", path, ErrCorrupted)
	}
	var out map[string]string
	if err := json.Unmarshal(trimmed, &out); err != nil {
		return nil, true, fmt.Errorf("parse %s: %w: %v", path, ErrCorrupted, err)
	}
	if out == nil {
		return nil, true, fmt.Errorf("parse %s: %w", path, ErrCorrupted)
	}
	return out, true, nil
}

// ReadMap reads a JSON string map from path without modifying disk.
// Missing files return an empty map and nil error. Empty, non-object, or invalid JSON files
// return an error wrapping ErrCorrupted.
func ReadMap(path string) (map[string]string, error) {
	out, _, err := readMapWithExistence(path)
	return out, err
}

// UpdateMap performs a cross-process locked read-modify-write on a JSON string map.
// If the existing file is corrupted or unreadable, mutate is never called and disk is untouched.
// Returns the latest map on disk and its updated FileStamp.
func UpdateMap(
	path string,
	timeout time.Duration,
	mutate func(data map[string]string) (changed bool, err error),
) (map[string]string, string, error) {
	var latest map[string]string
	var stamp string
	err := WithLock(path, timeout, func() error {
		data, existed, rerr := readMapWithExistence(path)
		if rerr != nil {
			return rerr
		}
		changed, merr := mutate(data)
		if merr != nil {
			return merr
		}
		if changed || !existed {
			if werr := WriteJSONAtomic(path, data); werr != nil {
				return werr
			}
		}
		latest = make(map[string]string, len(data))
		for k, v := range data {
			latest[k] = v
		}
		stamp, _ = FileStamp(path)
		return nil
	})
	return latest, stamp, err
}

func renameCorruptedFile(path string) (string, error) {
	ts := time.Now().UTC().Format("20060102-150405.000000000")
	base := path + ".corrupt-" + ts
	for seq := 0; seq < 100; seq++ {
		candidate := base
		if seq > 0 {
			candidate = fmt.Sprintf("%s-%d", base, seq)
		}
		if _, err := os.Stat(candidate); err == nil {
			continue
		}
		var renameErr error
		for attempt := 0; attempt < 6; attempt++ {
			renameErr = os.Rename(path, candidate)
			if renameErr == nil {
				return candidate, nil
			}
			if runtime.GOOS != "windows" {
				break
			}
			time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
		}
		return "", renameErr
	}
	return "", fmt.Errorf("failed to allocate backup path for corrupted file %s", path)
}

// ResetMap resets a JSON string map file to {} under the cross-process lock.
// If the existing file is corrupted, it is first renamed aside as a backup before writing {}
// so users can recover without silently destroying the original bytes.
func ResetMap(path string, timeout time.Duration) (stamp string, backupPath string, err error) {
	err = WithLock(path, timeout, func() error {
		data, existed, rerr := readMapWithExistence(path)
		if rerr != nil {
			if !errors.Is(rerr, ErrCorrupted) {
				return rerr
			}
			bk, berr := renameCorruptedFile(path)
			if berr != nil {
				return berr
			}
			backupPath = bk
			if werr := WriteJSONAtomic(path, map[string]string{}); werr != nil {
				return werr
			}
			stamp, _ = FileStamp(path)
			return nil
		}
		if !existed || len(data) > 0 {
			if werr := WriteJSONAtomic(path, map[string]string{}); werr != nil {
				return werr
			}
		}
		stamp, _ = FileStamp(path)
		return nil
	})
	return stamp, backupPath, err
}

func readStringSetWithExistence(path string) (map[string]bool, bool, error) {
	raw, err := readFileWithRetry(path)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]bool{}, false, nil
		}
		return nil, false, err
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil, true, fmt.Errorf("parse %s: %w", path, ErrCorrupted)
	}
	var list []string
	if err := json.Unmarshal(trimmed, &list); err != nil {
		return nil, true, fmt.Errorf("parse %s: %w: %v", path, ErrCorrupted, err)
	}
	out := make(map[string]bool, len(list))
	for _, k := range list {
		if strings.TrimSpace(k) != "" {
			out[k] = true
		}
	}
	return out, true, nil
}

// ReadStringSet reads a JSON string array from path into a set without modifying disk.
// Missing files return an empty set and nil error. Empty, non-array, or invalid JSON files
// return an error wrapping ErrCorrupted.
func ReadStringSet(path string) (map[string]bool, error) {
	out, _, err := readStringSetWithExistence(path)
	return out, err
}

// UpdateStringSet performs a cross-process locked read-modify-write on a sorted JSON string array.
// If the existing file is corrupted or unreadable, mutate is never called and disk is untouched.
func UpdateStringSet(
	path string,
	timeout time.Duration,
	mutate func(keys map[string]bool) (changed bool, err error),
) ([]string, error) {
	var sorted []string
	err := WithLock(path, timeout, func() error {
		keys, existed, rerr := readStringSetWithExistence(path)
		if rerr != nil {
			return rerr
		}
		changed, merr := mutate(keys)
		if merr != nil {
			return merr
		}
		sorted = make([]string, 0, len(keys))
		for k, ok := range keys {
			if ok && strings.TrimSpace(k) != "" {
				sorted = append(sorted, k)
			}
		}
		sort.Strings(sorted)
		if changed || !existed {
			if werr := WriteJSONAtomic(path, sorted); werr != nil {
				return werr
			}
		}
		return nil
	})
	return sorted, err
}

// WriteJSONAtomic marshals v as indented JSON and atomically replaces path via temp file + rename.
func WriteJSONAtomic(path string, v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	_ = os.Chmod(tmpPath, 0o600)

	var renameErr error
	for attempt := 0; attempt < 6; attempt++ {
		renameErr = os.Rename(tmpPath, path)
		if renameErr == nil {
			cleanup = false
			return nil
		}
		if runtime.GOOS != "windows" {
			break
		}
		time.Sleep(time.Duration(attempt+1) * 10 * time.Millisecond)
	}
	return renameErr
}
