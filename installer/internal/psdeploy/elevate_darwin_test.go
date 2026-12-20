//go:build darwin

package psdeploy

import (
	"strings"
	"testing"
)

func TestBuildMacElevateAppleScriptEscaping(t *testing.T) {
	script := buildMacElevateAppleScript(`/Applications/Henji AI's "App"/HenjiAI-PS`, `/var/folders/ab/cd/T/henji-ps-uac-123/plan.json`)
	if !strings.Contains(script, "with administrator privileges") {
		t.Fatalf("expected administrator privileges clause, got: %s", script)
	}
	if !strings.Contains(script, `'\\''`) {
		t.Fatalf("expected AppleScript-escaped POSIX single-quote sequence, got: %s", script)
	}
	if !strings.Contains(script, `\"App\"`) {
		t.Fatalf("expected AppleScript double-quote escaping, got: %s", script)
	}
}
