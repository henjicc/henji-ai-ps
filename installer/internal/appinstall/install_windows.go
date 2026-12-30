//go:build windows

package appinstall

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	ole32DLL             = windows.NewLazySystemDLL("ole32.dll")
	procCoInitializeEx   = ole32DLL.NewProc("CoInitializeEx")
	procCoUninitialize   = ole32DLL.NewProc("CoUninitialize")
	procCoCreateInstance = ole32DLL.NewProc("CoCreateInstance")
)

const (
	coinitApartmentThreaded = 0x2
	coinitDisableOle1DDE    = 0x4
	clsctxInprocServer      = 0x1
	rpcEChangedMode         = 0x80010106
	stgmRead                = 0x00000000
)

var (
	clsidShellLink = windows.GUID{
		Data1: 0x00021401,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
	iidIShellLinkW = windows.GUID{
		Data1: 0x000214F9,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
	iidIPersistFile = windows.GUID{
		Data1: 0x0000010B,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}
)

// comObject models a standard COM interface pointer whose first word points to its vtable.
type comObject struct {
	vtbl *[24]uintptr
}

const (
	vtblQueryInterface = 0
	vtblRelease        = 2

	// IShellLinkW vtable offsets (inheriting IUnknown)
	vtblSLGetPath             = 3
	vtblSLSetDescription      = 7
	vtblSLSetWorkingDirectory = 9
	vtblSLSetIconLocation     = 17
	vtblSLSetPath             = 20

	// IPersistFile vtable offsets (inheriting IPersist : IUnknown)
	vtblPFLoad = 5
	vtblPFSave = 6
)

func defaultInstallDirOS() string {
	return ""
}

func localAppDataDir() string {
	if p, err := windows.KnownFolderPath(windows.FOLDERID_LocalAppData, 0); err == nil && strings.TrimSpace(p) != "" {
		return p
	}
	return os.Getenv("LOCALAPPDATA")
}

// DesktopShortcutPath resolves the current user's real Desktop folder (including OneDrive redirection).
func DesktopShortcutPath() (string, error) {
	dir, err := windows.KnownFolderPath(windows.FOLDERID_Desktop, 0)
	if err != nil {
		return "", fmt.Errorf("获取桌面目录失败：%w", err)
	}
	return filepath.Join(dir, ShortcutFileName), nil
}

// StartMenuShortcutPath resolves the current user's Start Menu Programs folder.
func StartMenuShortcutPath() (string, error) {
	dir, err := windows.KnownFolderPath(windows.FOLDERID_Programs, 0)
	if err != nil {
		return "", fmt.Errorf("获取开始菜单目录失败：%w", err)
	}
	return filepath.Join(dir, ShortcutFileName), nil
}

// ShortcutStatus reports whether Desktop and Start Menu shortcuts currently exist.
func ShortcutStatus() (hasDesktop, hasStartMenu bool) {
	if p, err := DesktopShortcutPath(); err == nil {
		hasDesktop = fileExists(p)
	}
	if p, err := StartMenuShortcutPath(); err == nil {
		hasStartMenu = fileExists(p)
	}
	return hasDesktop, hasStartMenu
}

// CreateShortcut creates or overwrites a Windows .lnk shortcut using pure-Go COM
// (ole32 IShellLinkW + IPersistFile), with zero PowerShell subprocesses and native amd64/arm64 support.
func CreateShortcut(lnkPath, targetPath, workingDir, description, iconPath string, iconIndex int) error {
	if strings.TrimSpace(lnkPath) == "" || strings.TrimSpace(targetPath) == "" {
		return errors.New("快捷方式路径或目标路径为空")
	}
	if err := os.MkdirAll(filepath.Dir(lnkPath), 0o755); err != nil {
		return fmt.Errorf("创建快捷方式目录失败：%w", err)
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded|coinitDisableOle1DDE)
	hr32 := uint32(hr)
	if hr32 == 0 || hr32 == 1 {
		defer procCoUninitialize.Call()
	} else if int32(hr32) < 0 && hr32 != rpcEChangedMode {
		return fmt.Errorf("初始化 COM 失败 (0x%08x)", hr32)
	}

	var sl *comObject
	hr, _, _ = procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidShellLink)),
		0,
		clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidIShellLinkW)),
		uintptr(unsafe.Pointer(&sl)),
	)
	if int32(uint32(hr)) < 0 || sl == nil {
		return fmt.Errorf("创建 IShellLinkW 对象失败 (0x%08x)", uint32(hr))
	}
	defer releaseCOM(sl)

	targetPtr, err := windows.UTF16PtrFromString(targetPath)
	if err != nil {
		return err
	}
	if hr, _, _ := syscall.SyscallN(sl.vtbl[vtblSLSetPath], uintptr(unsafe.Pointer(sl)), uintptr(unsafe.Pointer(targetPtr))); int32(uint32(hr)) < 0 {
		return fmt.Errorf("IShellLinkW.SetPath 失败 (0x%08x)", uint32(hr))
	}

	if strings.TrimSpace(workingDir) != "" {
		if dirPtr, err := windows.UTF16PtrFromString(workingDir); err == nil {
			if hr, _, _ := syscall.SyscallN(sl.vtbl[vtblSLSetWorkingDirectory], uintptr(unsafe.Pointer(sl)), uintptr(unsafe.Pointer(dirPtr))); int32(uint32(hr)) < 0 {
				return fmt.Errorf("IShellLinkW.SetWorkingDirectory 失败 (0x%08x)", uint32(hr))
			}
		}
	}

	if strings.TrimSpace(description) != "" {
		if descPtr, err := windows.UTF16PtrFromString(description); err == nil {
			if hr, _, _ := syscall.SyscallN(sl.vtbl[vtblSLSetDescription], uintptr(unsafe.Pointer(sl)), uintptr(unsafe.Pointer(descPtr))); int32(uint32(hr)) < 0 {
				return fmt.Errorf("IShellLinkW.SetDescription 失败 (0x%08x)", uint32(hr))
			}
		}
	}

	if strings.TrimSpace(iconPath) != "" {
		if iconPtr, err := windows.UTF16PtrFromString(iconPath); err == nil {
			if hr, _, _ := syscall.SyscallN(sl.vtbl[vtblSLSetIconLocation], uintptr(unsafe.Pointer(sl)), uintptr(unsafe.Pointer(iconPtr)), uintptr(iconIndex)); int32(uint32(hr)) < 0 {
				return fmt.Errorf("IShellLinkW.SetIconLocation 失败 (0x%08x)", uint32(hr))
			}
		}
	}

	var pf *comObject
	hr, _, _ = syscall.SyscallN(
		sl.vtbl[vtblQueryInterface],
		uintptr(unsafe.Pointer(sl)),
		uintptr(unsafe.Pointer(&iidIPersistFile)),
		uintptr(unsafe.Pointer(&pf)),
	)
	if int32(uint32(hr)) < 0 || pf == nil {
		return fmt.Errorf("查询 IPersistFile 失败 (0x%08x)", uint32(hr))
	}
	defer releaseCOM(pf)

	lnkPtr, err := windows.UTF16PtrFromString(lnkPath)
	if err != nil {
		return err
	}
	hr, _, _ = syscall.SyscallN(
		pf.vtbl[vtblPFSave],
		uintptr(unsafe.Pointer(pf)),
		uintptr(unsafe.Pointer(lnkPtr)),
		1, // fRemember = TRUE
	)
	if int32(uint32(hr)) < 0 {
		return fmt.Errorf("保存快捷方式失败 (0x%08x)", uint32(hr))
	}
	return nil
}

