package companionsync

import (
	"archive/zip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
)

const (
	maxExtensionArchiveBytes   = 32 << 20 // 32 MB unpacked safety limit
	maxExtensionFiles          = 256
	extensionRegistryFileName  = "extensions.json"
	extensionManifestFileName  = "manifest.json"
	extensionDefaultEntryPoint = "connector.js"
)

var validExtensionIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{1,63}$`)

// ExtensionPermissions declares requested host capabilities for a .hjps extension.
type ExtensionPermissions struct {
	Network   []string `json:"network,omitempty"`
	Photoshop []string `json:"photoshop,omitempty"`
	WebLogin  bool     `json:"webLogin,omitempty"`
	MCP       bool     `json:"mcp,omitempty"`
	Storage   bool     `json:"storage,omitempty"`
	FS        string   `json:"fs,omitempty"`
}

// ExtensionSettingOption describes one choice for a "select" setting field.
// It unmarshals from either a plain string ("fast") or an object ({"value":"fast","label":"快速"}).
type ExtensionSettingOption struct {
	Value string `json:"value"`
	Label string `json:"label,omitempty"`
}

// UnmarshalJSON accepts either a JSON string or a {"value","label"} object.
func (o *ExtensionSettingOption) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		*o = ExtensionSettingOption{}
		return nil
	}
	var str string
	if err := json.Unmarshal(data, &str); err == nil {
		o.Value = str
		o.Label = str
		return nil
	}
	var raw struct {
		Value string `json:"value"`
		Label string `json:"label"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	o.Value = raw.Value
	if strings.TrimSpace(raw.Label) != "" {
		o.Label = raw.Label
	} else {
		o.Label = raw.Value
	}
	return nil
}

// DisplayLabel returns the human-readable option label, falling back to Value.
func (o ExtensionSettingOption) DisplayLabel() string {
	if strings.TrimSpace(o.Label) != "" {
		return o.Label
	}
	return o.Value
}

// ExtensionSettingField declares one user-configurable field rendered in the Manager's
// extension detail page (non-secret values go into prefs.json; secret values go into OS Credential Manager).
type ExtensionSettingField struct {
	ID          string                   `json:"id"`
	Label       string                   `json:"label"`
	Type        string                   `json:"type,omitempty"` // "text" | "password" | "url" | "select" | "boolean"
	Placeholder string                   `json:"placeholder,omitempty"`
	Default     string                   `json:"default,omitempty"`
	Options     []ExtensionSettingOption `json:"options,omitempty"`
	Secret      bool                     `json:"secret,omitempty"`
	Advanced    bool                     `json:"advanced,omitempty"`
}

// ExtensionAuth declares how the extension authenticates (apiKey / oauth / webLogin / mcp / none).
type ExtensionAuth struct {
	Type          string   `json:"type,omitempty"`
	LoginURL      string   `json:"loginUrl,omitempty"`
	KeyURL        string   `json:"keyUrl,omitempty"`
	Label         string   `json:"label,omitempty"`
	CookieDomains []string `json:"cookieDomains,omitempty"`
}

// ExtensionProviderContrib declares the AI service provider metadata contributed by an extension.
type ExtensionProviderContrib struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	DynamicModels bool   `json:"dynamicModels,omitempty"`
}

// ExtensionProviderAction declares one manager-only action button (e.g. balance/status check).
type ExtensionProviderAction struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ExtensionModelContrib describes one model exposed by a provider extension.
type ExtensionModelContrib struct {
	ID                string           `json:"id"`
	Name              string           `json:"name"`
	Kind              string           `json:"kind,omitempty"` // "image" | "upscale" | "outpaint" | "erase"
	DefaultHidden     bool             `json:"defaultHidden,omitempty"`
	Capabilities      any              `json:"capabilities,omitempty"` // []string or map[string]any
	SupportedRatios   []string         `json:"supportedRatios,omitempty"`
	ResolutionOptions []string         `json:"resolutionOptions,omitempty"`
	QualityOptions    []string         `json:"qualityOptions,omitempty"`
	DefaultParams     map[string]any   `json:"defaultParams,omitempty"`
	Controls          []map[string]any `json:"controls,omitempty"`
}

