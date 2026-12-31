package companion

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	maxExtEntryScriptBytes = 2 << 20  // 2 MB max JS entry script
	maxExtFetchRespBytes   = 32 << 20 // 32 MB max image/JSON response
)

var extIDValidRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)

type extRegistryEntry struct {
	Manifest   json.RawMessage `json:"manifest"`
	Enabled    bool            `json:"enabled"`
	InstallDir string          `json:"installDir"`
}

type extRegistryFile struct {
	Extensions []extRegistryEntry `json:"extensions"`
}

type extManifestMeta struct {
	ID          string `json:"id"`
	Entry       string `json:"entry"`
	Auth        struct {
		Type          string   `json:"type"`
		LoginURL      string   `json:"loginUrl"`
		CookieDomains []string `json:"cookieDomains"`
	} `json:"auth"`
	Permissions struct {
		Network   []string `json:"network"`
		Photoshop []string `json:"photoshop"`
	} `json:"permissions"`
}

// ExtManifestPolicy holds the parsed host-enforced permission & credential rules from manifest.json.
type ExtManifestPolicy struct {
	ID            string
	Network       []string
	LoginURL      string
	CookieDomains []string
	Photoshop     []string
}

// ParseExtManifestPolicy parses permission and credential rules from a raw manifest.json payload.
func ParseExtManifestPolicy(manifestJSON json.RawMessage) (ExtManifestPolicy, error) {
	var meta extManifestMeta
	if err := json.Unmarshal(manifestJSON, &meta); err != nil {
		return ExtManifestPolicy{}, fmt.Errorf("解析扩展权限清单失败：%w", err)
	}
	return ExtManifestPolicy{
		ID:            strings.ToLower(strings.TrimSpace(meta.ID)),
		Network:       append([]string(nil), meta.Permissions.Network...),
		LoginURL:      strings.TrimSpace(meta.Auth.LoginURL),
		CookieDomains: append([]string(nil), meta.Auth.CookieDomains...),
		Photoshop:     append([]string(nil), meta.Permissions.Photoshop...),
	}, nil
}

// ExtFetchPolicy defines the host-enforced policy for ExecuteExtFetch so both the companion
// HostService and standalone runtimes (e.g. Manager) enforce the exact same credential rules.
type ExtFetchPolicy struct {
	ExtID        string
	Enabled      bool
	Manifest     ExtManifestPolicy
	Config       map[string]string
	GetRawSecret func(key string) (string, error)
	SetRawSecret func(key, value string) error
	Transport    http.RoundTripper
}

// LoadedExtensionPayload is delivered to the embedded QuickJS host runtime.
type LoadedExtensionPayload struct {
	ID            string            `json:"id"`
	Manifest      json.RawMessage   `json:"manifest"`
	Code          string            `json:"code"`
	Config        map[string]string `json:"config"`
	HasWebSession bool              `json:"hasWebSession"`
	InstallDir    string            `json:"installDir"`
}

// ExtListLoadedResponse bundles loaded extensions with a change revision stamp.
type ExtListLoadedResponse struct {
	Revision   string                   `json:"revision"`
	Extensions []LoadedExtensionPayload `json:"extensions"`
}

// ExtFetchRequest is a permission-scoped HTTP request issued by a .hjps extension.
type ExtFetchRequest struct {
	ExtID             string            `json:"extId"`
	URL               string            `json:"url"`
	Method            string            `json:"method,omitempty"`
	Headers           map[string]string `json:"headers,omitempty"`
	BodyText          string            `json:"bodyText,omitempty"`
	BodyBase64        string            `json:"bodyBase64,omitempty"`
	TimeoutMs         int               `json:"timeoutMs,omitempty"`
	UseSessionCookies bool              `json:"useSessionCookies,omitempty"`
	UseOAuthToken     bool              `json:"useOAuthToken,omitempty"`
	ResponseType      string            `json:"responseType,omitempty"` // "text" | "base64" | "auto"
}

