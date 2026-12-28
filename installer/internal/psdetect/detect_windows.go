//go:build windows

package psdetect

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const webView2ClientGUID = `{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`

// DiscoverAll scans running Photoshop processes, Windows registry keys, and
// common Adobe installation roots, returning deduplicated instances sorted by
// compatibility and version descending.
func DiscoverAll() []PSInstance {
	runningPaths := findRunningPhotoshopExes()
	seen := make(map[string]PSInstance)

	addCandidate := func(exePath, kind string) {
		key := strings.ToLower(filepath.Clean(exePath))
		if _, exists := seen[key]; exists {
			return
		}
		inst, err := BuildInstance(exePath, kind, runningPaths)
		if err != nil {
			return
		}
		seen[key] = inst
	}

	// 1. Running Photoshop.exe processes (captures portable builds on any drive!)
	for exePath := range runningPaths {
		addCandidate(exePath, inferKindFromPath(exePath))
	}

	// 2. Registry: HKLM\SOFTWARE\Adobe\Photoshop\*
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Adobe\Photoshop`, registry.ENUMERATE_SUB_KEYS|registry.QUERY_VALUE); err == nil {
		if subkeys, err := k.ReadSubKeyNames(-1); err == nil {
			for _, sub := range subkeys {
				sk, err := registry.OpenKey(k, sub, registry.QUERY_VALUE)
				if err != nil {
					continue
				}
				appPath, _, err := sk.GetStringValue("ApplicationPath")
				_ = sk.Close()
				if err != nil || strings.TrimSpace(appPath) == "" {
					continue
				}
				exe := filepath.Join(strings.TrimSpace(appPath), "Photoshop.exe")
				if st, err := os.Stat(exe); err == nil && !st.IsDir() {
					addCandidate(exe, "系统安装")
				}
			}
		}
		_ = k.Close()
	}

	// 3. Common Adobe folders across local drives
	roots := []string{
		filepath.Join(os.Getenv("ProgramFiles"), "Adobe"),
		`C:\Program Files\Adobe`,
		`D:\Program Files\Adobe`,
	}
	for _, root := range roots {
		if strings.TrimSpace(root) == "" {
			continue
		}
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			if !ent.IsDir() || !strings.Contains(strings.ToLower(ent.Name()), "photoshop") {
				continue
			}
			exe := filepath.Join(root, ent.Name(), "Photoshop.exe")
			if st, err := os.Stat(exe); err == nil && !st.IsDir() {
				addCandidate(exe, "系统安装")
			}
		}
	}

	out := make([]PSInstance, 0, len(seen))
	for _, inst := range seen {
		out = append(out, inst)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Compatible != out[j].Compatible {
			return out[i].Compatible
		}
		if out[i].Major != out[j].Major {
			return out[i].Major > out[j].Major
		}
		if out[i].Minor != out[j].Minor {
			return out[i].Minor > out[j].Minor
		}
		return out[i].ExePath < out[j].ExePath
	})
	return out
}

// InspectPreflight checks Edge WebView2 Runtime availability and Creative Cloud
// (.ccx) UXP plugin registration conflicts.
func InspectPreflight() PreflightEnv {
	wvOk, wvVer := detectWebView2()
	psJSON := ""
	ccxConflict := false
	if appData := os.Getenv("APPDATA"); appData != "" {
		psJSON = filepath.Join(appData, "Adobe", "UXP", "PluginsInfo", "v1", "PS.json")
		ccxConflict = HasCcxConflictInFile(psJSON)
	}
	return PreflightEnv{
		WebView2Available:   wvOk,
		WebView2Version:     wvVer,
		CcxConflictDetected: ccxConflict,
		CcxPluginInfoPath:   psJSON,
	}
}

// AddFromPath resolves a user-dropped or browsed path into a PSInstance.
func AddFromPath(inputPath string) (PSInstance, error) {
	exe, kind, err := ResolveCandidatePath(inputPath)
	if err != nil {
		return PSInstance{}, err
	}
	running := findRunningPhotoshopExes()
	return BuildInstance(exe, kind, running)
}

func detectWebView2() (bool, string) {
	type probe struct {
		root registry.Key
		path string
	}
	probes := []probe{
		{registry.LOCAL_MACHINE, `SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\` + webView2ClientGUID},
		{registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\EdgeUpdate\Clients\` + webView2ClientGUID},
		{registry.CURRENT_USER, `Software\Microsoft\EdgeUpdate\Clients\` + webView2ClientGUID},
	}
	for _, p := range probes {
		k, err := registry.OpenKey(p.root, p.path, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		pv, _, err := k.GetStringValue("pv")
		_ = k.Close()
		pv = strings.TrimSpace(pv)
		if err == nil && pv != "" && pv != "0.0.0.0" {
			return true, pv
		}
	}
	return false, ""
}

func findRunningPhotoshopExes() map[string]bool {
	result := make(map[string]bool)
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return result
	}
	defer windows.CloseHandle(snap)

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return result
	}
	for {
		exeName := windows.UTF16ToString(entry.ExeFile[:])
		if strings.EqualFold(exeName, "Photoshop.exe") {
			// PROCESS_QUERY_LIMITED_INFORMATION works even when portable PS runs elevated.
			h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, entry.ProcessID)
			if err == nil {
				buf := make([]uint16, 1024)
				size := uint32(len(buf))
				if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err == nil && size > 0 {
					full := windows.UTF16ToString(buf[:size])
					if full != "" {
						result[strings.ToLower(filepath.Clean(full))] = true
					}
				}
				_ = windows.CloseHandle(h)
			}
		}
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return result
}

func resolveWindowsShortcut(lnkPath string) (string, error) {
	abs, err := filepath.Abs(lnkPath)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	const script = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $s = New-Object -ComObject WScript.Shell; $s.CreateShortcut($env:HENJI_LNK_PATH).TargetPath"
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script)
	cmd.Env = append(os.Environ(), "HENJI_LNK_PATH="+abs)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	target := strings.TrimSpace(string(out))
	if target == "" {
		return "", errors.New("快捷方式目标为空")
	}
	return target, nil
}
