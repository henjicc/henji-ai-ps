//go:build darwin

package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const darwinProcStatZombie = 5

type instanceConfig struct {
	LockPath         string
	WakeSocketPath   string
	StateFilePath    string
	LogDir           string
	ExpectedExeNames []string
	ExpectedExePath  string
	WakeTimeout      time.Duration
	StartupGrace     time.Duration
	ExitWait         time.Duration
	OnAlert          func(title, msg string)
}

func defaultInstanceConfig() instanceConfig {
	base, err := os.UserCacheDir()
	if err != nil || strings.TrimSpace(base) == "" {
		base = os.TempDir()
	}
	dir := filepath.Join(base, "HenjiAI")
	selfExe, _ := os.Executable()
	return instanceConfig{
		LockPath:         filepath.Join(dir, "companion.lock"),
		WakeSocketPath:   filepath.Join(dir, "companion-wake.sock"),
		StateFilePath:    filepath.Join(dir, "companion-instance.json"),
		LogDir:           defaultCompanionLogDir(),
		ExpectedExeNames: []string{"henji-companion"},
		ExpectedExePath:  filepath.Clean(selfExe),
		WakeTimeout:      defaultWakeTimeout,
		StartupGrace:     defaultStartupGrace,
		ExitWait:         defaultTakeoverExitWait,
		OnAlert:          showNativeErrorAlert,
	}
}

type instanceLock struct {
	lockFile    *os.File
	wakeSocket  string
	statePath   string
	stateMu     sync.Mutex
	state       instanceState
	listener    net.Listener
	stopCh      chan struct{}
	wakeReadyCh chan struct{}
	wakeMu      sync.Mutex
	wakeFn      func(ack func())
	wakeReady   bool
	closeOnce   sync.Once
}

var (
	activeInstanceMu   sync.Mutex
	activeInstanceLock *instanceLock
)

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

func (l *instanceLock) Release() {
	if l == nil {
		return
	}
	l.closeOnce.Do(func() {
		close(l.stopCh)
		if l.listener != nil {
			_ = l.listener.Close()
		}
		if l.wakeSocket != "" {
			_ = os.Remove(l.wakeSocket)
		}
		if l.lockFile != nil {
			_ = unix.Flock(int(l.lockFile.Fd()), unix.LOCK_UN)
			_ = l.lockFile.Close()
			l.lockFile = nil
		}
	})
}

func (l *instanceLock) startWakeListener() {
	if l == nil {
		return
	}
	// Capture SIGUSR1 immediately after acquiring the lock so an early signal from a
	// legacy launcher during boot never hits the OS default SIGUSR1 terminate action.
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGUSR1)
	go func() {
		defer signal.Stop(sigCh)
		for {
			select {
			case <-sigCh:
				select {
				case <-l.wakeReadyCh:
				case <-l.stopCh:
					return
				}
				l.wakeMu.Lock()
				fn := l.wakeFn
				l.wakeMu.Unlock()
				if fn != nil {
					fn(nil)
				}
			case <-l.stopCh:
				return
			}
		}
	}()

	if l.wakeSocket == "" {
		return
	}
	_ = os.Remove(l.wakeSocket)
	ln, err := net.Listen("unix", l.wakeSocket)
	if err != nil {
		return
	}
	_ = os.Chmod(l.wakeSocket, 0o600)
	l.listener = ln
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go l.handleWakeConn(conn)
		}
	}()
}

func (l *instanceLock) handleWakeConn(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "wake" {
		return
	}
	select {
	case <-l.wakeReadyCh:
	case <-l.stopCh:
		return
	}
	l.wakeMu.Lock()
	fn := l.wakeFn
	l.wakeMu.Unlock()
	if fn == nil {
		return
	}
	ackDone := make(chan struct{})
	var ackOnce sync.Once
	ack := func() {
		ackOnce.Do(func() {
			_ = conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			_, _ = conn.Write([]byte("ok\n"))
			close(ackDone)
		})
	}
	fn(ack)
	select {
	case <-ackDone:
	case <-l.stopCh:
	case <-time.After(10 * time.Second):
	}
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
	if l == nil || onWake == nil {
		return
	}
	l.wakeMu.Lock()
	l.wakeFn = onWake
	if !l.wakeReady {
		l.wakeReady = true
		close(l.wakeReadyCh)
	}
	l.wakeMu.Unlock()
	l.markReady()
}

func (l *instanceLock) watchClose(onClose func()) {
	if l == nil || onClose == nil {
		return
	}
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		defer signal.Stop(ch)
		select {
		case <-ch:
			onClose()
		case <-l.stopCh:
		}
	}()
}