// ExtFetchResponse is the JSON wire response returned to the QuickJS extension sandbox.
type ExtFetchResponse struct {
	Status     int               `json:"status"`
	StatusText string            `json:"statusText"`
	Headers    map[string]string `json:"headers"`
	BodyText   string            `json:"bodyText,omitempty"`
	BodyBase64 string            `json:"bodyBase64,omitempty"`
	IsBinary   bool              `json:"isBinary,omitempty"`
}

func (s *HostService) extensionsDir() string {
	if s.configDir != "" {
		return filepath.Join(filepath.Dir(filepath.Clean(s.configDir)), "extensions")
	}
	userCfg, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(userCfg) == "" {
		return ""
	}
	return filepath.Join(userCfg, "HenjiAI", "extensions")
}

// ExtRevision returns a cheap filesystem stamp of extensions.json + prefs.json so the
// QuickJS host can hot-reload installed/toggled/configured extensions without polling cost.
func (s *HostService) ExtRevision() string {
	stamp := func(p string) string {
		if p == "" {
			return "0"
		}
		fi, err := os.Stat(p)
		if err != nil {
			return "0"
		}
		return fmt.Sprintf("%d:%d", fi.ModTime().UnixNano(), fi.Size())
	}
	regPath := ""
	if dir := s.extensionsDir(); dir != "" {
		regPath = filepath.Join(dir, "extensions.json")
	}
	prefsPath := ""
	secretKeysPath := ""
	if s.configDir != "" {
		prefsPath = filepath.Join(s.configDir, "prefs.json")
		secretKeysPath = filepath.Join(s.configDir, "secret-keys.json")
	}
	return stamp(regPath) + "|" + stamp(prefsPath) + "|" + stamp(secretKeysPath)
}

func (s *HostService) readDiskPrefs() map[string]string {
	out := map[string]string{}
	if s.configDir == "" {
		return out
	}
	raw, err := os.ReadFile(filepath.Join(s.configDir, "prefs.json"))
	if err != nil {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = map[string]string{}
	}
	return out
}

// ExtListLoaded reads every enabled .hjps extension's manifest, entry JS script, and config.
func (s *HostService) ExtListLoaded() (*ExtListLoadedResponse, error) {
	resp := &ExtListLoadedResponse{
		Revision:   s.ExtRevision(),
		Extensions: []LoadedExtensionPayload{},
	}
	extRoot := s.extensionsDir()
	if extRoot == "" {
		return resp, nil
	}
	regRaw, err := os.ReadFile(filepath.Join(extRoot, "extensions.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return resp, nil
		}
		return resp, err
	}
	var reg extRegistryFile
	if err := json.Unmarshal(regRaw, &reg); err != nil {
		return resp, fmt.Errorf("解析 extensions.json 失败：%w", err)
	}

	absRoot, err := filepath.Abs(extRoot)
	if err != nil {
		return resp, err
	}
	prefs := s.readDiskPrefs()

	for _, item := range reg.Extensions {
		if !item.Enabled {
			continue
		}
		var meta extManifestMeta
		if err := json.Unmarshal(item.Manifest, &meta); err != nil {
			continue
		}
		extID := strings.ToLower(strings.TrimSpace(meta.ID))
		if !extIDValidRe.MatchString(extID) {
			continue
		}
		entryRel := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(meta.Entry)), "./")
		if entryRel == "" {
			entryRel = "connector.js"
		}
		if strings.HasPrefix(entryRel, "/") || strings.Contains(entryRel, "..") {
			continue
		}

		// Strictly confine loaded files to <extensionsDir>/<extID> (never trust arbitrary InstallDir).
		safeDir := filepath.Join(absRoot, extID)
		entryPath := filepath.Clean(filepath.Join(safeDir, filepath.FromSlash(entryRel)))
		rel, relErr := filepath.Rel(safeDir, entryPath)
		if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		fi, statErr := os.Stat(entryPath)
		if statErr != nil || fi.IsDir() || fi.Size() > maxExtEntryScriptBytes {
			continue
		}
		codeBytes, readErr := os.ReadFile(entryPath)
		if readErr != nil {
			continue
		}

		cfg := map[string]string{}
		if rawCfg := strings.TrimSpace(prefs["ext_cfg_"+extID]); rawCfg != "" {
			_ = json.Unmarshal([]byte(rawCfg), &cfg)
		}
		hasWebSession := false
		if sec, err := s.extGetSecretRaw(extID, "web_cookies"); err == nil && strings.TrimSpace(sec) != "" {
			hasWebSession = true
		}

		resp.Extensions = append(resp.Extensions, LoadedExtensionPayload{
			ID:            extID,
			Manifest:      item.Manifest,
			Code:          string(codeBytes),
			Config:        cfg,
			HasWebSession: hasWebSession,
			InstallDir:    safeDir,
		})
	}
	return resp, nil
}

