// Command companion is the native GPU floating Photoshop window for 痕迹 AI.
// Built with `-tags mygo_nowebview`, it embeds zero WebView2 / Chromium dependencies:
//   - UI layer: pure Go / MyGo native GPU rendering with PS 4-tier brightness sync & 120Hz morph
//   - Core runtime: embedded QuickJS-NG headless TS host running existing business logic & AI SDK
//   - Native I/O: direct Go net/http (SSE/WS), image decode, OS secrets, FS, and HenjiBridge.8li IPC
package main

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	_ "github.com/egoist/mygo/locales/zh-Hans"
	"github.com/egoist/mygo/ui"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/exthost"
	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsruntime"
	"github.com/henjicc/henji-ai-ps/installer/internal/nativeui"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

type companionPayload struct {
	BundleJS   []byte
	BundleGzip []byte
	DLLPath    string
	DLLGzip    []byte
}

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
	if code := run(); code != 0 {
		os.Exit(code)
	}
}

func run() int {
	claimRes := claimInstance()
	if !claimRes.Claimed {
		return 0
	}
	defer releaseInstance()

	// Open file logger and Go runtime crash output as early as possible so any
	// startup error or crash leaves a trace on disk.
	logDir := defaultCompanionLogDir()
	_ = os.MkdirAll(logDir, 0o700)
	logger, logErr := applog.Init(logDir)
	if logErr == nil {
		defer logger.Close()
		applog.Info("boot", "companion started pid=%d log=%s", os.Getpid(), logger.Path())
	}
	if crashFile, cerr := os.OpenFile(filepath.Join(logDir, "crash.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); cerr == nil {
		_ = debug.SetCrashOutput(crashFile, debug.CrashOptions{})
		defer crashFile.Close()
	}
	if claimRes.TookOverPID > 0 {
		applog.Warn("boot", "took over unresponsive previous instance pid=%d (%s)", claimRes.TookOverPID, claimRes.Detail)
	}

	registerPath()
	// Declare supported UI languages so mygo.App.Locale() resolves Chinese on Chinese OS
	// instead of falling back to English-only default, and native dialogs match the OS language.
	mygo.App.SetLanguages("zh-CN", "en-US")
	if runtime.GOOS == "darwin" {
		// Hide floating companion from macOS Dock & Cmd+Tab switcher (matching Windows SkipTaskbar).
		mygo.App.SetActivationPolicy(mygo.ActivationPolicyAccessory)
	}

	payload, err := resolveCompanionPayload()
	if err != nil {
		applog.Error("boot", "load companion payload failed: %v", err)
		showStartupError(startupErrPayload)
		return 1
	}

	sharedHTTP := companion.NewSharedHTTPClient()
	var appPtr atomic.Pointer[nativeui.AppState]

	hostSvc, err := companion.NewHostService(companion.Options{
		HTTPClient: sharedHTTP,
		LocaleFunc: mygo.App.Locale,
		EmitStatus: func(st companion.BridgeStatus) {
			if a := appPtr.Load(); a != nil {
				a.HandleBridgeStatus(st)
			}
		},
		EmitPsEvent: func(ev companion.PsEventPayload) {
			if a := appPtr.Load(); a != nil {
				a.HandlePsEvent(ev)
			}
		},
	})
	if err != nil {
		applog.Error("boot", "init companion host service failed: %v", err)
		showStartupError(startupErrHostInit)
		return 1
	}

	gutter := int(2 * nativeui.FloatingMargin)
	minWinW := 300 + gutter
	minWinH := 460 + gutter
	savedWin := hostSvc.LoadWindowState()
	initW := clampInt(savedWin.Width, minWinW, 960+gutter, 360+gutter)
	initH := clampInt(savedWin.Height, minWinH, 1440+gutter, 680+gutter)

	appState := nativeui.NewAppState(nil, hostSvc, nil)
	appPtr.Store(appState)

	hostSvc.SetExtensionToastHandler(func(_ string, message, kind string) {
		tone := "info"
		switch strings.ToLower(strings.TrimSpace(kind)) {
		case "error":
			tone = "error"
		case "success":
			tone = "success"
		}
		appState.PushToast(tone, message)
	})

	stopCh := make(chan struct{})
	var rtMu sync.Mutex
	var jsRT *jsruntime.Runtime
	var extMgr *exthost.Manager
	var openGuardPtr atomic.Pointer[openWatchdog]
	guard := newShutdownGuard(defaultShutdownTimeout, os.Exit)

	shutdown := func(reason string) {
		if !guard.Begin(reason) {
			return
		}
		if og := openGuardPtr.Load(); og != nil {
			og.Stop()
		}
		// Flush settings and persistence first before any step that could block.
		flushCtx, flushCancel := context.WithTimeout(context.Background(), shutdownFlushTimeout)
		appState.FlushSettingsSync(flushCtx)
		flushCancel()

		rtMu.Lock()
		rt := jsRT
		jsRT = nil
		mgr := extMgr
		extMgr = nil
		rtMu.Unlock()

		if rt != nil {
			ctx, cancel := context.WithTimeout(context.Background(), shutdownFlushTimeout)
			_ = rt.FlushPersistence(ctx)
			cancel()
		}

		// Cancel active extension calls and background refreshes before closing engines.
		hostSvc.CancelAllExtensionCalls()
		close(stopCh)

		if rt != nil {
			runBoundedStep("jsruntime.Close", shutdownCloseTimeout, func() {
				_ = rt.Close()
			})
		}
		if mgr != nil {
			hostSvc.SetExtensionRunner(nil)
			runBoundedStep("exthost.Manager.Close", shutdownCloseTimeout, func() {
				_ = mgr.Close()
			})
		}
	}

	mygo.App.WhenReady(func() {
		win := mygo.NewWindow(mygo.WindowOptions{
			Title:           "痕迹 AI",
			Hidden:          true,
			Width:           initW,
			Height:          initH,
			MinWidth:        minWinW,
			MinHeight:       minWinH,
			Frameless:       true,
			Transparent:     true,
			DisableResize:   true,
			DisableShadow:   true,
			SkipTaskbar:     true,
			DisableMinimize: true,
			DisableMaximize: true,
			Panel:           runtime.GOOS == "darwin",
			Content:         ui.View(nativeui.NewNativeCompanionView(appState)),
		})
		appState.Win = win
		hostSvc.AttachWindow(win)

		win.OnFileDrop(func(e *mygo.FileDropEvent) {
			if e == nil || len(e.Paths) == 0 {
				return
			}
			paths := append([]string(nil), e.Paths...)
			appState.PostUI(func() {
				appState.DroppedFiles.Set(paths)
			})
		})

		win.OnFocus(func() {
			if !appState.Collapsed.Peek() {
				appState.TriggerComfyAutoSync(nil)
			}
		})
		win.OnRestore(func() {
			if !appState.Collapsed.Peek() {
				appState.TriggerComfyAutoSync(nil)
			}
		})

		win.OnReadyToShow(func() {
			follower := follow.Start(win.NativeHandle())
			appState.Follower = follower
			hostSvc.AttachFollower(follower)
			follower.SetOnStateChange(func(st follow.WindowState) {
				hostSvc.SaveWindowState(st)
			})
			follower.SetOnDockChange(func(edge follow.Edge) {
				hostSvc.SetDockEdge(follow.DockEdgeName(edge))
			})
			follower.SetOnForegroundReturn(func() {
				if !appState.Collapsed.Peek() {
					appState.TriggerComfyAutoSync(nil)
				}
			})
			if savedWin.HasPos || savedWin.DockEdge != follow.EdgeNone {
				follower.Restore(savedWin)
			}
			win.ShowInactive()

			openGuard := newOpenWatchdog(defaultOpenUITimeout, defaultOpenRelaunchCooldown, appState.PostUIOnly, relaunchSelfExecutable)
			openGuardPtr.Store(openGuard)

			present := func(ack func()) {
				posted := appState.PostUIOnly(func() {
					if win == nil || win.IsDestroyed() {
						return
					}
					openGuard.CancelPending()
					wasCollapsed := appState.Collapsed.Peek()
					appState.ExpandFromBall()
					win.ShowInactive()
					follower.Present()
					if !wasCollapsed {
						appState.TriggerComfyAutoSync(nil)
					}
					if ack != nil {
						ack()
					}
				})
				if !posted {
					applog.Warn("instance", "wake skipped: UI context unavailable")
				}
			}
			onMenuToggle := func() {
				openGuard.Trigger(func() {
					if win == nil || win.IsDestroyed() {
						return
					}
					if appState.Collapsed.Peek() {
						appState.ExpandFromBall()
						win.ShowInactive()
						follower.Present()
						return
					}
					appState.ToggleCollapse()
				})
			}
			closeGracefully := func(reason string) {
				shutdown(reason)
				appState.PostUI(func() {
					if win != nil && !win.IsDestroyed() {
						win.Close()
					}
				})
			}
			hostSvc.SetOnPhotoshopExit(func() { closeGracefully("photoshop_exit") })
			watchInstanceWake(present)
			watchInstanceClose(func() { closeGracefully("installer_close") })

			win.OnClosed(func() {
				shutdown("window_closed")
				follower.Stop()
			})

			// Start Photoshop bridge loop immediately in parallel with JS runtime boot.
			go hostSvc.RunBridgeLoop(follower, onMenuToggle)

			// Boot in-process QuickJS-NG headless TS host (~74ms warm bytecode) and isolated extension manager.
			go func() {
				bootCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				runtimeCacheDir := filepath.Join(hostSvc.ConfigDir(), "runtime")
				sharedLib, libErr := jsruntime.LoadNativeLib(payload.DLLPath, payload.DLLGzip, runtimeCacheDir)
				if libErr != nil {
					applog.Error("boot", "load quickjs native lib failed: %v", libErr)
					appState.PushToast("error", "核心引擎加载失败: "+libErr.Error())
					return
				}

				var jsLogFunc func(level, msg string)
				var extLogFunc func(extID, level, msg string)
				if logger != nil {
					jsLogFunc = logger.JSLogFunc()
					extLogFunc = func(extID, level, msg string) {
						jsLogFunc(level, "[ext:"+extID+"] "+msg)
					}
				}

				mgr := exthost.NewManager(exthost.ManagerOptions{
					ExtDir:    hostSvc.ExtensionsDir(),
					Lib:       sharedLib,
					CacheDir:  runtimeCacheDir,
					Transport: sharedHTTP.Transport,
					GetSecret: func(_ context.Context, extID, key string) (string, error) {
						return hostSvc.GetExtensionSecretRaw(extID, key)
					},
					SetSecret: func(_ context.Context, extID, key, value string) error {
						return hostSvc.SetExtensionSecretRaw(extID, key, value)
					},
					Toast:     hostSvc.HandleExtensionToast,
					Photoshop: exthost.NewCompanionPhotoshopHost(hostSvc),
					LogFunc:   extLogFunc,
				})

				select {
				case <-stopCh:
					_ = mgr.Close()
					return
				default:
				}

				rtMu.Lock()
				extMgr = mgr
				rtMu.Unlock()
				hostSvc.SetExtensionRunner(exthost.NewCompanionRunner(mgr, hostSvc.ExtensionsDir()))

				rt, startErr := jsruntime.Start(bootCtx, jsruntime.Config{
					HostService: hostSvc,
					HTTPClient:  sharedHTTP,
					BundleJS:    payload.BundleJS,
					BundleGzip:  payload.BundleGzip,
					Lib:         sharedLib,
					CacheDir:    runtimeCacheDir,
					LogFunc:     jsLogFunc,
					OnUIMessage: appState.HandleUIMessage,
				})
				if startErr != nil {
					applog.Error("boot", "start headless jsruntime failed: %v", startErr)
					appState.PushToast("error", "核心引擎启动失败: "+startErr.Error())
					hostSvc.SetExtensionRunner(nil)
					rtMu.Lock()
					if extMgr == mgr {
						extMgr = nil
					}
					rtMu.Unlock()
					_ = mgr.Close()
					return
				}
				applog.Info("boot", "jsruntime ready in %v (warmBytecode=%v)", rt.BootDuration, rt.WarmBytecode)

				select {
				case <-stopCh:
					_ = rt.Close()
					return
				default:
				}

				rtMu.Lock()
				jsRT = rt
				rtMu.Unlock()

				appState.AttachRuntime(rt)
				appState.HydrateCatalogAndIcons()
				appState.StartBackgroundServices(stopCh)
			}()
		})
	})

	if err := mygo.App.Run(); err != nil {
		applog.Error("boot", "mygo.App.Run failed: %v", err)
		shutdown("app_run_error")
		hostSvc.Cleanup()
		guard.MarkDone("app_run_error")
		showStartupError(startupErrAppRun)
		return 1
	}

	shutdown("app_exit")
	hostSvc.Cleanup()
	guard.MarkDone("app_exit")
	return 0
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
