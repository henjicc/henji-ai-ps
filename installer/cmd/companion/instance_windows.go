//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	prodMutexName      = `Local\HenjiAIPhotoshopCompanion`
	prodWakeEventName  = `Local\HenjiAIPhotoshopCompanionWake`
	prodAckEventName   = `Local\HenjiAIPhotoshopCompanionWakeAck`
	prodCloseEventName = `Local\HenjiAIPhotoshopCompanionClose`
	prodWindowTitle    = "痕迹 AI"

	asfwAny         = ^uintptr(0)
	wmNull          = 0x0000
	smtoBlock       = 0x0001
	smtoAbortIfHung = 0x0002
)

var (
	user32Instance                  = windows.NewLazySystemDLL("user32.dll")
	user32ProcAllowSetForeground    = user32Instance.NewProc("AllowSetForegroundWindow")
	user32ProcEnumWindows           = user32Instance.NewProc("EnumWindows")
	user32ProcGetWindowTextLengthW  = user32Instance.NewProc("GetWindowTextLengthW")
	user32ProcGetWindowTextW        = user32Instance.NewProc("GetWindowTextW")
	user32ProcGetWindowThreadProcID = user32Instance.NewProc("GetWindowThreadProcessId")
	user32ProcIsWindow              = user32Instance.NewProc("IsWindow")
	user32ProcIsHungAppWindow       = user32Instance.NewProc("IsHungAppWindow")
	user32ProcSendMessageTimeoutW   = user32Instance.NewProc("SendMessageTimeoutW")

	activeInstanceMu   sync.Mutex
	activeInstanceLock *instanceLock
)

type instanceConfig struct {
	MutexName        string
	WakeEventName    string
	AckEventName     string
	CloseEventName   string
	StateFilePath    string
	LogDir           string
	WindowTitle      string
	ExpectedExeNames []string
	ExpectedExePath  string
	WakeTimeout      time.Duration
	StartupGrace     time.Duration
	ExitWait         time.Duration
	DisableProcScan  bool
	OnAlert          func(title, msg string)
}

func defaultInstanceConfig() instanceConfig {
	statePath := ""
	if base, err := os.UserCacheDir(); err == nil && strings.TrimSpace(base) != "" {
		statePath = filepath.Join(base, "HenjiAI", "companion-instance.json")
	}
	selfExe, _ := os.Executable()
	return instanceConfig{
		MutexName:        prodMutexName,
		WakeEventName:    prodWakeEventName,
		AckEventName:     prodAckEventName,
		CloseEventName:   prodCloseEventName,
		StateFilePath:    statePath,
		LogDir:           defaultCompanionLogDir(),
		WindowTitle:      prodWindowTitle,
		ExpectedExeNames: []string{"henji-companion.exe"},
		ExpectedExePath:  filepath.Clean(selfExe),
		WakeTimeout:      defaultWakeTimeout,
		StartupGrace:     defaultStartupGrace,
		ExitWait:         defaultTakeoverExitWait,
		OnAlert:          showNativeErrorAlert,
	}
}

type instanceLock struct {
	mutexHandle windows.Handle
	wakeHandle  windows.Handle
	ackHandle   windows.Handle
	closeHandle windows.Handle
	stopHandle  windows.Handle
	statePath   string
	stateMu     sync.Mutex
	state       instanceState
	closeOnce   sync.Once
}

func (l *instanceLock) Release() {
	if l == nil {
		return
	}
	l.closeOnce.Do(func() {
		if l.stopHandle != 0 {
			_ = windows.SetEvent(l.stopHandle)
		}
		if l.wakeHandle != 0 {
			_ = windows.CloseHandle(l.wakeHandle)
			l.wakeHandle = 0
		}
		if l.ackHandle != 0 {
			_ = windows.CloseHandle(l.ackHandle)
			l.ackHandle = 0
		}
		if l.closeHandle != 0 {
			_ = windows.CloseHandle(l.closeHandle)
			l.closeHandle = 0
		}
		if l.stopHandle != 0 {
			_ = windows.CloseHandle(l.stopHandle)
			l.stopHandle = 0
		}
		if l.mutexHandle != 0 {
			_ = windows.CloseHandle(l.mutexHandle)
			l.mutexHandle = 0
		}
	})
}