// UnmarshalJSON ignores non-boolean defaultHidden and malformed controls instead of failing manifest decoding.
func (m *ExtensionModelContrib) UnmarshalJSON(data []byte) error {
	type alias ExtensionModelContrib
	var aux struct {
		alias
		DefaultHidden json.RawMessage `json:"defaultHidden"`
		Controls      json.RawMessage `json:"controls"`
	}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	*m = ExtensionModelContrib(aux.alias)
	var b bool
	if err := json.Unmarshal(aux.DefaultHidden, &b); err == nil {
		m.DefaultHidden = b
	} else {
		m.DefaultHidden = false
	}
	m.Controls = companion.ParseModelControlsJSON(aux.Controls)
	return nil
}

// ExtensionToolContrib describes one tool or PS command contributed by an extension.
type ExtensionToolContrib struct {
	ID          string           `json:"id"`
	Name        string           `json:"name"`
	Category    string           `json:"category,omitempty"`
	Description string           `json:"description,omitempty"`
	Parameters  []map[string]any `json:"parameters,omitempty"`
}

// ExtensionContributes summarizes providers, models, providerActions, tools, and PS commands in a .hjps manifest.
type ExtensionContributes struct {
	Provider        *ExtensionProviderContrib `json:"provider,omitempty"`
	Models          []ExtensionModelContrib   `json:"models,omitempty"`
	ProviderActions []ExtensionProviderAction `json:"providerActions,omitempty"`
	Tools           []ExtensionToolContrib    `json:"tools,omitempty"`
	Commands        []ExtensionToolContrib    `json:"commands,omitempty"`
}

// ExtensionManifest is the parsed manifest.json inside a .hjps package.
type ExtensionManifest struct {
	SchemaVersion int                     `json:"schemaVersion,omitempty"`
	ID            string                  `json:"id"`
	Name          string                  `json:"name"`
	Version       string                  `json:"version"`
	Author        string                  `json:"author,omitempty"`
	Description   string                  `json:"description,omitempty"`
	Homepage      string                  `json:"homepage,omitempty"`
	Entry         string                  `json:"entry,omitempty"`
	Icon          string                  `json:"icon,omitempty"`
	Auth          ExtensionAuth           `json:"auth,omitempty"`
	Settings      []ExtensionSettingField `json:"settings,omitempty"`
	Permissions   ExtensionPermissions    `json:"permissions,omitempty"`
	Contributes   ExtensionContributes    `json:"contributes,omitempty"`
}

// KindSummary returns a concise Chinese category label for the extension.
func (m ExtensionManifest) KindSummary() string {
	hasProv := m.Contributes.Provider != nil || len(m.Contributes.Models) > 0
	hasTools := len(m.Contributes.Tools) > 0 || len(m.Contributes.Commands) > 0
	switch {
	case hasProv && hasTools:
		return "服务商与工具"
	case hasTools:
		return "PS 工具扩展"
	case hasProv:
		return "服务商扩展"
	default:
		return "扩展包"
	}
}

// PermissionBadges returns concise human-readable permission labels.
func (m ExtensionManifest) PermissionBadges() []string {
	var out []string
	if len(m.Permissions.Network) > 0 {
		out = append(out, fmt.Sprintf("网络访问 (%d 域名)", len(m.Permissions.Network)))
	}
	if m.Permissions.WebLogin || strings.EqualFold(m.Auth.Type, "webLogin") {
		out = append(out, "网页登录")
	}
	if m.Permissions.MCP || strings.EqualFold(m.Auth.Type, "mcp") {
		out = append(out, "MCP 服务")
	}
	if len(m.Permissions.Photoshop) > 0 {
		out = append(out, "Photoshop 操作")
	}
	if m.Permissions.Storage {
		out = append(out, "本地存储")
	}
	if strings.TrimSpace(m.Permissions.FS) != "" && m.Permissions.FS != "none" {
		out = append(out, "文件读写")
	}
	return out
}

