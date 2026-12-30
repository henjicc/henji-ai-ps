package companion

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

// MigrationSummary reports what portable UXP data was migrated to the Companion Edition
// and what requires manual re-entry (UXP encrypted API keys).
type MigrationSummary struct {
	FoundUXPData          bool
	CopiedComfyWorkflows  int
	CopiedAPIKeys         int
	HasSharedComfySync    bool
	RequiresAPIKeyReentry bool
}

// Notice returns a concise, user-facing migration message following UI copy rules.
func (m MigrationSummary) Notice() string {
	if !m.FoundUXPData && !m.HasSharedComfySync {
		return ""
	}
	var parts []string
	if m.CopiedComfyWorkflows > 0 {
		parts = append(parts, fmt.Sprintf("已迁移 %d 个 ComfyUI 工作流", m.CopiedComfyWorkflows))
	}
	if m.CopiedAPIKeys > 0 {
		parts = append(parts, fmt.Sprintf("已迁移 %d 项 API 密钥", m.CopiedAPIKeys))
	}
	if m.CopiedComfyWorkflows == 0 && m.CopiedAPIKeys == 0 && m.HasSharedComfySync {
		parts = append(parts, "已复用本机 ComfyUI 配置")
	}
	if m.RequiresAPIKeyReentry {
		parts = append(parts, "旧版 UXP 的 API 密钥受 Photoshop 加密保护无法自动迁移，请在「服务与扩展」或悬浮窗设置中重新填写")
	}
	return strings.Join(parts, "；")
}

// MigrateFromUXPDefault runs non-destructive UXP -> Companion settings/workflow migration
// using standard OS user config directories.
func MigrateFromUXPDefault() (MigrationSummary, error) {
	cfgRoot, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(cfgRoot) == "" {
		return MigrationSummary{}, nil
	}
	companionDataDir := filepath.Join(cfgRoot, "HenjiAI", "companion", "data")
	sharedInstallerDir := filepath.Join(cfgRoot, "HenjiAI-PS-Installer")
	uxpStorageDir := filepath.Join(cfgRoot, "Adobe", "UXP", "PluginsStorage")
	return MigrateFromUXP(companionDataDir, sharedInstallerDir, uxpStorageDir)
}

