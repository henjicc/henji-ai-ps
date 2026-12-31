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

// RunEphemeralWebLogin opens a clean, isolated, zero-bloat Chromium/Edge `--app` popup window
// for a `webLogin` extension, polls cookies over localhost CDP while the user signs in, and saves
// matching cookies into OS Credential Manager once the user closes the window. The temporary browser
// profile directory is wiped immediately on exit.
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
	defer os.RemoveAll(profileDir)

	args := []string{
		fmt.Sprintf("--app=%s", parsed.String()),
		"--window-size=480,680",
		fmt.Sprintf("--user-data-dir=%s", profileDir),
		fmt.Sprintf("--remote-debugging-port=%d", port),
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-extensions",
	}

	cmd := exec.CommandContext(ctx, browserBin, args...)
	if err := cmd.Start(); err != nil {
		return 0, fmt.Errorf("启动临时登录窗口失败：%w", err)
	}

	doneCh := make(chan error, 1)
	go func() { doneCh <- cmd.Wait() }()

	domains := normalizeCookieDomains(parsed.Hostname(), cookieDomains)
	var latestCookies []CapturedCookie

	// Poll CDP Storage.getCookies until the user finishes signing in and closes the window.
	pollTicker := time.NewTicker(900 * time.Millisecond)
	defer pollTicker.Stop()

	wsURL := ""
	for {
		select {
		case <-ctx.Done():
			_ = cmd.Process.Kill()
			return 0, ctx.Err()
		case <-doneCh:
			if len(latestCookies) == 0 {
				return 0, errors.New("未捕获到登录凭据，请在登录完成后再关闭弹窗")
			}
			raw, err := json.Marshal(latestCookies)
			if err != nil {
				return 0, err
			}
			if err := s.SaveExtensionSecret(extID, "web_cookies", string(raw)); err != nil {
				return 0, fmt.Errorf("保存登录凭据失败：%w", err)
			}
			return len(latestCookies), nil
		case <-pollTicker.C:
			if wsURL == "" {
				wsURL = fetchCDPBrowserWSURL(port)
			}
			if wsURL == "" {
				continue
			}
			if all, err := fetchCDPCookies(wsURL); err == nil {
				if filtered := filterCookiesByDomains(all, domains); len(filtered) > 0 {
					latestCookies = filtered
				}
			}
		}
	}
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
	for _, ck := range cookies {
		cd := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ck.Domain), "."))
		if cd == "" || ck.Name == "" {
			continue
		}
		for _, d := range domains {
			if cd == d || strings.HasSuffix(cd, "."+d) {
				out = append(out, ck)
				break
			}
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

// fetchCDPCookies sends a single `Storage.getCookies` command over a minimal pure-Go RFC 6455
// localhost WebSocket connection (zero external WebSocket dependency).
func fetchCDPCookies(wsURL string) ([]CapturedCookie, error) {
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
		return nil, errors.New("cdp websocket upgrade failed")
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

	payload := []byte(`{"id":1,"method":"Storage.getCookies"}`)
	if err := writeWSClientTextFrame(conn, payload); err != nil {
		return nil, err
	}

	for i := 0; i < 8; i++ {
		msg, err := readWSServerTextFrame(br)
		if err != nil {
			return nil, err
		}
		var env struct {
			ID     int `json:"id"`
			Result struct {
				Cookies []CapturedCookie `json:"cookies"`
			} `json:"result"`
		}
		if json.Unmarshal(msg, &env) == nil && env.ID == 1 {
			return env.Result.Cookies, nil
		}
	}
	return nil, errors.New("no cdp cookie response")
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
