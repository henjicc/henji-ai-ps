package exthost

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/extruntime"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
)

// ExtensionSpec is the current snapshot of one installed extension passed to Manager.
type ExtensionSpec struct {
	ID            string
	Version       string // optional; extracted from Manifest.version when empty
	Manifest      json.RawMessage
	Code          string
	Config        map[string]string
	HasWebSession bool
	Enabled       bool
}

// ManagerOptions configures a multi-extension instance Manager.
type ManagerOptions struct {
	ExtDir      string
	Lib         *jsruntime.NativeLib
	DLLPath     string
	DLLGzip     []byte
	CacheDir    string
	MemoryLimit    uintptr
	MaxStack       uintptr
	LoadTimeout    time.Duration
	InterruptGrace time.Duration

	GetSecret func(ctx context.Context, extID, key string) (string, error)
	SetSecret func(ctx context.Context, extID, key, value string) error

	Transport http.RoundTripper
	Toast     func(extID, message, kind string)
	Photoshop extruntime.PhotoshopHost
	LogFunc   func(extID, level, msg string)
}

type managedInstance struct {
	extID       string
	inst        *extruntime.Instance
	fingerprint string

	mu       sync.Mutex
	inFlight int
	retired  bool
	closed   bool
	doneCh   chan struct{}
	onClosed func(*managedInstance)
}

func newManagedInstance(extID string, inst *extruntime.Instance, fp string, onClosed func(*managedInstance)) *managedInstance {
	return &managedInstance{
		extID:       extID,
		inst:        inst,
		fingerprint: fp,
		doneCh:      make(chan struct{}),
		onClosed:    onClosed,
	}
}

func (e *managedInstance) acquire() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.retired || e.closed {
		return false
	}
	e.inFlight++
	return true
}

func (e *managedInstance) release() {
	e.mu.Lock()
	e.inFlight--
	shouldClose := e.retired && e.inFlight == 0 && !e.closed
	if shouldClose {
		e.closed = true
	}
	e.mu.Unlock()

	if shouldClose {
		e.closeNow()
	}
}

// retire marks the instance as replaced. If no calls are running it closes immediately
// in a background goroutine; otherwise the last finishing call closes it.
func (e *managedInstance) retire() {
	e.mu.Lock()
	e.retired = true
	shouldClose := e.inFlight == 0 && !e.closed
	if shouldClose {
		e.closed = true
	}
	e.mu.Unlock()

	if shouldClose {
		go e.closeNow()
	}
}

// forceClose closes the underlying QuickJS instance immediately (used only during Manager.Close).
func (e *managedInstance) forceClose() {
	e.mu.Lock()
	e.retired = true
	already := e.closed
	e.closed = true
	e.mu.Unlock()

	if !already {
		e.closeNow()
	} else {
		<-e.doneCh
	}
}

func (e *managedInstance) closeNow() {
	_ = e.inst.Close()
	if e.onClosed != nil {
		e.onClosed(e)
	}
	close(e.doneCh)
}

// Manager caches live extension instances keyed by extension ID, rebuilding an instance
// when version, manifest, code, or config changes while letting in-flight calls on old
// instances complete or cancel naturally before closing them.
type Manager struct {
	opts ManagerOptions

	libMu sync.Mutex
	lib   *jsruntime.NativeLib

	mu       sync.Mutex
	closed   bool
	entries  map[string]*managedInstance
	retiring map[*managedInstance]struct{}
	extLocks map[string]*sync.Mutex
}

// NewManager creates a Manager with the provided host options.
func NewManager(opts ManagerOptions) *Manager {
	return &Manager{
		opts:     opts,
		lib:      opts.Lib,
		entries:  map[string]*managedInstance{},
		retiring: map[*managedInstance]struct{}{},
		extLocks: map[string]*sync.Mutex{},
	}
}

func (m *Manager) getExtLock(extID string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	if l, ok := m.extLocks[extID]; ok {
		return l
	}
	l := &sync.Mutex{}
	m.extLocks[extID] = l
	return l
}

func (m *Manager) ensureLib() (*jsruntime.NativeLib, error) {
	m.libMu.Lock()
	defer m.libMu.Unlock()
	if m.lib != nil {
		return m.lib, nil
	}
	lib, err := jsruntime.LoadNativeLib(m.opts.DLLPath, m.opts.DLLGzip, m.opts.CacheDir)
	if err != nil {
		return nil, err
	}
	m.lib = lib
	return lib, nil
}