// readShortcutTarget loads an existing .lnk via COM IPersistFile + IShellLinkW (used by tests & verification).
func readShortcutTarget(lnkPath string) (string, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded|coinitDisableOle1DDE)
	hr32 := uint32(hr)
	if hr32 == 0 || hr32 == 1 {
		defer procCoUninitialize.Call()
	} else if int32(hr32) < 0 && hr32 != rpcEChangedMode {
		return "", fmt.Errorf("CoInitializeEx failed (0x%08x)", hr32)
	}

	var sl *comObject
	hr, _, _ = procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidShellLink)),
		0,
		clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidIShellLinkW)),
		uintptr(unsafe.Pointer(&sl)),
	)
	if int32(uint32(hr)) < 0 || sl == nil {
		return "", fmt.Errorf("CoCreateInstance failed (0x%08x)", uint32(hr))
	}
	defer releaseCOM(sl)

	var pf *comObject
	hr, _, _ = syscall.SyscallN(
		sl.vtbl[vtblQueryInterface],
		uintptr(unsafe.Pointer(sl)),
		uintptr(unsafe.Pointer(&iidIPersistFile)),
		uintptr(unsafe.Pointer(&pf)),
	)
	if int32(uint32(hr)) < 0 || pf == nil {
		return "", fmt.Errorf("QueryInterface(IPersistFile) failed (0x%08x)", uint32(hr))
	}
	defer releaseCOM(pf)

	lnkPtr, err := windows.UTF16PtrFromString(lnkPath)
	if err != nil {
		return "", err
	}
	hr, _, _ = syscall.SyscallN(pf.vtbl[vtblPFLoad], uintptr(unsafe.Pointer(pf)), uintptr(unsafe.Pointer(lnkPtr)), stgmRead)
	if int32(uint32(hr)) < 0 {
		return "", fmt.Errorf("IPersistFile.Load failed (0x%08x)", uint32(hr))
	}

	buf := make([]uint16, 1024)
	hr, _, _ = syscall.SyscallN(
		sl.vtbl[vtblSLGetPath],
		uintptr(unsafe.Pointer(sl)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		0,
		0,
	)
	if int32(uint32(hr)) < 0 {
		return "", fmt.Errorf("IShellLinkW.GetPath failed (0x%08x)", uint32(hr))
	}
	return windows.UTF16ToString(buf), nil
}

