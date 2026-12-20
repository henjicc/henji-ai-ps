//go:build !windows

package comfydetect

func readComfyProtocolCommandOS() string {
	return ""
}

func readDesktopUninstallEntriesOS() []desktopUninstallEntry {
	return nil
}
