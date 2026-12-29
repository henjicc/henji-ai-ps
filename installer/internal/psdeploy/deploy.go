package psdeploy

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

// PayloadSource supplies UXP plugin archive/dist, native bridge binary, and floating companion binary.
type PayloadSource struct {
	ZipBytes              []byte
	DistDir               string
	BridgeBytes           []byte
	BridgeFilePath        string
	SkipBridgeVerify      bool
	MacUseEnglishPiPL     bool
	CompanionBytes        []byte
	CompanionExePath      string
	CompanionVersion      string
	CompanionRegistryPath string
	RequestCloseCompanion func(timeout time.Duration) bool
}

// OpAction describes a single PS install/uninstall/cleanup task for normal or elevated execution.
type OpAction struct {
	Kind       string `json:"kind"` // "install" | "uninstall" | "clean_ccx" | "install_bridge" | "uninstall_bridge"
	PluginsDir string `json:"pluginsDir,omitempty"`
	CcxPath    string `json:"ccxPath,omitempty"`
}

// OpPlan is serialized to a temp file when running an elevated UAC helper pass.
type OpPlan struct {
	ZipPath          string     `json:"zipPath,omitempty"`
	DistDir          string     `json:"distDir,omitempty"`
	BridgePath        string     `json:"bridgePath,omitempty"`
	SkipBridgeVerify  bool       `json:"skipBridgeVerify,omitempty"`
	MacUseEnglishPiPL bool       `json:"macUseEnglishPipl,omitempty"`
	Actions           []OpAction `json:"actions"`
}

// OpResult captures per-action execution outcomes.
type OpResult struct {
	PluginsDir string `json:"pluginsDir,omitempty"`
	Kind       string `json:"kind"`
	OK         bool   `json:"ok"`
	Error      string `json:"error,omitempty"`
}