func validateExtSecretArgs(extID, key string) (string, string, error) {
	id := strings.ToLower(strings.TrimSpace(extID))
	k := strings.ToLower(strings.TrimSpace(key))
	if !extIDValidRe.MatchString(id) {
		return "", "", fmt.Errorf("无效的扩展标识：%q", extID)
	}
	if k == "" || len(k) > 64 || strings.ContainsAny(k, "/\\ \t\r\n") {
		return "", "", fmt.Errorf("无效的扩展密钥字段：%q", key)
	}
	return id, k, nil
}

// IsReservedExtSecretKey reports whether key is managed exclusively by the host
// and must not be directly read or written by extension code.
func IsReservedExtSecretKey(key string) bool {
	switch strings.ToLower(strings.TrimSpace(key)) {
	case "oauth_token", "web_cookies":
		return true
	default:
		return false
	}
}

func (s *HostService) extGetSecretRaw(extID, key string) (string, error) {
	id, k, err := validateExtSecretArgs(extID, key)
	if err != nil {
		return "", err
	}
	if s.secrets == nil {
		return "", nil
	}
	raw, err := s.secrets.Get("ext_secret_" + id + "_" + k)
	if err != nil {
		return "", nil
	}
	return string(raw), nil
}

func (s *HostService) extSetSecretRaw(extID, key, value string) error {
	id, k, err := validateExtSecretArgs(extID, key)
	if err != nil {
		return err
	}
	if s.secrets == nil {
		return nil
	}
	fullKey := "ext_secret_" + id + "_" + k
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		_ = s.secrets.Delete(fullKey)
		return nil
	}
	return s.secrets.Set(fullKey, []byte(trimmed))
}

// ExtGetSecret reads a secret strictly scoped to `ext_secret_<extID>_<key>`.
// Host-managed credentials (`oauth_token`, `web_cookies`) are denied to extensions.
func (s *HostService) ExtGetSecret(extID, key string) (string, error) {
	id, k, err := validateExtSecretArgs(extID, key)
	if err != nil {
		return "", err
	}
	if IsReservedExtSecretKey(k) {
		return "", fmt.Errorf("扩展无权直接读取受保护凭据 %q", k)
	}
	return s.extGetSecretRaw(id, k)
}

// ExtSetSecret writes or clears a secret strictly scoped to `ext_secret_<extID>_<key>`.
// Host-managed credentials (`oauth_token`, `web_cookies`) are denied to extensions.
func (s *HostService) ExtSetSecret(extID, key, value string) error {
	id, k, err := validateExtSecretArgs(extID, key)
	if err != nil {
		return err
	}
	if IsReservedExtSecretKey(k) {
		return fmt.Errorf("扩展无权直接写入受保护凭据 %q", k)
	}
	return s.extSetSecretRaw(id, k, value)
}

// ExtFetch executes an HTTP request on behalf of an installed, enabled .hjps extension
// after verifying the target host and credential rules against the extension's manifest.
func (s *HostService) ExtFetch(ctx context.Context, req ExtFetchRequest) (*ExtFetchResponse, error) {
	extID := strings.ToLower(strings.TrimSpace(req.ExtID))
	if !extIDValidRe.MatchString(extID) {
		return nil, fmt.Errorf("无效的扩展标识：%q", req.ExtID)
	}
	policy, err := s.loadExtensionFetchPolicy(extID)
	if err != nil {
		return nil, err
	}
	return ExecuteExtFetch(ctx, policy, req)
}

