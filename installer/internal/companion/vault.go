package companion

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/egoist/mygo"
)

const (
	localVaultSchemaVersion   = 1
	localVaultFileName        = "secrets.v1.json"
	uxpMacCredentialFileName  = "credentials.v1.json"
	localVaultObfuscationPref = "v1:"
	localVaultObfuscationKey  = "henji-ai-ps::uxp-local-credential-vault::v1"
)

type storedVaultEnvelope struct {
	Version int               `json:"version"`
	Entries map[string]string `json:"entries"`
}

// localCredentialVault persists companion secrets in a 0600 per-user file inside configDir.
// Used on macOS so ad-hoc signed builds and OTA updates never trigger repeated legacy
// Login Keychain CDHash ACL password prompts across 15+ provider keys on startup.
type localCredentialVault struct {
	path string
	mu   sync.Mutex
}

func newLocalCredentialVault(path string) *localCredentialVault {
	return &localCredentialVault{path: path}
}

func (v *localCredentialVault) Get(key string) ([]byte, error) {
	k := strings.TrimSpace(key)
	if k == "" {
		return nil, mygo.ErrSecretNotFound
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	entries, err := readVaultEntries(v.path)
	if err != nil {
		return nil, err
	}
	val, ok := entries[k]
	if !ok || len(val) == 0 {
		return nil, mygo.ErrSecretNotFound
	}
	cp := make([]byte, len(val))
	copy(cp, val)
	return cp, nil
}

func (v *localCredentialVault) Set(key string, value []byte) error {
	k := strings.TrimSpace(key)
	if k == "" {
		return errors.New("empty secret key")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	entries, err := readVaultEntries(v.path)
	if err != nil {
		return err
	}
	if len(value) == 0 {
		delete(entries, k)
	} else {
		cp := make([]byte, len(value))
		copy(cp, value)
		entries[k] = cp
	}
	return writeVaultEntriesAtomic(v.path, entries)
}

func (v *localCredentialVault) Delete(key string) error {
	k := strings.TrimSpace(key)
	if k == "" {
		return nil
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	entries, err := readVaultEntries(v.path)
	if err != nil {
		return err
	}
	if _, exists := entries[k]; !exists {
		return nil
	}
	delete(entries, k)
	return writeVaultEntriesAtomic(v.path, entries)
}

func obfuscateVaultBytes(plain []byte) string {
	key := localVaultObfuscationKey
	masked := make([]byte, len(plain))
	for i, b := range plain {
		masked[i] = b ^ key[i%len(key)]
	}
	return localVaultObfuscationPref + base64.StdEncoding.EncodeToString(masked)
}

func deobfuscateVaultValue(stored string) ([]byte, bool) {
	if !strings.HasPrefix(stored, localVaultObfuscationPref) {
		return []byte(stored), len(stored) > 0
	}
	cleaned := strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\t', '\r', '\n':
			return -1
		default:
			return r
		}
	}, stored[len(localVaultObfuscationPref):])
	if cleaned == "" {
		return nil, false
	}
	masked, err := base64.StdEncoding.DecodeString(cleaned)
	if err != nil || len(masked) == 0 {
		return nil, false
	}
	key := localVaultObfuscationKey
	plain := make([]byte, len(masked))
	for i, b := range masked {
		plain[i] = b ^ key[i%len(key)]
	}
	return plain, true
}

func readVaultEntries(path string) (map[string][]byte, error) {
	out := map[string][]byte{}
	if strings.TrimSpace(path) == "" {
		return out, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return out, nil
		}
		return nil, err
	}
	trimmed := strings.TrimSpace(strings.TrimPrefix(string(raw), "\uFEFF"))
	if trimmed == "" {
		return out, nil
	}
	var env storedVaultEnvelope
	if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
		// Corrupted file should not brick startup; treat as empty so fresh writes recover cleanly.
		return out, nil
	}
	for k, v := range env.Entries {
		if strings.TrimSpace(k) == "" || v == "" {
			continue
		}
		if decoded, ok := deobfuscateVaultValue(v); ok && len(decoded) > 0 {
			out[k] = decoded
		}
	}
	return out, nil
}

func writeVaultEntriesAtomic(path string, entries map[string][]byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	encoded := make(map[string]string, len(entries))
	for k, v := range entries {
		if len(v) > 0 {
			encoded[k] = obfuscateVaultBytes(v)
		}
	}
	env := storedVaultEnvelope{
		Version: localVaultSchemaVersion,
		Entries: encoded,
	}
	raw, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".secrets-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// migrateMacUXPCredentials merges non-empty keys from a macOS UXP `PluginData/credentials.v1.json`
// file into `<companionConfigDir>/secrets.v1.json` (and `secret-keys.json`) without overwriting
// keys already configured in the companion. Returns (foundEntryCount, newlyCopiedCount).
func migrateMacUXPCredentials(srcCredPath, companionConfigDir string) (found int, copied int, err error) {
	srcEntries, err := readVaultEntries(srcCredPath)
	if err != nil || len(srcEntries) == 0 {
		return 0, 0, err
	}
	found = len(srcEntries)
	if strings.TrimSpace(companionConfigDir) == "" {
		return found, 0, nil
	}

	dstVaultPath := filepath.Join(companionConfigDir, localVaultFileName)
	dstEntries, err := readVaultEntries(dstVaultPath)
	if err != nil {
		return found, 0, err
	}

	for k, v := range srcEntries {
		if existing, exists := dstEntries[k]; exists && len(existing) > 0 {
			continue
		}
		cp := make([]byte, len(v))
		copy(cp, v)
		dstEntries[k] = cp
		copied++
	}
	if copied > 0 {
		if err := writeVaultEntriesAtomic(dstVaultPath, dstEntries); err != nil {
			return found, 0, err
		}
	}

	// Keep secret-keys.json synchronized so SecretClear() can wipe migrated keys cleanly.
	keyIndexPath := filepath.Join(companionConfigDir, "secret-keys.json")
	keySet := make(map[string]bool, len(dstEntries))
	if rawKeys, rerr := os.ReadFile(keyIndexPath); rerr == nil {
		var existingKeys []string
		if json.Unmarshal(rawKeys, &existingKeys) == nil {
			for _, k := range existingKeys {
				if strings.TrimSpace(k) != "" {
					keySet[k] = true
				}
			}
		}
	}
	addedIndex := false
	for k := range dstEntries {
		if !keySet[k] {
			keySet[k] = true
			addedIndex = true
		}
	}
	if addedIndex {
		keys := make([]string, 0, len(keySet))
		for k := range keySet {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		_ = writeJSONAtomic(keyIndexPath, keys)
	}
	return found, copied, nil
}
