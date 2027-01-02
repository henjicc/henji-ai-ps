package datareset

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/egoist/mygo"

	"github.com/henjicc/henji-ai-ps/installer/internal/appinstall"
	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/companionsync"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsonstore"
	"github.com/henjicc/henji-ai-ps/installer/internal/psdetect"
)

const (
	// PluginResetFileName is the cross-process reset handoff contract consumed by
	// the Photoshop UXP plugin on startup from <UserPrefsDir>/plugin-reset.json.
	PluginResetFileName      = "plugin-reset.json"
	PluginResetSchemaVersion = 1

	prefsFileName        = "prefs.json"
	comfySyncFileName    = "comfyui-sync.json"
	uxpStorageDirName    = "PluginsStorage"
	uxpPluginDataDirName = "PluginData"
)

// Options selects which local data scopes should be reset.
type Options struct {
	ResetManager          bool // 管理器设置与更新缓存
	ResetPluginSettings   bool // PS 插件配置、引导与任务缓存（保留 API 密钥与自导工作流）
	ResetPluginAPIKeys    bool // PS 插件已保存的 API 密钥与 ComfyUI 令牌
	PhotoshopRunning      bool // 调用方传入当前是否有 PS 实例运行
	CompanionRunning      bool // 调用方传入当前是否有悬浮窗实例运行
	RequestCloseCompanion func(timeout time.Duration) bool
}

// PluginResetScopes defines the exact JSON scope contract read by the PS plugin.
type PluginResetScopes struct {
	SettingsAndCache bool `json:"settingsAndCache"`
	APIKeys          bool `json:"apiKeys"`
}

// PluginResetRequest is the serialized cross-process reset request contract.
type PluginResetRequest struct {
	SchemaVersion int               `json:"schemaVersion"`
	RequestedAt   int64             `json:"requestedAt"`
	Scopes        PluginResetScopes `json:"scopes"`
}

// Result summarizes what Execute actually cleared or scheduled.
type Result struct {
	ManagerReset         bool
	RemovedManagerFiles  []string
	RemovedCacheEntries  int
	PluginResetScheduled bool
	PluginResetPath      string
	PluginResetRequest   *PluginResetRequest
	ClearedTaskCacheDirs []string
}

type execEnv struct {
	prefsDir             string
	updateCacheDir       string
	uxpStorageDir        string
	companionConfigDir   string
	companionDataDir     string
	openCompanionSecrets func(configDir string) companion.SecretBackend
	selfExe              string
	systemDirs           []string
	nowMs                func() int64
}

func defaultExecEnv() execEnv {
	selfExe, err := os.Executable()
	if err != nil {
		selfExe = ""
	}
	compCfgDir := defaultCompanionConfigDir()
	compDataDir := ""
	if compCfgDir != "" {
		compDataDir = filepath.Join(compCfgDir, "data")
	}
	return execEnv{
		prefsDir:             appinstall.UserPrefsDir(),
		updateCacheDir:       appinstall.UpdateCacheDir(),
		uxpStorageDir:        defaultUXPPluginsStorageDir(),
		companionConfigDir:   compCfgDir,
		companionDataDir:     compDataDir,
		openCompanionSecrets: companion.OpenSecretBackend,
		selfExe:              selfExe,
		systemDirs:           appinstall.DefaultSystemDirs(),
		nowMs:                func() int64 { return time.Now().UnixMilli() },
	}
}

func defaultCompanionConfigDir() string {
	cfgRoot, err := os.UserConfigDir()
	if (err != nil || strings.TrimSpace(cfgRoot) == "") && runtime.GOOS == "windows" {
		cfgRoot = strings.TrimSpace(os.Getenv("APPDATA"))
	}
	if strings.TrimSpace(cfgRoot) == "" {
		return ""
	}
	return filepath.Join(cfgRoot, "HenjiAI", "companion")
}

