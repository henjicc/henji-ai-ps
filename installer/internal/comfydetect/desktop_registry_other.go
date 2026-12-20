//go:build !windows && !darwin

package comfydetect

func readComfyProtocolCommandOS() string {
	return ""
}

func readDesktopUninstallEntriesOS() []desktopUninstallEntry {
	return nil
}

func defaultMacAppSearchDirs() []string {
	return nil
}