// ExecuteExtFetch executes a permission- and credential-scoped HTTP request for an extension.
// Both the companion HostService and standalone extension runtimes reuse this function so
// network allowlist, OAuth same-origin, cookieDomains, and redirect stripping rules stay identical.
func ExecuteExtFetch(ctx context.Context, policy ExtFetchPolicy, req ExtFetchRequest) (*ExtFetchResponse, error) {
	extID := strings.ToLower(strings.TrimSpace(policy.ExtID))
	if extID == "" {
		extID = strings.ToLower(strings.TrimSpace(req.ExtID))
	}
	if !extIDValidRe.MatchString(extID) {
		return nil, fmt.Errorf("无效的扩展标识：%q", extID)
	}
	if !policy.Enabled {
		return nil, fmt.Errorf("扩展「%s」已停用，无法发起网络请求", extID)
	}

	parsed, err := url.Parse(strings.TrimSpace(req.URL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("扩展请求地址无效：%q", req.URL)
	}

	allowedDomains := policy.Manifest.Network
	if !isHostAllowedByExtensionManifest(parsed.Hostname(), allowedDomains) {
		return nil, fmt.Errorf("扩展「%s」未声明访问域名 %q 的网络权限", extID, parsed.Hostname())
	}

	targetOrigin, okTarget := originFromURL(parsed)
	if !okTarget {
		return nil, fmt.Errorf("扩展请求地址无效：%q", req.URL)
	}

	allowedOAuthOrigins := collectAllowedOAuthOrigins(policy.Manifest.LoginURL, policy.Config)
	if req.UseOAuthToken {
		if !isOriginInList(targetOrigin, allowedOAuthOrigins) {
			return nil, fmt.Errorf("扩展「%s」禁止向非授权来源 %q 发送 OAuth 令牌", extID, targetOrigin.String())
		}
	}

	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodGet
	}
	var bodyReader io.Reader
	if req.BodyBase64 != "" {
		raw, decErr := base64.StdEncoding.DecodeString(req.BodyBase64)
		if decErr != nil {
			return nil, fmt.Errorf("解码请求体失败：%w", decErr)
		}
		bodyReader = bytes.NewReader(raw)
	} else if req.BodyText != "" {
		bodyReader = strings.NewReader(req.BodyText)
	}

	timeout := 90 * time.Second
	if req.TimeoutMs > 0 && req.TimeoutMs <= 300_000 {
		timeout = time.Duration(req.TimeoutMs) * time.Millisecond
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(reqCtx, method, parsed.String(), bodyReader)
	if err != nil {
		return nil, err
	}
	for k, v := range req.Headers {
		if strings.TrimSpace(k) != "" {
			httpReq.Header.Set(k, v)
		}
	}

	if req.UseSessionCookies && isHostInCookieDomains(parsed.Hostname(), policy.Manifest.CookieDomains) {
		if cookieHeader := buildExtCookieHeader(policy.GetRawSecret, parsed.Hostname(), parsed.Scheme == "https"); cookieHeader != "" {
			if existing := strings.TrimSpace(httpReq.Header.Get("Cookie")); existing != "" {
				httpReq.Header.Set("Cookie", existing+"; "+cookieHeader)
			} else {
				httpReq.Header.Set("Cookie", cookieHeader)
			}
		}
	}

	if req.UseOAuthToken {
		tok, tokErr := resolveExtOAuthAccessToken(reqCtx, extID, policy.GetRawSecret, policy.SetRawSecret, policy.Transport)
		if tokErr != nil {
			return nil, tokErr
		}
		if tok != "" {
			httpReq.Header.Set("Authorization", "Bearer "+tok)
		}
	}

	client := &http.Client{
		Timeout:   timeout,
		Transport: policy.Transport,
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if len(via) >= 6 {
				return errors.New("重定向次数过多")
			}
			if !isHostAllowedByExtensionManifest(r.URL.Hostname(), allowedDomains) {
				return fmt.Errorf("拒绝重定向至未授权域名：%q", r.URL.Hostname())
			}
			nextOrigin, okNext := originFromURL(r.URL)
			if !okNext || nextOrigin != targetOrigin {
				// Never carry credentials across origins (scheme, host, or port change).
				r.Header.Del("Authorization")
				r.Header.Del("Cookie")
			}
			return nil
		},
	}

	httpResp, err := client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer httpResp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(httpResp.Body, maxExtFetchRespBytes+1))
	if err != nil {
		return nil, err
	}
	if len(rawBody) > maxExtFetchRespBytes {
		return nil, errors.New("扩展接口返回体积超过 32 MB 上限")
	}

	headers := make(map[string]string, len(httpResp.Header))
	for k, vals := range httpResp.Header {
		if len(vals) > 0 {
			headers[strings.ToLower(k)] = strings.Join(vals, ", ")
		}
	}

	ct := strings.ToLower(httpResp.Header.Get("Content-Type"))
	wantBinary := req.ResponseType == "base64" ||
		(req.ResponseType != "text" && (strings.HasPrefix(ct, "image/") || strings.HasPrefix(ct, "application/octet-stream")))

	out := &ExtFetchResponse{
		Status:     httpResp.StatusCode,
		StatusText: httpResp.Status,
		Headers:    headers,
		IsBinary:   wantBinary,
	}
	if wantBinary {
		out.BodyBase64 = base64.StdEncoding.EncodeToString(rawBody)
	} else {
		out.BodyText = string(rawBody)
	}
	return out, nil
}

