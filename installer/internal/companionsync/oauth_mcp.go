package companionsync

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// MCPOAuthSession stores OAuth 2.1 PKCE tokens & refresh metadata encrypted in OS Credential Manager.
type MCPOAuthSession struct {
	AccessToken   string `json:"accessToken"`
	RefreshToken  string `json:"refreshToken,omitempty"`
	TokenType     string `json:"tokenType,omitempty"`
	ExpiresAt     int64  `json:"expiresAt,omitempty"` // Unix seconds
	ClientID      string `json:"clientId,omitempty"`
	TokenEndpoint string `json:"tokenEndpoint,omitempty"`
	Scope         string `json:"scope,omitempty"`
}

// HasExtensionOAuthSession reports whether extID currently holds a valid stored OAuth token.
func (s *Store) HasExtensionOAuthSession(extID string) bool {
	raw := s.GetExtensionSecret(extID, "oauth_token")
	if raw == "" {
		return false
	}
	if !strings.HasPrefix(raw, "{") {
		return true
	}
	var sess MCPOAuthSession
	if err := json.Unmarshal([]byte(raw), &sess); err != nil {
		return false
	}
	if strings.TrimSpace(sess.AccessToken) == "" {
		return false
	}
	if sess.ExpiresAt > 0 && time.Now().Unix() >= sess.ExpiresAt && strings.TrimSpace(sess.RefreshToken) == "" {
		return false
	}
	return true
}

// ClearExtensionOAuthSession clears stored MCP OAuth credentials for extID.
func (s *Store) ClearExtensionOAuthSession(extID string) error {
	return s.SaveExtensionSecret(extID, "oauth_token", "")
}

type oauthProtectedResourceMeta struct {
	Resource             string   `json:"resource"`
	AuthorizationServers []string `json:"authorization_servers"`
	ScopesSupported      []string `json:"scopes_supported"`
}

type oauthAuthServerMeta struct {
	Issuer                string   `json:"issuer"`
	AuthorizationEndpoint string   `json:"authorization_endpoint"`
	TokenEndpoint         string   `json:"token_endpoint"`
	RegistrationEndpoint  string   `json:"registration_endpoint"`
	ScopesSupported       []string `json:"scopes_supported"`
}

