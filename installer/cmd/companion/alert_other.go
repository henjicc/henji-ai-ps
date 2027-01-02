//go:build !windows && !darwin

package main

import (
	"fmt"
	"os"
	"strings"
)

func isChineseLocale() bool {
	for _, key := range []string{"LC_ALL", "LC_MESSAGES", "LANG"} {
		v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
		if strings.HasPrefix(v, "zh") {
			return true
		}
	}
	return false
}

func showNativeErrorAlert(title, message string) {
	_, _ = fmt.Fprintf(os.Stderr, "%s: %s\n", title, message)
}
