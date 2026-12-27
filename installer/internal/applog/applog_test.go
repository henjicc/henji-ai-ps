package applog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScrubMessageRedactsSecretsAndBase64(t *testing.T) {
	raw := "apiKey=sk-1234567890abcdefghij img=data:image/png;base64," + strings.Repeat("A", 120) + " raw=" + strings.Repeat("B", 110) + "\nnext"
	got := ScrubMessage(raw)
	if strings.Contains(got, "sk-1234567890") {
		t.Fatalf("API key leaked: %s", got)
	}
	if strings.Contains(got, strings.Repeat("A", 40)) || strings.Contains(got, strings.Repeat("B", 40)) {
		t.Fatalf("base64 payload leaked: %s", got)
	}
	if strings.Contains(got, "\n") {
		t.Fatalf("newline not normalized: %q", got)
	}
}

func TestLoggerWritesAndRotates(t *testing.T) {
	dir := t.TempDir()
	l, err := InitWithLimit(dir, 220, 2)
	if err != nil {
		t.Fatalf("InitWithLimit: %v", err)
	}
	defer func() {
		_ = l.Close()
		defaultLogger.Store(nil)
	}()

	for i := 0; i < 8; i++ {
		Info("test", "entry number %d with some payload text", i)
	}

	curBytes, err := os.ReadFile(filepath.Join(dir, "companion.log"))
	if err != nil {
		t.Fatalf("read companion.log: %v", err)
	}
	if !strings.Contains(string(curBytes), "[INFO] [test]") {
		t.Fatalf("missing expected log line in companion.log: %s", string(curBytes))
	}
	if _, err := os.Stat(filepath.Join(dir, "companion.1.log")); err != nil {
		t.Fatalf("expected rotated backup companion.1.log: %v", err)
	}
}
