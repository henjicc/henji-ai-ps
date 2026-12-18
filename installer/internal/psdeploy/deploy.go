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

// PayloadSource supplies either an embedded/external ZIP archive or a local dist directory.
type PayloadSource struct {
	ZipBytes []byte
	DistDir  string
}

// OpAction describes a single PS install/uninstall/cleanup task for normal or elevated execution.
type OpAction struct {
	Kind       string `json:"kind"` // "install" | "uninstall" | "clean_ccx"
	PluginsDir string `json:"pluginsDir,omitempty"`
	CcxPath    string `json:"ccxPath,omitempty"`
}

// OpPlan is serialized to a temp file when running an elevated UAC helper pass.
type OpPlan struct {
	ZipPath string     `json:"zipPath,omitempty"`
	DistDir string     `json:"distDir,omitempty"`
	Actions []OpAction `json:"actions"`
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
			if rmErr := os.RemoveAll(targetDir); rmErr != nil {
				return fmt.Errorf("无法清理旧版插件目录（请先关闭占用文件的进程）：%w", rmErr)
			}
		} else {
			hadExisting = true
		}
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
	return os.WriteFile(psJSONPath, out, 0o644)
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

	results := make([]OpResult, 0, len(plan.Actions))
	var firstErr error
	for _, act := range plan.Actions {
		var err error
		switch act.Kind {
		case "install":
			err = InstallFromPayload(act.PluginsDir, payload)
		case "uninstall":
			err = Uninstall(act.PluginsDir)
		case "clean_ccx":
			err = CleanCcxConflict(act.CcxPath)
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

func extractPluginZip(zipBytes []byte, destDir string) error {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return err
	}

	// Detect optional single top-level wrapper folder containing manifest.json.
	stripPrefix := ""
	for _, f := range zr.File {
		norm := strings.TrimPrefix(filepath.ToSlash(f.Name), "./")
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

	for _, f := range zr.File {
		norm := strings.TrimPrefix(filepath.ToSlash(f.Name), "./")
		if stripPrefix != "" {
			if !strings.HasPrefix(norm, stripPrefix) {
				continue
			}
			norm = strings.TrimPrefix(norm, stripPrefix)
		}
		if norm == "" || strings.HasSuffix(norm, "/") {
			if norm != "" {
				target := filepath.Join(absDest, filepath.FromSlash(norm))
				if !isSubpath(absDest, target) {
					return fmt.Errorf("检测到越界 ZIP 路径：%s", f.Name)
				}
				if err := os.MkdirAll(target, 0o755); err != nil {
					return err
				}
			}
			continue
		}

		target := filepath.Join(absDest, filepath.FromSlash(norm))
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
		_, copyErr := io.Copy(out, rc)
		closeOutErr := out.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeOutErr != nil {
			return closeOutErr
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
