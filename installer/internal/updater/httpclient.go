package updater

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	DefaultUserAgent = "HenjiAI-PS-Installer"
	maxRedirects     = 5
)

func isPrivateOrLoopbackHost(host string) bool {
	h := strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified()
	}
	return false
}

// NewSafeHTTPClient builds an HTTP client with explicit User-Agent, strict redirect cap,
// HTTPS downgrade prevention, and redirect protection against loopback/private IPs.
// When allowProxy is false, it forces direct connection.
func NewSafeHTTPClient(connectTimeout, responseHeaderTimeout time.Duration, allowProxy bool, userAgent string) *http.Client {
	if userAgent == "" {
		userAgent = DefaultUserAgent
	}
	proxyFn := http.ProxyFromEnvironment
	if !allowProxy {
		proxyFn = nil
	}
	dialer := &net.Dialer{
		Timeout:   connectTimeout,
		KeepAlive: 30 * time.Second,
	}
	baseTransport := &http.Transport{
		Proxy:                 proxyFn,
		DialContext:           dialer.DialContext,
		TLSHandshakeTimeout:   connectTimeout,
		ResponseHeaderTimeout: responseHeaderTimeout,
		ExpectContinueTimeout: 2 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	return &http.Client{
		Transport: &uaRoundTripper{base: baseTransport, userAgent: userAgent},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxRedirects {
				return fmt.Errorf("重定向次数超过上限 (%d)", maxRedirects)
			}
			prev := via[len(via)-1]
			if prev.URL.Scheme == "https" && req.URL.Scheme != "https" {
				return errors.New("拒绝从 HTTPS 重定向降级至非 HTTPS")
			}
			if prev.URL.Scheme == "https" && isPrivateOrLoopbackHost(req.URL.Hostname()) {
				return fmt.Errorf("拒绝从 HTTPS 重定向至内网或本机地址 (%s)", req.URL.Hostname())
			}
			return nil
		},
	}
}

type uaRoundTripper struct {
	base      http.RoundTripper
	userAgent string
}

func (rt *uaRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	cloned := req.Clone(req.Context())
	if cloned.Header.Get("User-Agent") == "" {
		cloned.Header.Set("User-Agent", rt.userAgent)
	}
	return rt.base.RoundTrip(cloned)
}

func sanitizedProxySummary(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	proxyURL, err := http.ProxyFromEnvironment(&http.Request{URL: parsed})
	if err != nil || proxyURL == nil {
		return ""
	}
	return fmt.Sprintf("%s://%s", proxyURL.Scheme, proxyURL.Host)
}

// DoWithProxyFallback executes a request via system/env proxy first; if it hits a connection
// or timeout error while a proxy is configured for the failing URL, it automatically retries
// once over a direct connection (mitigating stale local proxy ports on Windows).
func DoWithProxyFallback(
	ctx context.Context,
	method string,
	rawURL string,
	headers map[string]string,
	connectTimeout time.Duration,
	headerTimeout time.Duration,
	userAgent string,
) (*http.Response, error) {
	doOnce := func(allowProxy bool) (*http.Response, error) {
		client := NewSafeHTTPClient(connectTimeout, headerTimeout, allowProxy, userAgent)
		req, err := http.NewRequestWithContext(ctx, method, rawURL, nil)
		if err != nil {
			return nil, err
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		return client.Do(req)
	}

	resp, err := doOnce(true)
	if err == nil {
		return resp, nil
	}
	if errors.Is(err, context.Canceled) {
		return nil, err
	}

	// Check the actual failed hop URL if wrapped in *url.Error.
	failedURL := rawURL
	var uerr *url.Error
	if errors.As(err, &uerr) && strings.TrimSpace(uerr.URL) != "" {
		failedURL = uerr.URL
	}
	proxyHint := sanitizedProxySummary(failedURL)
	if proxyHint == "" {
		return nil, err
	}

	directResp, directErr := doOnce(false)
	if directErr == nil {
		return directResp, nil
	}
	return nil, fmt.Errorf("经代理(%s)请求失败：%v；已自动尝试直连仍失败：%w", proxyHint, err, directErr)
}