func defaultUXPPluginsStorageDir() string {
	switch runtime.GOOS {
	case "windows", "darwin":
		base, err := os.UserConfigDir()
		if (err != nil || strings.TrimSpace(base) == "") && runtime.GOOS == "windows" {
			base = strings.TrimSpace(os.Getenv("APPDATA"))
		}
		if strings.TrimSpace(base) == "" {
			return ""
		}
		return filepath.Join(base, "Adobe", "UXP", uxpStorageDirName)
	default:
		return ""
	}
}

// Execute performs the requested local data reset using OS user directories.
// Manager cleanup always completes before writing plugin-reset.json so an existing
// or freshly written reset request is never removed by manager cleanup.
func Execute(opts Options) (Result, error) {
	return executeWithEnv(opts, defaultExecEnv())
}

func executeWithEnv(opts Options, env execEnv) (Result, error) {
	var res Result
	if !opts.ResetManager && !opts.ResetPluginSettings && !opts.ResetPluginAPIKeys {
		return res, errors.New("未选择任何重置项")
	}
	if env.nowMs == nil {
		env.nowMs = func() int64 { return time.Now().UnixMilli() }
	}
	if len(env.systemDirs) == 0 {
		env.systemDirs = appinstall.DefaultSystemDirs()
	}

	if opts.ResetManager {
		if err := resetManagerData(env, &res); err != nil {
			return res, err
		}
	}

	if opts.ResetPluginSettings || opts.ResetPluginAPIKeys {
		companionRunning := opts.CompanionRunning
		if opts.RequestCloseCompanion != nil {
			if opts.RequestCloseCompanion(4 * time.Second) {
				companionRunning = false
			} else {
				companionRunning = true
			}
		}

		resetPath, req, err := writePluginResetRequest(env, opts)
		if err != nil {
			return res, err
		}
		res.PluginResetScheduled = true
		res.PluginResetPath = resetPath
		reqCopy := req
		res.PluginResetRequest = &reqCopy

		// Best-effort disk space reclamation for UXP & Companion task history caches only when
		// the owning process is not running; authoritative cleanup still runs on next startup.
		if opts.ResetPluginSettings {
			if !opts.PhotoshopRunning {
				res.ClearedTaskCacheDirs = append(res.ClearedTaskCacheDirs, cleanUXPTaskHistoryCaches(env)...)
			}
			if !opts.PhotoshopRunning && !companionRunning {
				res.ClearedTaskCacheDirs = append(res.ClearedTaskCacheDirs, cleanCompanionTaskHistoryCaches(env)...)
			}
		}
		// Immediately clear Companion OS credential keys when Companion is offline so Manager
		// reflects cleared keys right away (including both RunningHub site keys); startup reset
		// remains authoritative if Companion was still running.
		if opts.ResetPluginAPIKeys && !companionRunning {
			cleanCompanionAPIKeys(env)
		}
	}

	return res, nil
}

