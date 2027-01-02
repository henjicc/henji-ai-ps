//go:build windows

package main

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func isolatedTestInstanceConfig(t *testing.T, tag string) instanceConfig {
	t.Helper()
	dir := t.TempDir()
	prefix := fmt.Sprintf(`Local\HenjiTestCompanion_%d_%d_%s`, os.Getpid(), time.Now().UnixNano(), tag)
	return instanceConfig{
		MutexName:        prefix + "_Mutex",
		WakeEventName:    prefix + "_Wake",
		AckEventName:     prefix + "_WakeAck",
		CloseEventName:   prefix + "_Close",
		StateFilePath:    filepath.Join(dir, "companion-instance.json"),
		LogDir:           filepath.Join(dir, "logs"),
		WindowTitle:      fmt.Sprintf("HenjiTestWin_%d_%s", os.Getpid(), tag),
		ExpectedExeNames: []string{"henji-test-unused.exe"},
		ExpectedExePath:  filepath.Clean(os.Args[0]),
		WakeTimeout:      300 * time.Millisecond,
		StartupGrace:     60 * time.Second,
		ExitWait:         1500 * time.Millisecond,
		DisableProcScan:  true,
		OnAlert:          func(string, string) {},
	}
}

func TestClaimInstanceWakeAckRequiresUIThread(t *testing.T) {
	cfg := isolatedTestInstanceConfig(t, "wake_ui")

	lock, res := claimInstanceWithConfig(cfg)
	if !res.Claimed || lock == nil {
		t.Fatalf("expected primary instance to claim lock, got %+v", res)
	}
	t.Cleanup(lock.Release)

	// Simulate a live UI event loop: wake watcher only posts to uiCh, never acks on background goroutine.
	uiCh := make(chan func(), 4)
	stopUI := make(chan struct{})
	var uiHandled atomic.Bool
	go func() {
		for {
			select {
			case fn := <-uiCh:
				fn()
			case <-stopUI:
				return
			}
		}
	}()
	t.Cleanup(func() { close(stopUI) })

	lock.watchWake(func(ack func()) {
		select {
		case uiCh <- func() {
			uiHandled.Store(true)
			ack()
		}:
		default:
		}
	})

	var alertCount atomic.Int32
	cfg2 := cfg
	cfg2.OnAlert = func(string, string) { alertCount.Add(1) }

	lock2, res2 := claimInstanceWithConfig(cfg2)
	if lock2 != nil || res2.Claimed {
		if lock2 != nil {
			lock2.Release()
		}
		t.Fatalf("expected second launch to exit quietly after wake ack, got %+v", res2)
	}
	if !uiHandled.Load() {
		t.Fatal("expected wake handler to execute on UI loop before ack")
	}
	if alertCount.Load() != 0 || res2.AlertShown {
		t.Fatalf("unexpected alert on healthy wake: count=%d res=%+v", alertCount.Load(), res2)
	}
}

func TestClaimInstanceWakeBackgroundWithoutUIPumpDoesNotAck(t *testing.T) {
	cfg := isolatedTestInstanceConfig(t, "wake_no_ui")

	lock, res := claimInstanceWithConfig(cfg)
	if !res.Claimed || lock == nil {
		t.Fatalf("expected primary instance to claim lock, got %+v", res)
	}
	t.Cleanup(lock.Release)

	// Background goroutine receives wake and posts to an unpumped UI queue, so ack is never called.
	unpumpedUI := make(chan func(), 4)
	var bgReceived atomic.Bool
	lock.watchWake(func(ack func()) {
		bgReceived.Store(true)
		select {
		case unpumpedUI <- func() { ack() }:
		default:
		}
	})

	// Point state file at a non-matching binary so we verify timeout without killing self.
	cfg2 := cfg
	cfg2.ExpectedExePath = ""
	cfg2.ExpectedExeNames = []string{"nonexistent-companion.exe"}
	var alertCalled atomic.Bool
	cfg2.OnAlert = func(title, msg string) {
		if title != "" && msg != "" {
			alertCalled.Store(true)
		}
	}

	lock2, res2 := claimInstanceWithConfig(cfg2)
	if lock2 != nil || res2.Claimed {
		if lock2 != nil {
			lock2.Release()
		}
		t.Fatalf("expected unverified timeout not to claim lock, got %+v", res2)
	}
	if !bgReceived.Load() {
		t.Fatal("expected background wake watcher to receive wake event")
	}
	if !alertCalled.Load() || !res2.AlertShown {
		t.Fatalf("expected alert when UI loop did not ack and identity check failed, got %+v", res2)
	}
}

