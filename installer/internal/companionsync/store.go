package companionsync

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
	"github.com/henjicc/henji-ai-ps/installer/internal/jsonstore"
)

// Store reads and writes the exact same prefs.json and OS credential store used by
// the Photoshop companion runtime, plus the local .hjps extensions registry.
type Store struct {
	configDir     string
	extensionsDir string
	secrets       companion.SecretBackend
	mu            sync.Mutex

	// Snapshots recorded by readPrefsLocked / readSecretKeysLocked so legacy callers in
	// companionsync (e.g. extensions.go) automatically apply key-level diffs under the
	// shared cross-process lock and never clobber corrupted files.
	lastPrefsBase      map[string]string
	lastPrefsErr       error
	lastSecretKeysBase map[string]bool
	lastSecretKeysErr  error
}

// DefaultExtensionsDir returns <os.UserConfigDir()>/HenjiAI/extensions.
func DefaultExtensionsDir() string {
	userCfg, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(userCfg) == "" {
		return ""
	}
	return filepath.Join(userCfg, "HenjiAI", "extensions")
}

// NewDefaultStore creates a Store backed by the live companion config & credential store.
func NewDefaultStore() *Store {
	cfgDir := companion.DefaultConfigDir()
	extDir := DefaultExtensionsDir()
	var sec companion.SecretBackend
	if cfgDir != "" {
		sec = companion.OpenSecretBackend(cfgDir)
	}
	return NewStore(cfgDir, extDir, sec)
}

// NewStore creates a Store at explicit directories (used in unit tests).
func NewStore(configDir, extensionsDir string, secrets companion.SecretBackend) *Store {
	return &Store{
		configDir:     strings.TrimSpace(configDir),
		extensionsDir: strings.TrimSpace(extensionsDir),
		secrets:       secrets,
	}
}

// ConfigDir returns the companion config directory path.
func (s *Store) ConfigDir() string {
	if s == nil {
		return ""
	}
	return s.configDir
}

// ExtensionsDir returns the local .hjps extensions directory path.
func (s *Store) ExtensionsDir() string {
	if s == nil {
		return ""
	}
	return s.extensionsDir
}

func (s *Store) prefsPath() string {
	if s == nil || s.configDir == "" {
		return ""
	}
	return filepath.Join(s.configDir, "prefs.json")
}

func (s *Store) secretKeysPath() string {
	if s == nil || s.configDir == "" {
		return ""
	}
	return filepath.Join(s.configDir, "secret-keys.json")
}

func (s *Store) secretRevsPath() string {
	if s == nil || s.configDir == "" {
		return ""
	}
	return filepath.Join(s.configDir, "secret-revs.json")
}

func (s *Store) bumpSecretRevsLocked(secretKeys ...string) error {
	p := s.secretRevsPath()
	if p == "" || len(secretKeys) == 0 {
		return nil
	}
	bump := func() error {
		_, _, err := jsonstore.UpdateMap(p, jsonstore.DefaultLockTimeout, func(revs map[string]string) (bool, error) {
			changed := false
			for _, rawKey := range secretKeys {
				k := strings.TrimSpace(rawKey)
				if k == "" {
					continue
				}
				cur, _ := strconv.ParseInt(strings.TrimSpace(revs[k]), 10, 64)
				revs[k] = strconv.FormatInt(cur+1, 10)
				changed = true
			}
			return changed, nil
		})
		return err
	}
	err := bump()
	if errors.Is(err, jsonstore.ErrCorrupted) {
		// secret-revs.json only stores cache invalidation counters (never secret values);
		// back up and reset it if corrupted so API key saves are never blocked.
		if _, _, rerr := jsonstore.ResetMap(p, jsonstore.DefaultLockTimeout); rerr == nil {
			err = bump()
		}
	}
	return err
}

func (s *Store) readPrefsLocked() map[string]string {
	p := s.prefsPath()
	if p == "" {
		s.lastPrefsBase = nil
		s.lastPrefsErr = nil
		return map[string]string{}
	}
	data, err := jsonstore.ReadMap(p)
	if err != nil {
		s.lastPrefsBase = nil
		s.lastPrefsErr = err
		return map[string]string{}
	}
	s.lastPrefsErr = nil
	s.lastPrefsBase = cloneStringMap(data)
	return data
}

