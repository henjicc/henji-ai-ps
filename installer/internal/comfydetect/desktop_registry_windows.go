//go:build windows

package comfydetect

import (
	"strings"

	"golang.org/x/sys/windows/registry"
)

func readComfyProtocolCommandOS() string {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Software\Classes\comfy\shell\open\command`, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	val, _, err := k.GetStringValue("")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(val)
}

func readDesktopUninstallEntriesOS() []desktopUninstallEntry {
	type probe struct {
		root registry.Key
		path string
	}
	probes := []probe{
		{registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Uninstall`},
		{registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`},
		{registry.LOCAL_MACHINE, `SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`},
	}

	var entries []desktopUninstallEntry
	for _, p := range probes {
		k, err := registry.OpenKey(p.root, p.path, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		subkeys, err := k.ReadSubKeyNames(-1)
		if err == nil {
			for _, sub := range subkeys {
				sk, err := registry.OpenKey(k, sub, registry.QUERY_VALUE)
				if err != nil {
					continue
				}
				entry := desktopUninstallEntry{
					DisplayName:     readRegString(sk, "DisplayName"),
					Publisher:       readRegString(sk, "Publisher"),
					InstallLocation: readRegString(sk, "InstallLocation"),
					DisplayIcon:     readRegString(sk, "DisplayIcon"),
					UninstallString: readRegString(sk, "UninstallString"),
				}
				_ = sk.Close()
				if entry.DisplayName != "" || entry.Publisher != "" {
					entries = append(entries, entry)
				}
			}
		}
		_ = k.Close()
	}
	return entries
}

func readRegString(k registry.Key, name string) string {
	val, _, err := k.GetStringValue(name)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(val)
}

func defaultMacAppSearchDirs() []string {
	return nil
}