func TestClaimInstanceTakeoverUnresponsive(t *testing.T) {
	cfg := isolatedTestInstanceConfig(t, "takeover")
	cmd, waitReady := spawnHelperCompanion(t, "hung_companion", cfg, "")
	if !waitReady {
		t.Fatal("helper subprocess did not become ready")
	}
	childPID := cmd.Process.Pid

	var alertCalled atomic.Bool
	cfg.OnAlert = func(string, string) { alertCalled.Store(true) }

	lock, res := claimInstanceWithConfig(cfg)
	if !res.Claimed || lock == nil {
		t.Fatalf("expected takeover to succeed, got %+v", res)
	}
	t.Cleanup(lock.Release)

	if res.TookOverPID != childPID {
		t.Fatalf("expected TookOverPID=%d, got %d", childPID, res.TookOverPID)
	}
	if alertCalled.Load() {
		t.Fatal("did not expect alert on verified takeover")
	}

	// Confirm the hung child process actually exited.
	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()
	select {
	case <-waitDone:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected terminated helper pid=%d to exit", childPID)
	}
}

func TestClaimInstanceIdentityVerifyFailureDoesNotKill(t *testing.T) {
	cfg := isolatedTestInstanceConfig(t, "verify_fail")
	cmd, waitReady := spawnHelperCompanion(t, "hung_companion", cfg, "")
	if !waitReady {
		t.Fatal("helper subprocess did not become ready")
	}
	childPID := cmd.Process.Pid

	// Case 1: executable name/path mismatch must refuse termination and show alert.
	cfgWrongExe := cfg
	cfgWrongExe.ExpectedExePath = ""
	cfgWrongExe.ExpectedExeNames = []string{"definitely-not-companion.exe"}
	var alertMsg string
	cfgWrongExe.OnAlert = func(_, msg string) { alertMsg = msg }

	lock1, res1 := claimInstanceWithConfig(cfgWrongExe)
	if lock1 != nil || res1.Claimed {
		if lock1 != nil {
			lock1.Release()
		}
		t.Fatalf("expected exe mismatch not to take over, got %+v", res1)
	}
	if !res1.AlertShown || alertMsg == "" {
		t.Fatalf("expected alert on exe mismatch, got %+v msg=%q", res1, alertMsg)
	}
	if !isWindowsProcessAlive(uint32(childPID)) {
		t.Fatalf("helper pid=%d must NOT be killed when exe identity fails", childPID)
	}

	// Case 2: creation time mismatch (simulating PID reuse) must also refuse termination.
	st, err := readInstanceState(cfg.StateFilePath)
	if err != nil {
		t.Fatalf("readInstanceState: %v", err)
	}
	st.CreateTime++
	if err := writeInstanceStateAtomic(cfg.StateFilePath, st); err != nil {
		t.Fatalf("writeInstanceStateAtomic: %v", err)
	}

	var alertMsg2 string
	cfgWrongTime := cfg
	cfgWrongTime.OnAlert = func(_, msg string) { alertMsg2 = msg }
	lock2, res2 := claimInstanceWithConfig(cfgWrongTime)
	if lock2 != nil || res2.Claimed {
		if lock2 != nil {
			lock2.Release()
		}
		t.Fatalf("expected createTime mismatch not to take over, got %+v", res2)
	}
	if !res2.AlertShown || alertMsg2 == "" {
		t.Fatalf("expected alert on createTime mismatch, got %+v msg=%q", res2, alertMsg2)
	}
	if !isWindowsProcessAlive(uint32(childPID)) {
		t.Fatalf("helper pid=%d must NOT be killed when createTime identity fails", childPID)
	}
}