func (s *Store) writePrefsLocked(prefs map[string]string) error {
	p := s.prefsPath()
	if p == "" {
		return nil
	}
	if s.lastPrefsErr != nil {
		err := s.lastPrefsErr
		s.lastPrefsErr = nil
		return err
	}
	base := s.lastPrefsBase
	s.lastPrefsBase = nil
	_, _, err := jsonstore.UpdateMap(p, jsonstore.DefaultLockTimeout, func(disk map[string]string) (bool, error) {
		changed := false
		if base != nil {
			for k := range base {
				if _, stillPresent := prefs[k]; !stillPresent {
					if _, onDisk := disk[k]; onDisk {
						delete(disk, k)
						changed = true
					}
				}
			}
			for k, v := range prefs {
				if prev, existed := base[k]; !existed || prev != v {
					if cur, ok := disk[k]; !ok || cur != v {
						disk[k] = v
						changed = true
					}
				}
			}
			return changed, nil
		}
		for k, v := range prefs {
			if cur, ok := disk[k]; !ok || cur != v {
				disk[k] = v
				changed = true
			}
		}
		return changed, nil
	})
	return err
}

func (s *Store) updatePrefsLocked(mutate func(prefs map[string]string) (bool, error)) error {
	p := s.prefsPath()
	if p == "" {
		return nil
	}
	s.lastPrefsBase = nil
	s.lastPrefsErr = nil
	_, _, err := jsonstore.UpdateMap(p, jsonstore.DefaultLockTimeout, mutate)
	return err
}

func (s *Store) readSecretKeysLocked() map[string]bool {
	p := s.secretKeysPath()
	if p == "" {
		s.lastSecretKeysBase = nil
		s.lastSecretKeysErr = nil
		return map[string]bool{}
	}
	keys, err := jsonstore.ReadStringSet(p)
	if err != nil {
		s.lastSecretKeysBase = nil
		s.lastSecretKeysErr = err
		return map[string]bool{}
	}
	s.lastSecretKeysErr = nil
	s.lastSecretKeysBase = cloneBoolMap(keys)
	return keys
}

func (s *Store) writeSecretKeysLocked(keys map[string]bool) error {
	p := s.secretKeysPath()
	if p == "" {
		return nil
	}
	if s.lastSecretKeysErr != nil {
		err := s.lastSecretKeysErr
		s.lastSecretKeysErr = nil
		return err
	}
	base := s.lastSecretKeysBase
	s.lastSecretKeysBase = nil
	_, err := jsonstore.UpdateStringSet(p, jsonstore.DefaultLockTimeout, func(disk map[string]bool) (bool, error) {
		changed := false
		if base != nil {
			for k := range base {
				if !keys[k] {
					if disk[k] {
						delete(disk, k)
						changed = true
					}
				}
			}
			for k, ok := range keys {
				if ok && strings.TrimSpace(k) != "" && !base[k] {
					if !disk[k] {
						disk[k] = true
						changed = true
					}
				}
			}
			return changed, nil
		}
		for k, ok := range keys {
			if ok && strings.TrimSpace(k) != "" && !disk[k] {
				disk[k] = true
				changed = true
			}
		}
		return changed, nil
	})
	return err
}

func (s *Store) updateSecretKeysLocked(mutate func(keys map[string]bool) (bool, error)) error {
	p := s.secretKeysPath()
	if p == "" {
		return nil
	}
	s.lastSecretKeysBase = nil
	s.lastSecretKeysErr = nil
	_, err := jsonstore.UpdateStringSet(p, jsonstore.DefaultLockTimeout, mutate)
	return err
}

func cloneStringMap(src map[string]string) map[string]string {
	cp := make(map[string]string, len(src))
	for k, v := range src {
		cp[k] = v
	}
	return cp
}

func cloneBoolMap(src map[string]bool) map[string]bool {
	cp := make(map[string]bool, len(src))
	for k, v := range src {
		if v {
			cp[k] = true
		}
	}
	return cp
}

// ProviderSnapshot summarizes one built-in cloud provider's live settings.
type ProviderSnapshot struct {
	Enabled bool
	HasKey  bool
}

