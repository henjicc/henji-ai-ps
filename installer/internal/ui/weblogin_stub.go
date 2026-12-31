//go:build mygo_nowebview

package ui

import (
	"context"
	"strings"
	"time"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
)

func (a *App) launchExtensionWebLogin(c *mui.Context, m companionsync.ExtensionManifest) {
	if a.SyncStore == nil || strings.TrimSpace(m.Auth.LoginURL) == "" {
		a.uiToast(c, "无法打开登录页面", "error")
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	if !a.beginExtensionLogin(m.ID, cancel) {
		cancel()
		return
	}
	go func() {
		defer cancel()
		_, err := a.SyncStore.RunEphemeralWebLogin(ctx, m.ID, m.Auth.LoginURL, m.Auth.CookieDomains)
		a.finishExtensionLogin(c, m.ID)
		postUI(c, func() {
			if err != nil {
				if msg := friendlyLoginError(err); msg != "" {
					a.uiToast(c, msg, "error")
				}
				return
			}
			a.uiToast(c, "登录成功", "success")
			a.onExtensionLoginSuccess(c, m.ID)
		})
	}()
}