// MigrateFromUXP copies portable UXP data (imported ComfyUI workflow JSONs) into companionDataDir
// without overwriting existing companion files, checks shared ComfyUI sync, and detects whether
// UXP SecureStorage exists so the user is clearly informed to re-enter API keys.
func MigrateFromUXP(companionDataDir, sharedInstallerDir, uxpStorageDir string) (MigrationSummary, error) {
	var sum MigrationSummary
	if sharedInstallerDir != "" {
		if st, err := os.Stat(filepath.Join(sharedInstallerDir, "comfyui-sync.json")); err == nil && !st.IsDir() {
			sum.HasSharedComfySync = true
		}
	}
	if strings.TrimSpace(uxpStorageDir) == "" {
		return sum, nil
	}
	hosts, err := os.ReadDir(uxpStorageDir)
	if err != nil {
		return sum, nil
	}
	companionConfigDir := filepath.Dir(filepath.Clean(companionDataDir))
	dstWfDir := filepath.Join(companionDataDir, "comfyui-workflows-v1")
	totalMacVaultKeys := 0
	for _, hostEnt := range hosts {
		if !hostEnt.IsDir() {
			continue
		}
		hName := strings.ToUpper(hostEnt.Name())
		if hName != "PHSP" && hName != "PHSPBETA" {
			continue
		}
		hostDir := filepath.Join(uxpStorageDir, hostEnt.Name())
		versions, err := os.ReadDir(hostDir)
		if err != nil {
			continue
		}
		for _, verEnt := range versions {
			if !verEnt.IsDir() {
				continue
			}
			verDir := filepath.Join(hostDir, verEnt.Name())
			channels, err := os.ReadDir(verDir)
			if err != nil {
				continue
			}
			for _, chEnt := range channels {
				if !chEnt.IsDir() {
					continue
				}
				pluginDir := filepath.Join(verDir, chEnt.Name(), psdetect.PluginID)
				if st, err := os.Stat(pluginDir); err != nil || !st.IsDir() {
					continue
				}
				sum.FoundUXPData = true

				// macOS UXP v0.1.7+ persists credentials in PluginData/credentials.v1.json,
				// which we can migrate seamlessly into companion/secrets.v1.json on macOS.
				if runtime.GOOS == "darwin" {
					srcCredFile := filepath.Join(pluginDir, "PluginData", uxpMacCredentialFileName)
					if found, copied, cerr := migrateMacUXPCredentials(srcCredFile, companionConfigDir); cerr == nil && found > 0 {
						totalMacVaultKeys += found
						sum.CopiedAPIKeys += copied
					}
				}

				// Adobe UXP encrypts SecureStorage per-host; detect presence so UI warns user to re-enter keys.
				secDir := filepath.Join(pluginDir, "SecureStorage")
				if secEntries, serr := os.ReadDir(secDir); serr == nil && len(secEntries) > 0 {
					sum.RequiresAPIKeyReentry = true
				}

				srcWfDir := filepath.Join(pluginDir, "PluginData", "comfyui-workflows-v1")
				copied, _ := copyMissingFiles(srcWfDir, dstWfDir)
				sum.CopiedComfyWorkflows += copied
			}
		}
	}
	if totalMacVaultKeys > 0 || hasExistingCompanionAPIKeys(companionConfigDir) {
		sum.RequiresAPIKeyReentry = false
	} else if sum.FoundUXPData && runtime.GOOS != "" {
		// On platforms where SecureStorage folder is absent or nested differently, still inform user if any UXP data was found.
		sum.RequiresAPIKeyReentry = true
	}

	// On routine native-to-native upgrades (companion already configured, nothing new migrated,
	// and no missing-key warning), suppress stale one-time UXP migration notices.
	if hasExistingCompanionConfig(companionConfigDir) &&
		sum.CopiedComfyWorkflows == 0 &&
		sum.CopiedAPIKeys == 0 &&
		!sum.RequiresAPIKeyReentry {
		sum.FoundUXPData = false
		sum.HasSharedComfySync = false
	}
	return sum, nil
}

func hasExistingCompanionAPIKeys(companionConfigDir string) bool {
	if strings.TrimSpace(companionConfigDir) == "" {
		return false
	}
	if raw, err := os.ReadFile(filepath.Join(companionConfigDir, "secret-keys.json")); err == nil {
		var keys []string
		if json.Unmarshal(raw, &keys) == nil {
			for _, k := range keys {
				low := strings.ToLower(strings.TrimSpace(k))
				if strings.HasPrefix(low, "api_key_") || strings.HasPrefix(low, "llm_api_key_") {
					return true
				}
			}
		}
	}
	vaultPath := filepath.Join(companionConfigDir, localVaultFileName)
	if entries, err := readVaultEntries(vaultPath); err == nil {
		for k, val := range entries {
			if len(val) == 0 {
				continue
			}
			low := strings.ToLower(strings.TrimSpace(k))
			if strings.HasPrefix(low, "api_key_") || strings.HasPrefix(low, "llm_api_key_") {
				return true
			}
		}
	}
	return false
}

func hasExistingCompanionConfig(companionConfigDir string) bool {
	if strings.TrimSpace(companionConfigDir) == "" {
		return false
	}
	if hasExistingCompanionAPIKeys(companionConfigDir) {
		return true
	}
	if st, err := os.Stat(filepath.Join(companionConfigDir, "prefs.json")); err == nil && !st.IsDir() && st.Size() > 2 {
		return true
	}
	return false
}

func copyMissingFiles(srcDir, dstDir string) (int, error) {
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		return 0, err
	}
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return 0, err
	}
	copied := 0
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		dstPath := filepath.Join(dstDir, name)
		if _, err := os.Stat(dstPath); err == nil {
			continue // never overwrite newer companion files
		}
		srcPath := filepath.Join(srcDir, name)
		if err := copySingleFile(srcPath, dstPath); err == nil {
			copied++
		}
	}
	return copied, nil
}

func copySingleFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, cerr := io.Copy(out, in)
	closeErr := out.Close()
	if cerr != nil {
		_ = os.Remove(dst)
		return cerr
	}
	return closeErr
}