func (l *instanceLock) markReady() {
	if l == nil {
		return
	}
	l.stateMu.Lock()
	l.state.Phase = instancePhaseReady
	st := l.state
	path := l.statePath
	l.stateMu.Unlock()
	_ = writeInstanceStateAtomic(path, st)
}

func (l *instanceLock) watchWake(onWake func(ack func())) {
	if l == nil || l.wakeHandle == 0 || onWake == nil {
		return
	}
	handles := []windows.Handle{l.wakeHandle}
	if l.stopHandle != 0 {
		handles = append(handles, l.stopHandle)
	}
	ackHandle := l.ackHandle
	go func() {
		for {
			res, err := windows.WaitForMultipleObjects(handles, false, windows.INFINITE)
			if err != nil || res != windows.WAIT_OBJECT_0 {
				return
			}
			var ackOnce sync.Once
			ack := func() {
				ackOnce.Do(func() {
					if ackHandle != 0 {
						_ = windows.SetEvent(ackHandle)
					}
				})
			}
			onWake(ack)
		}
	}()
	l.markReady()
}

func (l *instanceLock) watchClose(onClose func()) {
	if l == nil || l.closeHandle == 0 || onClose == nil {
		return
	}
	handles := []windows.Handle{l.closeHandle}
	if l.stopHandle != 0 {
		handles = append(handles, l.stopHandle)
	}
	go func() {
		res, err := windows.WaitForMultipleObjects(handles, false, windows.INFINITE)
		if err != nil || res != windows.WAIT_OBJECT_0 {
			return
		}
		onClose()
	}()
}

func claimInstance() claimResult {
	lock, res := claimInstanceWithConfig(defaultInstanceConfig())
	if res.Claimed && lock != nil {
		activeInstanceMu.Lock()
		activeInstanceLock = lock
		activeInstanceMu.Unlock()
	}
	return res
}

func releaseInstance() {
	activeInstanceMu.Lock()
	lock := activeInstanceLock
	activeInstanceLock = nil
	activeInstanceMu.Unlock()
	if lock != nil {
		lock.Release()
	}
}

func watchInstanceWake(onWake func(ack func())) {
	activeInstanceMu.Lock()
	lock := activeInstanceLock
	activeInstanceMu.Unlock()
	if lock != nil {
		lock.watchWake(onWake)
	}
}

func watchInstanceClose(onClose func()) {
	activeInstanceMu.Lock()
	lock := activeInstanceLock
	activeInstanceMu.Unlock()
	if lock != nil {
		lock.watchClose(onClose)
	}
}

func claimInstanceWithConfig(cfg instanceConfig) (*instanceLock, claimResult) {
	if cfg.WakeTimeout <= 0 {
		cfg.WakeTimeout = defaultWakeTimeout
	}
	if cfg.StartupGrace <= 0 {
		cfg.StartupGrace = defaultStartupGrace
	}
	if cfg.ExitWait <= 0 {
		cfg.ExitWait = defaultTakeoverExitWait
	}
	if cfg.OnAlert == nil {
		cfg.OnAlert = showNativeErrorAlert
	}

	if lock, ok := tryAcquireWindowsMutex(cfg); ok {
		return lock, claimResult{Claimed: true}
	}

	_, _, _ = user32ProcAllowSetForeground.Call(asfwAny)
	deadline := time.Now().Add(cfg.WakeTimeout)

	// Give a freshly-started primary process a brief window to create its WakeAck event.
	ackHandle := openEventWithRetry(cfg.AckEventName, windows.SYNCHRONIZE|windows.EVENT_MODIFY_STATE, minDuration(300*time.Millisecond, cfg.WakeTimeout/4))
	if ackHandle == 0 {
		if lock, ok := tryAcquireWindowsMutex(cfg); ok {
			return lock, claimResult{Claimed: true}
		}
		return handleLegacyWindowsInstance(cfg, deadline)
	}
	defer windows.CloseHandle(ackHandle)

	return handleAckWindowsInstance(cfg, ackHandle, deadline)
}