func releaseCOM(obj *comObject) {
	if obj != nil && obj.vtbl != nil {
		_, _, _ = syscall.SyscallN(obj.vtbl[vtblRelease], uintptr(unsafe.Pointer(obj)))
	}
}

// ReadInstallRecord reads the per-user HKCU Uninstall registry record, returning (nil, nil) if absent.
func ReadInstallRecord() (*InstallRecord, error) {
	return readInstallRecordAt(registry.CURRENT_USER, UninstallRegSubkey)
}

func readInstallRecordAt(root registry.Key, subkey string) (*InstallRecord, error) {
	k, err := registry.OpenKey(root, subkey, registry.QUERY_VALUE)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	defer k.Close()

	rec := &InstallRecord{}
	rec.DisplayName, _, _ = k.GetStringValue("DisplayName")
	rec.DisplayVersion, _, _ = k.GetStringValue("DisplayVersion")
	rec.Publisher, _, _ = k.GetStringValue("Publisher")
	rec.DisplayIcon, _, _ = k.GetStringValue("DisplayIcon")
	rec.InstallLocation, _, _ = k.GetStringValue("InstallLocation")
	rec.UninstallString, _, _ = k.GetStringValue("UninstallString")
	rec.QuietUninstallString, _, _ = k.GetStringValue("QuietUninstallString")
	rec.URLInfoAbout, _, _ = k.GetStringValue("URLInfoAbout")
	if sz, _, err := k.GetIntegerValue("EstimatedSize"); err == nil {
		rec.EstimatedSizeKB = uint32(sz)
	}
	return rec, nil
}

// WriteInstallRecord creates or refreshes the per-user HKCU Uninstall registry entry.
func WriteInstallRecord(installDir, version string) error {
	return writeInstallRecordAt(registry.CURRENT_USER, UninstallRegSubkey, installDir, version)
}