func resetManagerData(env execEnv, res *Result) error {
	cleanPrefsDir, err := checkSafeManagedDir(env.prefsDir, appinstall.PrefsDirName, env.systemDirs)
	if err != nil {
		return fmt.Errorf("校验配置目录失败：%w", err)
	}

	if fi, statErr := os.Lstat(cleanPrefsDir); statErr == nil {
		if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return errors.New("配置目录为符号链接或非目录，已拒绝清理")
		}
		evalPrefs, evalErr := filepath.EvalSymlinks(cleanPrefsDir)
		if evalErr != nil {
			return fmt.Errorf("解析配置目录失败：%w", evalErr)
		}
		// Explicitly delete only manager preference files; never delete plugin-reset.json.
		for _, name := range []string{prefsFileName, comfySyncFileName} {
			fp := filepath.Join(cleanPrefsDir, name)
			efi, err := os.Lstat(fp)
			if err != nil {
				if os.IsNotExist(err) {
					continue
				}
				return fmt.Errorf("检查 %s 失败：%w", name, err)
			}
			if efi.Mode()&os.ModeSymlink != 0 || efi.IsDir() {
				return fmt.Errorf("拒绝删除异常目标：%s", name)
			}
			evalFile, err := filepath.EvalSymlinks(fp)
			if err != nil || !isPathWithinDir(evalFile, evalPrefs) || samePathFold(evalFile, evalPrefs) {
				return fmt.Errorf("拒绝删除越界目标：%s", name)
			}
			if err := os.Remove(fp); err != nil && !os.IsNotExist(err) {
				return fmt.Errorf("删除 %s 失败：%w", name, err)
			}
			res.RemovedManagerFiles = append(res.RemovedManagerFiles, fp)
		}
	} else if !os.IsNotExist(statErr) {
		return fmt.Errorf("访问配置目录失败：%w", statErr)
	}

	if strings.TrimSpace(env.updateCacheDir) != "" {
		cleanCacheDir, err := checkSafeManagedDir(env.updateCacheDir, appinstall.UpdateCacheDirName, env.systemDirs)
		if err != nil {
			return fmt.Errorf("校验更新缓存目录失败：%w", err)
		}
		if fi, statErr := os.Lstat(cleanCacheDir); statErr == nil {
			if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
				return errors.New("更新缓存目录为符号链接或非目录，已拒绝清理")
			}
			evalCacheDir, evalErr := filepath.EvalSymlinks(cleanCacheDir)
			if evalErr != nil {
				return fmt.Errorf("解析更新缓存目录失败：%w", evalErr)
			}
			entries, readErr := os.ReadDir(cleanCacheDir)
			if readErr != nil {
				return fmt.Errorf("读取更新缓存目录失败：%w", readErr)
			}
			for _, ent := range entries {
				full := filepath.Join(cleanCacheDir, ent.Name())
				removed, rmErr := safeRemoveEntryWithin(cleanCacheDir, evalCacheDir, full, env.selfExe)
				if rmErr != nil {
					return fmt.Errorf("清理更新缓存失败：%w", rmErr)
				}
				res.RemovedCacheEntries += removed
			}
		} else if !os.IsNotExist(statErr) {
			return fmt.Errorf("访问更新缓存目录失败：%w", statErr)
		}
	}

	res.ManagerReset = true
	return nil
}

