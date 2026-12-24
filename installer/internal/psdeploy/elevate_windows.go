//go:build windows

package psdeploy

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	shell32DLL          = windows.NewLazySystemDLL("shell32.dll")
	procShellExecuteExW = shell32DLL.NewProc("ShellExecuteExW")
)

const (
	seeMaskNoCloseProcess = 0x00000040
	seeMaskNoAsync        = 0x00000100
)

type shellExecuteInfoW struct {
	cbSize       uint32
	fMask        uint32
	hwnd         uintptr
	lpVerb       *uint16
	lpFile       *uint16
	lpParameters *uint16
	lpDirectory  *uint16
	nShow        int32
	hInstApp     uintptr
	lpIDList     uintptr
	lpClass      *uint16
	hkeyClass    uintptr
	dwHotKey     uint32
	hIcon        uintptr
	hProcess     windows.Handle
}

// IsElevated reports whether the current process has administrator privileges.
func IsElevated() bool {
	return windows.GetCurrentProcessToken().IsElevated()
}

// ExecutePlanWithElevation runs plan directly if already elevated or none of the
// targets require elevation; otherwise spawns a hidden elevated copy of the
// current executable (`--apply-ps-ops <plan.json>`) via Windows UAC `runas`.
func ExecutePlanWithElevation(plan OpPlan, payload PayloadSource, requireAdmin bool) ([]OpResult, error) {
	if !requireAdmin || IsElevated() {
		if len(payload.ZipBytes) > 0 && plan.DistDir == "" && plan.ZipPath == "" {
			tmpZip, err := writeTempZip(payload.ZipBytes)
			if err != nil {
				return nil, err
			}
			defer os.Remove(tmpZip)
			plan.ZipPath = tmpZip
		} else if payload.DistDir != "" && plan.DistDir == "" {
			plan.DistDir = payload.DistDir
		}
		if len(payload.BridgeBytes) > 0 && plan.BridgePath == "" {
			tmpBridge, err := writeTempFile("henji-bridge-*.8li", payload.BridgeBytes)
			if err != nil {
				return nil, err
			}
			defer os.Remove(tmpBridge)
			plan.BridgePath = tmpBridge
		} else if payload.BridgeFilePath != "" && plan.BridgePath == "" {
			plan.BridgePath = payload.BridgeFilePath
		}
		plan.SkipBridgeVerify = payload.SkipBridgeVerify
		return ExecutePlan(plan)
	}

	tmpDir, err := os.MkdirTemp("", "henji-ps-uac-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	if payload.DistDir != "" {
		plan.DistDir = payload.DistDir
	} else if len(payload.ZipBytes) > 0 {
		zipFile := filepath.Join(tmpDir, "plugin.zip")
		if err := os.WriteFile(zipFile, payload.ZipBytes, 0o600); err != nil {
			return nil, err
		}
		plan.ZipPath = zipFile
	}
	if len(payload.BridgeBytes) > 0 {
		bridgeFile := filepath.Join(tmpDir, "HenjiBridge.8li")
		if err := os.WriteFile(bridgeFile, payload.BridgeBytes, 0o600); err != nil {
			return nil, err
		}
		plan.BridgePath = bridgeFile
	} else if payload.BridgeFilePath != "" {
		plan.BridgePath = payload.BridgeFilePath
	}
	plan.SkipBridgeVerify = payload.SkipBridgeVerify

	planPath := filepath.Join(tmpDir, "plan.json")
	resultPath := planPath + ".result.json"
	rawPlan, err := json.Marshal(plan)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(planPath, rawPlan, 0o600); err != nil {
		return nil, err
	}

	selfExe, err := os.Executable()
	if err != nil {
		return nil, err
	}

	verbPtr, _ := windows.UTF16PtrFromString("runas")
	filePtr, _ := windows.UTF16PtrFromString(selfExe)
	paramsPtr, _ := windows.UTF16PtrFromString(fmt.Sprintf(`--apply-ps-ops "%s"`, planPath))

	sei := shellExecuteInfoW{
		cbSize:       uint32(unsafe.Sizeof(shellExecuteInfoW{})),
		fMask:        seeMaskNoCloseProcess | seeMaskNoAsync,
		lpVerb:       verbPtr,
		lpFile:       filePtr,
		lpParameters: paramsPtr,
		nShow:        windows.SW_HIDE,
	}

	r1, _, callErr := procShellExecuteExW.Call(uintptr(unsafe.Pointer(&sei)))
	if r1 == 0 {
		if errors.Is(callErr, windows.ERROR_CANCELLED) {
			return nil, errors.New("已取消管理员权限授权")
		}
		return nil, fmt.Errorf("请求管理员授权失败：%w", callErr)
	}

	if sei.hProcess != 0 {
		defer windows.CloseHandle(sei.hProcess)
		_, _ = windows.WaitForSingleObject(sei.hProcess, uint32((2 * time.Minute).Milliseconds()))
	}

	rawRes, err := os.ReadFile(resultPath)
	if err != nil {
		return nil, errors.New("管理员安装进程未返回结果")
	}
	var payloadRes struct {
		Results []OpResult `json:"results"`
		Error   string     `json:"error,omitempty"`
	}
	if err := json.Unmarshal(rawRes, &payloadRes); err != nil {
		return nil, err
	}
	if payloadRes.Error != "" {
		return payloadRes.Results, errors.New(payloadRes.Error)
	}
	return payloadRes.Results, nil
}

func writeTempZip(data []byte) (string, error) {
	return writeTempFile("henji-plugin-*.zip", data)
}

func writeTempFile(pattern string, data []byte) (string, error) {
	f, err := os.CreateTemp("", pattern)
	if err != nil {
		return "", err
	}
	name := f.Name()
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(name)
		return "", err
	}
	return name, f.Close()
}
