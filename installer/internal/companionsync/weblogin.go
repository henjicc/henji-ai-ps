package companionsync

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// CapturedCookie is a minimal serialized browser cookie stored encrypted in OS Credential Manager.
type CapturedCookie struct {
	Name     string `json:"name"`
	Value    string `json:"value"`
	Domain   string `json:"domain"`
	Path     string `json:"path,omitempty"`
	Secure   bool   `json:"secure,omitempty"`
	HTTPOnly bool   `json:"httpOnly,omitempty"`
}

type cdpTarget struct {
	ID                   string `json:"id"`
	Type                 string `json:"type"`
	Title                string `json:"title"`
	URL                  string `json:"url"`
	WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
}

// RunEphemeralWebLogin opens a clean, isolated, zero-bloat Chromium/Edge `--app` popup window
// for a `webLogin` extension, tracks its real lifetime via localhost CDP targets (handling
// Windows Edge/Chrome launcher parent processes that exit immediately after handing off to a
// child process), captures matching domain cookies continuously, closes the isolated browser
// cleanly once the user closes the login window, encrypts the cookies into OS Credential Manager,
// and removes the temporary browser profile directory.
func (s *Store) RunEphemeralWebLogin(ctx context.Context, extID, loginURL string, cookieDomains []string) (int, error) {
	if s == nil {
		return 0, errors.New("配置存储不可用")
	}
	parsed, err := url.Parse(strings.TrimSpace(loginURL))
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" {
		return 0, errors.New("无效的登录地址，仅支持 http/https")
	}

	browserBin := findChromiumBrowser()
	if browserBin == "" {
		return 0, errors.New("未找到本机 Edge 或 Chrome 浏览器，请改用手动粘贴 Cookie 方式登录")
	}

	port, err := pickFreeLocalPort()
	if err != nil {
		return 0, fmt.Errorf("分配本地端口失败：%w", err)
	}

	profileDir, err := os.MkdirTemp("", "henji-ext-weblogin-*")
	if err != nil {
		return 0, fmt.Errorf("创建临时登录目录失败：%w", err)
	}
	defer func() {
		// Give the isolated browser a moment to flush file locks before cleaning up.
		for i := 0; i < 6; i++ {
			if os.RemoveAll(profileDir) == nil {
				return
			}
			time.Sleep(200 * time.Millisecond)
		}
	}()

	args := []string{
		fmt.Sprintf("--app=%s", parsed.String()),
		"--window-size=1024,700",
		fmt.Sprintf("--user-data-dir=%s", profileDir),
		fmt.Sprintf("--remote-debugging-port=%d", port),
		"--remote-allow-origins=*",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-sync",
		"--disable-extensions",
		"--disable-features=msEdgeFRE,msImplicitSignIn",
	}

	cmd := exec.Command(browserBin, args...)
	if err := cmd.Start(); err != nil {
		return 0, fmt.Errorf("启动临时登录窗口失败：%w", err)
	}
	// Reap launcher process without tying login session lifetime to it (Edge launcher exits early).
	go func() { _ = cmd.Wait() }()

	domains := normalizeCookieDomains(parsed.Hostname(), cookieDomains)

	// 1. Wait up to 15s for the isolated browser's CDP server to come online.
	var browserWS string
	bootDeadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(bootDeadline) {
		select {
		case <-ctx.Done():
			return 0, ctx.Err()
		default:
		}
		if ws := fetchCDPBrowserWSURL(port); ws != "" {
			browserWS = ws
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if browserWS == "" {
		return 0, errors.New("临时登录窗口启动超时，请重试或使用手动 Cookie")
	}

	defer func() {
		// Ask the isolated browser instance to exit cleanly so no background Edge process lingers.
		if browserWS != "" {
			_ = sendCDPBrowserClose(browserWS)
		}
	}()

	// 2. Poll cookies and watch open web page targets until the user closes the login window.
	var (
		latestCookies    []CapturedCookie
		sawWebPage       bool
		missCount        int
		emptyPageCount   int
		pollTicker       = time.NewTicker(700 * time.Millisecond)
	)
	defer pollTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			return 0, ctx.Err()
		case <-pollTicker.C:
			targets, err := fetchCDPTargets(port)
			if err != nil {
				missCount++
				if missCount >= 2 {
					return s.finalizeCapturedCookies(extID, latestCookies)
				}
				continue
			}
			missCount = 0

			// Find active http/https page target (ignoring edge://, chrome-extension://, service workers).
			var activePageWS string
			for _, t := range targets {
				if t.Type == "page" && (strings.HasPrefix(t.URL, "http://") || strings.HasPrefix(t.URL, "https://")) {
					sawWebPage = true
					if activePageWS == "" && t.WebSocketDebuggerURL != "" {
						activePageWS = t.WebSocketDebuggerURL
					}
				}
			}

			// Grab cookies from Storage.getCookies (browser target) with fallback to page Network.getAllCookies.
			if all, cErr := fetchCDPCookies(browserWS, "Storage.getCookies"); cErr == nil && len(all) > 0 {
				if filtered := filterCookiesByDomains(all, domains); len(filtered) > 0 {
					latestCookies = filtered
				}
			} else if activePageWS != "" {
				if all, cErr := fetchCDPCookies(activePageWS, "Network.getAllCookies"); cErr == nil && len(all) > 0 {
					if filtered := filterCookiesByDomains(all, domains); len(filtered) > 0 {
						latestCookies = filtered
					}
				}
			}

			// Once the user closes the login web window, no http/https page target remains.
			if sawWebPage && activePageWS == "" {
				emptyPageCount++
				if emptyPageCount >= 2 {
					// Final cookie snapshot before shutting down the isolated browser.
					if all, cErr := fetchCDPCookies(browserWS, "Storage.getCookies"); cErr == nil && len(all) > 0 {
						if filtered := filterCookiesByDomains(all, domains); len(filtered) > 0 {
							latestCookies = filtered
						}
					}
					return s.finalizeCapturedCookies(extID, latestCookies)
				}
			} else {
				emptyPageCount = 0
			}
		}
	}
}