// LoadProviderSnapshots returns live enabled/hasKey status for all built-in providers.
func (s *Store) LoadProviderSnapshots() map[string]ProviderSnapshot {
	out := make(map[string]ProviderSnapshot, len(builtInProviders))
	if s == nil {
		for _, p := range builtInProviders {
			out[p.ID] = ProviderSnapshot{Enabled: p.DefaultEnabled}
		}
		return out
	}
	s.mu.Lock()
	prefs := s.readPrefsLocked()
	s.mu.Unlock()

	rhSite := NormalizeRunningHubSite(prefs[RunningHubSitePrefKey])
	for _, p := range builtInProviders {
		enabled := p.DefaultEnabled
		if raw, ok := prefs["provider_enabled_"+p.ID]; ok {
			enabled = raw == "true"
		}
		keyID := p.ID
		if p.ID == RunningHubProviderID {
			keyID = RunningHubKeyProviderID(rhSite)
		}
		hasKey := s.GetAPIKey(keyID) != ""
		out[p.ID] = ProviderSnapshot{
			Enabled: enabled,
			HasKey:  hasKey,
		}
	}
	return out
}

// GetRunningHubSite returns the persisted RunningHub site ("cn" or "intl", default "cn").
func (s *Store) GetRunningHubSite() string {
	if s == nil {
		return RunningHubSiteCN
	}
	s.mu.Lock()
	prefs := s.readPrefsLocked()
	s.mu.Unlock()
	return NormalizeRunningHubSite(prefs[RunningHubSitePrefKey])
}

// SetRunningHubSite updates runninghub_site in companion prefs.json without touching other keys.
func (s *Store) SetRunningHubSite(site string) error {
	if s == nil {
		return nil
	}
	val := NormalizeRunningHubSite(site)
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updatePrefsLocked(func(prefs map[string]string) (bool, error) {
		if cur, ok := prefs[RunningHubSitePrefKey]; ok && cur == val {
			return false, nil
		}
		prefs[RunningHubSitePrefKey] = val
		return true, nil
	})
}

// GetRunningHubAPIKey returns the stored API key for the given RunningHub site ("cn" or "intl").
func (s *Store) GetRunningHubAPIKey(site string) string {
	return s.GetAPIKey(RunningHubKeyProviderID(site))
}

// SaveRunningHubAPIKey stores or clears the API key for the given RunningHub site ("cn" or "intl").
func (s *Store) SaveRunningHubAPIKey(site, key string) error {
	return s.SaveAPIKey(RunningHubKeyProviderID(site), key)
}

// IsProviderEnabled reports whether a built-in cloud provider is currently enabled.
func (s *Store) IsProviderEnabled(providerID string) bool {
	pid := strings.ToLower(strings.TrimSpace(providerID))
	spec, ok := FindCloudProvider(pid)
	if !ok {
		return false
	}
	if s == nil {
		return spec.DefaultEnabled
	}
	s.mu.Lock()
	prefs := s.readPrefsLocked()
	s.mu.Unlock()
	if raw, exists := prefs["provider_enabled_"+pid]; exists {
		return raw == "true"
	}
	return spec.DefaultEnabled
}

// SetProviderEnabled updates provider_enabled_<id> in companion prefs.json.
func (s *Store) SetProviderEnabled(providerID string, enabled bool) error {
	pid := strings.ToLower(strings.TrimSpace(providerID))
	if _, ok := FindCloudProvider(pid); !ok || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	val := "false"
	if enabled {
		val = "true"
	}
	key := "provider_enabled_" + pid
	return s.updatePrefsLocked(func(prefs map[string]string) (bool, error) {
		if cur, ok := prefs[key]; ok && cur == val {
			return false, nil
		}
		prefs[key] = val
		return true, nil
	})
}