// HumanPermissionLines returns plain-language permission explanations meaningful to end users
// when deciding whether to install an extension.
func (m ExtensionManifest) HumanPermissionLines() []string {
	var out []string

	if len(m.Permissions.Network) > 0 {
		anySite := false
		seen := make(map[string]bool, len(m.Permissions.Network))
		var hosts []string
		for _, raw := range m.Permissions.Network {
			h := normalizePermissionHost(raw)
			if h == "" {
				continue
			}
			if h == "*" {
				anySite = true
				break
			}
			if !seen[h] {
				seen[h] = true
				hosts = append(hosts, h)
			}
		}
		if anySite {
			out = append(out, "可以访问任意网站")
		} else if len(hosts) > 0 {
			hosts = compactPermissionHosts(hosts)
			if len(hosts) <= 3 {
				out = append(out, "会连接 "+strings.Join(hosts, "、"))
			} else {
				out = append(out, fmt.Sprintf("会连接 %s 等 %d 个网站", strings.Join(hosts[:2], "、"), len(hosts)))
			}
		}
	}

	if len(m.Permissions.Photoshop) > 0 {
		canModify := false
		for _, p := range m.Permissions.Photoshop {
			norm := strings.ToLower(strings.TrimSpace(p))
			if norm != "" && norm != "read" {
				canModify = true
				break
			}
		}
		if canModify {
			out = append(out, "可以修改 Photoshop 文档")
		} else {
			out = append(out, "可以读取 Photoshop 文档")
		}
	}

	if fsPerm := strings.ToLower(strings.TrimSpace(m.Permissions.FS)); fsPerm != "" && fsPerm != "none" {
		if fsPerm == "read" || fsPerm == "readonly" {
			out = append(out, "可以读取本地文件")
		} else {
			out = append(out, "可以读写本地文件")
		}
	}

	return out
}

func normalizePermissionHost(raw string) string {
	h := strings.ToLower(strings.TrimSpace(raw))
	if h == "" {
		return ""
	}
	if h == "*" || h == "*://*" || h == "http://*" || h == "https://*" || h == "http://*/*" || h == "https://*/*" {
		return "*"
	}
	if strings.Contains(h, "://") {
		if u, err := url.Parse(h); err == nil && u.Hostname() != "" {
			h = strings.ToLower(u.Hostname())
		}
	}
	if idx := strings.IndexByte(h, '/'); idx >= 0 {
		h = h[:idx]
	}
	if idx := strings.IndexByte(h, ':'); idx >= 0 {
		h = h[:idx]
	}
	h = strings.TrimPrefix(h, "*.")
	h = strings.Trim(h, ".")
	if h == "*" {
		return "*"
	}
	return h
}

func compactPermissionHosts(hosts []string) []string {
	if len(hosts) <= 1 {
		return hosts
	}
	set := make(map[string]bool, len(hosts))
	for _, h := range hosts {
		set[h] = true
	}
	out := make([]string, 0, len(hosts))
	for _, h := range hosts {
		covered := false
		for root := range set {
			if root != h && strings.HasSuffix(h, "."+root) {
				covered = true
				break
			}
		}
		if !covered {
			out = append(out, h)
		}
	}
	return out
}

// InstalledExtension represents one installed .hjps extension in the local registry.
type InstalledExtension struct {
	Manifest    ExtensionManifest `json:"manifest"`
	Enabled     bool              `json:"enabled"`
	InstallDir  string            `json:"installDir"`
	InstalledAt string            `json:"installedAt"`
	SourceFile  string            `json:"sourceFile,omitempty"`
}

// ExtensionArchivePreview holds metadata extracted from a .hjps file before confirmation.
type ExtensionArchivePreview struct {
	ArchivePath     string
	Manifest        ExtensionManifest
	ExistingVersion string
	IsUpgrade       bool
}

type extensionRegistryFile struct {
	Extensions []InstalledExtension `json:"extensions"`
}