func TestClaimInstanceLegacyResponsiveNotKilled(t *testing.T) {
	cfg := isolatedTestInstanceConfig(t, "legacy_ok")
	stopEvent := cfg.MutexName + "_StopHelper"
	cmd, waitReady := spawnHelperCompanion(t, "legacy_responsive", cfg, stopEvent)
	if !waitReady {
		t.Fatal("legacy helper subprocess did not become ready")
	}
	childPID := cmd.Process.Pid
	t.Cleanup(func() {
		signalNamedEventWindows(stopEvent)
	})

	var alertCalled atomic.Bool
	cfg.OnAlert = func(string, string) { alertCalled.Store(true) }

	lock, res := claimInstanceWithConfig(cfg)
	if lock != nil || res.Claimed {
		if lock != nil {
			lock.Release()
		}
		t.Fatalf("expected responsive legacy instance not to be replaced, got %+v", res)
	}
	if alertCalled.Load() || res.AlertShown {
		t.Fatalf("did not expect alert for responsive legacy instance, got %+v", res)
	}
	if !isWindowsProcessAlive(uint32(childPID)) {
		t.Fatalf("responsive legacy helper pid=%d must NOT be killed", childPID)
	}
}

func TestClaimInstanceStartingGraceDoesNotKill(t *testing.T) {
	cfg := isolatedTestInstanceConfig(t, "starting_grace")
	cmd, waitReady := spawnHelperCompanion(t, "starting_companion", cfg, "")
	if !waitReady {
		t.Fatal("starting helper subprocess did not become ready")
	}
	childPID := cmd.Process.Pid

	var alertCalled atomic.Bool
	cfg.OnAlert = func(string, string) { alertCalled.Store(true) }

	lock, res := claimInstanceWithConfig(cfg)
	if lock != nil || res.Claimed {
		if lock != nil {
			lock.Release()
		}
		t.Fatalf("expected starting instance within grace window not to be replaced, got %+v", res)
	}
	if alertCalled.Load() || res.AlertShown {
		t.Fatalf("did not expect alert for starting instance, got %+v", res)
	}
	if !isWindowsProcessAlive(uint32(childPID)) {
		t.Fatalf("starting helper pid=%d must NOT be killed within startup grace", childPID)
	}
	logRaw, err := os.ReadFile(filepath.Join(cfg.LogDir, "companion.log"))
	if err != nil || !strings.Contains(string(logRaw), "still starting") {
		t.Fatalf("expected quiet exit log for starting instance, err=%v log=%q", err, string(logRaw))
	}
}

func TestClaimInstanceResponsiveWindowNoAckDoesNotKill(t *testing.T) {
	cfg := isolatedTestInstanceConfig(t, "responsive_no_ack")
	stopEvent := cfg.MutexName + "_StopHelper"
	cmd, waitReady := spawnHelperCompanion(t, "responsive_window_no_ack", cfg, stopEvent)
	if !waitReady {
		t.Fatal("responsive-window helper subprocess did not become ready")
	}
	childPID := cmd.Process.Pid
	t.Cleanup(func() {
		signalNamedEventWindows(stopEvent)
	})

	var alertCalled atomic.Bool
	cfg.OnAlert = func(string, string) { alertCalled.Store(true) }

	lock, res := claimInstanceWithConfig(cfg)
	if lock != nil || res.Claimed {
		if lock != nil {
			lock.Release()
		}
		t.Fatalf("expected responsive-window instance not to be replaced, got %+v", res)
	}
	if alertCalled.Load() || res.AlertShown {
		t.Fatalf("did not expect alert for responsive-window instance, got %+v", res)
	}
	if !isWindowsProcessAlive(uint32(childPID)) {
		t.Fatalf("responsive-window helper pid=%d must NOT be killed", childPID)
	}
	logRaw, err := os.ReadFile(filepath.Join(cfg.LogDir, "companion.log"))
	if err != nil || !strings.Contains(string(logRaw), "window responsive") {
		t.Fatalf("expected quiet exit log for responsive window, err=%v log=%q", err, string(logRaw))
	}
}