func (m *Manager) acquire(ctx context.Context, spec ExtensionSpec) (*managedInstance, string, error) {
	extID, err := ValidateExtID(spec.ID)
	if err != nil {
		return nil, "", err
	}
	version := resolveSpecVersion(spec)
	fp := specFingerprint(version, spec)

	// Fast path: existing instance matches fingerprint.
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, "", extruntime.ErrClosed
	}
	if cur := m.entries[extID]; cur != nil && cur.fingerprint == fp && cur.acquire() {
		m.mu.Unlock()
		return cur, version, nil
	}
	m.mu.Unlock()

	// Serialize instance creation per extension ID so concurrent callers don't build duplicates
	// and other extensions remain unblocked.
	extLock := m.getExtLock(extID)
	extLock.Lock()
	defer extLock.Unlock()

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, "", extruntime.ErrClosed
	}
	if cur := m.entries[extID]; cur != nil && cur.fingerprint == fp && cur.acquire() {
		m.mu.Unlock()
		return cur, version, nil
	}
	m.mu.Unlock()

	inst, err := m.buildInstance(ctx, extID, spec)
	if err != nil {
		return nil, "", err
	}

	next := newManagedInstance(extID, inst, fp, m.onInstanceClosed)
	next.inFlight = 1 // acquired for caller before publishing

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = inst.Close()
		return nil, "", extruntime.ErrClosed
	}
	old := m.entries[extID]
	m.entries[extID] = next
	if old != nil {
		m.retiring[old] = struct{}{}
	}
	m.mu.Unlock()

	if old != nil {
		old.retire()
	}
	return next, version, nil
}

func (m *Manager) onInstanceClosed(e *managedInstance) {
	m.mu.Lock()
	delete(m.retiring, e)
	m.mu.Unlock()
}

func (m *Manager) buildInstance(ctx context.Context, extID string, spec ExtensionSpec) (*extruntime.Instance, error) {
	manifestRaw := spec.Manifest
	if len(manifestRaw) == 0 {
		manifestRaw = json.RawMessage(`{}`)
	}
	policy, err := companion.ParseExtManifestPolicy(manifestRaw)
	if err != nil {
		return nil, err
	}

	var toastFn func(message, kind string)
	if m.opts.Toast != nil {
		cb := m.opts.Toast
		toastFn = func(message, kind string) {
			cb(extID, message, kind)
		}
	}
	var logFn func(level, msg string)
	if m.opts.LogFunc != nil {
		cb := m.opts.LogFunc
		logFn = func(level, msg string) {
			cb(extID, level, msg)
		}
	}

	host, err := NewHost(HostOptions{
		ExtID:     extID,
		Enabled:   spec.Enabled,
		Manifest:  policy,
		Config:    spec.Config,
		ExtDir:    m.opts.ExtDir,
		Transport: m.opts.Transport,
		Toast:     toastFn,
		Photoshop: m.opts.Photoshop,
		GetSecret: func(callCtx context.Context, key string) (string, error) {
			if m.opts.GetSecret == nil {
				return "", nil
			}
			return m.opts.GetSecret(callCtx, extID, key)
		},
		SetSecret: func(callCtx context.Context, key, value string) error {
			if m.opts.SetSecret == nil {
				return nil
			}
			return m.opts.SetSecret(callCtx, extID, key, value)
		},
	})
	if err != nil {
		return nil, err
	}

	lib, err := m.ensureLib()
	if err != nil {
		return nil, err
	}

	return extruntime.New(ctx, extruntime.Options{
		ID:             extID,
		Manifest:       manifestRaw,
		Code:           spec.Code,
		Config:         spec.Config,
		HasWebSession:  spec.HasWebSession,
		Host:           host,
		Lib:            lib,
		MemoryLimit:    m.opts.MemoryLimit,
		MaxStack:       m.opts.MaxStack,
		LoadTimeout:    m.opts.LoadTimeout,
		InterruptGrace: m.opts.InterruptGrace,
		LogFunc:        logFn,
	})
}