func writeInstallRecordAt(root registry.Key, subkey, installDir, version string) error {
	cleanDir := cleanPathAbs(installDir)
	if cleanDir == "" {
		return errors.New("安装目录为空")
	}
	exePath := filepath.Join(cleanDir, ExeName)
	var estKB uint32 = 10240
	if st, err := os.Stat(exePath); err == nil && st.Size() > 0 {
		estKB = uint32((st.Size() + 1023) / 1024)
		if estKB == 0 {
			estKB = 1
		}
	}

	k, _, err := registry.CreateKey(root, subkey, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("写入卸载注册表项失败：%w", err)
	}
	defer k.Close()

	strVals := map[string]string{
		"DisplayName":          AppDisplayName,
		"DisplayVersion":       strings.TrimSpace(version),
		"Publisher":            Publisher,
		"DisplayIcon":          exePath + ",0",
		"InstallLocation":      cleanDir,
		"UninstallString":      fmt.Sprintf(`"%s" --uninstall-app`, exePath),
		"QuietUninstallString": fmt.Sprintf(`"%s" --uninstall-app --quiet`, exePath),
		"URLInfoAbout":         URLInfoAbout,
	}
	for name, val := range strVals {
		if err := k.SetStringValue(name, val); err != nil {
			return fmt.Errorf("写入注册表键值 %s 失败：%w", name, err)
		}
	}
	if err := k.SetDWordValue("EstimatedSize", estKB); err != nil {
		return fmt.Errorf("写入 EstimatedSize 失败：%w", err)
	}
	if err := k.SetDWordValue("NoModify", 1); err != nil {
		return fmt.Errorf("写入 NoModify 失败：%w", err)
	}
	if err := k.SetDWordValue("NoRepair", 1); err != nil {
		return fmt.Errorf("写入 NoRepair 失败：%w", err)
	}
	return nil
}

// DeleteInstallRecord removes the HKCU Uninstall registry key if present.
func DeleteInstallRecord() error {
	return deleteInstallRecordAt(registry.CURRENT_USER, UninstallRegSubkey)
}

func deleteInstallRecordAt(root registry.Key, subkey string) error {
	err := registry.DeleteKey(root, subkey)
	if err != nil && !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	return nil
}

// InstallOrUpgrade performs a fresh per-user installation, in-place upgrade, or repair.
func InstallOrUpgrade(opts InstallOptions) (*InstallResult, error) {
	resolvedDir, adjusted, err := NormalizeInstallDir(opts.TargetDir)
	if err != nil {
		return nil, err
	}
	existingRec, _ := ReadInstallRecord()
	targetExe := filepath.Join(resolvedDir, ExeName)

	prevVersion := ""
	wasUpgrade := fileExists(targetExe)
	if existingRec != nil {
		if strings.TrimSpace(existingRec.DisplayVersion) != "" {
			prevVersion = strings.TrimSpace(existingRec.DisplayVersion)
		}
		if strings.TrimSpace(existingRec.InstallLocation) != "" {
			wasUpgrade = true
		}
	}

	if opts.RequestCloseApp != nil {
		if !opts.RequestCloseApp(6 * time.Second) {
			return nil, errors.New("主程序正在运行且未能自动关闭，请先手动关闭痕迹 AI 后再重试")
		}
	}

	selfExe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("无法定位当前安装程序：%w", err)
	}

	if err := TransactionalReplaceFile(selfExe, targetExe); err != nil {
		return nil, err
	}

	if desktopPath, err := DesktopShortcutPath(); err == nil {
		legacyDesktop := filepath.Join(filepath.Dir(desktopPath), LegacyShortcutName)
		if fileExists(legacyDesktop) {
			_ = RemoveFileWithRetry(legacyDesktop, 2*time.Second)
		}
		if opts.CreateDesktopLnk {
			if cerr := CreateShortcut(desktopPath, targetExe, resolvedDir, AppDisplayName, targetExe, 0); cerr != nil {
				return nil, fmt.Errorf("创建桌面快捷方式失败：%w", cerr)
			}
		} else if fileExists(desktopPath) {
			_ = RemoveFileWithRetry(desktopPath, 2*time.Second)
		}
	}

	if startPath, err := StartMenuShortcutPath(); err == nil {
		legacyStart := filepath.Join(filepath.Dir(startPath), LegacyShortcutName)
		if fileExists(legacyStart) {
			_ = RemoveFileWithRetry(legacyStart, 2*time.Second)
		}
		if opts.CreateStartLnk {
			if cerr := CreateShortcut(startPath, targetExe, resolvedDir, AppDisplayName, targetExe, 0); cerr != nil {
				return nil, fmt.Errorf("创建开始菜单快捷方式失败：%w", cerr)
			}
		} else if fileExists(startPath) {
			_ = RemoveFileWithRetry(startPath, 2*time.Second)
		}
	}

	if err := WriteInstallRecord(resolvedDir, opts.AppVersion); err != nil {
		return nil, err
	}
	_ = RegisterHJPSFileAssociation(targetExe)

	return &InstallResult{
		InstallDir:      resolvedDir,
		ExePath:         targetExe,
		PreviousVersion: prevVersion,
		WasUpgrade:      wasUpgrade,
		DirAdjusted:     adjusted,
	}, nil
}

