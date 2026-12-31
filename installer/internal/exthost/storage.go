package exthost

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	dataSubdir       = "data"
	modelCacheSubdir = "model-cache"

	maxDataKeys       = 1024
	maxDataKeyBytes   = 256
	maxDataValueBytes = 1 << 20 // 1 MiB per value
	maxDataFileBytes  = 4 << 20 // 4 MiB total per extension
)

var extIDValidRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)

var pathLocks sync.Map // clean absolute path -> *sync.Mutex

func lockForPath(p string) *sync.Mutex {
	key := filepath.Clean(p)
	if v, ok := pathLocks.Load(key); ok {
		return v.(*sync.Mutex)
	}
	mu := &sync.Mutex{}
	actual, _ := pathLocks.LoadOrStore(key, mu)
	return actual.(*sync.Mutex)
}

// ValidateExtID normalizes and validates an extension ID so it can never escape the extension directory.
func ValidateExtID(extID string) (string, error) {
	clean := strings.ToLower(strings.TrimSpace(extID))
	if !extIDValidRe.MatchString(clean) {
		return "", fmt.Errorf("exthost: invalid extension ID %q", extID)
	}
	return clean, nil
}

func safeSubFilePath(extDir, subdir, extID string) (string, error) {
	dir := strings.TrimSpace(extDir)
	if dir == "" {
		return "", errors.New("exthost: extension directory is required")
	}
	cleanID, err := ValidateExtID(extID)
	if err != nil {
		return "", err
	}
	base := filepath.Clean(dir)
	targetDir := filepath.Join(base, subdir)
	target := filepath.Join(targetDir, cleanID+".json")
	rel, err := filepath.Rel(targetDir, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("exthost: unsafe path for extension %q", extID)
	}
	return target, nil
}

// DataFilePath returns <extDir>/data/<extId>.json after validating extID.
func DataFilePath(extDir, extID string) (string, error) {
	return safeSubFilePath(extDir, dataSubdir, extID)
}

// ModelCachePath returns <extDir>/model-cache/<extId>.json after validating extID.
func ModelCachePath(extDir, extID string) (string, error) {
	return safeSubFilePath(extDir, modelCacheSubdir, extID)
}

// writeFileAtomic writes data to a sibling temp file, fsyncs, and atomically replaces path.
// Retries rename briefly to tolerate transient Windows sharing violations under cross-process contention.
func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*.json")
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

	if _, err := tmp.Write(data); err != nil {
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

	var lastErr error
	delays := []time.Duration{
		2 * time.Millisecond,
		5 * time.Millisecond,
		10 * time.Millisecond,
		20 * time.Millisecond,
		35 * time.Millisecond,
		50 * time.Millisecond,
		80 * time.Millisecond,
		120 * time.Millisecond,
	}
	for attempt := 0; attempt <= len(delays); attempt++ {
		if err := os.Rename(tmpPath, path); err == nil {
			cleanup = false
			return nil
		} else {
			lastErr = err
		}
		if attempt < len(delays) {
			time.Sleep(delays[attempt])
		}
	}
	return lastErr
}

func readFileWithRetry(path string) ([]byte, error) {
	var lastErr error
	delays := []time.Duration{
		2 * time.Millisecond,
		5 * time.Millisecond,
		10 * time.Millisecond,
		20 * time.Millisecond,
	}
	for attempt := 0; attempt <= len(delays); attempt++ {
		raw, err := os.ReadFile(path)
		if err == nil || os.IsNotExist(err) {
			return raw, err
		}
		lastErr = err
		if attempt < len(delays) {
			time.Sleep(delays[attempt])
		}
	}
	return nil, lastErr
}

func removeFileIfExists(path string) error {
	err := os.Remove(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// ReadData reads all key-value entries from <extDir>/data/<extId>.json.
// Missing file returns an empty map and nil error.
func ReadData(extDir, extID string) (map[string]string, error) {
	p, err := DataFilePath(extDir, extID)
	if err != nil {
		return nil, err
	}
	mu := lockForPath(p)
	mu.Lock()
	defer mu.Unlock()
	return readDataUnlocked(p)
}

func readDataUnlocked(path string) (map[string]string, error) {
	raw, err := readFileWithRetry(path)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]string{}, nil
		}
		return nil, err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return map[string]string{}, nil
	}
	out := map[string]string{}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("exthost: parse extension data: %w", err)
	}
	if out == nil {
		out = map[string]string{}
	}
	return out, nil
}

// GetDataKey returns a single value from <extDir>/data/<extId>.json.
func GetDataKey(extDir, extID, key string) (string, bool) {
	if key == "" {
		return "", false
	}
	m, err := ReadData(extDir, extID)
	if err != nil {
		return "", false
	}
	v, ok := m[key]
	return v, ok
}

// SetDataKey updates a single key in <extDir>/data/<extId>.json using atomic replacement.
func SetDataKey(extDir, extID, key, value string) error {
	if key == "" || len(key) > maxDataKeyBytes {
		return errors.New("exthost: invalid storage key")
	}
	if len(value) > maxDataValueBytes {
		return errors.New("exthost: storage value exceeds size limit")
	}
	p, err := DataFilePath(extDir, extID)
	if err != nil {
		return err
	}
	mu := lockForPath(p)
	mu.Lock()
	defer mu.Unlock()

	m, err := readDataUnlocked(p)
	if err != nil {
		// Corrupted private data should not permanently wedge writes; reset to fresh map.
		m = map[string]string{}
	}
	if _, exists := m[key]; !exists && len(m) >= maxDataKeys {
		return errors.New("exthost: storage key limit exceeded")
	}
	m[key] = value
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	if len(raw) > maxDataFileBytes {
		return errors.New("exthost: storage file exceeds size limit")
	}
	return writeFileAtomic(p, raw)
}

// RemoveDataKey removes a single key from <extDir>/data/<extId>.json using atomic replacement.
func RemoveDataKey(extDir, extID, key string) error {
	if key == "" {
		return nil
	}
	p, err := DataFilePath(extDir, extID)
	if err != nil {
		return err
	}
	mu := lockForPath(p)
	mu.Lock()
	defer mu.Unlock()

	m, err := readDataUnlocked(p)
	if err != nil {
		return err
	}
	if _, exists := m[key]; !exists {
		return nil
	}
	delete(m, key)
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(p, raw)
}

// DeleteData removes <extDir>/data/<extId>.json (used when uninstalling an extension).
func DeleteData(extDir, extID string) error {
	p, err := DataFilePath(extDir, extID)
	if err != nil {
		return err
	}
	mu := lockForPath(p)
	mu.Lock()
	defer mu.Unlock()
	return removeFileIfExists(p)
}

// DeleteExtensionFiles removes both private data and model cache files for extID (used on uninstall).
func DeleteExtensionFiles(extDir, extID string) error {
	errData := DeleteData(extDir, extID)
	errCache := DeleteModelCache(extDir, extID)
	if errData != nil {
		return errData
	}
	return errCache
}