func writePluginResetRequest(env execEnv, opts Options) (string, PluginResetRequest, error) {
	cleanPrefsDir, err := checkSafeManagedDir(env.prefsDir, appinstall.PrefsDirName, env.systemDirs)
	if err != nil {
		return "", PluginResetRequest{}, fmt.Errorf("校验配置目录失败：%w", err)
	}

	if fi, statErr := os.Lstat(cleanPrefsDir); statErr == nil {
		if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return "", PluginResetRequest{}, errors.New("配置目录为符号链接或非目录，已拒绝写入")
		}
	} else if os.IsNotExist(statErr) {
		if err := os.MkdirAll(cleanPrefsDir, 0o755); err != nil {
			return "", PluginResetRequest{}, fmt.Errorf("创建配置目录失败：%w", err)
		}
		if fi2, err := os.Lstat(cleanPrefsDir); err != nil || fi2.Mode()&os.ModeSymlink != 0 || !fi2.IsDir() {
			return "", PluginResetRequest{}, errors.New("配置目录异常，已拒绝写入")
		}
	} else {
		return "", PluginResetRequest{}, fmt.Errorf("访问配置目录失败：%w", statErr)
	}

	resetPath := filepath.Join(cleanPrefsDir, PluginResetFileName)
	if fi, statErr := os.Lstat(resetPath); statErr == nil {
		if fi.Mode()&os.ModeSymlink != 0 || fi.IsDir() {
			return "", PluginResetRequest{}, errors.New("plugin-reset.json 为符号链接或目录，已拒绝覆盖")
		}
	} else if !os.IsNotExist(statErr) {
		return "", PluginResetRequest{}, fmt.Errorf("检查重置请求文件失败：%w", statErr)
	}

	nowMs := env.nowMs()
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	requestedAt := nowMs
	if prev, ok := readPluginResetRequest(resetPath); ok && prev.RequestedAt >= requestedAt {
		requestedAt = prev.RequestedAt + 1
	}

	req := PluginResetRequest{
		SchemaVersion: PluginResetSchemaVersion,
		RequestedAt:   requestedAt,
		Scopes: PluginResetScopes{
			SettingsAndCache: opts.ResetPluginSettings,
			APIKeys:          opts.ResetPluginAPIKeys,
		},
	}

	raw, err := json.MarshalIndent(req, "", "  ")
	if err != nil {
		return "", PluginResetRequest{}, err
	}

	tmpFile, err := os.CreateTemp(cleanPrefsDir, ".plugin-reset.*.tmp")
	if err != nil {
		return "", PluginResetRequest{}, fmt.Errorf("创建临时重置文件失败：%w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmpFile.Write(raw); err != nil {
		_ = tmpFile.Close()
		return "", PluginResetRequest{}, fmt.Errorf("写入重置请求失败：%w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return "", PluginResetRequest{}, fmt.Errorf("刷盘重置请求失败：%w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return "", PluginResetRequest{}, fmt.Errorf("关闭临时重置文件失败：%w", err)
	}
	_ = os.Chmod(tmpPath, 0o600)
	if err := os.Rename(tmpPath, resetPath); err != nil {
		return "", PluginResetRequest{}, fmt.Errorf("保存重置请求失败：%w", err)
	}
	cleanupTmp = false
	return resetPath, req, nil
}

func readPluginResetRequest(path string) (PluginResetRequest, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return PluginResetRequest{}, false
	}
	var req PluginResetRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return PluginResetRequest{}, false
	}
	if req.RequestedAt <= 0 {
		return PluginResetRequest{}, false
	}
	return req, true
}

func cleanCompanionAPIKeys(env execEnv) {
	if env.openCompanionSecrets == nil || strings.TrimSpace(env.companionConfigDir) == "" {
		return
	}
	cleanCfg, err := checkSafeManagedDir(env.companionConfigDir, "companion", env.systemDirs)
	if err != nil {
		return
	}
	parentBrand := filepath.Dir(cleanCfg)
	if !strings.EqualFold(filepath.Base(parentBrand), "HenjiAI") {
		return
	}
	if !isRealDirNoSymlink(parentBrand) || !isRealDirNoSymlink(cleanCfg) {
		return
	}

	secrets := env.openCompanionSecrets(cleanCfg)
	if secrets == nil {
		return
	}

	keysToDelete := map[string]bool{
		"api_key_comfyui":             true,
		"api_key_runninghub":          true,
		"api_key_runninghub-intl":     true,
		"llm_api_key_runninghub":      true,
		"llm_api_key_runninghub-intl": true,
	}
	for _, prov := range companionsync.CloudProviders() {
		pid := strings.ToLower(strings.TrimSpace(prov.ID))
		if pid == "" {
			continue
		}
		keysToDelete["api_key_"+pid] = true
		keysToDelete["llm_api_key_"+pid] = true
	}

	secretKeysPath := filepath.Join(cleanCfg, "secret-keys.json")
	if diskKeys, rerr := jsonstore.ReadStringSet(secretKeysPath); rerr == nil {
		for k := range diskKeys {
			if strings.TrimSpace(k) != "" {
				keysToDelete[k] = true
			}
		}
	}

	deleted := map[string]bool{}
	for k := range keysToDelete {
		if err := secrets.Delete(k); err == nil || os.IsNotExist(err) || errors.Is(err, mygo.ErrSecretNotFound) {
			deleted[k] = true
		}
	}

	if len(deleted) > 0 {
		_, _ = jsonstore.UpdateStringSet(secretKeysPath, jsonstore.DefaultLockTimeout, func(keys map[string]bool) (bool, error) {
			changed := false
			for k := range deleted {
				if keys[k] {
					delete(keys, k)
					changed = true
				}
			}
			return changed, nil
		})
	}
}