func TestClaimInstanceWithPreexistingNamedEvents(t *testing.T) {
	cfg := isolatedTestInstanceConfig(t, "preexisting_events")

	// Pre-create and hold handles to all three named events in a signaled state,
	// simulating another process (or a takeover's own Ack handle) keeping them alive
	// with stale signals left over from a prior instance.
	preCreateSignaled := func(name string) windows.Handle {
		t.Helper()
		ptr, err := windows.UTF16PtrFromString(name)
		if err != nil {
			t.Fatalf("UTF16PtrFromString(%q): %v", name, err)
		}
		h, err := windows.CreateEvent(nil, 0, 1, ptr)
		if err != nil || h == 0 {
			if h != 0 {
				_ = windows.CloseHandle(h)
			}
			t.Fatalf("pre-create event %q failed: handle=%v err=%v", name, h, err)
		}
		t.Cleanup(func() { _ = windows.CloseHandle(h) })
		return h
	}

	preWake := preCreateSignaled(cfg.WakeEventName)
	preAck := preCreateSignaled(cfg.AckEventName)
	preClose := preCreateSignaled(cfg.CloseEventName)

	lock, res := claimInstanceWithConfig(cfg)
	if !res.Claimed || lock == nil {
		t.Fatalf("expected claim to succeed with preexisting named events, got %+v", res)
	}
	t.Cleanup(lock.Release)

	if lock.wakeHandle == 0 || lock.ackHandle == 0 || lock.closeHandle == 0 {
		t.Fatalf("expected all named event handles adopted, got wake=%v ack=%v close=%v", lock.wakeHandle, lock.ackHandle, lock.closeHandle)
	}

	// Stale signaled states from before lock acquisition must be cleared.
	for _, item := range []struct {
		label  string
		handle windows.Handle
	}{
		{"wake", preWake},
		{"ack", preAck},
		{"close", preClose},
	} {
		waitRes, waitErr := windows.WaitForSingleObject(item.handle, 0)
		if waitErr != nil || waitRes != uint32(windows.WAIT_TIMEOUT) {
			t.Fatalf("expected stale %s event to be reset on acquire, got res=%d err=%v", item.label, waitRes, waitErr)
		}
	}

	// Wake + Ack must still work while the preexisting handles remain open.
	var wakeCount atomic.Int32
	lock.watchWake(func(ack func()) {
		wakeCount.Add(1)
		ack()
	})

	cfg2 := cfg
	var alertCount atomic.Int32
	cfg2.OnAlert = func(string, string) { alertCount.Add(1) }
	lock2, res2 := claimInstanceWithConfig(cfg2)
	if lock2 != nil || res2.Claimed {
		if lock2 != nil {
			lock2.Release()
		}
		t.Fatalf("expected second launch to exit quietly after wake ack, got %+v", res2)
	}
	if wakeCount.Load() != 1 || alertCount.Load() != 0 || res2.AlertShown {
		t.Fatalf("expected wake ack to succeed: wakeCount=%d alerts=%d res=%+v", wakeCount.Load(), alertCount.Load(), res2)
	}

	// Close signal sent after lock acquisition (even before watchClose starts) must be delivered.
	if !signalNamedEventWindows(cfg.CloseEventName) {
		t.Fatal("failed to signal close event")
	}
	closeCh := make(chan struct{}, 1)
	lock.watchClose(func() {
		select {
		case closeCh <- struct{}{}:
		default:
		}
	})
	select {
	case <-closeCh:
	case <-time.After(1 * time.Second):
		t.Fatal("expected close watcher to receive close signal sent after acquire")
	}
}