func (s *Store) registryPath() string {
	if s == nil || s.extensionsDir == "" {
		return ""
	}
	return filepath.Join(s.extensionsDir, extensionRegistryFileName)
}

func (s *Store) readRegistryLocked() []InstalledExtension {
	p := s.registryPath()
	if p == "" {
		return nil
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var reg extensionRegistryFile
	if err := json.Unmarshal(raw, &reg); err != nil {
		return nil
	}
	sort.SliceStable(reg.Extensions, func(i, j int) bool {
		return strings.ToLower(reg.Extensions[i].Manifest.Name) < strings.ToLower(reg.Extensions[j].Manifest.Name)
	})
	return reg.Extensions
}

func (s *Store) writeRegistryLocked(list []InstalledExtension) error {
	p := s.registryPath()
	if p == "" {
		return nil
	}
	sort.SliceStable(list, func(i, j int) bool {
		return strings.ToLower(list[i].Manifest.Name) < strings.ToLower(list[j].Manifest.Name)
	})
	return writeJSONAtomic(p, extensionRegistryFile{Extensions: list})
}

// ListExtensions returns all installed .hjps extensions.
func (s *Store) ListExtensions() []InstalledExtension {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.readRegistryLocked()
	out := make([]InstalledExtension, len(list))
	copy(out, list)
	return out
}

// SetExtensionEnabled enables or disables an installed extension.
func (s *Store) SetExtensionEnabled(id string, enabled bool) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.readRegistryLocked()
	found := false
	for i := range list {
		if list[i].Manifest.ID == id {
			list[i].Enabled = enabled
			found = true
			break
		}
	}
	if !found {
		return fmt.Errorf("未找到扩展：%s", id)
	}
	return s.writeRegistryLocked(list)
}

