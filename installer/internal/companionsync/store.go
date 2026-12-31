package companionsync

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
)

// Store reads and writes the exact same prefs.json and OS credential store used by
// the Photoshop companion runtime, plus the local .hjps extensions registry.
type Store struct {
	configDir     string
	extensionsDir string
	secrets       companion.SecretBackend
	mu            sync.Mutex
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

func (s *Store) readPrefsLocked() map[string]string {
	out := map[string]string{}
	p := s.prefsPath()
	if p == "" {
		return out
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = map[string]string{}
	}
	return out
}

func (s *Store) writePrefsLocked(prefs map[string]string) error {
	p := s.prefsPath()
	if p == "" {
		return nil
	}
	return writeJSONAtomic(p, prefs)
}

func (s *Store) readSecretKeysLocked() map[string]bool {
	out := map[string]bool{}
	p := s.secretKeysPath()
	if p == "" {
		return out
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return out
	}
	var keys []string
	if json.Unmarshal(raw, &keys) == nil {
		for _, k := range keys {
			if strings.TrimSpace(k) != "" {
				out[k] = true
			}
		}
	}
	return out
}

func (s *Store) writeSecretKeysLocked(keys map[string]bool) error {
	p := s.secretKeysPath()
	if p == "" {
		return nil
	}
	list := make([]string, 0, len(keys))
	for k, ok := range keys {
		if ok && strings.TrimSpace(k) != "" {
			list = append(list, k)
		}
	}
	sort.Strings(list)
	return writeJSONAtomic(p, list)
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

	for _, p := range builtInProviders {
		enabled := p.DefaultEnabled
		if raw, ok := prefs["provider_enabled_"+p.ID]; ok {
			enabled = raw == "true"
		}
		hasKey := s.GetAPIKey(p.ID) != ""
		out[p.ID] = ProviderSnapshot{
			Enabled: enabled,
			HasKey:  hasKey,
		}
	}
	return out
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
	prefs := s.readPrefsLocked()
	if enabled {
		prefs["provider_enabled_"+pid] = "true"
	} else {
		prefs["provider_enabled_"+pid] = "false"
	}
	return s.writePrefsLocked(prefs)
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

	keys := s.readSecretKeysLocked()
	if trimmed != "" {
		keys[mainKey] = true
	} else {
		delete(keys, mainKey)
	}
	delete(keys, legacyKey)
	return s.writeSecretKeysLocked(keys)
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
	prefs := s.readPrefsLocked()
	hidden := parseHiddenImageModelsFromPrefs(prefs)
	if enabled {
		delete(hidden, id)
	} else {
		hidden[id] = true
	}
	return s.saveHiddenImageModelsLocked(prefs, hidden)
}

// SetImageModelsEnabled enables or disables a batch of model IDs in hidden_models atomically.
func (s *Store) SetImageModelsEnabled(modelIDs []string, enabled bool) error {
	if len(modelIDs) == 0 || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prefs := s.readPrefsLocked()
	hidden := parseHiddenImageModelsFromPrefs(prefs)
	changed := false
	for _, rawID := range modelIDs {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		changed = true
		if enabled {
			delete(hidden, id)
		} else {
			hidden[id] = true
		}
	}
	if !changed {
		return nil
	}
	return s.saveHiddenImageModelsLocked(prefs, hidden)
}

// SetAllProviderImageModelsEnabled enables or disables all image models (optionally only primary/non-defaultHidden) for a provider.
func (s *Store) SetAllProviderImageModelsEnabled(providerID string, enabled bool, includeLegacy bool) error {
	spec, ok := FindCloudProvider(strings.ToLower(strings.TrimSpace(providerID)))
	if !ok || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prefs := s.readPrefsLocked()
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
	return s.saveHiddenImageModelsLocked(prefs, hidden)
}

func (s *Store) saveHiddenImageModelsLocked(prefs map[string]string, hidden map[string]bool) error {
	ids := make([]string, 0, len(hidden))
	for id, isHidden := range hidden {
		if isHidden && strings.TrimSpace(id) != "" {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	raw, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	prefs["hidden_models"] = string(raw)
	prefs["hidden_models_preset_version"] = HiddenModelsPresetVersion
	return s.writePrefsLocked(prefs)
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
	prefs := s.readPrefsLocked()
	disabled := parseDisabledLLMModelsFromPrefs(prefs)
	if enabled {
		delete(disabled, key)
	} else {
		disabled[key] = true
	}
	return s.saveDisabledLLMModelsLocked(prefs, disabled)
}

// SetAllProviderLLMModelsEnabled enables or disables all built-in LLM polish models for one provider.
func (s *Store) SetAllProviderLLMModelsEnabled(providerID string, enabled bool) error {
	spec, ok := FindCloudProvider(strings.ToLower(strings.TrimSpace(providerID)))
	if !ok || s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prefs := s.readPrefsLocked()
	disabled := parseDisabledLLMModelsFromPrefs(prefs)
	for _, m := range spec.LLMModels {
		key := LLMModelStorageKey(spec.ID, m.ID)
		if enabled {
			delete(disabled, key)
		} else {
			disabled[key] = true
		}
	}
	return s.saveDisabledLLMModelsLocked(prefs, disabled)
}

func (s *Store) saveDisabledLLMModelsLocked(prefs map[string]string, disabled map[string]bool) error {
	ids := make([]string, 0, len(disabled))
	for id, off := range disabled {
		if off && strings.TrimSpace(id) != "" {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	raw, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	prefs["llm_disabled_models"] = string(raw)
	return s.writePrefsLocked(prefs)
}

func writeJSONAtomic(path string, v any) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	_ = os.Chmod(tmpName, 0o600)
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}