func handleAckWindowsInstance(cfg instanceConfig, ackHandle windows.Handle, deadline time.Time) (*instanceLock, claimResult) {
	_ = windows.ResetEvent(ackHandle)
	signaled := signalNamedEventWindows(cfg.WakeEventName)

	for {
		if !signaled {
			signaled = signalNamedEventWindows(cfg.WakeEventName)
		}
		rem := time.Until(deadline)
		if rem <= 0 {
			break
		}
		waitSlice := minDuration(rem, 150*time.Millisecond)
		res, err := windows.WaitForSingleObject(ackHandle, uint32(waitSlice/time.Millisecond))
		if err == nil && res == windows.WAIT_OBJECT_0 {
			return nil, claimResult{Claimed: false, Detail: "existing instance acknowledged wake"}
		}
		if lock, ok := tryAcquireWindowsMutex(cfg); ok {
			return lock, claimResult{Claimed: true, Detail: "previous instance exited while waiting for wake"}
		}
	}

	// Timed out waiting for UI-thread wake acknowledgement.
	if lock, ok := tryAcquireWindowsMutex(cfg); ok {
		return lock, claimResult{Claimed: true, Detail: "previous instance exited at deadline"}
	}
	st, err := readInstanceState(cfg.StateFilePath)
	if err != nil || st.PID <= 0 {
		return failUnverifiedInstance(cfg, fmt.Sprintf("wake timed out after %v and instance state unavailable: %v", cfg.WakeTimeout, err))
	}
	procHandle, ok := verifyCompanionProcessWindows(uint32(st.PID), st.CreateTime, cfg)
	if !ok {
		if lock, acquired := tryAcquireWindowsMutex(cfg); acquired {
			return lock, claimResult{Claimed: true, Detail: "previous instance exited before verification"}
		}
		return failUnverifiedInstance(cfg, fmt.Sprintf("wake timed out after %v but pid=%d failed identity verification", cfg.WakeTimeout, st.PID))
	}
	if st.Phase == instancePhaseStarting {
		if age, ok := windowsProcessAge(procHandle, st); ok && age < cfg.StartupGrace {
			_ = windows.CloseHandle(procHandle)
			detail := fmt.Sprintf("previous instance pid=%d still starting (age=%v < %v); exiting quietly", st.PID, age.Round(time.Millisecond), cfg.StartupGrace)
			appendEarlyLog(cfg.LogDir, "INFO", "instance", "%s", detail)
			return nil, claimResult{Claimed: false, Detail: detail}
		}
	}
	if hasResponsiveCompanionWindow(uint32(st.PID), cfg.WindowTitle, 1200) {
		_ = windows.CloseHandle(procHandle)
		detail := fmt.Sprintf("previous instance pid=%d window responsive despite wake timeout; exiting quietly", st.PID)
		appendEarlyLog(cfg.LogDir, "INFO", "instance", "%s", detail)
		return nil, claimResult{Claimed: false, Detail: detail}
	}
	return terminateAndTakeOverWindows(cfg, uint32(st.PID), procHandle)
}