// RunMCPOAuthLogin performs standards-compliant MCP OAuth 2.1 + PKCE (RFC 9728 + RFC 8414 + RFC 7591):
// discovers the authorization server from mcpURL, registers an ephemeral localhost public client,
// opens the browser authorization page via openURL, receives the loopback callback, exchanges the
// code for tokens, and stores the session encrypted in OS Credential Manager.
func (s *Store) RunMCPOAuthLogin(
	ctx context.Context,
	extID, mcpURL string,
	openURL func(string),
) (*MCPOAuthSession, error) {
	if s == nil {
		return nil, errors.New("配置存储不可用")
	}
	if openURL == nil {
		return nil, errors.New("浏览器打开函数不可用")
	}
	parsedMCP, err := url.Parse(strings.TrimSpace(mcpURL))
	if err != nil || (parsedMCP.Scheme != "https" && parsedMCP.Scheme != "http") || parsedMCP.Host == "" {
		return nil, errors.New("无效的服务地址")
	}

	httpClient := &http.Client{Timeout: 20 * time.Second}
	origin := parsedMCP.Scheme + "://" + parsedMCP.Host

	// 1. Discover OAuth authorization server via RFC 9728 Protected Resource Metadata.
	var prMeta oauthProtectedResourceMeta
	if err := fetchJSON(ctx, httpClient, origin+"/.well-known/oauth-protected-resource", &prMeta); err != nil {
		return nil, fmt.Errorf("连接登录服务失败：%w", err)
	}
	if len(prMeta.AuthorizationServers) == 0 {
		return nil, errors.New("当前服务暂不支持网页登录")
	}
	authServerBase := strings.TrimRight(strings.TrimSpace(prMeta.AuthorizationServers[0]), "/")

	// 2. Fetch RFC 8414 Authorization Server Metadata.
	var asMeta oauthAuthServerMeta
	if err := fetchJSON(ctx, httpClient, authServerBase+"/.well-known/oauth-authorization-server", &asMeta); err != nil {
		return nil, fmt.Errorf("获取登录信息失败：%w", err)
	}
	if asMeta.AuthorizationEndpoint == "" || asMeta.TokenEndpoint == "" {
		return nil, errors.New("登录服务配置不完整")
	}

	// 3. Start ephemeral 127.0.0.1 callback server.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("启动本地登录回调失败：%w", err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	redirectURI := fmt.Sprintf("http://127.0.0.1:%d/callback", port)

	// 4. Dynamic Client Registration (RFC 7591) for a public PKCE client.
	if asMeta.RegistrationEndpoint == "" {
		return nil, errors.New("当前服务不支持自动登录")
	}
	regBody, _ := json.Marshal(map[string]any{
		"client_name":                "痕迹AI - PS版",
		"redirect_uris":              []string{redirectURI},
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": "none",
	})
	reqReg, err := http.NewRequestWithContext(ctx, http.MethodPost, asMeta.RegistrationEndpoint, strings.NewReader(string(regBody)))
	if err != nil {
		return nil, err
	}
	reqReg.Header.Set("Content-Type", "application/json")
	respReg, err := httpClient.Do(reqReg)
	if err != nil {
		return nil, fmt.Errorf("连接登录服务失败：%w", err)
	}
	rawReg, _ := io.ReadAll(io.LimitReader(respReg.Body, 1<<20))
	_ = respReg.Body.Close()
	if respReg.StatusCode < 200 || respReg.StatusCode >= 300 {
		return nil, fmt.Errorf("登录初始化失败（%d）", respReg.StatusCode)
	}
	var regResp struct {
		ClientID string `json:"client_id"`
	}
	if err := json.Unmarshal(rawReg, &regResp); err != nil || strings.TrimSpace(regResp.ClientID) == "" {
		return nil, errors.New("登录初始化失败")
	}

	// 5. Generate PKCE S256 verifier/challenge + random state and open browser.
	verifier := randomBase64URL(32)
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	state := randomBase64URL(16)

	scopes := prMeta.ScopesSupported
	if len(scopes) == 0 {
		scopes = asMeta.ScopesSupported
	}
	scopeStr := strings.Join(scopes, " ")

	authURL, err := url.Parse(asMeta.AuthorizationEndpoint)
	if err != nil {
		return nil, err
	}
	q := authURL.Query()
	q.Set("response_type", "code")
	q.Set("client_id", regResp.ClientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	q.Set("state", state)
	if scopeStr != "" {
		q.Set("scope", scopeStr)
	}
	if prMeta.Resource != "" {
		q.Set("resource", prMeta.Resource)
	}
	authURL.RawQuery = q.Encode()

	type cbResult struct {
		code string
		err  error
	}
	cbCh := make(chan cbResult, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if errParam := r.URL.Query().Get("error"); errParam != "" {
			desc := r.URL.Query().Get("error_description")
			_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><body style="background:#0d0d10;color:#f4f4f6;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0"><div><h2>登录未完成</h2><p>可以关闭此页面并返回「痕迹AI - PS版」。</p></div></body>`))
			select {
			case cbCh <- cbResult{err: fmt.Errorf("登录已取消：%s %s", errParam, desc)}:
			default:
			}
			return
		}
		if r.URL.Query().Get("state") != state {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("Invalid state"))
			return
		}
		code := strings.TrimSpace(r.URL.Query().Get("code"))
		if code == "" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("Missing code"))
			return
		}
		_, _ = w.Write([]byte(`<!doctype html><meta charset="utf-8"><body style="background:#0d0d10;color:#f4f4f6;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h2 style="color:#3dd68c">登录成功</h2><p style="color:#9ca3af">可以关闭此标签页，返回「痕迹AI - PS版」继续使用。</p></div></body>`))
		select {
		case cbCh <- cbResult{code: code}:
		default:
		}
	})

	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	openURL(authURL.String())

	var authCode string
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case res := <-cbCh:
		if res.err != nil {
			return nil, res.err
		}
		authCode = res.code
	}

	// 6. Exchange authorization code + PKCE verifier for access_token & refresh_token.
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", authCode)
	form.Set("redirect_uri", redirectURI)
	form.Set("client_id", regResp.ClientID)
	form.Set("code_verifier", verifier)
	if prMeta.Resource != "" {
		form.Set("resource", prMeta.Resource)
	}

	reqTok, err := http.NewRequestWithContext(ctx, http.MethodPost, asMeta.TokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	reqTok.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	respTok, err := httpClient.Do(reqTok)
	if err != nil {
		return nil, fmt.Errorf("完成登录失败：%w", err)
	}
	rawTok, _ := io.ReadAll(io.LimitReader(respTok.Body, 1<<20))
	_ = respTok.Body.Close()
	if respTok.StatusCode < 200 || respTok.StatusCode >= 300 {
		return nil, fmt.Errorf("完成登录失败（%d）", respTok.StatusCode)
	}

	var tokResp struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		TokenType    string `json:"token_type"`
		ExpiresIn    int64  `json:"expires_in"`
		Scope        string `json:"scope"`
	}
	if err := json.Unmarshal(rawTok, &tokResp); err != nil || strings.TrimSpace(tokResp.AccessToken) == "" {
		return nil, errors.New("登录结果无效，请重试")
	}

	var expiresAt int64
	if tokResp.ExpiresIn > 0 {
		expiresAt = time.Now().Unix() + tokResp.ExpiresIn
	}
	session := &MCPOAuthSession{
		AccessToken:   strings.TrimSpace(tokResp.AccessToken),
		RefreshToken:  strings.TrimSpace(tokResp.RefreshToken),
		TokenType:     strings.TrimSpace(tokResp.TokenType),
		ExpiresAt:     expiresAt,
		ClientID:      regResp.ClientID,
		TokenEndpoint: asMeta.TokenEndpoint,
		Scope:         strings.TrimSpace(tokResp.Scope),
	}
	rawSession, err := json.Marshal(session)
	if err != nil {
		return nil, err
	}
	if err := s.SaveExtensionSecret(extID, "oauth_token", string(rawSession)); err != nil {
		return nil, fmt.Errorf("保存登录信息失败：%w", err)
	}
	return session, nil
}

func fetchJSON(ctx context.Context, client *http.Client, targetURL string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return json.Unmarshal(raw, out)
}

func randomBase64URL(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
