//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
)

func isChineseLocale() bool {
	for _, key := range []string{"LC_ALL", "LC_MESSAGES", "LANG"} {
		v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
		if strings.HasPrefix(v, "zh") {
			return true
		}
		if v != "" && v != "c" && v != "posix" {
			return false
		}
	}
	out, err := exec.Command("/usr/bin/defaults", "read", "-g", "AppleLanguages").Output()
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(out), "\n") {
		trimmed := strings.TrimSpace(line)
		trimmed = strings.Trim(trimmed, `()", `)
		if trimmed == "" {
			continue
		}
		return strings.HasPrefix(strings.ToLower(trimmed), "zh")
	}
	return false
}

func showNativeErrorAlert(title, message string) {
	cmd := exec.Command(
		"/usr/bin/osascript",
		"-e", "on run argv",
		"-e", `display alert (item 1 of argv) message (item 2 of argv) as critical buttons {"OK"} default button 1`,
		"-e", "end run",
		"--", title, message,
	)
	if err := cmd.Run(); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "%s: %s\n", title, message)
	}
}
