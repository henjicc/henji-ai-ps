//go:build mygo_nowebview

package ui

import (
	"context"
	"fmt"
	"strings"
	"time"

	mui "github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
)

func (a *App) launchExtensionWebLogin(c *mui.Context, m companionsync.ExtensionManifest) {
	if a.SyncStore == nil || strings.TrimSpace(m.Auth.LoginURL) == "" {
		c.Toast("该扩展未配置登录地址")
		return
	}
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