func (s *HostService) loadExtensionFetchPolicy(extID string) (ExtFetchPolicy, error) {
	extRoot := s.extensionsDir()
	if extRoot == "" {
		return ExtFetchPolicy{}, errors.New("扩展目录不可用")
	}
	regRaw, err := os.ReadFile(filepath.Join(extRoot, "extensions.json"))
	if err != nil {
		return ExtFetchPolicy{}, fmt.Errorf("未找到已安装扩展「%s」", extID)
	}
	var reg extRegistryFile
	if err := json.Unmarshal(regRaw, &reg); err != nil {
		return ExtFetchPolicy{}, fmt.Errorf("解析 extensions.json 失败：%w", err)
	}

	var matched *extRegistryEntry
	for i := range reg.Extensions {
		var meta extManifestMeta
		if err := json.Unmarshal(reg.Extensions[i].Manifest, &meta); err != nil {
			continue
		}
		if strings.ToLower(strings.TrimSpace(meta.ID)) == extID {
			matched = &reg.Extensions[i]
			break
		}
	}
	if matched == nil {
		return ExtFetchPolicy{}, fmt.Errorf("未找到已安装扩展「%s」", extID)
	}
	if !matched.Enabled {
		return ExtFetchPolicy{}, fmt.Errorf("扩展「%s」已停用，无法发起网络请求", extID)
	}

	manifestRaw := matched.Manifest
	if diskRaw, rErr := os.ReadFile(filepath.Join(extRoot, extID, "manifest.json")); rErr == nil && len(diskRaw) > 0 {
		manifestRaw = diskRaw
	}
	manifestPolicy, err := ParseExtManifestPolicy(manifestRaw)
	if err != nil {
		return ExtFetchPolicy{}, err
	}

	cfg := map[string]string{}
	prefs := s.readDiskPrefs()
	if rawCfg := strings.TrimSpace(prefs["ext_cfg_"+extID]); rawCfg != "" {
		_ = json.Unmarshal([]byte(rawCfg), &cfg)
	}

	return ExtFetchPolicy{
		ExtID:    extID,
		Enabled:  true,
		Manifest: manifestPolicy,
		Config:   cfg,
		GetRawSecret: func(key string) (string, error) {
			return s.extGetSecretRaw(extID, key)
		},
		SetRawSecret: func(key, value string) error {
			return s.extSetSecretRaw(extID, key, value)
		},
	}, nil
}

