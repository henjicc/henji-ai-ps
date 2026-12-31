package exthost

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/extruntime"
)

// HostOptions configures a shared extruntime.Host implementation for one extension.
type HostOptions struct {
	ExtID    string
	Enabled  bool
	Manifest companion.ExtManifestPolicy
	Config   map[string]string
	ExtDir   string // <configDir>/HenjiAI/extensions; if empty, storage falls back to in-memory map

	// GetSecret and SetSecret read/write raw secrets scoped to this extension
	// (including host-managed oauth_token/web_cookies used internally by ExecuteExtFetch).
	GetSecret func(ctx context.Context, key string) (string, error)
	SetSecret func(ctx context.Context, key, value string) error

	Transport http.RoundTripper
	Toast     func(message, kind string)
	Photoshop extruntime.PhotoshopHost
}

// Host implements extruntime.Host shared by the companion floating window and manager UI.
type Host struct {
	extID     string
	enabled   bool
	manifest  companion.ExtManifestPolicy
	config    map[string]string
	extDir    string
	getSecret func(ctx context.Context, key string) (string, error)
	setSecret func(ctx context.Context, key, value string) error
	transport http.RoundTripper
	toast     func(message, kind string)
	photoshop extruntime.PhotoshopHost

	memMu sync.RWMutex
	mem   map[string]string
}

var _ extruntime.Host = (*Host)(nil)

// NewHost builds an extruntime.Host scoped to a single extension.
func NewHost(opts HostOptions) (*Host, error) {
	extID, err := ValidateExtID(opts.ExtID)
	if err != nil {
		return nil, err
	}
	cfgCopy := make(map[string]string, len(opts.Config))
	for k, v := range opts.Config {
		cfgCopy[k] = v
	}
	return &Host{
		extID:     extID,
		enabled:   opts.Enabled,
		manifest:  opts.Manifest,
		config:    cfgCopy,
		extDir:    strings.TrimSpace(opts.ExtDir),
		getSecret: opts.GetSecret,
		setSecret: opts.SetSecret,
		transport: opts.Transport,
		toast:     opts.Toast,
		photoshop: opts.Photoshop,
		mem:       map[string]string{},
	}, nil
}

func (h *Host) Fetch(ctx context.Context, req companion.ExtFetchRequest) (*companion.ExtFetchResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	req.ExtID = h.extID
	policy := companion.ExtFetchPolicy{
		ExtID:     h.extID,
		Enabled:   h.enabled,
		ExtDir:    h.extDir,
		Manifest:  h.manifest,
		Config:    h.config,
		Transport: h.transport,
		GetRawSecret: func(key string) (string, error) {
			if h.getSecret == nil {
				return "", nil
			}
			return h.getSecret(ctx, key)
		},
		SetRawSecret: func(key, value string) error {
			if h.setSecret == nil {
				return nil
			}
			return h.setSecret(context.WithoutCancel(ctx), key, value)
		},
		SetRawSecretContext: func(saveCtx context.Context, key, value string) error {
			if h.setSecret == nil {
				return nil
			}
			return h.setSecret(saveCtx, key, value)
		},
	}
	return companion.ExecuteExtFetch(ctx, policy, req)
}

func (h *Host) GetSecret(ctx context.Context, key string) (string, error) {
	if companion.IsReservedExtSecretKey(key) {
		return "", fmt.Errorf("扩展无权直接读取受保护凭据 %q", strings.ToLower(strings.TrimSpace(key)))
	}
	if h.getSecret == nil {
		return "", nil
	}
	return h.getSecret(ctx, key)
}

func (h *Host) SetSecret(ctx context.Context, key, value string) error {
	if companion.IsReservedExtSecretKey(key) {
		return fmt.Errorf("扩展无权直接写入受保护凭据 %q", strings.ToLower(strings.TrimSpace(key)))
	}
	if h.setSecret == nil {
		return nil
	}
	return h.setSecret(ctx, key, value)
}

func (h *Host) StorageGet(key string) (string, bool) {
	if h.extDir != "" {
		return GetDataKey(h.extDir, h.extID, key)
	}
	h.memMu.RLock()
	v, ok := h.mem[key]
	h.memMu.RUnlock()
	return v, ok
}

func (h *Host) StorageSet(key, value string) {
	if h.extDir != "" {
		_ = SetDataKey(h.extDir, h.extID, key, value)
		return
	}
	h.memMu.Lock()
	h.mem[key] = value
	h.memMu.Unlock()
}

func (h *Host) StorageRemove(key string) {
	if h.extDir != "" {
		_ = RemoveDataKey(h.extDir, h.extID, key)
		return
	}
	h.memMu.Lock()
	delete(h.mem, key)
	h.memMu.Unlock()
}

func (h *Host) Toast(message, kind string) {
	if h.toast != nil {
		h.toast(message, kind)
	}
}

func (h *Host) Photoshop() extruntime.PhotoshopHost {
	return h.photoshop
}
