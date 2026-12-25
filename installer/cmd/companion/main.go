// Command companion is the floating Photoshop window. It hosts the full Henji AI React UI
// and TypeScript host runtime over the standalone bridge plugin (henji-ps-bridge), so it
// depends on neither UXP nor an Adobe sign-in.
package main

import (
	"log"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/locales/zh-Hans"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

func clampInt(v, lo, hi, fallback int) int {
	if v <= 0 {
		return fallback
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func main() {
	if !claimInstance() {
		return
	}
	registerPath()
	// Declare supported UI languages so mygo.App.Locale() resolves Chinese on Chinese OS
	// instead of falling back to English-only default, and native dialogs match the OS language.
	mygo.App.SetLanguages("zh-CN", "en-US")

	proxy, err := companion.NewProxy()
	if err != nil {
		log.Fatalf("start companion proxy: %v", err)
	}
	defer proxy.Close()

	hostSvc, err := companion.NewHostService(companion.Options{
		Proxy:      proxy,
		LocaleFunc: mygo.App.Locale,
	})
	if err != nil {
		log.Fatalf("init companion host service: %v", err)
	}
	defer hostSvc.Cleanup()

	savedWin := hostSvc.LoadWindowState()
	initW := clampInt(savedWin.Width, 300, 960, 360)
	initH := clampInt(savedWin.Height, 460, 1440, 680)

	mygo.SetFrontend(resolveFrontendFS())
	mygo.BindAs("DesktopHost", hostSvc.API())

	mygo.App.WhenReady(func() {
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           "痕迹 AI",
			URL:             "/",
			Hidden:          true,
			Width:           initW,
			Height:          initH,
			MinWidth:        300,
			MinHeight:       460,
			Frameless:       true,
			CornerRadius:    8,
			SkipTaskbar:     true,
			DisableMinimize: true,
			DisableMaximize: true,
			BackgroundColor: "#535353",
		})
		hostSvc.AttachWindow(win)
		win.OnReadyToShow(func() {
			follower := follow.Start(win.NativeHandle())
			hostSvc.AttachFollower(follower)
			follower.SetOnStateChange(func(st follow.WindowState) {
				hostSvc.SaveWindowState(st)
			})
			follower.SetOnDockChange(func(edge follow.Edge) {
				hostSvc.SetDockEdge(follow.DockEdgeName(edge))
			})
			if savedWin.HasPos || savedWin.DockEdge != follow.EdgeNone {
				follower.Restore(savedWin)
			}
			win.ShowInactive()
			present := func() {
				if hostSvc.IsCollapsed() {
					hostSvc.SetCollapsed(false)
				}
				win.ShowInactive()
				follower.Present()
			}
			watchInstanceWake(present)
			win.OnClosed(func() {
				follower.Stop()
			})
			go hostSvc.RunBridgeLoop(follower, present)
		})
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

// registerPath tells the bridge's menu command what to start using an atomic rename.
func registerPath() {
	dir, err := psbridge.SocketDir()
	if err != nil {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	root := filepath.Dir(dir)
	if os.MkdirAll(root, 0o755) != nil {
		return
	}
	target := filepath.Join(root, "companion-path.txt")
	tmp, err := os.CreateTemp(root, ".companion-path-*")
	if err != nil {
		_ = os.WriteFile(target, []byte(exe), 0o644)
		return
	}
	tmpPath := tmp.Name()
	_, werr := tmp.WriteString(exe)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		_ = os.Remove(tmpPath)
		return
	}
	if os.Rename(tmpPath, target) != nil {
		_ = os.WriteFile(target, []byte(exe), 0o644)
		_ = os.Remove(tmpPath)
	}
}
