// Command companion is the floating Photoshop window. It works through the standalone bridge plugin
// (henji-ps-bridge), so it depends on neither UXP nor an Adobe sign-in.
package main

import (
	"embed"
	"io/fs"
	"log"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"

	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

//go:embed web
var web embed.FS

func main() {
	if !claimInstance() {
		return
	}
	registerPath()
	work, err := os.MkdirTemp("", "henji-companion-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(work)

	pages, _ := fs.Sub(web, "web")
	mygo.SetFrontend(pages)
	mygo.Protocol.Handle("capture", mygo.FileServer(os.DirFS(work)))
	service := &Companion{work: work}
	mygo.Bind(service)

	mygo.App.WhenReady(func() {
		win := mygo.NewWindow(mygo.WindowOptions{
			Title: "痕迹 AI", URL: "/", Hidden: true, Width: 320, Height: 560, MinWidth: 280, MinHeight: 400,
			Frameless: true, CornerRadius: 8, SkipTaskbar: true,
			DisableMinimize: true, DisableMaximize: true, BackgroundColor: "#262626",
		})
		win.OnReadyToShow(func() {
			win.Show()
			follower := follow.Start(win.NativeHandle())
			go service.run(follower, func() { win.Show() })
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
