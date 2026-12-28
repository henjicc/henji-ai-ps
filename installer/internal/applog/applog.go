// Package applog provides a lightweight, thread-safe, size-rotating local file logger
// for the native companion application with automatic secret and base64 payload scrubbing.
package applog

import (
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultMaxBytes   = 5 * 1024 * 1024 // 5 MiB per file
	defaultMaxBackups = 2               // companion.log + companion.1.log + companion.2.log
	maxLineLength     = 2400
)

var (
	reDataURLBase64 = regexp.MustCompile(`data:[^;,\s"']+;base64,[A-Za-z0-9+/=]{32,}`)
	reLongBase64    = regexp.MustCompile(`[A-Za-z0-9+/]{96,}={0,2}`)
	reInlineSecret  = regexp.MustCompile(`(?i)\b(api[-_]?key|token|secret|password|authorization)\s*([:=])\s*(?:Bearer\s+)?[^\s,;'"&}]+`)
	reAPIKeyToken   = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|pk|rk|hf)_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b`)
)

// Logger writes scrubbed, timestamped single-line records to a rotating file.
type Logger struct {
	mu         sync.Mutex
	path       string
	file       *os.File
	size       int64
	maxBytes   int64
	maxBackups int
	closed     bool
}

var defaultLogger atomic.Pointer[Logger]

// Init opens (or creates) <dir>/companion.log, sets it as the process-wide default logger,
// and routes Go's standard `log` package output into it.
func Init(dir string) (*Logger, error) {
	return InitWithLimit(dir, defaultMaxBytes, defaultMaxBackups)
}

// InitWithLimit is like Init with explicit rotation thresholds (primarily for tests).
func InitWithLimit(dir string, maxBytes int64, maxBackups int) (*Logger, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, fmt.Errorf("applog: empty log directory")
	}
	if maxBytes <= 0 {
		maxBytes = defaultMaxBytes
	}
	if maxBackups < 0 {
		maxBackups = 0
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("applog: create dir: %w", err)
	}
	p := filepath.Join(dir, "companion.log")
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, fmt.Errorf("applog: open log file: %w", err)
	}
	var sz int64
	if st, serr := f.Stat(); serr == nil {
		sz = st.Size()
	}
	l := &Logger{
		path:       p,
		file:       f,
		size:       sz,
		maxBytes:   maxBytes,
		maxBackups: maxBackups,
	}
	if prev := defaultLogger.Swap(l); prev != nil {
		_ = prev.Close()
	}
	log.SetFlags(0)
	log.SetOutput(l.StdLogWriter())
	return l, nil
}

// Default returns the active global logger, or nil if Init has not been called.
func Default() *Logger {
	return defaultLogger.Load()
}

// Path returns the active log file path, or "" if uninitialized.
func Path() string {
	if l := defaultLogger.Load(); l != nil {
		return l.Path()
	}
	return ""
}

// Path returns this logger's file path.
func (l *Logger) Path() string {
	if l == nil {
		return ""
	}
	return l.path
}

// Close flushes and closes the underlying file.
func (l *Logger) Close() error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil
	}
	l.closed = true
	if l.file != nil {
		err := l.file.Close()
		l.file = nil
		return err
	}
	return nil
}

// Log writes a formatted single-line entry at the given level and category.
func (l *Logger) Log(level, cat, format string, args ...any) {
	if l == nil {
		return
	}
	msg := format
	if len(args) > 0 {
		msg = fmt.Sprintf(format, args...)
	}
	l.WriteRaw(level, cat, msg)
}

// WriteRaw writes a preformatted message after scrubbing secrets and normalizing newlines.
func (l *Logger) WriteRaw(level, cat, msg string) {
	if l == nil {
		return
	}
	lvl := strings.ToUpper(strings.TrimSpace(level))
	if lvl == "" {
		lvl = "INFO"
	}
	category := strings.TrimSpace(cat)
	if category == "" {
		category = "app"
	}
	clean := ScrubMessage(msg)
	if clean == "" {
		return
	}
	ts := time.Now().Format("2006-01-02T15:04:05.000")
	line := fmt.Sprintf("%s [%s] [%s] %s\n", ts, lvl, category, clean)

	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.file == nil {
		return
	}
	if l.size+int64(len(line)) > l.maxBytes && l.size > 0 {
		l.rotateLocked()
	}
	if l.file == nil {
		return
	}
	n, _ := l.file.WriteString(line)
	l.size += int64(n)
}

func (l *Logger) rotateLocked() {
	if l.file != nil {
		_ = l.file.Close()
		l.file = nil
	}
	if l.maxBackups > 0 {
		ext := filepath.Ext(l.path)
		base := strings.TrimSuffix(l.path, ext)
		for i := l.maxBackups; i >= 1; i-- {
			dst := fmt.Sprintf("%s.%d%s", base, i, ext)
			var src string
			if i == 1 {
				src = l.path
			} else {
				src = fmt.Sprintf("%s.%d%s", base, i-1, ext)
			}
			_ = os.Remove(dst)
			_ = os.Rename(src, dst)
		}
	} else {
		_ = os.Remove(l.path)
	}
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err == nil {
		l.file = f
		l.size = 0
	}
}

// JSLogFunc returns an adapter suitable for jsruntime.Config.LogFunc.
func (l *Logger) JSLogFunc() func(level, msg string) {
	return func(level, msg string) {
		l.WriteRaw(level, "js", msg)
	}
}

type stdLogWriter struct {
	l *Logger
}

func (w stdLogWriter) Write(p []byte) (int, error) {
	text := strings.TrimSpace(string(p))
	if text != "" {
		w.l.WriteRaw("INFO", "stdlog", text)
	}
	return len(p), nil
}

// StdLogWriter adapts Logger as an io.Writer for Go's standard `log` package.
func (l *Logger) StdLogWriter() io.Writer {
	return stdLogWriter{l: l}
}

// ScrubMessage removes embedded secrets, long base64 payloads, and control line breaks.
func ScrubMessage(input string) string {
	s := strings.ReplaceAll(input, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	s = reDataURLBase64.ReplaceAllStringFunc(s, func(m string) string {
		if idx := strings.Index(m, ";base64,"); idx > 0 {
			return fmt.Sprintf("%s;base64,[REDACTED:%d]", m[:idx], len(m)-(idx+8))
		}
		return "[DATA_URL_REDACTED]"
	})
	s = reInlineSecret.ReplaceAllString(s, "$1$2[REDACTED]")
	s = reAPIKeyToken.ReplaceAllString(s, "[REDACTED]")
	s = reLongBase64.ReplaceAllStringFunc(s, func(m string) string {
		return fmt.Sprintf("[BASE64:%d]", len(m))
	})
	if runes := []rune(s); len(runes) > maxLineLength {
		s = string(runes[:maxLineLength-3]) + "..."
	}
	return s
}

// Info logs an informational record to the global logger (no-op if uninitialized).
func Info(cat, format string, args ...any) {
	if l := defaultLogger.Load(); l != nil {
		l.Log("INFO", cat, format, args...)
	}
}

// Warn logs a warning record to the global logger (no-op if uninitialized).
func Warn(cat, format string, args ...any) {
	if l := defaultLogger.Load(); l != nil {
		l.Log("WARN", cat, format, args...)
	}
}

// Error logs an error record to the global logger (no-op if uninitialized).
func Error(cat, format string, args ...any) {
	if l := defaultLogger.Load(); l != nil {
		l.Log("ERROR", cat, format, args...)
	}
}

// Debug logs a diagnostic detail record to the global logger (no-op if uninitialized).
func Debug(cat, format string, args ...any) {
	if l := defaultLogger.Load(); l != nil {
		l.Log("DEBUG", cat, format, args...)
	}
}