// ApplyOTAUpdate runs inside the freshly downloaded installer (`--apply-ota-update`):
//  1. Validates strict target security boundaries before waiting or mutating files;
//  2. Waits up to 15s for parentPID to exit via OpenProcess(SYNCHRONIZE) + WaitForSingleObject;
//  3. Transactionally replaces targetExe (rolling back and re-launching old binary on failure);
//  4. Refreshes HKCU registry & existing shortcuts when updating an installed location;
//  5. Relaunches the updated binary with `--after-update --updated-from <from> --cleanup-exe <self>`.
func ApplyOTAUpdate(targetExe string, parentPID int, fromVersion, appVersion string) error {
	return ApplyOTAUpdateWithPackage(targetExe, "", parentPID, fromVersion, appVersion)
}

func ApplyOTAUpdateWithPackage(targetExe, _ string, parentPID int, fromVersion, appVersion string) error {
	parentHandle, parentExe := openParentForWaitAndQuery(parentPID)
	if parentHandle != 0 {
		defer windows.CloseHandle(parentHandle)
	}

	rec, _ := ReadInstallRecord()
	regDir := ""
	if rec != nil {
		regDir = strings.TrimSpace(rec.InstallLocation)
	}
	defaultDir := DefaultInstallDir()

	if err := ValidateOTATarget(OTATargetCheckInput{
		TargetExe:         targetExe,
		ParentExe:         parentExe,
		RegInstallDir:     regDir,
		DefaultInstallDir: defaultDir,
	}); err != nil {
		return err
	}

	cleanTarget := cleanPathAbs(targetExe)
	if parentHandle != 0 {
		_, _ = windows.WaitForSingleObject(parentHandle, uint32((15 * time.Second).Milliseconds()))
	}

	selfExe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("无法定位新版程序路径：%w", err)
	}

	if err := TransactionalReplaceFile(selfExe, cleanTarget); err != nil {
		// TransactionalReplaceFile already rolled back `.old` -> cleanTarget; re-launch old app so user isn't stranded.
		if fileExists(cleanTarget) {
			_ = LaunchInstalledApp(cleanTarget, nil)
		}
		return err
	}

	targetDir := filepath.Dir(cleanTarget)
	isInstalledLocation := (regDir != "" && samePathFold(cleanTarget, filepath.Join(regDir, ExeName))) ||
		samePathFold(cleanTarget, filepath.Join(defaultDir, ExeName))
	if isInstalledLocation {
		_ = WriteInstallRecord(targetDir, appVersion)
		_ = RegisterHJPSFileAssociation(cleanTarget)
		if desktopPath, err := DesktopShortcutPath(); err == nil && fileExists(desktopPath) {
			_ = CreateShortcut(desktopPath, cleanTarget, targetDir, AppDisplayName, cleanTarget, 0)
		}
		if startPath, err := StartMenuShortcutPath(); err == nil && fileExists(startPath) {
			_ = CreateShortcut(startPath, cleanTarget, targetDir, AppDisplayName, cleanTarget, 0)
		}
	}

	args := []string{"--after-update"}
	if strings.TrimSpace(fromVersion) != "" {
		args = append(args, "--updated-from", strings.TrimSpace(fromVersion))
	}
	args = append(args, "--cleanup-exe", selfExe)
	return LaunchInstalledApp(cleanTarget, args)
}