func (s *Store) finalizeCapturedCookies(extID string, cookies []CapturedCookie) (int, error) {
	if len(cookies) == 0 {
		return 0, errors.New("未捕获到登录凭据，请在网页中完成登录后再关闭窗口")
	}
	raw, err := json.Marshal(cookies)
	if err != nil {
		return 0, err
	}
	if err := s.SaveExtensionSecret(extID, "web_cookies", string(raw)); err != nil {
		return 0, fmt.Errorf("保存登录凭据失败：%w", err)
	}
	return len(cookies), nil
}

// SaveCapturedWebCookies filters cookies collected from an in-app ephemeral WebView session
// against the extension's target domains and stores them encrypted in OS Credential Manager.
func (s *Store) SaveCapturedWebCookies(extID, loginURL string, cookieDomains []string, all []CapturedCookie) (int, error) {
	if s == nil {
		return 0, errors.New("配置存储不可用")
	}
	host := ""
	if parsed, err := url.Parse(strings.TrimSpace(loginURL)); err == nil {
		host = parsed.Hostname()
	}
	domains := normalizeCookieDomains(host, cookieDomains)
	filtered := filterCookiesByDomains(all, domains)
	return s.finalizeCapturedCookies(extID, filtered)
}

func findChromiumBrowser() string {
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		pf := os.Getenv("ProgramFiles")
		pf86 := os.Getenv("ProgramFiles(x86)")
		local := os.Getenv("LocalAppData")
		candidates = []string{
			filepath.Join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(pf, "Google", "Chrome", "Application", "chrome.exe"),
			filepath.Join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
			filepath.Join(local, "Google", "Chrome", "Application", "chrome.exe"),
		}
	case "darwin":
		candidates = []string{
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		}
	default:
		for _, name := range []string{"google-chrome", "chromium", "microsoft-edge"} {
			if p, err := exec.LookPath(name); err == nil {
				return p
			}
		}
	}
	for _, p := range candidates {
		if p != "" {
			if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
				return p
			}
		}
	}
	return ""
}

func pickFreeLocalPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func normalizeCookieDomains(host string, extra []string) []string {
	seen := map[string]bool{}
	var out []string
	add := func(d string) {
		d = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(d, ".")))
		if d == "" || seen[d] {
			return
		}
		seen[d] = true
		out = append(out, d)
	}
	for _, d := range extra {
		add(d)
	}
	if len(out) == 0 && host != "" {
		add(host)
		parts := strings.Split(strings.ToLower(host), ".")
		if len(parts) >= 2 {
			add(strings.Join(parts[len(parts)-2:], "."))
		}
	}
	return out
}

func filterCookiesByDomains(cookies []CapturedCookie, domains []string) []CapturedCookie {
	var out []CapturedCookie
	indexByKey := make(map[string]int, len(cookies))
	for _, ck := range cookies {
		cd := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ck.Domain), "."))
		if cd == "" || ck.Name == "" {
			continue
		}
		matched := false
		for _, d := range domains {
			if cd == d || strings.HasSuffix(cd, "."+d) {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		dedupKey := cd + "\x00" + ck.Path + "\x00" + ck.Name
		if idx, exists := indexByKey[dedupKey]; exists {
			out[idx] = ck
		} else {
			indexByKey[dedupKey] = len(out)
			out = append(out, ck)
		}
	}
	return out
}

func fetchCDPBrowserWSURL(port int) string {
	client := &http.Client{Timeout: 800 * time.Millisecond}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/json/version", port))
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	var info struct {
		WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&info); err != nil {
		return ""
	}
	return strings.TrimSpace(info.WebSocketDebuggerURL)
}