// GetAPIKey returns the unified provider API key from OS credential storage,
// falling back to legacy llm_api_key_<id> identically to src/infrastructure/storage/index.ts.
func (s *Store) GetAPIKey(providerID string) string {
	pid := strings.ToLower(strings.TrimSpace(providerID))
	if pid == "" || s == nil || s.secrets == nil {
		return ""
	}
	if raw, err := s.secrets.Get("api_key_" + pid); err == nil {
		if trimmed := strings.TrimSpace(string(raw)); trimmed != "" {
			return trimmed
		}
	}
	if raw, err := s.secrets.Get("llm_api_key_" + pid); err == nil {
		if trimmed := strings.TrimSpace(string(raw)); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// SaveAPIKey writes or deletes api_key_<id> in OS credential storage and synchronizes secret-keys.json.
func (s *Store) SaveAPIKey(providerID, key string) error {
	pid := strings.ToLower(strings.TrimSpace(providerID))
	if pid == "" || s == nil || s.secrets == nil {
		return nil
	}
	trimmed := strings.TrimSpace(key)
	mainKey := "api_key_" + pid
	legacyKey := "llm_api_key_" + pid

	s.mu.Lock()
	defer s.mu.Unlock()

	if trimmed != "" {
		if err := s.secrets.Set(mainKey, []byte(trimmed)); err != nil {
			return err
		}
	} else {
		_ = s.secrets.Delete(mainKey)
	}
	// Clear any legacy duplicate LLM key just like saveUnifiedProviderApiKey.
	_ = s.secrets.Delete(legacyKey)

	err := s.updateSecretKeysLocked(func(keys map[string]bool) (bool, error) {
		changed := false
		if trimmed != "" {
			if !keys[mainKey] {
				keys[mainKey] = true
				changed = true
			}
		} else if keys[mainKey] {
			delete(keys, mainKey)
			changed = true
		}
		if keys[legacyKey] {
			delete(keys, legacyKey)
			changed = true
		}
		return changed, nil
	})
	if err != nil {
		return err
	}
	return s.bumpSecretRevsLocked(mainKey, legacyKey)
}

func parseHiddenImageModelsFromPrefs(prefs map[string]string) map[string]bool {
	out := map[string]bool{}
	raw, exists := prefs["hidden_models"]
	if !exists || prefs["hidden_models_preset_version"] != HiddenModelsPresetVersion {
		if !exists {
			for _, id := range DefaultHiddenImageModelIDs() {
				out[id] = true
			}
			return out
		}
	}
	var ids []string
	if err := json.Unmarshal([]byte(raw), &ids); err != nil {
		for _, id := range DefaultHiddenImageModelIDs() {
			out[id] = true
		}
		return out
	}
	for _, id := range ids {
		if strings.TrimSpace(id) != "" {
			out[id] = true
		}
	}
	return out
}

// HiddenImageModels returns the set of currently hidden image model IDs.
func (s *Store) HiddenImageModels() map[string]bool {
	if s == nil {
		return parseHiddenImageModelsFromPrefs(map[string]string{})
	}
	s.mu.Lock()
	prefs := s.readPrefsLocked()
	s.mu.Unlock()
	return parseHiddenImageModelsFromPrefs(prefs)
}

// SetImageModelEnabled toggles visibility of one image model in hidden_models.
func (s *Store) SetImageModelEnabled(modelID string, enabled bool) error {
	id := strings.TrimSpace(modelID)
	if id == "" || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updatePrefsLocked(func(prefs map[string]string) (bool, error) {
		hidden := parseHiddenImageModelsFromPrefs(prefs)
		if enabled {
			delete(hidden, id)
		} else {
			hidden[id] = true
		}
		return applyHiddenImageModelsToPrefs(prefs, hidden)
	})
}

// ExtensionModelVisibilityTarget describes one extension model for atomic visibility updates.
type ExtensionModelVisibilityTarget struct {
	FullID        string
	DefaultHidden bool
}

// IsExtensionModelHidden reports whether an extension model is hidden according to
// the shared rule: hidden_models contains it, OR (defaultHidden && not in shown_extension_models).
func IsExtensionModelHidden(fullID string, defaultHidden bool, hidden, shown map[string]bool) bool {
	if hidden[fullID] {
		return true
	}
	return defaultHidden && !shown[fullID]
}

// ApplyExtensionModelsVisibility mutates hidden and shown sets in-place using the shared
// extension model visibility rule (used by single, all-on, and all-off operations).
func ApplyExtensionModelsVisibility(
	hidden map[string]bool,
	shown map[string]bool,
	targets []ExtensionModelVisibilityTarget,
	enabled bool,
) bool {
	touched := false
	for _, target := range targets {
		id := strings.TrimSpace(target.FullID)
		if id == "" {
			continue
		}
		touched = true
		if enabled {
			delete(hidden, id)
			if target.DefaultHidden {
				shown[id] = true
			}
		} else {
			delete(shown, id)
			if !target.DefaultHidden {
				hidden[id] = true
			}
		}
	}
	return touched
}

func parseShownExtensionModelsFromPrefs(prefs map[string]string) map[string]bool {
	out := map[string]bool{}
	raw, exists := prefs["shown_extension_models"]
	if !exists {
		return out
	}
	var ids []string
	if err := json.Unmarshal([]byte(raw), &ids); err != nil {
		return out
	}
	for _, id := range ids {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			out[trimmed] = true
		}
	}
	return out
}

func applyShownExtensionModelsToPrefs(prefs map[string]string, shown map[string]bool) (bool, error) {
	ids := make([]string, 0, len(shown))
	for id, isShown := range shown {
		if isShown && strings.TrimSpace(id) != "" {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	if len(ids) == 0 {
		if cur, exists := prefs["shown_extension_models"]; !exists || cur == "[]" {
			return false, nil
		}
		prefs["shown_extension_models"] = "[]"
		return true, nil
	}
	raw, err := json.Marshal(ids)
	if err != nil {
		return false, err
	}
	nextVal := string(raw)
	if prefs["shown_extension_models"] == nextVal {
		return false, nil
	}
	prefs["shown_extension_models"] = nextVal
	return true, nil
}

// ShownExtensionModels returns the set of defaultHidden extension model IDs explicitly enabled by the user.
func (s *Store) ShownExtensionModels() map[string]bool {
	if s == nil {
		return map[string]bool{}
	}
	s.mu.Lock()
	prefs := s.readPrefsLocked()
	s.mu.Unlock()
	return parseShownExtensionModelsFromPrefs(prefs)
}

// SetExtensionModelsEnabled atomically enables or disables one or more extension models
// across hidden_models and shown_extension_models in a single prefs.json write.
func (s *Store) SetExtensionModelsEnabled(targets []ExtensionModelVisibilityTarget, enabled bool) error {
	if len(targets) == 0 || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updatePrefsLocked(func(prefs map[string]string) (bool, error) {
		hidden := parseHiddenImageModelsFromPrefs(prefs)
		shown := parseShownExtensionModelsFromPrefs(prefs)
		if !ApplyExtensionModelsVisibility(hidden, shown, targets, enabled) {
			return false, nil
		}
		hiddenChanged, err := applyHiddenImageModelsToPrefs(prefs, hidden)
		if err != nil {
			return false, err
		}
		shownChanged, err := applyShownExtensionModelsToPrefs(prefs, shown)
		if err != nil {
			return false, err
		}
		return hiddenChanged || shownChanged, nil
	})
}

// SetExtensionModelEnabled enables or disables one extension model using the shared visibility rule.
func (s *Store) SetExtensionModelEnabled(fullID string, defaultHidden bool, enabled bool) error {
	id := strings.TrimSpace(fullID)
	if id == "" || s == nil {
		return nil
	}
	return s.SetExtensionModelsEnabled([]ExtensionModelVisibilityTarget{{
		FullID:        id,
		DefaultHidden: defaultHidden,
	}}, enabled)
}

// SetImageModelsEnabled enables or disables a batch of model IDs in hidden_models atomically.
func (s *Store) SetImageModelsEnabled(modelIDs []string, enabled bool) error {
	if len(modelIDs) == 0 || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updatePrefsLocked(func(prefs map[string]string) (bool, error) {
		hidden := parseHiddenImageModelsFromPrefs(prefs)
		touched := false
		for _, rawID := range modelIDs {
			id := strings.TrimSpace(rawID)
			if id == "" {
				continue
			}
			touched = true
			if enabled {
				delete(hidden, id)
			} else {
				hidden[id] = true
			}
		}
		if !touched {
			return false, nil
		}
		return applyHiddenImageModelsToPrefs(prefs, hidden)
	})
}

// SetAllProviderImageModelsEnabled enables or disables all image models (optionally only primary/non-defaultHidden) for a provider.
func (s *Store) SetAllProviderImageModelsEnabled(providerID string, enabled bool, includeLegacy bool) error {
	spec, ok := FindCloudProvider(strings.ToLower(strings.TrimSpace(providerID)))
	if !ok || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updatePrefsLocked(func(prefs map[string]string) (bool, error) {
		hidden := parseHiddenImageModelsFromPrefs(prefs)
		for _, m := range spec.ImageModels {
			if !includeLegacy && m.DefaultHidden {
				continue
			}
			if enabled {
				delete(hidden, m.ID)
			} else {
				hidden[m.ID] = true
			}
		}
		return applyHiddenImageModelsToPrefs(prefs, hidden)
	})
}

func applyHiddenImageModelsToPrefs(prefs map[string]string, hidden map[string]bool) (bool, error) {
	ids := make([]string, 0, len(hidden))
	for id, isHidden := range hidden {
		if isHidden && strings.TrimSpace(id) != "" {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	raw, err := json.Marshal(ids)
	if err != nil {
		return false, err
	}
	nextVal := string(raw)
	if prefs["hidden_models"] == nextVal && prefs["hidden_models_preset_version"] == HiddenModelsPresetVersion {
		return false, nil
	}
	prefs["hidden_models"] = nextVal
	prefs["hidden_models_preset_version"] = HiddenModelsPresetVersion
	return true, nil
}

// LLMModelStorageKey matches llmModelStorageKey in src/infrastructure/storage/index.ts.
func LLMModelStorageKey(providerID, modelID string) string {
	return strings.ToLower(strings.TrimSpace(providerID)) + "::" + strings.TrimSpace(modelID)
}

func parseDisabledLLMModelsFromPrefs(prefs map[string]string) map[string]bool {
	out := map[string]bool{}
	raw, exists := prefs["llm_disabled_models"]
	if !exists {
		return out
	}
	var ids []string
	if err := json.Unmarshal([]byte(raw), &ids); err != nil {
		return out
	}
	for _, id := range ids {
		if strings.TrimSpace(id) != "" {
			out[id] = true
		}
	}
	return out
}

// DisabledLLMModels returns the set of disabled LLM model storage keys ("<provider>::<modelId>").
func (s *Store) DisabledLLMModels() map[string]bool {
	if s == nil {
		return map[string]bool{}
	}
	s.mu.Lock()
	prefs := s.readPrefsLocked()
	s.mu.Unlock()
	return parseDisabledLLMModelsFromPrefs(prefs)
}

// SetLLMModelEnabled toggles one prompt-optimization LLM model in llm_disabled_models.
func (s *Store) SetLLMModelEnabled(providerID, modelID string, enabled bool) error {
	key := LLMModelStorageKey(providerID, modelID)
	if strings.HasSuffix(key, "::") || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updatePrefsLocked(func(prefs map[string]string) (bool, error) {
		disabled := parseDisabledLLMModelsFromPrefs(prefs)
		if enabled {
			delete(disabled, key)
		} else {
			disabled[key] = true
		}
		return applyDisabledLLMModelsToPrefs(prefs, disabled)
	})
}

// SetAllProviderLLMModelsEnabled enables or disables all built-in LLM polish models for one provider.
func (s *Store) SetAllProviderLLMModelsEnabled(providerID string, enabled bool) error {
	spec, ok := FindCloudProvider(strings.ToLower(strings.TrimSpace(providerID)))
	if !ok || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.updatePrefsLocked(func(prefs map[string]string) (bool, error) {
		disabled := parseDisabledLLMModelsFromPrefs(prefs)
		for _, m := range spec.LLMModels {
			key := LLMModelStorageKey(spec.ID, m.ID)
			if enabled {
				delete(disabled, key)
			} else {
				disabled[key] = true
			}
		}
		return applyDisabledLLMModelsToPrefs(prefs, disabled)
	})
}

func applyDisabledLLMModelsToPrefs(prefs map[string]string, disabled map[string]bool) (bool, error) {
	ids := make([]string, 0, len(disabled))
	for id, off := range disabled {
		if off && strings.TrimSpace(id) != "" {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	raw, err := json.Marshal(ids)
	if err != nil {
		return false, err
	}
	nextVal := string(raw)
	if prefs["llm_disabled_models"] == nextVal {
		return false, nil
	}
	prefs["llm_disabled_models"] = nextVal
	return true, nil
}

func writeJSONAtomic(path string, v any) error {
	return jsonstore.WriteJSONAtomic(path, v)
}