func cleanCompanionTaskHistoryCaches(env execEnv) []string {
	cleanData, err := checkSafeManagedDir(env.companionDataDir, "data", env.systemDirs)
	if err != nil {
		return nil
	}
	parentCompanion := filepath.Dir(cleanData)
	parentBrand := filepath.Dir(parentCompanion)
	if !strings.EqualFold(filepath.Base(parentCompanion), "companion") ||
		!strings.EqualFold(filepath.Base(parentBrand), "HenjiAI") {
		return nil
	}
	if !isRealDirNoSymlink(parentBrand) || !isRealDirNoSymlink(parentCompanion) || !isRealDirNoSymlink(cleanData) {
		return nil
	}
	evalData, err := filepath.EvalSymlinks(cleanData)
	if err != nil {
		return nil
	}
	var cleared []string
	for _, name := range []string{"task-history-v3", "task-history-v2", "task-history-v1"} {
		cand := filepath.Join(cleanData, name)
		if !isRealDirNoSymlink(cand) {
			continue
		}
		_, _ = safeRemoveEntryWithin(cleanData, evalData, cand, env.selfExe)
		if _, statErr := os.Lstat(cand); os.IsNotExist(statErr) {
			cleared = append(cleared, cand)
		}
	}
	return cleared
}

func cleanUXPTaskHistoryCaches(env execEnv) []string {
	cleanRoot, err := checkSafeManagedDir(env.uxpStorageDir, uxpStorageDirName, env.systemDirs)
	if err != nil {
		return nil
	}
	if !isRealDirNoSymlink(cleanRoot) {
		return nil
	}
	evalRoot, err := filepath.EvalSymlinks(cleanRoot)
	if err != nil {
		return nil
	}

	hosts, err := os.ReadDir(cleanRoot)
	if err != nil {
		return nil
	}

	var cleared []string
	for _, hostEnt := range hosts {
		if !isAllowedUXPHost(hostEnt.Name()) {
			continue
		}
		hostDir := filepath.Join(cleanRoot, hostEnt.Name())
		if !isRealDirNoSymlink(hostDir) {
			continue
		}
		versions, err := os.ReadDir(hostDir)
		if err != nil {
			continue
		}
		for _, verEnt := range versions {
			verDir := filepath.Join(hostDir, verEnt.Name())
			if !isRealDirNoSymlink(verDir) {
				continue
			}
			channels, err := os.ReadDir(verDir)
			if err != nil {
				continue
			}
			for _, chEnt := range channels {
				if !isAllowedUXPChannel(chEnt.Name()) {
					continue
				}
				chDir := filepath.Join(verDir, chEnt.Name())
				if !isRealDirNoSymlink(chDir) {
					continue
				}
				plugins, err := os.ReadDir(chDir)
				if err != nil {
					continue
				}
				for _, pluginEnt := range plugins {
					if !strings.EqualFold(pluginEnt.Name(), psdetect.PluginID) {
						continue
					}
					pluginDir := filepath.Join(chDir, pluginEnt.Name())
					if !isRealDirNoSymlink(pluginDir) {
						continue
					}
					dataEntries, err := os.ReadDir(pluginDir)
					if err != nil {
						continue
					}
					for _, dataEnt := range dataEntries {
						// Only enter PluginData; never touch sibling LocalStorage or SecureStorage.
						if !strings.EqualFold(dataEnt.Name(), uxpPluginDataDirName) {
							continue
						}
						dataDir := filepath.Join(pluginDir, dataEnt.Name())
						if !isRealDirNoSymlink(dataDir) {
							continue
						}
						subEntries, err := os.ReadDir(dataDir)
						if err != nil {
							continue
						}
						for _, subEnt := range subEntries {
							// Strictly whitelist task-history-{v3,v2,v1}; never touch comfyui-workflows-v1.
							if !isAllowedUXPTaskCacheName(subEnt.Name()) {
								continue
							}
							cand := filepath.Join(dataDir, subEnt.Name())
							if err := validateUXPTaskCacheDir(cleanRoot, evalRoot, cand, env.systemDirs); err != nil {
								continue
							}
							_, _ = safeRemoveEntryWithin(cleanRoot, evalRoot, cand, env.selfExe)
							if _, statErr := os.Lstat(cand); os.IsNotExist(statErr) {
								cleared = append(cleared, cand)
							}
						}
					}
				}
			}
		}
	}
	return cleared
}

