//go:build !embed_companion_ui

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

func qjsNativeNames() (rawName, gzName string) {
	if runtime.GOOS == "darwin" {
		return "libhenji_qjs.dylib", "libhenji_qjs.dylib.gz"
	}
	return "henji_qjs.dll", "henji_qjs.dll.gz"
}

func resolveCompanionPayload() (companionPayload, error) {
	var out companionPayload

	bundleCandidates := []string{}
	if envPath := os.Getenv("HENJI_COMPANION_BUNDLE"); envPath != "" {
		bundleCandidates = append(bundleCandidates, envPath)
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		bundleCandidates = append(bundleCandidates,
			filepath.Join(dir, "companion-headless", "host-bundle.js"),
			filepath.Join(dir, "..", "build", "companion-headless", "host-bundle.js"),
			filepath.Join(dir, "payload", "host-bundle.js.gz"),
		)
	}
	if wd, err := os.Getwd(); err == nil {
		bundleCandidates = append(bundleCandidates,
			filepath.Join(wd, "build", "companion-headless", "host-bundle.js"),
			filepath.Join(wd, "installer", "build", "companion-headless", "host-bundle.js"),
			filepath.Join(wd, "cmd", "companion", "payload", "host-bundle.js.gz"),
			filepath.Join(wd, "installer", "cmd", "companion", "payload", "host-bundle.js.gz"),
		)
	}
	for _, p := range bundleCandidates {
		data, err := os.ReadFile(p)
		if err != nil || len(data) == 0 {
			continue
		}
		if filepath.Ext(p) == ".gz" {
			out.BundleGzip = data
		} else {
			out.BundleJS = data
		}
		break
	}
	if len(out.BundleJS) == 0 && len(out.BundleGzip) == 0 {
		return out, fmt.Errorf("missing headless host bundle; run `pnpm companion:build` first")
	}

	rawLib, gzLib := qjsNativeNames()
	dllCandidates := []string{}
	if envPath := os.Getenv("HENJI_QJS_DLL"); envPath != "" {
		dllCandidates = append(dllCandidates, envPath)
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		dllCandidates = append(dllCandidates,
			filepath.Join(dir, "qjs", rawLib),
			filepath.Join(dir, rawLib),
			filepath.Join(dir, "..", "build", "qjs", rawLib),
			filepath.Join(dir, "payload", gzLib),
		)
	}
	if wd, err := os.Getwd(); err == nil {
		dllCandidates = append(dllCandidates,
			filepath.Join(wd, "build", "qjs", rawLib),
			filepath.Join(wd, "installer", "build", "qjs", rawLib),
			filepath.Join(wd, "cmd", "companion", "payload", gzLib),
			filepath.Join(wd, "installer", "cmd", "companion", "payload", gzLib),
		)
	}
	for _, p := range dllCandidates {
		st, err := os.Stat(p)
		if err != nil || st.IsDir() {
			continue
		}
		if filepath.Ext(p) == ".gz" {
			if data, rerr := os.ReadFile(p); rerr == nil && len(data) > 0 {
				out.DLLGzip = data
				break
			}
		} else {
			out.DLLPath = p
			break
		}
	}
	if out.DLLPath == "" && len(out.DLLGzip) == 0 {
		return out, fmt.Errorf("missing %s; run `pnpm qjs:build` first", rawLib)
	}
	return out, nil
}
