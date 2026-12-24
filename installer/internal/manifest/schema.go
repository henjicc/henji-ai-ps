package manifest

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/henjicc/henji-ai-ps/installer/assets"
	"github.com/henjicc/henji-ai-ps/installer/internal/devsource"
)

// Manifest represents `workflows-manifest.json` v1.
type Manifest struct {
	SchemaVersion    int                  `json:"schemaVersion"`
	ManifestRevision string               `json:"manifestRevision"`
	MinBridgeVersion string               `json:"minBridgeVersion"`
	MirrorOrder      []string             `json:"mirrorOrder"`
	MirrorTemplates  map[string]string    `json:"mirrorTemplates"`
	Models           map[string]ModelSpec `json:"models"`
	Workflows        []WorkflowSpec       `json:"workflows"`
}

type ModelSpec struct {
	Family     string        `json:"family"`
	Role       string        `json:"role"`
	Subdir     string        `json:"subdir"`
	Filename   string        `json:"filename"`
	SizeBytes  int64         `json:"sizeBytes"`
	SHA256     string        `json:"sha256,omitempty"`
	Sources    []ModelSource `json:"sources"`
	MatchRules MatchRules    `json:"matchRules"`
}

type ModelSource struct {
	Provider string `json:"provider"` // "modelscope" | "hf-mirror" | "huggingface" | "direct"
	Repo     string `json:"repo,omitempty"`
	Path     string `json:"path,omitempty"`
	URL      string `json:"url,omitempty"`
}

type MatchRules struct {
	ExactNames      []string `json:"exactNames"`
	RequiredTokens  []string `json:"requiredTokens"`
	PreferredTokens []string `json:"preferredTokens"`
	ExcludeTokens   []string `json:"excludeTokens"`
	Extensions      []string `json:"extensions"`
}

type WorkflowSpec struct {
	ID              string                   `json:"id"`
	Name            string                   `json:"name"`
	Category        string                   `json:"category"`
	SupportedModes  []string                 `json:"supportedModes,omitempty"`
	Tags            []string                 `json:"tags"`
	MinComfyVersion string                   `json:"minComfyVersion"`
	MinVramGB       int                      `json:"minVramGB"`
	NodeCount       int                      `json:"nodeCount"`
	TemplateVersion int                      `json:"templateVersion,omitempty"`
	Summary         string                   `json:"summary"`
	Resolution      *WorkflowResolutionSpec  `json:"resolution,omitempty"`
	CropStitch      *CropStitchSpec          `json:"cropStitch,omitempty"`
	Template        TemplateRef              `json:"template"`
	Slots           []ModelSlot              `json:"slots"`
}

// CropStitchSpec captures context around a Photoshop selection. Only workflows that localize
// the edit by mask may enable it; others could edit a similar object outside the selection.
type CropStitchSpec struct {
	Enabled             bool    `json:"enabled"`
	ContextPaddingRatio float64 `json:"contextPaddingRatio"`
	MinPaddingPx        int     `json:"minPaddingPx"`
}

type WorkflowResolutionSpec struct {
	MinMegapixels float64  `json:"minMegapixels,omitempty"`
	MaxMegapixels float64  `json:"maxMegapixels,omitempty"`
	MaxSide       int      `json:"maxSide,omitempty"`
	Tiers         []string `json:"tiers,omitempty"`
	DefaultTier   string   `json:"defaultTier,omitempty"`
}

func (w WorkflowSpec) EffectiveTemplateVersion() int {
	if w.TemplateVersion > 0 {
		return w.TemplateVersion
	}
	return 1
}

type TemplateRef struct {
	File   string `json:"file"`
	UIFile string `json:"uiFile,omitempty"`
	SHA256 string `json:"sha256,omitempty"`
}

type ModelSlot struct {
	NodeID    string `json:"nodeId"`
	ClassType string `json:"classType"`
	Field     string `json:"field"`
	ModelID   string `json:"modelId"`
	Optional  bool   `json:"optional"`
}

// Load reads workflows-manifest.json from devCfg.ManifestPath if configured,
// otherwise loads the built-in embedded manifest.
func Load(devCfg devsource.Config) (Manifest, error) {
	var raw []byte
	var err error
	if devCfg.Enabled && strings.TrimSpace(devCfg.ManifestPath) != "" {
		raw, err = os.ReadFile(devCfg.ManifestPath)
	} else {
		raw, err = assets.FS.ReadFile("workflows-manifest.json")
	}
	if err != nil {
		return Manifest{}, fmt.Errorf("读取工作流清单失败：%w", err)
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return Manifest{}, fmt.Errorf("解析工作流清单失败：%w", err)
	}
	if m.SchemaVersion != 1 {
		return Manifest{}, fmt.Errorf("不支持的工作流清单版本：%d", m.SchemaVersion)
	}
	return m, nil
}

// LoadTemplateJSON loads the raw API Prompt JSON bytes for a workflow spec,
// preferring devCfg.TemplatesDir when enabled.
func LoadTemplateJSON(wf WorkflowSpec, devCfg devsource.Config) ([]byte, error) {
	return loadTemplateAsset(wf.Template.File, devCfg)
}

// LoadUIWorkflowJSON loads the LiteGraph visual UI workflow JSON bytes for a workflow spec,
// preferring devCfg.TemplatesDir when enabled. Returns (nil, nil) if uiFile is omitted.
func LoadUIWorkflowJSON(wf WorkflowSpec, devCfg devsource.Config) ([]byte, error) {
	if strings.TrimSpace(wf.Template.UIFile) == "" {
		return nil, nil
	}
	return loadTemplateAsset(wf.Template.UIFile, devCfg)
}

func loadTemplateAsset(relPath string, devCfg devsource.Config) ([]byte, error) {
	if devCfg.Enabled && strings.TrimSpace(devCfg.TemplatesDir) != "" {
		base := filepath.Base(relPath)
		localPath := filepath.Join(devCfg.TemplatesDir, base)
		if raw, err := os.ReadFile(localPath); err == nil {
			return raw, nil
		}
	}
	return assets.FS.ReadFile(relPath)
}

// ResolveDownloadURLs returns ordered download URLs for model, starting with preferredMirror
// and falling back cleanly across remaining configured mirrors.
func (m Manifest) ResolveDownloadURLs(model ModelSpec, preferredMirror string) []ResolvedMirrorURL {
	order := make([]string, 0, len(m.MirrorOrder)+1)
	if preferredMirror != "" {
		order = append(order, preferredMirror)
	}
	for _, p := range m.MirrorOrder {
		if p != preferredMirror {
			order = append(order, p)
		}
	}
	order = append(order, "direct")

	byProvider := make(map[string][]ModelSource)
	for _, src := range model.Sources {
		byProvider[src.Provider] = append(byProvider[src.Provider], src)
	}

	var urls []ResolvedMirrorURL
	seen := make(map[string]bool)
	for _, provider := range order {
		for _, src := range byProvider[provider] {
			u := strings.TrimSpace(src.URL)
			if u == "" {
				if tmpl, ok := m.MirrorTemplates[provider]; ok && src.Repo != "" && src.Path != "" {
					u = strings.ReplaceAll(tmpl, "{repo}", src.Repo)
					u = strings.ReplaceAll(u, "{path}", strings.TrimLeft(src.Path, "/"))
				}
			}
			if u == "" || seen[u] {
				continue
			}
			seen[u] = true
			urls = append(urls, ResolvedMirrorURL{Provider: provider, URL: u})
		}
	}
	return urls
}

type ResolvedMirrorURL struct {
	Provider string
	URL      string
}