// UninstallExtension removes an installed extension's directory and registry entry.
func (s *Store) UninstallExtension(id string) error {
	if s == nil {
		return nil
	}
	if !validExtensionIDRe.MatchString(id) {
		return fmt.Errorf("无效的扩展标识：%q", id)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.readRegistryLocked()
	next := make([]InstalledExtension, 0, len(list))
	removed := false
	for _, ext := range list {
		if ext.Manifest.ID == id {
			removed = true
			continue
		}
		next = append(next, ext)
	}
	if !removed {
		return fmt.Errorf("未找到扩展：%s", id)
	}
	if err := s.writeRegistryLocked(next); err != nil {
		return err
	}
	if s.extensionsDir != "" {
		targetDir := filepath.Join(s.extensionsDir, id)
		_ = os.RemoveAll(targetDir)
	}
	// Clean up extension config in prefs.json and scoped secrets in OS credential store.
	prefs := s.readPrefsLocked()
	cfgKey := ExtensionConfigPrefKey(id)
	if _, exists := prefs[cfgKey]; exists {
		delete(prefs, cfgKey)
		_ = s.writePrefsLocked(prefs)
	}
	s.clearExtensionSecretsLocked(id)
	return nil
}

// ExtensionConfigPrefKey returns the prefs.json key holding a JSON object of non-secret settings for extID.
func ExtensionConfigPrefKey(extID string) string {
	return "ext_cfg_" + strings.ToLower(strings.TrimSpace(extID))
}

// ExtensionSecretKey returns the OS credential key for a scoped extension secret.
func ExtensionSecretKey(extID, fieldID string) string {
	return "ext_secret_" + strings.ToLower(strings.TrimSpace(extID)) + "_" + strings.ToLower(strings.TrimSpace(fieldID))
}

// ExtensionModelFullID returns the unified hidden_models ID for an extension model:
// "ext:<extId>:<modelId>" (modelId may contain "/" and ":").
func ExtensionModelFullID(extID, modelID string) string {
	return "ext:" + strings.ToLower(strings.TrimSpace(extID)) + ":" + strings.TrimSpace(modelID)
}

func validateExtensionSecretKey(extID, fieldID string) (string, string, error) {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	cleanField := strings.ToLower(strings.TrimSpace(fieldID))
	if !validExtensionIDRe.MatchString(cleanID) {
		return "", "", fmt.Errorf("无效的扩展标识：%q", extID)
	}
	if cleanField == "" || len(cleanField) > 64 || strings.ContainsAny(cleanField, "/\\ \t\r\n") {
		return "", "", fmt.Errorf("无效的扩展密钥标识：%s/%s", extID, fieldID)
	}
	return cleanID, cleanField, nil
}

// GetExtensionConfig reads non-secret key/value settings for extID from shared prefs.json.
func (s *Store) GetExtensionConfig(extID string) map[string]string {
	out := map[string]string{}
	if s == nil || !validExtensionIDRe.MatchString(strings.ToLower(strings.TrimSpace(extID))) {
		return out
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	raw := strings.TrimSpace(s.readPrefsLocked()[ExtensionConfigPrefKey(extID)])
	if raw == "" {
		return out
	}
	_ = json.Unmarshal([]byte(raw), &out)
	if out == nil {
		out = map[string]string{}
	}
	return out
}

// SaveExtensionConfig saves non-secret key/value settings for extID into shared prefs.json.
func (s *Store) SaveExtensionConfig(extID string, cfg map[string]string) error {
	cleanID := strings.ToLower(strings.TrimSpace(extID))
	if s == nil || !validExtensionIDRe.MatchString(cleanID) {
		return fmt.Errorf("无效的扩展标识：%q", extID)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prefs := s.readPrefsLocked()
	if len(cfg) == 0 {
		delete(prefs, ExtensionConfigPrefKey(cleanID))
	} else {
		raw, err := json.Marshal(cfg)
		if err != nil {
			return err
		}
		prefs[ExtensionConfigPrefKey(cleanID)] = string(raw)
	}
	return s.writePrefsLocked(prefs)
}

// GetExtensionSecretRaw reads a scoped raw secret for extID (including host-managed keys like
// oauth_token and web_cookies). Intended for trusted host layers such as exthost.Manager.
func (s *Store) GetExtensionSecretRaw(extID, fieldID string) (string, error) {
	cleanID, cleanField, err := validateExtensionSecretKey(extID, fieldID)
	if err != nil {
		return "", err
	}
	if s == nil || s.secrets == nil {
		return "", nil
	}
	raw, err := s.secrets.Get(ExtensionSecretKey(cleanID, cleanField))
	if err != nil {
		return "", nil
	}
	return string(raw), nil
}

// GetExtensionSecret retrieves a scoped secret (e.g. apiKey or web_cookies) for extID.
func (s *Store) GetExtensionSecret(extID, fieldID string) string {
	val, err := s.GetExtensionSecretRaw(extID, fieldID)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(val)
}

// SaveExtensionSecret stores or removes a scoped secret for extID in the OS credential store.
func (s *Store) SaveExtensionSecret(extID, fieldID, value string) error {
	cleanID, cleanField, err := validateExtensionSecretKey(extID, fieldID)
	if err != nil {
		return err
	}
	if s == nil || s.secrets == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	secKey := ExtensionSecretKey(cleanID, cleanField)
	trimmed := strings.TrimSpace(value)
	keys := s.readSecretKeysLocked()
	if trimmed == "" {
		_ = s.secrets.Delete(secKey)
		delete(keys, secKey)
		_ = s.writeSecretKeysLocked(keys)
		return nil
	}
	if err := s.secrets.Set(secKey, []byte(trimmed)); err != nil {
		return err
	}
	keys[secKey] = true
	_ = s.writeSecretKeysLocked(keys)
	return nil
}

// HasExtensionWebSession reports whether extID currently holds captured webLogin cookies.
func (s *Store) HasExtensionWebSession(extID string) bool {
	return s.GetExtensionSecret(extID, "web_cookies") != ""
}

// ClearExtensionWebSession clears stored webLogin cookies for extID.
func (s *Store) ClearExtensionWebSession(extID string) error {
	return s.SaveExtensionSecret(extID, "web_cookies", "")
}

func (s *Store) clearExtensionSecretsLocked(extID string) {
	if s == nil || s.secrets == nil {
		return
	}
	prefix := "ext_secret_" + strings.ToLower(strings.TrimSpace(extID)) + "_"
	keys := s.readSecretKeysLocked()
	changed := false
	for k := range keys {
		if strings.HasPrefix(k, prefix) {
			_ = s.secrets.Delete(k)
			delete(keys, k)
			changed = true
		}
	}
	if changed {
		_ = s.writeSecretKeysLocked(keys)
	}
}

// InspectArchive safely reads and validates a .hjps archive without extracting it.
func (s *Store) InspectArchive(archivePath string) (*ExtensionArchivePreview, error) {
	cleanPath := strings.TrimSpace(archivePath)
	if cleanPath == "" {
		return nil, errors.New("扩展包路径为空")
	}
	zr, err := zip.OpenReader(cleanPath)
	if err != nil {
		return nil, fmt.Errorf("无法读取 .hjps 扩展包：%w", err)
	}
	defer zr.Close()

	manifest, err := parseManifestFromZip(&zr.Reader)
	if err != nil {
		return nil, err
	}

	preview := &ExtensionArchivePreview{
		ArchivePath: cleanPath,
		Manifest:    manifest,
	}
	if s != nil {
		for _, ext := range s.ListExtensions() {
			if ext.Manifest.ID == manifest.ID {
				preview.ExistingVersion = ext.Manifest.Version
				preview.IsUpgrade = true
				break
			}
		}
	}
	return preview, nil
}

// InstallArchive validates and safely unpacks a .hjps archive into <extensionsDir>/<id>/.
func (s *Store) InstallArchive(archivePath string) (*InstalledExtension, error) {
	if s == nil || s.extensionsDir == "" {
		return nil, errors.New("扩展目录不可用")
	}
	cleanPath := strings.TrimSpace(archivePath)
	zr, err := zip.OpenReader(cleanPath)
	if err != nil {
		return nil, fmt.Errorf("无法读取 .hjps 扩展包：%w", err)
	}
	defer zr.Close()

	manifest, err := parseManifestFromZip(&zr.Reader)
	if err != nil {
		return nil, err
	}

	if err := os.MkdirAll(s.extensionsDir, 0o700); err != nil {
		return nil, fmt.Errorf("创建扩展目录失败：%w", err)
	}

	targetDir := filepath.Join(s.extensionsDir, manifest.ID)
	stageDir, err := os.MkdirTemp(s.extensionsDir, ".stage-"+manifest.ID+"-*")
	if err != nil {
		return nil, fmt.Errorf("准备解压目录失败：%w", err)
	}
	cleanupStage := true
	defer func() {
		if cleanupStage {
			_ = os.RemoveAll(stageDir)
		}
	}()

	if err := extractZipSafely(&zr.Reader, stageDir); err != nil {
		return nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := os.RemoveAll(targetDir); err != nil {
		return nil, fmt.Errorf("清理旧版扩展失败：%w", err)
	}
	if err := os.Rename(stageDir, targetDir); err != nil {
		return nil, fmt.Errorf("安装扩展失败：%w", err)
	}
	cleanupStage = false

	rec := InstalledExtension{
		Manifest:    manifest,
		Enabled:     true,
		InstallDir:  targetDir,
		InstalledAt: time.Now().UTC().Format(time.RFC3339),
		SourceFile:  filepath.Base(cleanPath),
	}

	list := s.readRegistryLocked()
	updated := false
	for i := range list {
		if list[i].Manifest.ID == manifest.ID {
			rec.Enabled = list[i].Enabled
			list[i] = rec
			updated = true
			break
		}
	}
	if !updated {
		list = append(list, rec)
	}
	if err := s.writeRegistryLocked(list); err != nil {
		return nil, err
	}
	return &rec, nil
}

func parseManifestFromZip(zr *zip.Reader) (ExtensionManifest, error) {
	if len(zr.File) == 0 {
		return ExtensionManifest{}, errors.New("扩展包为空")
	}
	if len(zr.File) > maxExtensionFiles {
		return ExtensionManifest{}, fmt.Errorf("扩展包文件数量过多（最多 %d 个）", maxExtensionFiles)
	}

	var (
		manifestFile *zip.File
		entryExists  = map[string]bool{}
		totalBytes   uint64
	)
	for _, f := range zr.File {
		norm := strings.TrimPrefix(filepath.ToSlash(f.Name), "./")
		if norm == "" || strings.HasPrefix(norm, "/") || strings.Contains(norm, "..") {
			return ExtensionManifest{}, fmt.Errorf("扩展包包含非法路径：%q", f.Name)
		}
		totalBytes += f.UncompressedSize64
		if totalBytes > maxExtensionArchiveBytes {
			return ExtensionManifest{}, errors.New("扩展包解压体积超过安全上限 (32 MB)")
		}
		if f.FileInfo().IsDir() {
			continue
		}
		entryExists[strings.ToLower(norm)] = true
		if strings.EqualFold(norm, extensionManifestFileName) {
			manifestFile = f
		}
	}

	if manifestFile == nil {
		return ExtensionManifest{}, errors.New("扩展包缺少 manifest.json")
	}
	rc, err := manifestFile.Open()
	if err != nil {
		return ExtensionManifest{}, fmt.Errorf("读取 manifest.json 失败：%w", err)
	}
	defer rc.Close()

	raw, err := io.ReadAll(io.LimitReader(rc, 1<<20))
	if err != nil {
		return ExtensionManifest{}, fmt.Errorf("读取 manifest.json 失败：%w", err)
	}
	var m ExtensionManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return ExtensionManifest{}, fmt.Errorf("解析 manifest.json 失败：%w", err)
	}
	m.ID = strings.ToLower(strings.TrimSpace(m.ID))
	m.Name = strings.TrimSpace(m.Name)
	m.Version = strings.TrimSpace(m.Version)
	m.Entry = strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(m.Entry)), "./")
	if m.Entry == "" {
		m.Entry = extensionDefaultEntryPoint
	}

	if !validExtensionIDRe.MatchString(m.ID) {
		return ExtensionManifest{}, fmt.Errorf("扩展 ID 格式无效：%q（需小写字母、数字、点、短横线或下划线）", m.ID)
	}
	if m.Name == "" {
		return ExtensionManifest{}, errors.New("manifest.json 缺少扩展名称 (name)")
	}
	if m.Version == "" {
		return ExtensionManifest{}, errors.New("manifest.json 缺少版本号 (version)")
	}
	if strings.HasPrefix(m.Entry, "/") || strings.Contains(m.Entry, "..") {
		return ExtensionManifest{}, fmt.Errorf("无效的入口脚本路径：%q", m.Entry)
	}
	if !entryExists[strings.ToLower(m.Entry)] {
		return ExtensionManifest{}, fmt.Errorf("扩展包缺少入口脚本 %s", m.Entry)
	}
	return m, nil
}

func extractZipSafely(zr *zip.Reader, destDir string) error {
	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return err
	}
	var written int64
	for _, f := range zr.File {
		norm := strings.TrimPrefix(filepath.ToSlash(f.Name), "./")
		if norm == "" || strings.HasPrefix(norm, "/") || strings.Contains(norm, "..") {
			return fmt.Errorf("拒绝越界文件：%q", f.Name)
		}
		if f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("扩展包不支持符号链接：%q", f.Name)
		}
		outPath := filepath.Clean(filepath.Join(absDest, filepath.FromSlash(norm)))
		rel, err := filepath.Rel(absDest, outPath)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return fmt.Errorf("拒绝越界文件：%q", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(outPath, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
			return err
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		outFile, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = rc.Close()
			return err
		}
		remaining := int64(maxExtensionArchiveBytes) - written
		n, copyErr := io.Copy(outFile, io.LimitReader(rc, remaining+1))
		closeOutErr := outFile.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeOutErr != nil {
			return closeOutErr
		}
		written += n
		if written > maxExtensionArchiveBytes {
			return errors.New("扩展包解压体积超过安全上限 (32 MB)")
		}
	}
	return nil
}