func spawnHelperCompanion(t *testing.T, mode string, cfg instanceConfig, stopEvent string) (*exec.Cmd, bool) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestInstanceHelperProcess$")
	cmd.Env = append(os.Environ(),
		"HENJI_TEST_HELPER_MODE="+mode,
		"HENJI_TEST_MUTEX="+cfg.MutexName,
		"HENJI_TEST_WAKE="+cfg.WakeEventName,
		"HENJI_TEST_ACK="+cfg.AckEventName,
		"HENJI_TEST_CLOSE="+cfg.CloseEventName,
		"HENJI_TEST_STATE="+cfg.StateFilePath,
		"HENJI_TEST_WINDOW_TITLE="+cfg.WindowTitle,
		"HENJI_TEST_STOP_EVENT="+stopEvent,
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper: %v", err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	})

	readyCh := make(chan bool, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			if strings.TrimSpace(sc.Text()) == "READY" {
				readyCh <- true
				return
			}
		}
		readyCh <- false
	}()
	select {
	case ok := <-readyCh:
		return cmd, ok
	case <-time.After(5 * time.Second):
		return cmd, false
	}
}

func isWindowsProcessAlive(pid uint32) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	const stillActive = 259
	return code == stillActive
}

// TestInstanceHelperProcess runs isolated child processes for takeover & legacy tests.
func TestInstanceHelperProcess(t *testing.T) {
	mode := os.Getenv("HENJI_TEST_HELPER_MODE")
	if mode == "" {
		return
	}
	switch mode {
	case "starting_companion":
		cfg := instanceConfig{
			MutexName:      os.Getenv("HENJI_TEST_MUTEX"),
			WakeEventName:  os.Getenv("HENJI_TEST_WAKE"),
			AckEventName:   os.Getenv("HENJI_TEST_ACK"),
			CloseEventName: os.Getenv("HENJI_TEST_CLOSE"),
			StateFilePath:  os.Getenv("HENJI_TEST_STATE"),
		}
		lock, ok := tryAcquireWindowsMutex(cfg)
		if !ok || lock == nil {
			os.Exit(2)
		}
		defer lock.Release()
		// Intentionally remain in "starting" phase without calling watchWake/markReady.
		fmt.Println("READY")
		time.Sleep(30 * time.Second)
		os.Exit(0)

	case "hung_companion":
		cfg := instanceConfig{
			MutexName:      os.Getenv("HENJI_TEST_MUTEX"),
			WakeEventName:  os.Getenv("HENJI_TEST_WAKE"),
			AckEventName:   os.Getenv("HENJI_TEST_ACK"),
			CloseEventName: os.Getenv("HENJI_TEST_CLOSE"),
			StateFilePath:  os.Getenv("HENJI_TEST_STATE"),
		}
		lock, ok := tryAcquireWindowsMutex(cfg)
		if !ok || lock == nil {
			os.Exit(2)
		}
		defer lock.Release()
		lock.markReady()
		fmt.Println("READY")
		// Intentionally do not handle wake events and have no window (simulates a ready-but-hung companion).
		time.Sleep(30 * time.Second)
		os.Exit(0)

	case "responsive_window_no_ack":
		runResponsiveWindowHelper(true)
		os.Exit(0)

	case "legacy_responsive":
		runResponsiveWindowHelper(false)
		os.Exit(0)
	}
}

