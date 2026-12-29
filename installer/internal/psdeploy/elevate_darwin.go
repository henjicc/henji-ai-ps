//go:build darwin

package psdeploy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// IsElevated reports whether the current process is running as root (uid 0).
func IsElevated() bool {
	return os.Geteuid() == 0
}

// ExecutePlanWithElevation runs plan directly if already root or none of the
// targets require admin privileges; otherwise prompts for macOS administrator
// authentication via AppleScript `do shell script ... with administrator privileges`
// and invokes a headless elevated copy of the current executable (`--apply-ps-ops <plan.json>`).
func ExecutePlanWithElevation(plan OpPlan, payload PayloadSource, requireAdmin bool) ([]OpResult, error) {
	if !plan.MacUseEnglishPiPL && !payload.MacUseEnglishPiPL {
		plan.MacUseEnglishPiPL = shouldUseMacEnglishPiPL()
		payload.MacUseEnglishPiPL = plan.MacUseEnglishPiPL
	}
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
			tmpBridge, err := writeTempFile("henji-bridge-*", payload.BridgeBytes)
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
		bridgeFile := filepath.Join(tmpDir, "HenjiBridge.plugin.zip")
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
	if resolved, rerr := filepath.EvalSymlinks(selfExe); rerr == nil && resolved != "" {
		selfExe = resolved
	}

	script := buildMacElevateAppleScript(selfExe, planPath)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	cmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-e", script)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	runErr := cmd.Run()

	// Prefer the structured result written by the elevated helper even if the helper exited 1.
	if rawRes, rerr := os.ReadFile(resultPath); rerr == nil {
		var payloadRes struct {
			Results []OpResult `json:"results"`
			Error   string     `json:"error,omitempty"`
		}
		if json.Unmarshal(rawRes, &payloadRes) == nil {
			if payloadRes.Error != "" {
				return payloadRes.Results, errors.New(payloadRes.Error)
			}
			return payloadRes.Results, nil
		}
	}

	if runErr != nil {
		errText := strings.TrimSpace(stderr.String())
		low := strings.ToLower(errText)
		if strings.Contains(errText, "-128") || strings.Contains(low, "user canceled") || strings.Contains(low, "cancelled") {
			return nil, errors.New("已取消管理员权限授权")
		}
		if errText != "" {
			return nil, fmt.Errorf("请求管理员授权失败：%s", errText)
		}
		return nil, fmt.Errorf("请求管理员授权失败：%w", runErr)
	}
	return nil, errors.New("管理员安装进程未返回结果")
}

func buildMacElevateAppleScript(selfExe, planPath string) string {
	shellCmd := posixSingleQuote(selfExe) + " --apply-ps-ops " + posixSingleQuote(planPath)
	return fmt.Sprintf(
		`do shell script "%s" with administrator privileges with prompt "痕迹 AI 需要管理员权限以安装或卸载 Photoshop 插件。"`,
		escapeAppleScriptString(shellCmd),
	)
}

func posixSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func escapeAppleScriptString(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return s
}

func writeTempZip(data []byte) (string, error) {
	return writeTempFile("henji-plugin-*.zip", data)
}

// shouldUseMacEnglishPiPL inspects the invoking user's ~/.CFUserTextEncoding before elevation
// (since root's /var/root/.CFUserTextEncoding is always 0:0 MacRoman). Carbon PiPL resources
// are decoded by Photoshop using CFStringGetSystemEncoding(); Simplified Chinese macOS uses
// 0x19 (25, kCFStringEncodingMacChineseSimp), while other locales should use ASCII "Henji AI".
func shouldUseMacEnglishPiPL() bool {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return false
	}
	return parseCFUserTextEncodingNeedsEnglish(filepath.Join(home, ".CFUserTextEncoding"))
}

func parseCFUserTextEncodingNeedsEnglish(filePath string) bool {
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return false
	}
	s := strings.TrimSpace(string(raw))
	if s == "" {
		return false
	}
	if idx := strings.IndexByte(s, ':'); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	enc, err := strconv.ParseInt(s, 0, 64)
	if err != nil {
		return false
	}
	// 0x19 (25) == kCFStringEncodingMacChineseSimp (Simplified Chinese Mac OS / EUC-CN).
	return enc != 0x19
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
