//go:build darwin

package comfydetect

import (
	"os"
	"path/filepath"
	"strings"
)

func readComfyProtocolCommandOS() string {
	return ""
}

func readDesktopUninstallEntriesOS() []desktopUninstallEntry {
	return nil
}

func defaultMacAppSearchDirs() []string {
	dirs := []string{"/Applications"}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	return dirs
}
