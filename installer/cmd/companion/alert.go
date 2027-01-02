package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/applog"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
)

type startupErrorKind int

const (
	startupErrPayload startupErrorKind = iota
	startupErrHostInit
	startupErrAppRun
	startupErrUnverifiedInstance
)

func startupErrorText(kind startupErrorKind, zh bool) (title, message string) {
	if zh {
		title = "痕迹 AI"
		switch kind {
		case startupErrPayload:
			return title, "痕迹 AI 启动失败：程序组件不完整或已损坏，请重新安装。"
		case startupErrHostInit:
			return title, "痕迹 AI 启动失败：无法访问配置目录，请检查磁盘空间和权限后重试。"
		case startupErrUnverifiedInstance:
			if runtime.GOOS == "darwin" {
				return title, "痕迹 AI 启动失败：已有另一个程序实例在运行但未响应，请在活动监视器中结束旧进程后重试。"
			}
			return title, "痕迹 AI 启动失败：已有另一个程序实例在运行但未响应，请在任务管理器中结束旧进程后重试。"
		default:
			return title, "痕迹 AI 启动失败：无法打开程序窗口，请尝试重新启动或重新安装。"
		}
	}

	title = "Henji AI"
	switch kind {
	case startupErrPayload:
		return title, "Henji AI failed to start: application components are missing or damaged. Please reinstall."
	case startupErrHostInit:
		return title, "Henji AI failed to start: unable to access the settings directory. Please check disk space and permissions."
	case startupErrUnverifiedInstance:
		if runtime.GOOS == "darwin" {
			return title, "Henji AI failed to start: another instance is running but not responding. Please close it in Activity Monitor and try again."
		}
		return title, "Henji AI failed to start: another instance is running but not responding. Please close it in Task Manager and try again."
	default:
		return title, "Henji AI failed to start: unable to open the application window. Please try restarting or reinstalling."
	}
}

func showStartupError(kind startupErrorKind) {
	title, msg := startupErrorText(kind, isChineseLocale())
	showNativeErrorAlert(title, msg)
}

func defaultCompanionLogDir() string {
	cfgDir := companion.DefaultConfigDir()
	if strings.TrimSpace(cfgDir) == "" {
		cfgDir = filepath.Join(os.TempDir(), "HenjiAI", "companion")
	}
	return filepath.Join(cfgDir, "logs")
}

// appendEarlyLog writes a single scrubbed record directly to companion.log without rotating,
// so failed second launches leave a trace without disrupting an already-running logger.
func appendEarlyLog(logDir, level, cat, format string, args ...any) {
	if strings.TrimSpace(logDir) == "" {
		logDir = defaultCompanionLogDir()
	}
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return
	}
	msg := format
	if len(args) > 0 {
		msg = fmt.Sprintf(format, args...)
	}
	clean := applog.ScrubMessage(msg)
	if clean == "" {
		return
	}
	f, err := os.OpenFile(filepath.Join(logDir, "companion.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	ts := time.Now().Format("2006-01-02T15:04:05.000")
	_, _ = fmt.Fprintf(f, "%s [%s] [%s] %s\n", ts, strings.ToUpper(level), cat, clean)
}