type httpOrigin struct {
	scheme string
	host   string
	port   string
}

func (o httpOrigin) String() string {
	return o.scheme + "://" + net.JoinHostPort(o.host, o.port)
}

func originFromURL(u *url.URL) (httpOrigin, bool) {
	if u == nil {
		return httpOrigin{}, false
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return httpOrigin{}, false
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" {
		return httpOrigin{}, false
	}
	port := strings.TrimSpace(u.Port())
	if port == "" {
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return httpOrigin{scheme: scheme, host: host, port: port}, true
}

func collectAllowedOAuthOrigins(loginURL string, cfg map[string]string) []httpOrigin {
	candidates := []string{loginURL}
	if cfg != nil {
		if mcpURL := strings.TrimSpace(cfg["mcpUrl"]); mcpURL != "" {
			candidates = append(candidates, mcpURL)
		}
	}
	var out []httpOrigin
	for _, raw := range candidates {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		u, err := url.Parse(raw)
		if err != nil {
			continue
		}
		orig, ok := originFromURL(u)
		if !ok || isOriginInList(orig, out) {
			continue
		}
		out = append(out, orig)
	}
	return out
}

func isOriginInList(target httpOrigin, list []httpOrigin) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func isHostInCookieDomains(host string, cookieDomains []string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" || len(cookieDomains) == 0 {
		return false
	}
	for _, raw := range cookieDomains {
		d := strings.ToLower(strings.TrimSpace(raw))
		if d == "" || d == "*" {
			continue
		}
		if strings.Contains(d, "://") {
			if u, err := url.Parse(d); err == nil && u.Hostname() != "" {
				d = strings.ToLower(u.Hostname())
			}
		}
		d = strings.TrimPrefix(d, "*.")
		d = strings.TrimPrefix(d, ".")
		if d == "" || d == "*" {
			continue
		}
		if d == "localhost" && (h == "localhost" || h == "127.0.0.1" || h == "::1") {
			return true
		}
		if h == d || strings.HasSuffix(h, "."+d) {
			return true
		}
		if ip := net.ParseIP(d); ip != nil && ip.Equal(net.ParseIP(h)) {
			return true
		}
	}
	return false
}

func isHostAllowedByExtensionManifest(host string, patterns []string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" {
		return false
	}
	for _, raw := range patterns {
		p := strings.ToLower(strings.TrimSpace(raw))
		if p == "" {
			continue
		}
		if p == "*" {
			return true
		}
		if p == "localhost" && (h == "localhost" || h == "127.0.0.1" || h == "::1") {
			return true
		}
		// Strip accidental scheme/path if manifest author wrote https://api.example.com
		if strings.Contains(p, "://") {
			if u, err := url.Parse(p); err == nil && u.Hostname() != "" {
				p = strings.ToLower(u.Hostname())
			}
		}
		if strings.HasPrefix(p, "*.") {
			suffix := strings.TrimPrefix(p, "*.")
			if h == suffix || strings.HasSuffix(h, "."+suffix) {
				return true
			}
			continue
		}
		if h == p {
			return true
		}
		// Allow matching IP literals explicitly
		if ip := net.ParseIP(p); ip != nil && ip.Equal(net.ParseIP(h)) {
			return true
		}
	}
	return false
}