func validateUXPTaskCacheDir(cleanRoot, evalRoot, candidate string, sysDirs []string) error {
	cleanCand := filepath.Clean(strings.TrimSpace(candidate))
	if cleanCand == "" || !isAbsoluteLocalPath(cleanCand) || appinstall.IsDriveRoot(cleanCand) {
		return errors.New("invalid candidate path")
	}
	if isProtectedSystemPath(cleanCand, sysDirs) {
		return errors.New("candidate inside protected system directory")
	}
	if !isPathWithinDir(cleanCand, cleanRoot) || samePathFold(cleanCand, cleanRoot) {
		return errors.New("candidate escapes UXP storage root")
	}
	if !isAllowedUXPTaskCacheName(filepath.Base(cleanCand)) {
		return errors.New("candidate basename not in whitelist")
	}

	rel, err := filepath.Rel(cleanRoot, cleanCand)
	if err != nil {
		return err
	}
	parts := strings.Split(filepath.ToSlash(rel), "/")
	if len(parts) != 6 {
		return errors.New("unexpected UXP directory depth")
	}
	if !isAllowedUXPHost(parts[0]) ||
		parts[1] == "" || parts[1] == "." || parts[1] == ".." ||
		!isAllowedUXPChannel(parts[2]) ||
		!strings.EqualFold(parts[3], psdetect.PluginID) ||
		!strings.EqualFold(parts[4], uxpPluginDataDirName) ||
		!isAllowedUXPTaskCacheName(parts[5]) {
		return errors.New("UXP parent chain failed whitelist validation")
	}

	cur := cleanRoot
	if !isRealDirNoSymlink(cur) {
		return errors.New("UXP root is not a real directory")
	}
	for _, seg := range parts {
		cur = filepath.Join(cur, seg)
		if !isRealDirNoSymlink(cur) {
			return errors.New("UXP path segment is symlink or not a directory")
		}
	}

	evalCand, err := filepath.EvalSymlinks(cleanCand)
	if err != nil {
		return err
	}
	if !isPathWithinDir(evalCand, evalRoot) || samePathFold(evalCand, evalRoot) {
		return errors.New("resolved candidate escapes UXP storage root")
	}
	evalData := filepath.Dir(evalCand)
	evalPlugin := filepath.Dir(evalData)
	if !isAllowedUXPTaskCacheName(filepath.Base(evalCand)) ||
		!strings.EqualFold(filepath.Base(evalData), uxpPluginDataDirName) ||
		!strings.EqualFold(filepath.Base(evalPlugin), psdetect.PluginID) {
		return errors.New("resolved UXP suffix failed whitelist validation")
	}
	return nil
}