func handleLegacyWindowsInstance(cfg instanceConfig, deadline time.Time) (*instanceLock, claimResult) {
	signaled := signalNamedEventWindows(cfg.WakeEventName)
	var hungCandidatePID uint32

	for {
		if !signaled {
			signaled = signalNamedEventWindows(cfg.WakeEventName)
		}
		if lock, ok := tryAcquireWindowsMutex(cfg); ok {
			return lock, claimResult{Claimed: true, Detail: "previous legacy instance exited"}
		}
		// If a slow-starting new instance created WakeAck after our initial check, switch to ack protocol.
		if ackHandle := openEventOnce(cfg.AckEventName, windows.SYNCHRONIZE|windows.EVENT_MODIFY_STATE); ackHandle != 0 {
			defer windows.CloseHandle(ackHandle)
			return handleAckWindowsInstance(cfg, ackHandle, deadline)
		}

		windowsList := findLegacyCompanionWindows(cfg)
		for _, w := range windowsList {
			rem := time.Until(deadline)
			probeMs := uint32(1200)
			if rem > 0 && rem < 1200*time.Millisecond {
				probeMs = uint32(rem / time.Millisecond)
			}
			if probeMs < 100 {
				probeMs = 100
			}
			if isWindowResponsive(w.hwnd, probeMs) {
				return nil, claimResult{Claimed: false, Detail: fmt.Sprintf("legacy instance pid=%d window responsive", w.pid)}
			}
			hungCandidatePID = w.pid
		}

		rem := time.Until(deadline)
		if rem <= 0 {
			break
		}
		time.Sleep(minDuration(rem, 150*time.Millisecond))
	}

	if lock, ok := tryAcquireWindowsMutex(cfg); ok {
		return lock, claimResult{Claimed: true, Detail: "previous legacy instance exited at deadline"}
	}

	targetPID := hungCandidatePID
	if targetPID == 0 && !cfg.DisableProcScan {
		if pid, ok := findSingleVerifiedCompanionPID(cfg); ok {
			targetPID = pid
		}
	}
	if targetPID == 0 {
		return failUnverifiedInstance(cfg, fmt.Sprintf("legacy instance unresponsive after %v and could not verify target process", cfg.WakeTimeout))
	}
	procHandle, ok := verifyCompanionProcessWindows(targetPID, 0, cfg)
	if !ok {
		return failUnverifiedInstance(cfg, fmt.Sprintf("legacy candidate pid=%d failed identity verification", targetPID))
	}
	if hasResponsiveCompanionWindow(targetPID, cfg.WindowTitle, 1200) {
		_ = windows.CloseHandle(procHandle)
		detail := fmt.Sprintf("legacy instance pid=%d window responsive; exiting quietly", targetPID)
		appendEarlyLog(cfg.LogDir, "INFO", "instance", "%s", detail)
		return nil, claimResult{Claimed: false, Detail: detail}
	}
	return terminateAndTakeOverWindows(cfg, targetPID, procHandle)
}

