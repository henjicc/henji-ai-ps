//go:build !windows && !darwin

package psdetect

import "errors"

func DiscoverAll() []PSInstance {
	return nil
}

func InspectPreflight() PreflightEnv {
	return PreflightEnv{WebView2Available: true}
}

func AddFromPath(inputPath string) (PSInstance, error) {
	exe, kind, err := ResolveCandidatePath(inputPath)
	if err != nil {
		return PSInstance{}, err
	}
	return BuildInstance(exe, kind, map[string]bool{})
}

func resolveWindowsShortcut(_ string) (string, error) {
	return "", errors.New("shortcut resolution is only supported on Windows")
}