func openParentForWaitAndQuery(parentPID int) (windows.Handle, string) {
	if parentPID <= 0 {
		return 0, ""
	}
	// Request SYNCHRONIZE + PROCESS_QUERY_LIMITED_INFORMATION first; fall back to SYNCHRONIZE alone.
	h, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(parentPID))
	if err != nil {
		h, err = windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(parentPID))
		if err != nil {
			return 0, ""
		}
		return h, ""
	}
	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err == nil && size > 0 {
		return h, windows.UTF16ToString(buf[:size])
	}
	return h, ""
}

// UninstallApp removes shortcuts, registry registration, update cache, optional prefs,
// and schedules safe self-deletion of HenjiAI-PS.exe + empty install directory.
// Never touches Photoshop plugins, ComfyUI nodes, or model weights.
func UninstallApp(opts UninstallOptions) error {
	if opts.RequestCloseApp != nil {
		if !opts.RequestCloseApp(6 * time.Second) {
			return errors.New("主程序正在运行且未能自动关闭，请先手动关闭痕迹 AI 后再卸载")
		}
	}

	selfExe := strings.TrimSpace(opts.SelfExe)
	if selfExe == "" {
		if exe, err := os.Executable(); err == nil {
			selfExe = exe
		}
	}

	rec, _ := ReadInstallRecord()
	var installDir, targetExe string
	if rec != nil && strings.TrimSpace(rec.InstallLocation) != "" {
		installDir = cleanPathAbs(rec.InstallLocation)
		targetExe = filepath.Join(installDir, ExeName)
	} else if selfExe != "" {
		targetExe = cleanPathAbs(selfExe)
		installDir = filepath.Dir(targetExe)
	}

	if desktopPath, err := DesktopShortcutPath(); err == nil {
		_ = RemoveFileWithRetry(desktopPath, 5*time.Second)
		_ = RemoveFileWithRetry(filepath.Join(filepath.Dir(desktopPath), LegacyShortcutName), 2*time.Second)
	}
	if startPath, err := StartMenuShortcutPath(); err == nil {
		_ = RemoveFileWithRetry(startPath, 5*time.Second)
		_ = RemoveFileWithRetry(filepath.Join(filepath.Dir(startPath), LegacyShortcutName), 2*time.Second)
	}

	if err := DeleteInstallRecord(); err != nil {
		return fmt.Errorf("删除卸载注册表项失败：%w", err)
	}
	_ = UnregisterHJPSFileAssociation()

	if installDir != "" {
		_ = RemoveFileWithRetry(filepath.Join(installDir, ExeName+".old"), 2*time.Second)
		_ = RemoveFileWithRetry(filepath.Join(installDir, ExeName+".new"), 2*time.Second)
	}

	if cacheDir := UpdateCacheDir(); cacheDir != "" && strings.EqualFold(filepath.Base(cacheDir), UpdateCacheDirName) {
		_ = os.RemoveAll(cacheDir)
	}

	// Only clean up the companion executable & menu registry when caller explicitly confirms
	// no Photoshop installation still has HenjiBridge.8li installed (avoid breaking retained PS plugins).
	if opts.HasInstalledBridge != nil && !opts.HasInstalledBridge() {
		if opts.RequestCloseCompanion != nil {
			_ = opts.RequestCloseCompanion(4 * time.Second)
		}
		if localRoot := localAppDataDir(); strings.TrimSpace(localRoot) != "" {
			companionRoot := filepath.Join(localRoot, "HenjiAI")
			companionDir := filepath.Join(companionRoot, "companion")
			_ = RemoveFileWithRetry(filepath.Join(companionDir, "henji-companion.exe"), 3*time.Second)
			_ = os.Remove(filepath.Join(companionDir, "version.txt"))
			_ = os.Remove(filepath.Join(companionDir, "henji-companion.exe.old"))
			_ = os.Remove(filepath.Join(companionDir, "henji-companion.exe.new"))
			_ = os.Remove(companionDir)
			_ = os.Remove(filepath.Join(companionRoot, "companion-path.txt"))
		}
	}

	// RemovePrefs only removes the installer/manager's own preferences directory;
	// never wipe %APPDATA%\HenjiAI\companion (plugin settings, API keys, and task history).
	if opts.RemovePrefs {
		if prefsDir := UserPrefsDir(); prefsDir != "" && strings.EqualFold(filepath.Base(prefsDir), PrefsDirName) {
			_ = os.RemoveAll(prefsDir)
		}
	}

	if targetExe != "" && installDir != "" && !IsDriveRoot(installDir) && !isProtectedSystemPath(targetExe) {
		if samePathFold(selfExe, targetExe) {
			if err := scheduleSelfDelete(targetExe, installDir); err != nil {
				return fmt.Errorf("安排主程序自删除失败：%w", err)
			}
		} else {
			_ = RemoveFileWithRetry(targetExe, 3*time.Second)
			// os.Remove only removes an empty directory (never recursive).
			_ = os.Remove(installDir)
		}
	}
	return nil
}

