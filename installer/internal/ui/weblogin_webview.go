//go:build !mygo_nowebview

package ui

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
)

// launchExtensionWebLogin opens an in-app ephemeral MyGo WebView window (WebView2 on Windows,
// WKWebView on macOS) with an isolated in-memory session. Zero WebView processes exist at rest;
// once the user signs in and closes the window, matching cookies (including HttpOnly) are saved
// encrypted into OS Credential Manager and the ephemeral session is wiped immediately.
func (a *App) launchExtensionWebLogin(c *mui.Context, m companionsync.ExtensionManifest) {
	if a.SyncStore == nil || strings.TrimSpace(m.Auth.LoginURL) == "" {
		c.Toast("该扩展未配置登录地址")
		return
	}
	parsed, err := url.Parse(strings.TrimSpace(m.Auth.LoginURL))
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" {
		c.Toast("无效的登录地址")
		return
	}

	sess := mygo.NewEphemeralSession()
	title := "登录 · " + m.Name
	win := mygo.NewWindow(mygo.WindowOptions{
		Title:           title,
		URL:             parsed.String(),
		Width:           1024,
		Height:          700,
		MinWidth:        640,
		MinHeight:       500,
		BackgroundColor: "#0D0D10",
		Page: mygo.PageOptions{
			Session: sess,
		},
	})

	// If native WebView failed to initialize (e.g., stripped Windows without WebView2 runtime),
	// fall back cleanly to our isolated Chromium/Edge CDP popup flow.
	if win == nil || win.Page() == nil {
		if win != nil {
			win.Close()
		}
		a.launchExtensionWebLoginFallbackCDP(c, m)
		return
	}

	win.SetWindowButtonsTheme(mygo.ThemeDark)
	if iconPNG := WindowIconPNG(); len(iconPNG) > 0 {
		_ = win.SetIcon(iconPNG)
	}

	a.ExtWebLoginBusy.Set(true)

	var (
		mu       sync.Mutex
		latest   []companionsync.CapturedCookie
		stopOnce sync.Once
		stopCh   = make(chan struct{})
	)

	snapshotCookies := func() {
		list, listErr := sess.Cookies.List(mygo.CookieFilter{})
		if listErr != nil || len(list) == 0 {
			return
		}
		conv := make([]companionsync.CapturedCookie, 0, len(list))
		for _, ck := range list {
			conv = append(conv, companionsync.CapturedCookie{
				Name:     ck.Name,
				Value:    ck.Value,
				Domain:   ck.Domain,
				Path:     ck.Path,
				Secure:   ck.Secure,
				HTTPOnly: ck.HTTPOnly,
			})
		}
		mu.Lock()
		latest = conv
		mu.Unlock()
	}

	// Continuously snapshot cookies while the user completes login so closing fast never drops them.
	go func() {
		ticker := time.NewTicker(800 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				snapshotCookies()
			}
		}
	}()

	win.OnClose(func(_ *mygo.CloseEvent) {
		snapshotCookies()
	})

	win.OnClosed(func() {
		stopOnce.Do(func() { close(stopCh) })
		mu.Lock()
		captured := append([]companionsync.CapturedCookie(nil), latest...)
		mu.Unlock()

		go func() {
			n, saveErr := a.SyncStore.SaveCapturedWebCookies(m.ID, parsed.String(), m.Auth.CookieDomains, captured)
			_ = sess.ClearData(mygo.SiteDataAll)
			postUI(c, func() {
				a.ExtWebLoginBusy.Set(false)
				a.ExtWebLoginRev.Set(a.ExtWebLoginRev.Peek() + 1)
				if saveErr != nil {
					c.Toast("网页登录未完成：" + saveErr.Error())
					return
				}
				c.Toast(fmt.Sprintf("登录成功（已安全保存 %d 项会话凭据）", n))
				a.onExtensionLoginSuccess(c, m.ID)
			})
		}()
	})
}

func (a *App) launchExtensionWebLoginFallbackCDP(c *mui.Context, m companionsync.ExtensionManifest) {
	a.ExtWebLoginBusy.Set(true)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		n, err := a.SyncStore.RunEphemeralWebLogin(ctx, m.ID, m.Auth.LoginURL, m.Auth.CookieDomains)
		postUI(c, func() {
			a.ExtWebLoginBusy.Set(false)
			a.ExtWebLoginRev.Set(a.ExtWebLoginRev.Peek() + 1)
			if err != nil {
				c.Toast("网页登录未完成：" + err.Error())
				return
			}
			c.Toast(fmt.Sprintf("登录成功（已安全保存 %d 项会话凭据）", n))
			a.onExtensionLoginSuccess(c, m.ID)
		})
	}()
}