// Invoke calls fnName on the extension described by spec, lazily creating or rebuilding
// its instance when version/code/config changed.
func (m *Manager) Invoke(ctx context.Context, spec ExtensionSpec, fnName string, argsJSON json.RawMessage) (json.RawMessage, error) {
	entry, _, err := m.acquire(ctx, spec)
	if err != nil {
		return nil, err
	}
	defer entry.release()
	return entry.inst.Invoke(ctx, fnName, argsJSON)
}

// InvokeAny tries fnNames in order on the extension instance and invokes the first exported function.
func (m *Manager) InvokeAny(ctx context.Context, spec ExtensionSpec, fnNames []string, argsJSON json.RawMessage) (json.RawMessage, error) {
	if len(fnNames) == 0 {
		return nil, fmt.Errorf("未指定要调用的扩展函数")
	}
	entry, _, err := m.acquire(ctx, spec)
	if err != nil {
		return nil, err
	}
	defer entry.release()
	for _, name := range fnNames {
		if name != "" && entry.inst.Has(name) {
			return entry.inst.Invoke(ctx, name, argsJSON)
		}
	}
	return nil, fmt.Errorf("扩展「%s」未实现函数 %s", entry.inst.ID(), strings.Join(fnNames, "/"))
}

// RefreshModels runs listModels on the extension described by spec and updates the on-disk model cache.
func (m *Manager) RefreshModels(ctx context.Context, spec ExtensionSpec) (*ModelCache, error) {
	entry, version, err := m.acquire(ctx, spec)
	if err != nil {
		return nil, err
	}
	defer entry.release()
	return RefreshModels(ctx, entry.inst, m.opts.ExtDir, version)
}

// Evict removes the cached instance for extID and force-closes it (along with any retiring
// instances for the same extID) so disabling, uninstalling, or resetting an extension leaves
// no background cleanup tasks running.
func (m *Manager) Evict(extID string) {
	cleanID, err := ValidateExtID(extID)
	if err != nil {
		return
	}
	var toClose []*managedInstance
	m.mu.Lock()
	if cur := m.entries[cleanID]; cur != nil {
		delete(m.entries, cleanID)
		m.retiring[cur] = struct{}{}
		toClose = append(toClose, cur)
	}
	for e := range m.retiring {
		if e.extID == cleanID {
			already := false
			for _, x := range toClose {
				if x == e {
					already = true
					break
				}
			}
			if !already {
				toClose = append(toClose, e)
			}
		}
	}
	m.mu.Unlock()

	for _, e := range toClose {
		e.forceClose()
	}
}

// Close shuts down the manager and closes all active and retiring extension instances.
func (m *Manager) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	toClose := make([]*managedInstance, 0, len(m.entries)+len(m.retiring))
	for k, e := range m.entries {
		toClose = append(toClose, e)
		delete(m.entries, k)
	}
	for e := range m.retiring {
		toClose = append(toClose, e)
	}
	m.mu.Unlock()

	var wg sync.WaitGroup
	for _, e := range toClose {
		wg.Add(1)
		go func(mi *managedInstance) {
			defer wg.Done()
			mi.forceClose()
		}(e)
	}
	wg.Wait()
	return nil
}

func resolveSpecVersion(spec ExtensionSpec) string {
	if v := strings.TrimSpace(spec.Version); v != "" {
		return v
	}
	if len(spec.Manifest) == 0 {
		return ""
	}
	var m struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(spec.Manifest, &m); err == nil {
		return strings.TrimSpace(m.Version)
	}
	return ""
}

func specFingerprint(version string, spec ExtensionSpec) string {
	h := sha256.New()
	writePart := func(tag, val string) {
		_, _ = fmt.Fprintf(h, "%s:%d:%s\n", tag, len(val), val)
	}
	writePart("v", version)
	writePart("m", strings.TrimSpace(string(spec.Manifest)))
	writePart("c", spec.Code)
	if spec.Enabled {
		writePart("en", "1")
	} else {
		writePart("en", "0")
	}
	if spec.HasWebSession {
		writePart("ws", "1")
	} else {
		writePart("ws", "0")
	}
	if len(spec.Config) > 0 {
		keys := make([]string, 0, len(spec.Config))
		for k := range spec.Config {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			writePart("k", k)
			writePart("val", spec.Config[k])
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}