// watchInstanceWake surfaces and expands the existing companion window when a second launch
// connects to companion-wake.sock (requiring UI-thread ack) or signals SIGUSR1.
func watchInstanceWake(onWake func(ack func())) {
	activeInstanceMu.Lock()
	lock := activeInstanceLock
	activeInstanceMu.Unlock()
	if lock != nil {
		lock.watchWake(onWake)
	}
}

// watchInstanceClose flushes task persistence and closes the window when the installer/uninstaller
// sends SIGTERM before upgrading or removing henji-companion.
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

	if lock, ok := tryAcquireDarwinLock(cfg); ok {
		return lock, claimResult{Claimed: true}
	}

	deadline := time.Now().Add(cfg.WakeTimeout)
	legacyGraceEnd := time.Now().Add(minDuration(300*time.Millisecond, cfg.WakeTimeout/4))

	// Wait briefly if a freshly-started primary process is still initializing its wake socket.
	ackCapable := false
	if st, err := readInstanceState(cfg.StateFilePath); err == nil && st.Protocol >= instanceProtocolVersion {
		ackCapable = true
	}

	for {
		if lock, ok := tryAcquireDarwinLock(cfg); ok {
			return lock, claimResult{Claimed: true, Detail: "previous instance exited"}
		}
		if wakeViaUnixSocket(cfg.WakeSocketPath, deadline) {
			return nil, claimResult{Claimed: false, Detail: "existing instance acknowledged wake"}
		}
		if !ackCapable {
			if st, err := readInstanceState(cfg.StateFilePath); err == nil && st.Protocol >= instanceProtocolVersion {
				ackCapable = true
			}
		}
		if !ackCapable && time.Now().After(legacyGraceEnd) {
			// Legacy macOS instance without companion-wake.sock: send SIGUSR1 and never force-kill while alive.
			if pid := readCompanionLockPID(cfg.LockPath); pid > 0 && pid != os.Getpid() {
				_ = syscall.Kill(pid, syscall.SIGUSR1)
				if isDarwinProcessAlive(pid) {
					return nil, claimResult{Claimed: false, Detail: fmt.Sprintf("signaled legacy instance pid=%d via SIGUSR1", pid)}
				}
			}
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(minDuration(time.Until(deadline), 120*time.Millisecond))
	}

	if lock, ok := tryAcquireDarwinLock(cfg); ok {
		return lock, claimResult{Claimed: true, Detail: "previous instance exited at deadline"}
	}

	st, err := readInstanceState(cfg.StateFilePath)
	pid := st.PID
	if pid <= 0 {
		pid = readCompanionLockPID(cfg.LockPath)
	}
	if pid <= 0 || (err != nil && !ackCapable) {
		return failUnverifiedInstanceDarwin(cfg, fmt.Sprintf("wake timed out after %v and target pid unavailable", cfg.WakeTimeout))
	}
	if !verifyCompanionProcessDarwin(pid, st, cfg) {
		if lock, ok := tryAcquireDarwinLock(cfg); ok {
			return lock, claimResult{Claimed: true, Detail: "previous instance exited before verification"}
		}
		return failUnverifiedInstanceDarwin(cfg, fmt.Sprintf("wake timed out after %v but pid=%d failed identity verification", cfg.WakeTimeout, pid))
	}
	if st.Phase == instancePhaseStarting {
		if age, ok := darwinProcessAge(pid, st); ok && age < cfg.StartupGrace {
			detail := fmt.Sprintf("previous instance pid=%d still starting (age=%v < %v); exiting quietly", pid, age.Round(time.Millisecond), cfg.StartupGrace)
			appendEarlyLog(cfg.LogDir, "INFO", "instance", "%s", detail)
			return nil, claimResult{Claimed: false, Detail: detail}
		}
	}
	if !isDarwinProcessAlive(pid) {
		if lock, ok := tryAcquireDarwinLock(cfg); ok {
			return lock, claimResult{Claimed: true, Detail: fmt.Sprintf("previous instance pid=%d exited", pid)}
		}
	}
	// macOS has no public, permission-free API equivalent to Windows SendMessageTimeout/IsHungAppWindow
	// to distinguish a modal dialog/window drag from a true UI deadlock. Prefer not terminating a live
	// process and alert the user instead.
	return failUnverifiedInstanceDarwin(cfg, fmt.Sprintf("wake timed out after %v for live pid=%d; skipping forced termination on macOS without window responsiveness probe", cfg.WakeTimeout, pid))
}