func terminateAndTakeOverWindows(cfg instanceConfig, targetPID uint32, procHandle windows.Handle) (*instanceLock, claimResult) {
	err := windows.TerminateProcess(procHandle, 1)
	if err == nil {
		waitMs := uint32(cfg.ExitWait / time.Millisecond)
		if waitMs < 200 {
			waitMs = 200
		}
		_, _ = windows.WaitForSingleObject(procHandle, waitMs)
	}
	_ = windows.CloseHandle(procHandle)

	exitDeadline := time.Now().Add(cfg.ExitWait)
	for {
		if lock, ok := tryAcquireWindowsMutex(cfg); ok {
			return lock, claimResult{
				Claimed:     true,
				TookOverPID: int(targetPID),
				Detail:      fmt.Sprintf("terminated unresponsive previous instance pid=%d", targetPID),
			}
		}
		if time.Now().After(exitDeadline) {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	return failUnverifiedInstance(cfg, fmt.Sprintf("terminated pid=%d but single-instance mutex was not released within %v", targetPID, cfg.ExitWait))
}

func failUnverifiedInstance(cfg instanceConfig, detail string) (*instanceLock, claimResult) {
	appendEarlyLog(cfg.LogDir, "ERROR", "instance", "%s", detail)
	title, msg := startupErrorText(startupErrUnverifiedInstance, isChineseLocale())
	if cfg.OnAlert != nil {
		cfg.OnAlert(title, msg)
	}
	return nil, claimResult{
		Claimed:    false,
		AlertShown: true,
		Detail:     detail,
	}
}

func tryAcquireWindowsMutex(cfg instanceConfig) (*instanceLock, bool) {
	mutexName, err := windows.UTF16PtrFromString(cfg.MutexName)
	if err != nil {
		return nil, false
	}
	h, err := windows.CreateMutex(nil, false, mutexName)
	if err != nil {
		if h != 0 {
			_ = windows.CloseHandle(h)
		}
		return nil, false
	}
	if h == 0 {
		return nil, false
	}

	lock := &instanceLock{
		mutexHandle: h,
		statePath:   cfg.StateFilePath,
	}
	lock.wakeHandle = createOrOpenNamedEvent(cfg.WakeEventName)
	lock.ackHandle = createOrOpenNamedEvent(cfg.AckEventName)
	lock.closeHandle = createOrOpenNamedEvent(cfg.CloseEventName)
	if sh, evErr := windows.CreateEvent(nil, 1, 0, nil); evErr == nil && sh != 0 {
		lock.stopHandle = sh
	} else if sh != 0 {
		_ = windows.CloseHandle(sh)
	}

	ct, _ := processCreationTime(windows.CurrentProcess())
	exePath, _ := os.Executable()
	lock.state = instanceState{
		PID:        os.Getpid(),
		CreateTime: ct,
		StartedAt:  time.Now().UnixMilli(),
		ExePath:    filepath.Clean(exePath),
		Phase:      instancePhaseStarting,
		Protocol:   instanceProtocolVersion,
	}
	_ = writeInstanceStateAtomic(cfg.StateFilePath, lock.state)
	return lock, true
}

// createOrOpenNamedEvent creates an auto-reset named event or adopts an existing
// one when another process (or a takeover's own probe handle) still holds it.
func createOrOpenNamedEvent(name string) windows.Handle {
	if name == "" {
		return 0
	}
	ptr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return 0
	}
	h, err := windows.CreateEvent(nil, 0, 0, ptr)
	if h == 0 {
		return 0
	}
	if err != nil && err != windows.ERROR_ALREADY_EXISTS {
		_ = windows.CloseHandle(h)
		return 0
	}
	if err == windows.ERROR_ALREADY_EXISTS {
		// CreateEvent ignores initialState for existing events; clear any stale
		// signal left over before we acquired the lock, without clearing signals
		// that arrive later during startup.
		_ = windows.ResetEvent(h)
	}
	return h
}

func openEventOnce(name string, access uint32) windows.Handle {
	if name == "" {
		return 0
	}
	ptr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return 0
	}
	h, err := windows.OpenEvent(access, false, ptr)
	if err != nil {
		return 0
	}
	return h
}

func openEventWithRetry(name string, access uint32, maxWait time.Duration) windows.Handle {
	if h := openEventOnce(name, access); h != 0 {
		return h
	}
	if maxWait <= 0 {
		return 0
	}
	deadline := time.Now().Add(maxWait)
	for time.Now().Before(deadline) {
		time.Sleep(40 * time.Millisecond)
		if h := openEventOnce(name, access); h != 0 {
			return h
		}
	}
	return 0
}

func signalNamedEventWindows(name string) bool {
	h := openEventOnce(name, windows.EVENT_MODIFY_STATE)
	if h == 0 {
		return false
	}
	err := windows.SetEvent(h)
	_ = windows.CloseHandle(h)
	return err == nil
}

func processCreationTime(h windows.Handle) (uint64, error) {
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(h, &creation, &exit, &kernel, &user); err != nil {
		return 0, err
	}
	return uint64(creation.HighDateTime)<<32 | uint64(creation.LowDateTime), nil
}

