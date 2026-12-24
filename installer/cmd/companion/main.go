// Command companion is the floating Photoshop window. It hosts the full Henji AI React UI
// and TypeScript host runtime over the standalone bridge plugin (henji-ps-bridge), so it
// depends on neither UXP nor an Adobe sign-in.
package main

import (
	"log"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

func main() {
	if !claimInstance() {
		return
	}
	registerPath()

	proxy, err := companion.NewProxy()
	if err != nil {
		log.Fatalf("start companion proxy: %v", err)
	}
	defer proxy.Close()

	hostSvc, err := companion.NewHostService(companion.Options{
		Proxy:  proxy,
		Locale: mygo.App.Locale(),
	})
	if err != nil {
		log.Fatalf("init companion host service: %v", err)
	}
	defer hostSvc.Cleanup()

	mygo.SetFrontend(resolveFrontendFS())
	mygo.BindAs("DesktopHost", hostSvc)

	mygo.App.WhenReady(func() {
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           "痕迹 AI",
			URL:             "/",
			Hidden:          true,
			Width:           360,
			Height:          680,
			MinWidth:        300,
			MinHeight:       460,
			Frameless:       true,
			CornerRadius:    8,
			SkipTaskbar:     true,
			DisableMinimize: true,
			DisableMaximize: true,
			BackgroundColor: "#262626",
		})
		hostSvc.AttachWindow(win)
		win.OnReadyToShow(func() {
			win.Show()
			follower := follow.Start(win.NativeHandle())
			go hostSvc.RunBridgeLoop(follower, func() { win.Show() })
		})
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}

// registerPath tells the bridge's menu command what to start.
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
	if os.MkdirAll(root, 0o755) == nil {
		_ = os.WriteFile(filepath.Join(root, "companion-path.txt"), []byte(exe), 0o644)
	}
}