func isProtectedSystemPath(target string) bool {
	for _, sysDir := range DefaultSystemDirs() {
		if isPathWithinDir(target, sysDir) {
			return true
		}
	}
	return false
}

// scheduleSelfDelete spawns a hidden short-lived cmd.exe that reads target paths strictly
// from HENJI_DEL_EXE / HENJI_DEL_DIR environment variables (never interpolated into the command
// string) and runs `del /f /q` + non-recursive `rd` (only removes installDir when empty).
func scheduleSelfDelete(exePath, installDir string) error {
	cmdPath := strings.TrimSpace(os.Getenv("ComSpec"))
	if cmdPath == "" {
		if sysRoot := strings.TrimSpace(os.Getenv("SystemRoot")); sysRoot != "" {
			cmdPath = filepath.Join(sysRoot, "System32", "cmd.exe")
		} else {
			cmdPath = "cmd.exe"
		}
	}

	// Delayed expansion (/v:on) evaluates !HENJI_DEL_EXE! and !HENJI_DEL_DIR! at runtime
	// so paths containing spaces, &, ^, ( ) or % cannot inject shell commands.
	// Using SysProcAttr.CmdLine with a compile-time constant avoids Go's MSVCRT `\"` escaping
	// (which cmd.exe does not unescape) while guaranteeing zero path interpolation.
	const cmdLine = `cmd.exe /d /v:on /c "for /L %i in (1,1,15) do @(if exist "!HENJI_DEL_EXE!" (ping -n 2 127.0.0.1 >nul & del /f /q "!HENJI_DEL_EXE!" >nul 2>&1)) & rd "!HENJI_DEL_DIR!" >nul 2>&1"`

	cmd := exec.Command(cmdPath)
	// Run outside installDir so cmd.exe itself never locks installDir against `rd`.
	cmd.Dir = os.TempDir()
	cmd.Env = append(os.Environ(),
		"HENJI_DEL_EXE="+exePath,
		"HENJI_DEL_DIR="+installDir,
	)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW,
		CmdLine:       cmdLine,
	}
	return cmd.Start()
}