func windowsProcessAge(h windows.Handle, st instanceState) (time.Duration, bool) {
	ct := st.CreateTime
	if ct == 0 && h != 0 {
		ct, _ = processCreationTime(h)
	}
	if ct != 0 {
		ft := windows.Filetime{
			LowDateTime:  uint32(ct),
			HighDateTime: uint32(ct >> 32),
		}
		return time.Since(time.Unix(0, ft.Nanoseconds())), true
	}
	if st.StartedAt > 0 {
		return time.Since(time.UnixMilli(st.StartedAt)), true
	}
	return 0, false
}

func processImagePath(h windows.Handle) (string, error) {
	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
		return "", err
	}
	return windows.UTF16ToString(buf[:size]), nil
}

func sameProcessUserSID(target windows.Handle) bool {
	var selfTok, targetTok windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_QUERY, &selfTok); err != nil {
		return false
	}
	defer selfTok.Close()
	if err := windows.OpenProcessToken(target, windows.TOKEN_QUERY, &targetTok); err != nil {
		return false
	}
	defer targetTok.Close()

	selfUser, err := selfTok.GetTokenUser()
	if err != nil || selfUser == nil || selfUser.User.Sid == nil {
		return false
	}
	targetUser, err := targetTok.GetTokenUser()
	if err != nil || targetUser == nil || targetUser.User.Sid == nil {
		return false
	}
	return selfUser.User.Sid.Equals(targetUser.User.Sid)
}

func matchesExpectedCompanionExe(exePath string, cfg instanceConfig) bool {
	clean := filepath.Clean(strings.TrimSpace(exePath))
	if clean == "" || clean == "." {
		return false
	}
	if cfg.ExpectedExePath != "" && strings.EqualFold(clean, filepath.Clean(cfg.ExpectedExePath)) {
		return true
	}
	base := filepath.Base(clean)
	for _, allowed := range cfg.ExpectedExeNames {
		if allowed != "" && strings.EqualFold(base, allowed) {
			return true
		}
	}
	return false
}

func verifyCompanionProcessWindows(pid uint32, expectedCreateTime uint64, cfg instanceConfig) (windows.Handle, bool) {
	if pid == 0 || pid == uint32(os.Getpid()) {
		return 0, false
	}
	var selfSess, targetSess uint32
	if err := windows.ProcessIdToSessionId(uint32(os.Getpid()), &selfSess); err != nil {
		return 0, false
	}
	if err := windows.ProcessIdToSessionId(pid, &targetSess); err != nil || targetSess != selfSess {
		return 0, false
	}
	const access = windows.PROCESS_QUERY_LIMITED_INFORMATION | windows.PROCESS_TERMINATE | windows.SYNCHRONIZE
	h, err := windows.OpenProcess(access, false, pid)
	if err != nil {
		return 0, false
	}
	if !sameProcessUserSID(h) {
		_ = windows.CloseHandle(h)
		return 0, false
	}
	if expectedCreateTime != 0 {
		ct, err := processCreationTime(h)
		if err != nil || ct != expectedCreateTime {
			_ = windows.CloseHandle(h)
			return 0, false
		}
	}
	exePath, err := processImagePath(h)
	if err != nil || !matchesExpectedCompanionExe(exePath, cfg) {
		_ = windows.CloseHandle(h)
		return 0, false
	}
	return h, true
}

func verifyCompanionProcessReadOnly(pid uint32, cfg instanceConfig) bool {
	h, ok := verifyCompanionProcessWindows(pid, 0, cfg)
	if !ok {
		return false
	}
	_ = windows.CloseHandle(h)
	return true
}

type legacyWindowInfo struct {
	hwnd uintptr
	pid  uint32
}