func safeRemoveEntryWithin(rootDir, evalRoot, target, selfExe string) (int, error) {
	cleanTarget := filepath.Clean(strings.TrimSpace(target))
	if cleanTarget == "" || !isPathWithinDir(cleanTarget, rootDir) || samePathFold(cleanTarget, rootDir) {
		return 0, nil
	}
	if selfExe != "" && (samePathFold(cleanTarget, selfExe) || isPathWithinDir(selfExe, cleanTarget)) {
		return 0, nil
	}

	fi, err := os.Lstat(cleanTarget)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return 0, nil
	}

	evalTarget, err := filepath.EvalSymlinks(cleanTarget)
	if err != nil || !isPathWithinDir(evalTarget, evalRoot) || samePathFold(evalTarget, evalRoot) {
		return 0, nil
	}

	if !fi.IsDir() {
		if err := os.Remove(cleanTarget); err != nil && !os.IsNotExist(err) {
			return 0, err
		}
		return 1, nil
	}

	children, err := os.ReadDir(cleanTarget)
	if err != nil {
		return 0, err
	}
	removed := 0
	skippedAny := false
	for _, child := range children {
		childPath := filepath.Join(cleanTarget, child.Name())
		n, rmErr := safeRemoveEntryWithin(rootDir, evalRoot, childPath, selfExe)
		if rmErr != nil {
			return removed, rmErr
		}
		removed += n
		if _, stErr := os.Lstat(childPath); stErr == nil {
			skippedAny = true
		}
	}
	if !skippedAny {
		if err := os.Remove(cleanTarget); err != nil && !os.IsNotExist(err) {
			return removed, err
		}
		removed++
	}
	return removed, nil
}

func checkSafeManagedDir(rawDir, expectedBaseName string, sysDirs []string) (string, error) {
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" {
		return "", errors.New("目标目录为空")
	}
	if !isAbsoluteLocalPath(trimmed) {
		return "", fmt.Errorf("目标目录必须为本地绝对路径：%q", trimmed)
	}
	clean := filepath.Clean(trimmed)
	if appinstall.IsDriveRoot(clean) {
		return "", fmt.Errorf("拒绝操作磁盘根目录：%q", clean)
	}
	if !strings.EqualFold(filepath.Base(clean), expectedBaseName) {
		return "", fmt.Errorf("目录名称不匹配预期（期望 %s）：%q", expectedBaseName, clean)
	}
	if isProtectedSystemPath(clean, sysDirs) {
		return "", fmt.Errorf("拒绝操作系统保护目录：%q", clean)
	}
	return clean, nil
}

func isRealDirNoSymlink(path string) bool {
	fi, err := os.Lstat(path)
	return err == nil && fi.IsDir() && fi.Mode()&os.ModeSymlink == 0
}

func isAllowedUXPHost(name string) bool {
	return strings.EqualFold(name, "PHSP") || strings.EqualFold(name, "PHSPBETA")
}

func isAllowedUXPChannel(name string) bool {
	return strings.EqualFold(name, "Internal") ||
		strings.EqualFold(name, "External") ||
		strings.EqualFold(name, "Developer")
}

func isAllowedUXPTaskCacheName(name string) bool {
	return name == "task-history-v3" || name == "task-history-v2" || name == "task-history-v1"
}

func isProtectedSystemPath(target string, sysDirs []string) bool {
	for _, sysDir := range sysDirs {
		if isPathWithinDir(target, sysDir) {
			return true
		}
	}
	return false
}

func normalizePathForCompare(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	clean := filepath.Clean(trimmed)
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	if len(clean) >= 2 && isASCIIAlpha(clean[0]) && clean[1] == ':' {
		return strings.ToLower(clean)
	}
	return clean
}

func samePathFold(a, b string) bool {
	na := normalizePathForCompare(a)
	nb := normalizePathForCompare(b)
	return na != "" && na == nb
}

func isPathWithinDir(target, dir string) bool {
	t := normalizePathForCompare(target)
	d := normalizePathForCompare(dir)
	if t == "" || d == "" {
		return false
	}
	if t == d {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(d, sep) {
		d += sep
	}
	return strings.HasPrefix(t, d)
}

func isAbsoluteLocalPath(p string) bool {
	if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, `//`) {
		return false
	}
	if len(p) >= 3 && isASCIIAlpha(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/') {
		return true
	}
	return filepath.IsAbs(p)
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}