func fetchCDPTargets(port int) ([]cdpTarget, error) {
	client := &http.Client{Timeout: 800 * time.Millisecond}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/json/list", port))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var list []cdpTarget
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&list); err != nil {
		return nil, err
	}
	return list, nil
}

func sendCDPBrowserClose(wsURL string) error {
	_, err := cdpCall(wsURL, `{"id":99,"method":"Browser.close"}`, 99)
	return err
}

// fetchCDPCookies sends a single cookie-query command over a minimal pure-Go RFC 6455
// localhost WebSocket connection (zero external WebSocket dependency).
func fetchCDPCookies(wsURL, method string) ([]CapturedCookie, error) {
	if method == "" {
		method = "Storage.getCookies"
	}
	msg, err := cdpCall(wsURL, fmt.Sprintf(`{"id":1,"method":%q}`, method), 1)
	if err != nil {
		return nil, err
	}
	var env struct {
		ID     int `json:"id"`
		Result struct {
			Cookies []CapturedCookie `json:"cookies"`
		} `json:"result"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(msg, &env); err != nil {
		return nil, err
	}
	if env.Error != nil {
		return nil, errors.New(env.Error.Message)
	}
	return env.Result.Cookies, nil
}

func cdpCall(wsURL, payloadJSON string, expectID int) ([]byte, error) {
	u, err := url.Parse(wsURL)
	if err != nil {
		return nil, err
	}
	conn, err := net.DialTimeout("tcp", u.Host, 1200*time.Millisecond)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))

	var keyBytes [16]byte
	_, _ = rand.Read(keyBytes[:])
	wsKey := base64.StdEncoding.EncodeToString(keyBytes[:])
	reqPath := u.RequestURI()
	if reqPath == "" {
		reqPath = "/"
	}
	handshake := fmt.Sprintf(
		"GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		reqPath, u.Host, wsKey,
	)
	if _, err := conn.Write([]byte(handshake)); err != nil {
		return nil, err
	}
	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		return nil, fmt.Errorf("cdp websocket upgrade failed: %s", strings.TrimSpace(statusLine))
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return nil, err
		}
		if line == "\r\n" || line == "\n" {
			break
		}
	}

	if err := writeWSClientTextFrame(conn, []byte(payloadJSON)); err != nil {
		return nil, err
	}

	for i := 0; i < 12; i++ {
		msg, err := readWSServerTextFrame(br)
		if err != nil {
			return nil, err
		}
		var hdr struct {
			ID int `json:"id"`
		}
		if json.Unmarshal(msg, &hdr) == nil && hdr.ID == expectID {
			return msg, nil
		}
	}
	return nil, errors.New("no cdp response")
}

func writeWSClientTextFrame(w io.Writer, payload []byte) error {
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	hdr := make([]byte, 0, 14)
	hdr = append(hdr, 0x81) // FIN + text
	n := len(payload)
	switch {
	case n < 126:
		hdr = append(hdr, byte(0x80|n))
	case n <= 0xFFFF:
		hdr = append(hdr, 0x80|126, byte(n>>8), byte(n))
	default:
		hdr = append(hdr, 0x80|127)
		var b8 [8]byte
		binary.BigEndian.PutUint64(b8[:], uint64(n))
		hdr = append(hdr, b8[:]...)
	}
	hdr = append(hdr, mask[:]...)
	masked := make([]byte, n)
	for i := range payload {
		masked[i] = payload[i] ^ mask[i%4]
	}
	if _, err := w.Write(hdr); err != nil {
		return err
	}
	_, err := w.Write(masked)
	return err
}

func readWSServerTextFrame(r *bufio.Reader) ([]byte, error) {
	var out []byte
	for {
		b0, err := r.ReadByte()
		if err != nil {
			return nil, err
		}
		b1, err := r.ReadByte()
		if err != nil {
			return nil, err
		}
		fin := (b0 & 0x80) != 0
		opcode := b0 & 0x0F
		masked := (b1 & 0x80) != 0
		n := uint64(b1 & 0x7F)
		switch n {
		case 126:
			var b2 [2]byte
			if _, err := io.ReadFull(r, b2[:]); err != nil {
				return nil, err
			}
			n = uint64(binary.BigEndian.Uint16(b2[:]))
		case 127:
			var b8 [8]byte
			if _, err := io.ReadFull(r, b8[:]); err != nil {
				return nil, err
			}
			n = binary.BigEndian.Uint64(b8[:])
		}
		if n > 8<<20 {
			return nil, errors.New("cdp frame too large")
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(r, mask[:]); err != nil {
				return nil, err
			}
		}
		buf := make([]byte, n)
		if _, err := io.ReadFull(r, buf); err != nil {
			return nil, err
		}
		if masked {
			for i := range buf {
				buf[i] ^= mask[i%4]
			}
		}
		if opcode == 8 {
			return nil, io.EOF
		}
		if opcode == 1 || opcode == 0 {
			out = append(out, buf...)
			if fin {
				return out, nil
			}
		}
	}
}