func buildExtCookieHeader(getRawSecret func(key string) (string, error), host string, isHTTPS bool) string {
	if getRawSecret == nil {
		return ""
	}
	raw, err := getRawSecret("web_cookies")
	if err != nil || strings.TrimSpace(raw) == "" {
		raw, err = getRawSecret("cookie")
		if err != nil || strings.TrimSpace(raw) == "" {
			return ""
		}
	}
	trimmed := strings.TrimSpace(raw)
	// Support either JSON array of captured cookies OR raw Cookie header string pasted by user.
	if !strings.HasPrefix(trimmed, "[") {
		return trimmed
	}
	var cookies []struct {
		Name   string `json:"name"`
		Value  string `json:"value"`
		Domain string `json:"domain"`
		Secure bool   `json:"secure"`
	}
	if err := json.Unmarshal([]byte(trimmed), &cookies); err != nil {
		return ""
	}
	h := strings.ToLower(strings.TrimSpace(host))
	var pairs []string
	for _, ck := range cookies {
		if ck.Name == "" || (ck.Secure && !isHTTPS) {
			continue
		}
		cd := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ck.Domain), "."))
		if cd == "" || h == cd || strings.HasSuffix(h, "."+cd) {
			pairs = append(pairs, ck.Name+"="+ck.Value)
		}
	}
	return strings.Join(pairs, "; ")
}

func resolveExtOAuthAccessToken(
	ctx context.Context,
	extID string,
	getRawSecret func(key string) (string, error),
	setRawSecret func(key, value string) error,
	transport http.RoundTripper,
) (string, error) {
	if getRawSecret == nil {
		return "", fmt.Errorf("扩展「%s」尚未完成 OAuth 授权登录，请先在管理器「服务与扩展」中点击「授权登录」", extID)
	}
	raw, err := getRawSecret("oauth_token")
	if err != nil || strings.TrimSpace(raw) == "" {
		return "", fmt.Errorf("扩展「%s」尚未完成 OAuth 授权登录，请先在管理器「服务与扩展」中点击「授权登录」", extID)
	}
	var sess struct {
		AccessToken   string `json:"accessToken"`
		RefreshToken  string `json:"refreshToken"`
		TokenType     string `json:"tokenType"`
		ExpiresAt     int64  `json:"expiresAt"`
		ClientID      string `json:"clientId"`
		TokenEndpoint string `json:"tokenEndpoint"`
		Scope         string `json:"scope"`
	}
	if err := json.Unmarshal([]byte(raw), &sess); err != nil {
		// Also support raw bearer token string fallback.
		return strings.TrimSpace(raw), nil
	}
	now := time.Now().Unix()
	if sess.AccessToken != "" && (sess.ExpiresAt == 0 || sess.ExpiresAt-60 > now) {
		return sess.AccessToken, nil
	}
	// Refresh expired token automatically if refresh_token + tokenEndpoint are present.
	if sess.RefreshToken == "" || sess.TokenEndpoint == "" || sess.ClientID == "" {
		if sess.AccessToken != "" {
			return sess.AccessToken, nil
		}
		return "", fmt.Errorf("扩展「%s」授权已过期，请在管理器中重新点击「授权登录」", extID)
	}
	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", sess.RefreshToken)
	form.Set("client_id", sess.ClientID)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, sess.TokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	httpReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	client := &http.Client{Timeout: 20 * time.Second, Transport: transport}
	resp, err := client.Do(httpReq)
	if err != nil {
		return "", fmt.Errorf("刷新 OAuth 授权失败：%w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("OAuth 授权已失效（HTTP %d），请在管理器中重新点击「授权登录」", resp.StatusCode)
	}
	var refreshed struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &refreshed); err != nil || strings.TrimSpace(refreshed.AccessToken) == "" {
		return "", errors.New("刷新 OAuth 授权未返回有效 token")
	}
	sess.AccessToken = strings.TrimSpace(refreshed.AccessToken)
	if strings.TrimSpace(refreshed.RefreshToken) != "" {
		sess.RefreshToken = strings.TrimSpace(refreshed.RefreshToken)
	}
	if refreshed.ExpiresIn > 0 {
		sess.ExpiresAt = time.Now().Unix() + refreshed.ExpiresIn
	}
	if setRawSecret != nil {
		if updated, mErr := json.Marshal(sess); mErr == nil {
			_ = setRawSecret("oauth_token", string(updated))
		}
	}
	return sess.AccessToken, nil
}