func tryAcquireDarwinLock(cfg instanceConfig) (*instanceLock, bool) {
	if err := os.MkdirAll(filepath.Dir(cfg.LockPath), 0o700); err != nil {
		return nil, false
	}
	f, err := os.OpenFile(cfg.LockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, false
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = f.Close()
		return nil, false
	}
	// Keep companion.lock containing only the numeric PID so installer RequestCompanionClose stays compatible.
	_ = f.Truncate(0)
	_, _ = f.Seek(0, 0)
	_, _ = f.WriteString(fmt.Sprintf("%d\n", os.Getpid()))
	_ = f.Sync()

	var startSec int64
	var startUsec int32
	if kp, kerr := unix.SysctlKinfoProc("kern.proc.pid", os.Getpid()); kerr == nil && kp != nil {
		startSec = kp.Proc.P_starttime.Sec
		startUsec = kp.Proc.P_starttime.Usec
	}
	exePath, _ := os.Executable()
	st := instanceState{
		PID:       os.Getpid(),
		StartSec:  startSec,
		StartUsec: startUsec,
		StartedAt: time.Now().UnixMilli(),
		ExePath:   filepath.Clean(exePath),
		Phase:     instancePhaseStarting,
		Protocol:  instanceProtocolVersion,
	}
	_ = writeInstanceStateAtomic(cfg.StateFilePath, st)

	lock := &instanceLock{
		lockFile:    f,
		wakeSocket:  cfg.WakeSocketPath,
		statePath:   cfg.StateFilePath,
		state:       st,
		stopCh:      make(chan struct{}),
		wakeReadyCh: make(chan struct{}),
	}
	lock.startWakeListener()
	return lock, true
}

func wakeViaUnixSocket(sockPath string, deadline time.Time) bool {
	if sockPath == "" {
		return false
	}
	rem := time.Until(deadline)
	if rem <= 0 {
		return false
	}
	dialTimeout := minDuration(rem, 400*time.Millisecond)
	conn, err := net.DialTimeout("unix", sockPath, dialTimeout)
	if err != nil {
		return false
	}
	defer conn.Close()
	_ = conn.SetDeadline(deadline)
	if _, err := conn.Write([]byte("wake\n")); err != nil {
		return false
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		return false
	}
	return strings.TrimSpace(line) == "ok"
}

func isDarwinProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	if kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid); err == nil && kp != nil {
		return kp.Proc.P_stat != darwinProcStatZombie
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func darwinProcessExecPath(pid int) string {
	raw, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil || len(raw) <= 4 {
		return ""
	}
	rest := raw[4:]
	if idx := bytes.IndexByte(rest, 0); idx > 0 {
		return string(rest[:idx])
	}
	return ""
}

func verifyCompanionProcessDarwin(pid int, st instanceState, cfg instanceConfig) bool {
	if pid <= 0 || pid == os.Getpid() {
		return false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil {
		return false
	}
	selfUID := uint32(os.Getuid())
	if kp.Eproc.Ucred.Uid != selfUID || kp.Eproc.Pcred.P_ruid != selfUID {
		return false
	}
	if st.StartSec != 0 && (kp.Proc.P_starttime.Sec != st.StartSec || kp.Proc.P_starttime.Usec != st.StartUsec) {
		return false
	}
	execPath := darwinProcessExecPath(pid)
	if execPath == "" {
		return false
	}
	clean := filepath.Clean(execPath)
	if cfg.ExpectedExePath != "" && clean == filepath.Clean(cfg.ExpectedExePath) {
		return true
	}
	base := filepath.Base(clean)
	for _, allowed := range cfg.ExpectedExeNames {
		if allowed != "" && base == allowed {
			return true
		}
	}
	return false
}

func darwinProcessAge(pid int, st instanceState) (time.Duration, bool) {
	if st.StartSec != 0 {
		return time.Since(time.Unix(st.StartSec, int64(st.StartUsec)*1000)), true
	}
	if pid > 0 {
		if kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid); err == nil && kp != nil && kp.Proc.P_starttime.Sec != 0 {
			return time.Since(time.Unix(kp.Proc.P_starttime.Sec, int64(kp.Proc.P_starttime.Usec)*1000)), true
		}
	}
	if st.StartedAt > 0 {
		return time.Since(time.UnixMilli(st.StartedAt)), true
	}
	return 0, false
}

func failUnverifiedInstanceDarwin(cfg instanceConfig, detail string) (*instanceLock, claimResult) {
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

func readCompanionLockPID(lockPath string) int {
	raw, err := os.ReadFile(lockPath)
	if err != nil {
		return 0
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}

func minDuration(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}