func runResponsiveWindowHelper(withAckProtocol bool) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if withAckProtocol {
		cfg := instanceConfig{
			MutexName:      os.Getenv("HENJI_TEST_MUTEX"),
			WakeEventName:  os.Getenv("HENJI_TEST_WAKE"),
			AckEventName:   os.Getenv("HENJI_TEST_ACK"),
			CloseEventName: os.Getenv("HENJI_TEST_CLOSE"),
			StateFilePath:  os.Getenv("HENJI_TEST_STATE"),
		}
		lock, ok := tryAcquireWindowsMutex(cfg)
		if !ok || lock == nil {
			os.Exit(2)
		}
		defer lock.Release()
		lock.markReady()
	} else {
		mutexName, _ := windows.UTF16PtrFromString(os.Getenv("HENJI_TEST_MUTEX"))
		m, err := windows.CreateMutex(nil, false, mutexName)
		if err != nil || m == 0 {
			os.Exit(2)
		}
		defer windows.CloseHandle(m)

		wakeName, _ := windows.UTF16PtrFromString(os.Getenv("HENJI_TEST_WAKE"))
		wEv, _ := windows.CreateEvent(nil, 0, 0, wakeName)
		if wEv != 0 {
			defer windows.CloseHandle(wEv)
		}
	}
	stopName, _ := windows.UTF16PtrFromString(os.Getenv("HENJI_TEST_STOP_EVENT"))
	sEv, _ := windows.CreateEvent(nil, 1, 0, stopName)
	if sEv != 0 {
		defer windows.CloseHandle(sEv)
	}

	user32 := windows.NewLazySystemDLL("user32.dll")
	procRegisterClassW := user32.NewProc("RegisterClassW")
	procCreateWindowExW := user32.NewProc("CreateWindowExW")
	procDefWindowProcW := user32.NewProc("DefWindowProcW")
	procGetMessageW := user32.NewProc("GetMessageW")
	procDispatchMessageW := user32.NewProc("DispatchMessageW")
	procPostMessageW := user32.NewProc("PostMessageW")
	procPostQuitMessage := user32.NewProc("PostQuitMessage")
	procDestroyWindow := user32.NewProc("DestroyWindow")

	type wndClassW struct {
		style         uint32
		lpfnWndProc   uintptr
		cbClsExtra    int32
		cbWndExtra    int32
		hInstance     windows.Handle
		hIcon         windows.Handle
		hCursor       windows.Handle
		hbrBackground windows.Handle
		lpszMenuName  *uint16
		lpszClassName *uint16
	}
	type msgStruct struct {
		hwnd    uintptr
		message uint32
		wParam  uintptr
		lParam  uintptr
		time    uint32
		pt      struct{ x, y int32 }
	}

	const wmClose = 0x0010
	clsName, _ := windows.UTF16PtrFromString(fmt.Sprintf("HenjiLegacyTestCls_%d", os.Getpid()))
	title, _ := windows.UTF16PtrFromString(os.Getenv("HENJI_TEST_WINDOW_TITLE"))
	wndProc := syscall.NewCallback(func(hwnd uintptr, msg uint32, wp, lp uintptr) uintptr {
		if msg == wmClose {
			_, _, _ = procPostQuitMessage.Call(0)
			return 0
		}
		ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wp, lp)
		return ret
	})
	wc := wndClassW{
		lpfnWndProc:   wndProc,
		lpszClassName: clsName,
	}
	_, _, _ = procRegisterClassW.Call(uintptr(unsafe.Pointer(&wc)))
	hwnd, _, _ := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(clsName)),
		uintptr(unsafe.Pointer(title)),
		0, // hidden top-level window (never steals focus or flashes on screen)
		0, 0, 1, 1,
		0, 0, 0, 0,
	)
	if hwnd == 0 {
		os.Exit(3)
	}
	defer procDestroyWindow.Call(hwnd)

	go func() {
		if sEv != 0 {
			_, _ = windows.WaitForSingleObject(sEv, 15000)
		} else {
			time.Sleep(15 * time.Second)
		}
		_, _, _ = procPostMessageW.Call(hwnd, wmClose, 0, 0)
	}()

	fmt.Println("READY")
	var msg msgStruct
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
}