// InstallFromPayload deploys the UXP plugin into `<pluginsDir>/henji-ai-ps/`
// using a staging directory so partial writes never leave a broken installation.
// User API keys & settings live in Adobe UXP plugin-data and are never touched.
func InstallFromPayload(pluginsDir string, payload PayloadSource) error {
	if strings.TrimSpace(pluginsDir) == "" {
		return errors.New("目标 Plug-ins 目录为空")
	}
	if err := os.MkdirAll(pluginsDir, 0o755); err != nil {
		return fmt.Errorf("无法创建 Plug-ins 目录：%w", err)
	}

	stagingDir := filepath.Join(pluginsDir, fmt.Sprintf(".%s.staging-%d", psdetect.PluginFolderName, time.Now().UnixNano()))
	if err := os.MkdirAll(stagingDir, 0o755); err != nil {
		return fmt.Errorf("无法创建临时写入目录：%w", err)
	}
	cleanupStaging := true
	defer func() {
		if cleanupStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	switch {
	case strings.TrimSpace(payload.DistDir) != "":
		if err := copyDirContents(payload.DistDir, stagingDir); err != nil {
			return fmt.Errorf("复制本地插件目录失败：%w", err)
		}
	case len(payload.ZipBytes) > 0:
		if err := extractPluginZip(payload.ZipBytes, stagingDir); err != nil {
			return fmt.Errorf("解压内置插件包失败：%w", err)
		}
	default:
		return errors.New("未找到可部署的插件包（既无内置 ZIP 也未配置本地开发目录）")
	}

	if err := validateStagedManifest(stagingDir); err != nil {
		return err
	}

	targetDir := filepath.Join(pluginsDir, psdetect.PluginFolderName)
	backupDir := filepath.Join(pluginsDir, fmt.Sprintf(".%s.old-%d", psdetect.PluginFolderName, time.Now().UnixNano()))
	hadExisting := false
	if _, err := os.Stat(targetDir); err == nil {
		if err := os.Rename(targetDir, backupDir); err != nil {
			// Never fall back to destructive RemoveAll when rename fails (usually Photoshop is still running),
			// otherwise partial deletion would leave a broken installation without a rollback backup.
			return fmt.Errorf("无法替换旧版插件目录（请先关闭 Photoshop 后再重试）：%w", err)
		}
		hadExisting = true
	}

	if err := os.Rename(stagingDir, targetDir); err != nil {
		if hadExisting {
			_ = os.Rename(backupDir, targetDir)
		}
		return fmt.Errorf("写入插件目录失败：%w", err)
	}
	cleanupStaging = false
	if hadExisting {
		_ = os.RemoveAll(backupDir)
	}
	return nil
}

// Uninstall removes only `<pluginsDir>/henji-ai-ps`, preserving user API keys & preferences.
func Uninstall(pluginsDir string) error {
	targetDir := filepath.Join(pluginsDir, psdetect.PluginFolderName)
	if _, err := os.Stat(targetDir); os.IsNotExist(err) {
		return nil
	}
	if err := os.RemoveAll(targetDir); err != nil {
		return fmt.Errorf("卸载插件目录失败：%w", err)
	}
	return nil
}

// CleanCcxConflict removes entries matching psdetect.PluginID from UXP `PS.json`
// while preserving all other installed Creative Cloud plugins.
func CleanCcxConflict(psJSONPath string) error {
	if strings.TrimSpace(psJSONPath) == "" {
		return nil
	}
	raw, err := os.ReadFile(psJSONPath)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		return fmt.Errorf("解析 PS.json 失败：%w", err)
	}
	pluginsRaw, ok := root["plugins"].([]any)
	if !ok {
		return nil
	}
	filtered := make([]any, 0, len(pluginsRaw))
	changed := false
	for _, item := range pluginsRaw {
		obj, ok := item.(map[string]any)
		if !ok {
			filtered = append(filtered, item)
			continue
		}
		pid, _ := obj["pluginId"].(string)
		id, _ := obj["id"].(string)
		if pid == psdetect.PluginID || id == psdetect.PluginID {
			changed = true
			continue
		}
		filtered = append(filtered, item)
	}
	if !changed {
		return nil
	}
	root["plugins"] = filtered
	out, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return err
	}
	_ = os.WriteFile(psJSONPath+".bak", raw, 0o644)
	tmp, err := os.CreateTemp(filepath.Dir(psJSONPath), ".PS.json.*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(out); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, psJSONPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// ValidatePlanActionPaths verifies every elevated deployment target points to a
// legitimate Photoshop `Plug-ins` directory or Adobe UXP `PS.json` file.
func ValidatePlanActionPaths(plan OpPlan) error {
	for _, act := range plan.Actions {
		switch act.Kind {
		case "install", "uninstall", "install_bridge", "uninstall_bridge":
			clean := filepath.Clean(strings.TrimSpace(act.PluginsDir))
			if !filepath.IsAbs(clean) {
				return fmt.Errorf("拒绝非绝对路径插件目录：%s", act.PluginsDir)
			}
			base := strings.ToLower(filepath.Base(clean))
			if base != "plug-ins" && base != "plugins" {
				return fmt.Errorf("拒绝非 Photoshop Plug-ins 目标目录：%s", act.PluginsDir)
			}
		case "clean_ccx":
			clean := filepath.Clean(strings.TrimSpace(act.CcxPath))
			if !filepath.IsAbs(clean) || !strings.EqualFold(filepath.Base(clean), "PS.json") {
				return fmt.Errorf("拒绝非法的 PS.json 路径：%s", act.CcxPath)
			}
			normLower := strings.ToLower(filepath.ToSlash(clean))
			if !strings.Contains(normLower, "/uxp/pluginsinfo/") {
				return fmt.Errorf("拒绝非 Adobe UXP PluginsInfo 目录下的 PS.json：%s", act.CcxPath)
			}
		default:
			return fmt.Errorf("未知操作类型：%s", act.Kind)
		}
	}
	return nil
}

// ExecutePlan runs a batch of PS deployment operations directly in the current process.
func ExecutePlan(plan OpPlan) ([]OpResult, error) {
	var payload PayloadSource
	if plan.DistDir != "" {
		payload.DistDir = plan.DistDir
	} else if plan.ZipPath != "" {
		data, err := os.ReadFile(plan.ZipPath)
		if err != nil {
			return nil, fmt.Errorf("读取临时插件包失败：%w", err)
		}
		payload.ZipBytes = data
	}
	if plan.BridgePath != "" {
		payload.BridgeFilePath = plan.BridgePath
	}
	payload.SkipBridgeVerify = plan.SkipBridgeVerify
	payload.MacUseEnglishPiPL = plan.MacUseEnglishPiPL

	results := make([]OpResult, 0, len(plan.Actions))
	failedInstallDirs := make(map[string]bool)
	var firstErr error
	for _, act := range plan.Actions {
		dirKey := strings.ToLower(filepath.Clean(strings.TrimSpace(act.PluginsDir)))
		var err error
		switch act.Kind {
		case "install":
			err = InstallFromPayload(act.PluginsDir, payload)
			if err != nil && dirKey != "" {
				failedInstallDirs[dirKey] = true
			}
		case "uninstall":
			if dirKey != "" && failedInstallDirs[dirKey] {
				err = errors.New("前置安装未完成，已保留现有插件目录")
			} else {
				err = Uninstall(act.PluginsDir)
			}
		case "install_bridge":
			err = InstallBridge(act.PluginsDir, payload)
			if err != nil && dirKey != "" {
				failedInstallDirs[dirKey] = true
			}
		case "uninstall_bridge":
			if dirKey != "" && failedInstallDirs[dirKey] {
				err = errors.New("前置安装未完成，已保留现有桥接插件")
			} else {
				err = UninstallBridge(act.PluginsDir)
			}
		case "clean_ccx":
			if len(failedInstallDirs) > 0 {
				err = errors.New("前置安装未完成，已跳过清理旧版记录")
			} else {
				err = CleanCcxConflict(act.CcxPath)
			}
		default:
			err = fmt.Errorf("未知操作类型：%s", act.Kind)
		}
		res := OpResult{PluginsDir: act.PluginsDir, Kind: act.Kind, OK: err == nil}
		if err != nil {
			res.Error = err.Error()
			if firstErr == nil {
				firstErr = err
			}
		}
		results = append(results, res)
	}
	return results, firstErr
}

func validateStagedManifest(dir string) error {
	manifestPath := filepath.Join(dir, "manifest.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return fmt.Errorf("插件包缺少 manifest.json：%w", err)
	}
	var m struct {
		ID      string `json:"id"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return fmt.Errorf("manifest.json 格式无效：%w", err)
	}
	if m.ID != psdetect.PluginID {
		return fmt.Errorf("manifest.json 插件 ID 不匹配（期望 %s，实际 %s）", psdetect.PluginID, m.ID)
	}
	return nil
}

const (
	maxPluginZipEntries    = 5000
	maxPluginSingleFile    = 32 * 1024 * 1024
	maxPluginTotalExtract  = 128 * 1024 * 1024
)

func extractPluginZip(zipBytes []byte, destDir string) error {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return err
	}
	if len(zr.File) > maxPluginZipEntries {
		return fmt.Errorf("插件包条目数超出上限 (%d)", maxPluginZipEntries)
	}

	// Detect optional single top-level wrapper folder containing manifest.json.
	stripPrefix := ""
	for _, f := range zr.File {
		norm := strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "./")
		if norm == "manifest.json" {
			stripPrefix = ""
			break
		}
		if strings.HasSuffix(norm, "/manifest.json") {
			candidate := strings.TrimSuffix(norm, "manifest.json")
			if stripPrefix == "" || len(candidate) < len(stripPrefix) {
				stripPrefix = candidate
			}
		}
	}

	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}

	var totalExtracted int64
	for _, f := range zr.File {
		if f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("检测到不允许的符号链接 ZIP 条目：%s", f.Name)
		}
		norm := strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "./")
		if strings.HasPrefix(norm, "/") || strings.Contains(norm, ":") {
			return fmt.Errorf("检测到越界 ZIP 路径：%s", f.Name)
		}
		if stripPrefix != "" {
			if !strings.HasPrefix(norm, stripPrefix) {
				continue
			}
			norm = strings.TrimPrefix(norm, stripPrefix)
		}
		nativeRel := filepath.FromSlash(norm)
		if norm != "" && (filepath.IsAbs(nativeRel) || filepath.VolumeName(nativeRel) != "") {
			return fmt.Errorf("检测到越界 ZIP 路径：%s", f.Name)
		}
		if norm == "" || strings.HasSuffix(norm, "/") {
			if norm != "" {
				target := filepath.Join(absDest, nativeRel)
				if !isSubpath(absDest, target) {
					return fmt.Errorf("检测到越界 ZIP 路径：%s", f.Name)
				}
				if err := os.MkdirAll(target, 0o755); err != nil {
					return err
				}
			}
			continue
		}

		target := filepath.Join(absDest, nativeRel)
		if !isSubpath(absDest, target) {
			return fmt.Errorf("检测到越界 ZIP 路径：%s", f.Name)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = rc.Close()
			return err
		}
		n, copyErr := io.Copy(out, io.LimitReader(rc, maxPluginSingleFile+1))
		closeOutErr := out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeOutErr != nil {
			return closeOutErr
		}
		if n > maxPluginSingleFile {
			return fmt.Errorf("插件包单文件超出 32 MB 上限：%s", f.Name)
		}
		totalExtracted += n
		if totalExtracted > maxPluginTotalExtract {
			return fmt.Errorf("插件包总解压体积超出 128 MB 上限")
		}
	}
	return nil
}

func copyDirContents(srcDir, dstDir string) error {
	return filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil || rel == "." {
			return err
		}
		target := filepath.Join(dstDir, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		in, err := os.Open(path)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, in); err != nil {
			_ = out.Close()
			return err
		}
		return out.Close()
	})
}

func isSubpath(base, target string) bool {
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