var (
	enumWinMu       sync.Mutex
	enumWinCfg      instanceConfig
	enumWinTargetID uint32
	enumWinResults  []legacyWindowInfo
	enumWinCallback = syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
		if enumWinCfg.WindowTitle == "" {
			return 0
		}
		length, _, _ := user32ProcGetWindowTextLengthW.Call(hwnd)
		if length == 0 || length > 256 {
			return 1
		}
		buf := make([]uint16, length+1)
		n, _, _ := user32ProcGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if n == 0 {
			return 1
		}
		if windows.UTF16ToString(buf[:n]) != enumWinCfg.WindowTitle {
			return 1
		}
		var pid uint32
		_, _, _ = user32ProcGetWindowThreadProcID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if pid == 0 || pid == uint32(os.Getpid()) {
			return 1
		}
		if enumWinTargetID != 0 {
			if pid == enumWinTargetID {
				enumWinResults = append(enumWinResults, legacyWindowInfo{hwnd: hwnd, pid: pid})
			}
			return 1
		}
		if verifyCompanionProcessReadOnly(pid, enumWinCfg) {
			enumWinResults = append(enumWinResults, legacyWindowInfo{hwnd: hwnd, pid: pid})
		}
		return 1
	})
)

func findLegacyCompanionWindows(cfg instanceConfig) []legacyWindowInfo {
	if cfg.WindowTitle == "" {
		return nil
	}
	enumWinMu.Lock()
	defer enumWinMu.Unlock()
	enumWinCfg = cfg
	enumWinTargetID = 0
	enumWinResults = nil
	_, _, _ = user32ProcEnumWindows.Call(enumWinCallback, 0)
	out := append([]legacyWindowInfo(nil), enumWinResults...)
	enumWinResults = nil
	return out
}

func findCompanionWindowsForPID(pid uint32, title string) []uintptr {
	if pid == 0 || title == "" {
		return nil
	}
	enumWinMu.Lock()
	defer enumWinMu.Unlock()
	enumWinCfg = instanceConfig{WindowTitle: title}
	enumWinTargetID = pid
	enumWinResults = nil
	_, _, _ = user32ProcEnumWindows.Call(enumWinCallback, 0)
	out := make([]uintptr, 0, len(enumWinResults))
	for _, item := range enumWinResults {
		out = append(out, item.hwnd)
	}
	enumWinResults = nil
	enumWinTargetID = 0
	return out
}

func hasResponsiveCompanionWindow(pid uint32, title string, timeoutMs uint32) bool {
	if timeoutMs < 100 {
		timeoutMs = 100
	}
	for _, hwnd := range findCompanionWindowsForPID(pid, title) {
		if isWindowResponsive(hwnd, timeoutMs) {
			return true
		}
	}
	return false
}

func isWindowResponsive(hwnd uintptr, timeoutMs uint32) bool {
	if hwnd == 0 {
		return false
	}
	valid, _, _ := user32ProcIsWindow.Call(hwnd)
	if valid == 0 {
		return false
	}
	hung, _, _ := user32ProcIsHungAppWindow.Call(hwnd)
	if hung != 0 {
		return false
	}
	var res uintptr
	ret, _, _ := user32ProcSendMessageTimeoutW.Call(
		hwnd,
		wmNull,
		0,
		0,
		smtoAbortIfHung|smtoBlock,
		uintptr(timeoutMs),
		uintptr(unsafe.Pointer(&res)),
	)
	return ret != 0
}

func findSingleVerifiedCompanionPID(cfg instanceConfig) (uint32, bool) {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0, false
	}
	defer windows.CloseHandle(snap)

	var pe windows.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	if err := windows.Process32First(snap, &pe); err != nil {
		return 0, false
	}
	var matched []uint32
	selfPID := uint32(os.Getpid())
	for {
		if pe.ProcessID != 0 && pe.ProcessID != selfPID {
			if verifyCompanionProcessReadOnly(pe.ProcessID, cfg) {
				matched = append(matched, pe.ProcessID)
				if len(matched) > 1 {
					return 0, false
				}
			}
		}
		if err := windows.Process32Next(snap, &pe); err != nil {
			break
		}
	}
	if len(matched) == 1 {
		return matched[0], true
	}
	return 0, false
}

func minDuration(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}
