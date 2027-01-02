package nativeui

import (
	"bytes"
	"encoding/json"
	"math"
	"strings"
)

// MainTab identifies the 3 primary views in the top tab bar.
type MainTab string

const (
	TabCreate MainTab = "create"
	TabTools  MainTab = "tools"
	TabTasks  MainTab = "tasks"
)

// SettingsTab identifies the 3 sub-tabs inside Settings.
type SettingsTab string

const (
	SettingsTabProviders SettingsTab = "providers"
	SettingsTabDefaults  SettingsTab = "defaults"
	SettingsTabGeneral   SettingsTab = "general"
)

// ProviderFilter filters providers inside the Settings -> Providers tab.
type ProviderFilter string

const (
	FilterAll   ProviderFilter = "all"
	FilterImage ProviderFilter = "image"
	FilterLLM   ProviderFilter = "llm"
	FilterLocal ProviderFilter = "local"
)

// PsThemePayload matches HostToWebViewMessage kind="theme".
type PsThemePayload struct {
	Theme string `json:"theme"`
}

// SerializedModelSummary mirrors protocol.ts SerializedModelSummary.
type SerializedModelSummary struct {
	ID                       string `json:"id"`
	Name                     string `json:"name"`
	Provider                 string `json:"provider"`
	ProviderID               string `json:"providerId"`
	Hidden                   bool   `json:"hidden"`
	DefaultHidden            bool   `json:"defaultHidden,omitempty"`
	EditEnabled              bool   `json:"editEnabled"`
	GenerateEnabled          bool   `json:"generateEnabled"`
	RefImagesEnabled         bool   `json:"refImagesEnabled"`
	RefImagesGenerateEnabled bool   `json:"refImagesGenerateEnabled"`
	MaxRefImages             int    `json:"maxRefImages"`
	MaxRefImagesGenerate     int    `json:"maxRefImagesGenerate"`
	PromptOptional           bool   `json:"promptOptional"`
	HasChannels              bool   `json:"hasChannels"`
}

// SerializedProviderInfo mirrors protocol.ts SerializedProviderInfo.
type SerializedProviderInfo struct {
	ID        string `json:"id"`
	LabelKey  string `json:"labelKey"`
	APIKeyURL string `json:"apiKeyUrl"`
	Enabled   bool   `json:"enabled"`
	HasKey    bool   `json:"hasKey"`
}

// ParamLimit mirrors core/types ParamLimit.
type ParamLimit struct {
	Min     float64 `json:"min,omitempty"`
	Max     float64 `json:"max,omitempty"`
	Step    float64 `json:"step,omitempty"`
	Default float64 `json:"default,omitempty"`
}

// ModelCapabilities mirrors core/types ModelCapabilities (subset consumed by UI).
type ModelCapabilities struct {
	Edit              *bool `json:"edit,omitempty"`
	Generate          *bool `json:"generate,omitempty"`
	RefImages         bool  `json:"ref_images,omitempty"`
	RefImagesGenerate *bool `json:"ref_images_generate,omitempty"`
	MaxRefImages      int   `json:"maxRefImages,omitempty"`
	Size              bool  `json:"size,omitempty"`
	Resolution        bool  `json:"resolution,omitempty"`
	Quality           bool  `json:"quality,omitempty"`
	QualityUI         bool  `json:"quality_ui,omitempty"`
	AspectRatio       bool  `json:"aspect_ratio,omitempty"`
	NegativePrompt    bool  `json:"negative_prompt,omitempty"`
	Steps             bool  `json:"steps,omitempty"`
	Count             bool  `json:"count,omitempty"`
	AutoSize          bool  `json:"auto_size,omitempty"`
	MaxSizeInput      bool  `json:"max_size_input,omitempty"`
	OptimizePrompt    bool  `json:"optimize_prompt,omitempty"`
	GoogleSearch      bool  `json:"google_search,omitempty"`
	PromptOptional    bool  `json:"promptOptional,omitempty"`
}

// ResolvedUiControlOption mirrors protocol.ts ResolvedUiControlOption.
type ResolvedUiControlOption struct {
	Value   string `json:"value"`
	Label   string `json:"label"`
	Tooltip string `json:"tooltip,omitempty"`
	Missing bool   `json:"missing,omitempty"`
}

// ResolvedUiControl mirrors protocol.ts ResolvedUiControl.
type ResolvedUiControl struct {
	ID           string                    `json:"id"`
	Label        string                    `json:"label"`
	Tooltip      string                    `json:"tooltip,omitempty"`
	Type         string                    `json:"type"`      // "picker" | "segments" | "slider" | "toggle" | "textfield" | "number" | "layer" | "lora_stack"
	Placement    string                    `json:"placement"` // "primary" | "advanced"
	Value        any                       `json:"value"`
	Options      []ResolvedUiControlOption `json:"options,omitempty"`
	Min          *float64                  `json:"min,omitempty"`
	Max          *float64                  `json:"max,omitempty"`
	Step         *float64                  `json:"step,omitempty"`
	MaxItems     *int                      `json:"maxItems,omitempty"`
	Disabled     bool                      `json:"disabled"`
	DisabledHint string                    `json:"disabledHint,omitempty"`
}

// ResolvedModelPriceEstimate mirrors protocol.ts ResolvedModelPriceEstimate.
type ResolvedModelPriceEstimate struct {
	Text  string `json:"text"`
	Title string `json:"title"`
}

// ResolvedChannel mirrors channels entries in ResolvedModelUiState.
type ResolvedChannel struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Tooltip string `json:"tooltip,omitempty"`
}

// ResolvedModelUiState mirrors protocol.ts ResolvedModelUiState.
type ResolvedModelUiState struct {
	ModelID               string                      `json:"modelId"`
	RefImagesEnabled      bool                        `json:"refImagesEnabled"`
	MaxRefImages          int                         `json:"maxRefImages"`
	PromptOptional        bool                        `json:"promptOptional"`
	Capabilities          ModelCapabilities           `json:"capabilities"`
	SupportsBatchCount    bool                        `json:"supportsBatchCount"`
	ParamLimits           map[string]ParamLimit       `json:"paramLimits"`
	Channels              []ResolvedChannel           `json:"channels"`
	ActiveChannelID       string                      `json:"activeChannelId,omitempty"`
	ActiveChannelTooltip  string                      `json:"activeChannelTooltip,omitempty"`
	ResolutionOptions     []string                    `json:"resolutionOptions"`
	EffectiveResolution   string                      `json:"effectiveResolution"`
	QualityOptions        []string                    `json:"qualityOptions"`
	ShowQualitySelect     bool                        `json:"showQualitySelect"`
	SupportedRatios       []string                    `json:"supportedRatios"`
	PrimaryControls       []ResolvedUiControl         `json:"primaryControls"`
	AdvancedControls      []ResolvedUiControl         `json:"advancedControls"`
	NormalizedModelParams map[string]any              `json:"normalizedModelParams"`
	PriceEstimate         *ResolvedModelPriceEstimate `json:"priceEstimate"`
}

// CreateControls mirrors CreateControls in run-create-generation.ts.
type CreateControls struct {
	Channel        string         `json:"channel,omitempty"`
	Resolution     string         `json:"resolution,omitempty"`
	QualityHigh    *bool          `json:"qualityHigh,omitempty"`
	QualitySelect  string         `json:"qualitySelect,omitempty"`
	AutoSizeMode   *string        `json:"autoSizeMode,omitempty"`
	OptimizePrompt string         `json:"optimizePrompt,omitempty"`
	GoogleSearch   *bool          `json:"googleSearch,omitempty"`
	NegativePrompt string         `json:"negativePrompt,omitempty"`
	Steps          *int           `json:"steps,omitempty"`
	MaxSize        *int           `json:"maxSize,omitempty"`
	Quantity       *int           `json:"quantity,omitempty"`
	ModelParams    map[string]any `json:"modelParams,omitempty"`
}

// SerializedTaskLiveState mirrors protocol.ts SerializedTaskLiveState.
type SerializedTaskLiveState struct {
	Phase            string   `json:"phase,omitempty"`
	Stage            string   `json:"stage,omitempty"`
	Progress         *float64 `json:"progress,omitempty"`
	QueuePosition    *int     `json:"queuePosition,omitempty"`
	CurrentNodeTitle string   `json:"currentNodeTitle,omitempty"`
	Step             *int     `json:"step,omitempty"`
	MaxSteps         *int     `json:"maxSteps,omitempty"`
	ProviderID       string   `json:"providerId,omitempty"`
	ActiveSlots      *int     `json:"activeSlots,omitempty"`
	QueuedSlots      *int     `json:"queuedSlots,omitempty"`
	CompletedCount   *int     `json:"completedCount,omitempty"`
	FailedCount      *int     `json:"failedCount,omitempty"`
	TargetCount      *int     `json:"targetCount,omitempty"`
}

// SerializedTask mirrors protocol.ts SerializedTask.
type SerializedTask struct {
	TaskID               string                   `json:"taskId"`
	DocumentID           int                      `json:"documentId"`
	DocumentName         string                   `json:"documentName"`
	TabType              string                   `json:"tabType"`
	AttachCanvas         *bool                    `json:"attachCanvas,omitempty"`
	ModelID              string                   `json:"modelId"`
	Prompt               string                   `json:"prompt"`
	Status               string                   `json:"status"` // running | completed | failed | cancelled
	Stage                string                   `json:"stage,omitempty"`
	Progress             float64                  `json:"progress"`
	LiveState            *SerializedTaskLiveState `json:"liveState,omitempty"`
	EstimatedSeconds     float64                  `json:"estimatedSeconds"`
	CreatedAt            int64                    `json:"createdAt"`
	CompletedAt          *int64                   `json:"completedAt"`
	ErrorMessage         string                   `json:"errorMessage"`
	ResultURLs           []string                 `json:"resultUrls"`
	FullResultURLs       []string                 `json:"fullResultUrls,omitempty"`
	ThumbnailsReady      bool                     `json:"thumbnailsReady,omitempty"`
	ResultIsSVG          []bool                   `json:"resultIsSvg,omitempty"`
	CurrentSelectedIndex int                      `json:"currentSelectedIndex"`
	HasPlacedLayer       bool                     `json:"hasPlacedLayer"`
	HasPendingPlacement  bool                     `json:"hasPendingPlacement"`
	IsOpen               bool                     `json:"isOpen"`
	CanPlace             bool                     `json:"canPlace"`
	DeferredHistory      bool                     `json:"deferredHistory"`
	Interrupted          bool                     `json:"interrupted"`
	HasCheckpoint        bool                     `json:"hasCheckpoint"`
	ToolResultKind       string                   `json:"toolResultKind,omitempty"`
	CanPlaceToArtboard   bool                     `json:"canPlaceToArtboard,omitempty"`
	TargetCount          int                      `json:"targetCount,omitempty"`
	FailedSubtasks       int                      `json:"failedSubtasks,omitempty"`
}

// ToolParamOption describes one option inside a ToolParamDef.
type ToolParamOption struct {
	Value string `json:"value"`
	Label string `json:"label"`
}

// ToolParamDef mirrors core/types/tool ToolParamDef.
type ToolParamDef struct {
	ID          string            `json:"id"`
	Label       string            `json:"label,omitempty"`
	Type        string            `json:"type"` // checkbox | slider | select | textfield | number | save_target_list
	Default     any               `json:"default,omitempty"`
	Options     []json.RawMessage `json:"options,omitempty"`
	Min         *float64          `json:"min,omitempty"`
	Max         *float64          `json:"max,omitempty"`
	Step        *float64          `json:"step,omitempty"`
	Placeholder string            `json:"placeholder,omitempty"`
	VisibleWhen json.RawMessage   `json:"visibleWhen,omitempty"`
}

func parseToolParamScalar(v any) (kind uint8, s string, n float64, b bool, ok bool) {
	switch x := v.(type) {
	case string:
		return 1, x, 0, false, true
	case bool:
		return 2, "", 0, x, true
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, "", 0, false, false
		}
		return 3, "", x, false, true
	case float32:
		f := float64(x)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, "", 0, false, false
		}
		return 3, "", f, false, true
	case int:
		return 3, "", float64(x), false, true
	case int8:
		return 3, "", float64(x), false, true
	case int16:
		return 3, "", float64(x), false, true
	case int32:
		return 3, "", float64(x), false, true
	case int64:
		return 3, "", float64(x), false, true
	case uint:
		return 3, "", float64(x), false, true
	case uint8:
		return 3, "", float64(x), false, true
	case uint16:
		return 3, "", float64(x), false, true
	case uint32:
		return 3, "", float64(x), false, true
	case uint64:
		return 3, "", float64(x), false, true
	case json.Number:
		f, err := x.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, "", 0, false, false
		}
		return 3, "", f, false, true
	default:
		return 0, "", 0, false, false
	}
}

func toolParamScalarsEqual(a, b any) bool {
	ka, sa, na, ba, oka := parseToolParamScalar(a)
	kb, sb, nb, bb, okb := parseToolParamScalar(b)
	if !oka || !okb || ka != kb {
		return false
	}
	switch ka {
	case 1:
		return sa == sb
	case 2:
		return ba == bb
	case 3:
		return na == nb
	default:
		return false
	}
}

// IsToolParamVisible is the single Go authority for declarative ToolParamDef.VisibleWhen.
// Multiple keys are ANDed, array values are ORed, and values are compared strictly by
// string/number/boolean type (falling back to the referenced param's Default).
// Omitted, malformed, or unknown-id rules always return true.
func IsToolParamVisible(def ToolParamDef, allParams []ToolParamDef, values map[string]any) bool {
	raw := bytes.TrimSpace(def.VisibleWhen)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return true
	}
	var rule map[string]any
	if err := json.Unmarshal(raw, &rule); err != nil || len(rule) == 0 {
		return true
	}

	byID := make(map[string]ToolParamDef, len(allParams))
	for _, p := range allParams {
		if p.ID != "" {
			byID[p.ID] = p
		}
	}

	type parsedCond struct {
		refDef ToolParamDef
		anyOf  []any
	}
	conds := make([]parsedCond, 0, len(rule))
	for refID, expected := range rule {
		refDef, exists := byID[refID]
		if !exists {
			return true
		}
		if _, _, _, _, ok := parseToolParamScalar(expected); ok {
			conds = append(conds, parsedCond{refDef: refDef, anyOf: []any{expected}})
			continue
		}
		arr, isArr := expected.([]any)
		if !isArr || len(arr) == 0 {
			return true
		}
		for _, item := range arr {
			if _, _, _, _, ok := parseToolParamScalar(item); !ok {
				return true
			}
		}
		conds = append(conds, parsedCond{refDef: refDef, anyOf: arr})
	}

	for _, cond := range conds {
		var actual any
		if values != nil {
			if v, ok := values[cond.refDef.ID]; ok && v != nil {
				actual = v
			}
		}
		if actual == nil {
			actual = cond.refDef.Default
		}
		matched := false
		for _, candidate := range cond.anyOf {
			if toolParamScalarsEqual(actual, candidate) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

// ParseOptions normalizes ToolParamDef.Options (string or {value,label}).
func (d ToolParamDef) ParseOptions() []ToolParamOption {
	out := make([]ToolParamOption, 0, len(d.Options))
	for _, raw := range d.Options {
		var s string
		if json.Unmarshal(raw, &s) == nil {
			out = append(out, ToolParamOption{Value: s, Label: s})
			continue
		}
		var o ToolParamOption
		if json.Unmarshal(raw, &o) == nil {
			out = append(out, o)
		}
	}
	return out
}

// SerializedToolDef mirrors protocol.ts SerializedToolDef.
type SerializedToolDef struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	Custom        bool           `json:"custom"`
	HideRunButton bool           `json:"hideRunButton"`
	Parameters    []ToolParamDef `json:"parameters"`
}

// SerializedUpscaleParamOption mirrors protocol.ts SerializedUpscaleParamOption.
type SerializedUpscaleParamOption struct {
	Value any    `json:"value"`
	Label string `json:"label"`
}

// SerializedUpscaleParam mirrors protocol.ts SerializedUpscaleParam.
type SerializedUpscaleParam struct {
	ID                string                         `json:"id"`
	Label             string                         `json:"label"`
	Type              string                         `json:"type"` // dropdown | number | switch | text
	Value             any                            `json:"value"`
	Min               *float64                       `json:"min,omitempty"`
	Max               *float64                       `json:"max,omitempty"`
	Step              *float64                       `json:"step,omitempty"`
	IsNumericDropdown bool                           `json:"isNumericDropdown,omitempty"`
	Options           []SerializedUpscaleParamOption `json:"options,omitempty"`
}

// SerializedUpscaleModel mirrors protocol.ts SerializedUpscaleModel.
type SerializedUpscaleModel struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Provider   string `json:"provider"`
	ProviderID string `json:"providerId"`
}

// SerializedEraseOptionChoice mirrors choices in SerializedEraseModel.
type SerializedEraseOptionChoice struct {
	Value    string `json:"value"`
	LabelKey string `json:"labelKey"`
}

// SerializedEraseOption mirrors options in SerializedEraseModel.
type SerializedEraseOption struct {
	ID       string                        `json:"id"`
	LabelKey string                        `json:"labelKey"`
	Default  string                        `json:"default"`
	Choices  []SerializedEraseOptionChoice `json:"choices"`
}

// SerializedEraseModel mirrors protocol.ts SerializedEraseModel.
type SerializedEraseModel struct {
	ID         string                  `json:"id"`
	Name       string                  `json:"name"`
	Provider   string                  `json:"provider"`
	ProviderID string                  `json:"providerId"`
	Options    []SerializedEraseOption `json:"options"`
}

// SerializedLayerModel mirrors protocol.ts SerializedLayerModel.
type SerializedLayerModel struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Provider   string   `json:"provider"`
	ProviderID string   `json:"providerId"`
	Sizes      []string `json:"sizes"`
}

// SerializedComfyWorkflowRecord mirrors protocol.ts SerializedComfyWorkflowRecord.
type SerializedComfyWorkflowRecord struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Category       string   `json:"category"`
	SupportedModes []string `json:"supportedModes,omitempty"`
	Source         string   `json:"source"`
	Enabled        bool     `json:"enabled"`
}

// PromptOptimizationConfig mirrors core/prompt-optimization PromptOptimizationConfig.
type PromptOptimizationConfig struct {
	ProviderID             string            `json:"providerId"`
	ModelID                string            `json:"modelId"`
	CustomBaseURL          string            `json:"customBaseUrl,omitempty"`
	ProviderBaseURLs       map[string]string `json:"providerBaseUrls,omitempty"`
	IncludeVisualContext   bool              `json:"includeVisualContext"`
	ReasoningEffort        string            `json:"reasoningEffort,omitempty"`
}

// RecommendedPromptOptCandidate mirrors SerializedRecommendedPromptOptCandidate.
type RecommendedPromptOptCandidate struct {
	ProviderID   string `json:"providerId"`
	ProviderName string `json:"providerName"`
	ModelID      string `json:"modelId"`
	ModelLabel   string `json:"modelLabel"`
}

// NormalizePromptPresetClickAction normalizes persisted/snapshot click action values.
// Any unknown or empty value falls back to "replace".
func NormalizePromptPresetClickAction(raw string) string {
	if strings.TrimSpace(raw) == "insert" {
		return "insert"
	}
	return "replace"
}

// HostSettingsSnapshot mirrors protocol.ts HostSettingsSnapshot.
type HostSettingsSnapshot struct {
	Language                  string   `json:"language"`
	AdjustRatio               bool     `json:"adjustRatio"`
	AutoAlignment             bool     `json:"autoAlignment"`
	ColorCorrection           bool     `json:"colorCorrection"`
	ShowPriceEstimate         bool     `json:"showPriceEstimate"`
	PromptPresetClickAction   string   `json:"promptPresetClickAction"`
	ShowComfyTelemetry        bool     `json:"showComfyTelemetry"`
	PersistTaskHistory        bool     `json:"persistTaskHistory"`
	TaskHistoryRetentionHours int      `json:"taskHistoryRetentionHours"`
	TaskHistoryCacheLimitMb   int      `json:"taskHistoryCacheLimitMb"`
	RatioPresets              []string `json:"ratioPresets"`
	MaskMode                  string   `json:"maskMode"`
	DefaultModelID            string   `json:"defaultModelId"`
	EraseModelID              string   `json:"eraseModelId"`
	ComfyConfig               struct {
		Enabled bool   `json:"enabled"`
		BaseURL string `json:"baseUrl"`
	} `json:"comfyConfig"`
	PromptOptimization struct {
		Config               PromptOptimizationConfig       `json:"config"`
		Ready                bool                           `json:"ready"`
		EffectiveProvider    string                         `json:"effectiveProviderName,omitempty"`
		EffectiveModelID     string                         `json:"effectiveModelId,omitempty"`
		RecommendedCandidate *RecommendedPromptOptCandidate `json:"recommendedCandidate,omitempty"`
	} `json:"promptOptimization"`
}

// SerializedUpdateState mirrors protocol.ts SerializedUpdateState.
type SerializedUpdateState struct {
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion"`
	HasUpdate      bool   `json:"hasUpdate"`
	HasActiveUpdate bool  `json:"hasActiveUpdate"`
	IgnoredVersion string `json:"ignoredVersion"`
	Notes          string `json:"notes"`
	DownloadURL    string `json:"downloadUrl"`
	ReleaseURL     string `json:"releaseUrl"`
	CheckedAt      *int64 `json:"checkedAt"`
	ComfyNode      *struct {
		InstalledVersion string `json:"installedVersion"`
		LatestVersion    string `json:"latestVersion"`
		HasUpdate        bool   `json:"hasUpdate"`
		ReleaseURL       string `json:"releaseUrl"`
	} `json:"comfyNode"`
}

// OutpaintExpansion mirrors core/outpaint OutpaintExpansion.
type OutpaintExpansion struct {
	Top    int `json:"top"`
	Bottom int `json:"bottom"`
	Left   int `json:"left"`
	Right  int `json:"right"`
}

// OutpaintRect mirrors core/outpaint OutpaintRect.
type OutpaintRect struct {
	Left   float64 `json:"left"`
	Top    float64 `json:"top"`
	Right  float64 `json:"right"`
	Bottom float64 `json:"bottom"`
	Width  float64 `json:"width,omitempty"`
	Height float64 `json:"height,omitempty"`
}

// OutpaintDetectedExpansion mirrors store/outpaint-store OutpaintDetectedExpansion.
type OutpaintDetectedExpansion struct {
	Top          int           `json:"top"`
	Right        int           `json:"right"`
	Bottom       int           `json:"bottom"`
	Left         int           `json:"left"`
	Source       string        `json:"source,omitempty"`
	OriginalRect *OutpaintRect `json:"originalRect,omitempty"`
	HasCrop      bool          `json:"hasCrop,omitempty"`
}

// HostSnapshot mirrors protocol.ts HostSnapshot.
type HostSnapshot struct {
	IsDev                  bool                      `json:"isDev"`
	PluginVersion          string                    `json:"pluginVersion"`
	OnboardingDismissed    bool                      `json:"onboardingDismissed"`
	HasAnyConfiguredEngine bool                      `json:"hasAnyConfiguredEngine"`
	UpdateState            SerializedUpdateState     `json:"updateState"`
	Settings               HostSettingsSnapshot      `json:"settings"`
	Providers              []SerializedProviderInfo  `json:"providers"`
	AllModels              []SerializedModelSummary  `json:"allModels"`
	VisibleModels          []SerializedModelSummary  `json:"visibleModels"`
	Tasks                  []SerializedTask          `json:"tasks"`
	ActiveDocumentID       *int                      `json:"activeDocumentId"`
	CanvasRevision         int                       `json:"canvasRevision"`
	ComfyCatalogRevision   int                       `json:"comfyCatalogRevision,omitempty"`
	HistoryHealth          struct {
		Issue      string `json:"issue"`
		CacheBytes int64  `json:"cacheBytes"`
	} `json:"historyHealth"`
	EraseState struct {
		Active             bool `json:"active"`
		AdjustingSelection bool `json:"adjustingSelection"`
		Busy               bool `json:"busy"`
	} `json:"eraseState"`
	OutpaintState struct {
		IsCropSessionActive bool                       `json:"isCropSessionActive"`
		CropSessionDocID    *int                       `json:"cropSessionDocId"`
		CropCommitted       bool                       `json:"cropCommitted"`
		CropError           string                     `json:"cropError"`
		DetectedExpansion   *OutpaintDetectedExpansion `json:"detectedExpansion"`
		Busy                bool                       `json:"busy"`
	} `json:"outpaintState"`
	UpscaleLastResult *struct {
		TaskID     string `json:"taskId,omitempty"`
		SourceName string `json:"sourceName"`
	} `json:"upscaleLastResult"`
	LayerDecompHasRetry bool                     `json:"layerDecompHasRetry"`
	Tools               []SerializedToolDef      `json:"tools"`
	UpscaleModels       []SerializedUpscaleModel `json:"upscaleModels"`
	EraseModels         []SerializedEraseModel   `json:"eraseModels"`
	LayerModels         []SerializedLayerModel   `json:"layerModels"`
}

// TaskReferenceImageMeta mirrors protocol.ts TaskReferenceImageMeta.
type TaskReferenceImageMeta struct {
	Name               string `json:"name,omitempty"`
	LayerID            *int   `json:"layerId,omitempty"`
	ArtboardID         *int   `json:"artboardId,omitempty"`
	ArtboardDocumentID *int   `json:"artboardDocumentId,omitempty"`
}

// SerializedTaskReferenceImage mirrors protocol.ts SerializedTaskReferenceImage.
type SerializedTaskReferenceImage struct {
	URL                string `json:"url"`
	Name               string `json:"name,omitempty"`
	LayerID            *int   `json:"layerId,omitempty"`
	ArtboardID         *int   `json:"artboardId,omitempty"`
	ArtboardDocumentID *int   `json:"artboardDocumentId,omitempty"`
}

// ApplyTaskParamsPayload mirrors protocol.ts ApplyTaskParamsPayload.
type ApplyTaskParamsPayload struct {
	Seq                  int                            `json:"seq"`
	TabType              string                         `json:"tabType"`
	AttachCanvas         bool                           `json:"attachCanvas"`
	ModelID              string                         `json:"modelId"`
	Prompt               string                         `json:"prompt"`
	Controls             CreateControls                 `json:"controls"`
	MaskMode             string                         `json:"maskMode,omitempty"`
	Feather              *int                           `json:"feather,omitempty"`
	OutputAspectRatio    string                         `json:"outputAspectRatio,omitempty"`
	OutputDestination    string                         `json:"outputDestination,omitempty"`
	FollowSelection      *bool                          `json:"followSelection,omitempty"`
	IncludeFullCanvasRef *bool                          `json:"includeFullCanvasRef,omitempty"`
	ReferenceImages      []SerializedTaskReferenceImage `json:"referenceImages,omitempty"`
	TargetDocumentID     *int                           `json:"targetDocumentId,omitempty"`
}

// PromptOptStreamPayload mirrors protocol.ts PromptOptStreamPayload.
type PromptOptStreamPayload struct {
	RequestID string `json:"requestId"`
	Phase     string `json:"phase"` // started | delta | done
	Reasoning string `json:"reasoning"`
	Content   string `json:"content"`
}

// SelectionBounds mirrors photoshop/queries/selection SelectionBounds.
type SelectionBounds struct {
	Left   float64 `json:"left"`
	Top    float64 `json:"top"`
	Right  float64 `json:"right"`
	Bottom float64 `json:"bottom"`
}

// ActiveCanvasPreview mirrors photoshop/queries/thumbnails ActiveCanvasPreview.
type ActiveCanvasPreview struct {
	DocumentID             int              `json:"documentId"`
	HasSelection           bool             `json:"hasSelection"`
	IsPartialSelection     bool             `json:"isPartialSelection,omitempty"`
	SelectionBounds        *SelectionBounds `json:"selectionBounds,omitempty"`
	DocumentWidth          int              `json:"documentWidth,omitempty"`
	DocumentHeight         int              `json:"documentHeight,omitempty"`
	IsArtboardDocument     bool             `json:"isArtboardDocument,omitempty"`
	ActiveArtboardID       *int             `json:"activeArtboardId,omitempty"`
	ActiveArtboardName     string           `json:"activeArtboardName,omitempty"`
	ArtboardCount          int              `json:"artboardCount,omitempty"`
	Width                  int              `json:"width"`
	Height                 int              `json:"height"`
	ThumbnailSrc           string           `json:"thumbnailSrc"`
	FullCanvasThumbnailSrc string           `json:"fullCanvasThumbnailSrc,omitempty"`
}

// ArtboardInfo mirrors core/types/artboard ArtboardInfo.
type ArtboardInfo struct {
	ID       int          `json:"id"`
	Name     string       `json:"name"`
	Bounds   OutpaintRect `json:"bounds"`
	Width    int          `json:"width"`
	Height   int          `json:"height"`
	IsActive bool         `json:"isActive,omitempty"`
}

// ArtboardDocumentContext mirrors protocol.ts ArtboardContextResult.
type ArtboardDocumentContext struct {
	IsArtboardDocument bool           `json:"isArtboardDocument"`
	DocumentID         int            `json:"documentId,omitempty"`
	Artboards          []ArtboardInfo `json:"artboards"`
	ActiveArtboard     *ArtboardInfo  `json:"activeArtboard"`
}

// DocumentLayerSummary mirrors DocumentLayerSummary + DocumentLayerWithThumbnail.
type DocumentLayerSummary struct {
	ID               int    `json:"id"`
	Name             string `json:"name"`
	Kind             string `json:"kind"`
	Visible          bool   `json:"visible"`
	Depth            int    `json:"depth"`
	ThumbnailSrc     string `json:"thumbnailSrc,omitempty"`
	IsArtboard       bool   `json:"isArtboard,omitempty"`
	IsActiveArtboard bool   `json:"isActiveArtboard,omitempty"`
	ArtboardID       *int   `json:"artboardId,omitempty"`
	ArtboardName     string `json:"artboardName,omitempty"`
	ArtboardWidth    int    `json:"artboardWidth,omitempty"`
	ArtboardHeight   int    `json:"artboardHeight,omitempty"`
}

// ComfyPreflightMissingModel mirrors core/types/comfyui ComfyPreflightMissingModel.
type ComfyPreflightMissingModel struct {
	ClassType        string   `json:"classType"`
	Field            string   `json:"field"`
	Requested        string   `json:"requested"`
	NormalizedMatch  string   `json:"normalizedMatch,omitempty"`
	AvailableOptions []string `json:"availableOptions,omitempty"`
}

// ComfyPreflightMissingNodesBySource mirrors core/types/comfyui ComfyPreflightMissingNodesBySource.
type ComfyPreflightMissingNodesBySource struct {
	Core       []string `json:"core,omitempty"`
	Henjicc    []string `json:"henjicc,omitempty"`
	ThirdParty []string `json:"thirdParty,omitempty"`
}

// ComfyPreflightResult mirrors core/types/comfyui ComfyPreflightResult.
type ComfyPreflightResult struct {
	OK                   bool                                `json:"ok"`
	MissingNodes         []string                            `json:"missingNodes"`
	MissingNodesBySource *ComfyPreflightMissingNodesBySource `json:"missingNodesBySource,omitempty"`
	ComfyUIVersion       string                              `json:"comfyuiVersion,omitempty"`
	MissingModels        []ComfyPreflightMissingModel        `json:"missingModels"`
	Error                string                              `json:"error,omitempty"`
}

// ComfySystemTelemetry mirrors core/types/comfyui ComfySystemTelemetry.
type ComfySystemTelemetry struct {
	GPUName                 string   `json:"gpuName,omitempty"`
	GPUUtil                 *float64 `json:"gpuUtil,omitempty"`
	VRAMUsedBytes           *float64 `json:"vramUsedBytes,omitempty"`
	VRAMTotalBytes          *float64 `json:"vramTotalBytes,omitempty"`
	VRAMDedicatedTotalBytes *float64 `json:"vramDedicatedTotalBytes,omitempty"`
	VRAMDedicatedUsedBytes  *float64 `json:"vramDedicatedUsedBytes,omitempty"`
	VRAMSharedTotalBytes    *float64 `json:"vramSharedTotalBytes,omitempty"`
	VRAMSharedUsedBytes     *float64 `json:"vramSharedUsedBytes,omitempty"`
	RAMUsedBytes            *float64 `json:"ramUsedBytes,omitempty"`
	RAMTotalBytes           *float64 `json:"ramTotalBytes,omitempty"`
	UnifiedMemory           *bool    `json:"unifiedMemory,omitempty"`
}

// ComfyStateResult mirrors comfy.getState RPC result.
type ComfyStateResult struct {
	Enabled   bool                            `json:"enabled"`
	BaseURL   string                          `json:"baseUrl"`
	Token     string                          `json:"token"`
	Records   []SerializedComfyWorkflowRecord `json:"records"`
	Connected bool                            `json:"connected,omitempty"`
}

// ComfyTestResult mirrors protocol.ts ComfyTestResult.
type ComfyTestResult struct {
	BridgeAvailable bool   `json:"bridgeAvailable"`
	NodeVersion     string `json:"nodeVersion,omitempty"`
	ComfyUIVersion  string `json:"comfyuiVersion,omitempty"`
}

// ComfySyncResult mirrors protocol.ts ComfySyncResult.
type ComfySyncResult struct {
	Records     []SerializedComfyWorkflowRecord `json:"records"`
	SyncedCount int                             `json:"syncedCount"`
}

// ComfyImportResult mirrors protocol.ts ComfyImportResult.
type ComfyImportResult struct {
	Records      []SerializedComfyWorkflowRecord `json:"records"`
	ImportedName string                          `json:"importedName,omitempty"`
}

// OutpaintCanvasContext mirrors photoshop/commands/outpaint-crop OutpaintCanvasContext.
type OutpaintCanvasContext struct {
	DocumentID         int           `json:"documentId"`
	DocumentName       string        `json:"documentName,omitempty"`
	Width              int           `json:"width"`
	Height             int           `json:"height"`
	WorkingWidth       int           `json:"workingWidth"`
	WorkingHeight      int           `json:"workingHeight"`
	IsArtboard         bool          `json:"isArtboard"`
	ActiveArtboardID   *int          `json:"activeArtboardId"`
	ActiveArtboardName string        `json:"activeArtboardName,omitempty"`
	ActiveArtboardRect *OutpaintRect `json:"activeArtboardRect,omitempty"`
}

// OutpaintModelSummary mirrors protocol.ts SerializedOutpaintModelSummary.
type OutpaintModelSummary struct {
	ID                    string  `json:"id"`
	Name                  string  `json:"name"`
	Provider              string  `json:"provider"`
	ProviderID            string  `json:"providerId"`
	Kind                  string  `json:"kind"`
	IsNativeOutpaint      bool    `json:"isNativeOutpaint"`
	IsComfyUI             bool    `json:"isComfyUi"`
	PromptOptional        bool    `json:"promptOptional"`
	MaxEdge               int     `json:"maxEdge"`
	MinRatio              float64 `json:"minRatio"`
	MaxRatio              float64 `json:"maxRatio"`
	MaxSideExpand         int     `json:"maxSideExpand,omitempty"`
	SupportsFullCanvasRef bool    `json:"supportsFullCanvasRef"`
	HasChannels           bool    `json:"hasChannels"`
}

// OutpaintStoreState mirrors protocol.ts SerializedOutpaintStoreState.
type OutpaintStoreState struct {
	SizingMode          string                     `json:"sizingMode"`
	ExecutionMode       string                     `json:"executionMode"`
	PresetID            string                     `json:"presetId"`
	Anchor              string                     `json:"anchor"`
	ManualExpansion     OutpaintExpansion          `json:"manualExpansion"`
	ModelID             string                     `json:"modelId"`
	Prompt              string                     `json:"prompt"`
	IsCropSessionActive bool                       `json:"isCropSessionActive"`
	CropSessionDocID    *int                       `json:"cropSessionDocId"`
	CropCommitted       bool                       `json:"cropCommitted"`
	CropError           string                     `json:"cropError"`
	DetectedExpansion   *OutpaintDetectedExpansion `json:"detectedExpansion"`
	Busy                bool                       `json:"busy"`
}

// OutpaintStateResult mirrors protocol.ts OutpaintStateResult.
type OutpaintStateResult struct {
	Canvas         *OutpaintCanvasContext `json:"canvas"`
	Models         []OutpaintModelSummary `json:"models"`
	DefaultModelID string                 `json:"defaultModelId"`
	State          OutpaintStoreState     `json:"state"`
}

// OutpaintPlanPreview mirrors protocol.ts OutpaintPlanPreview.
type OutpaintPlanPreview struct {
	OrigWidth               int                         `json:"origWidth"`
	OrigHeight              int                         `json:"origHeight"`
	TargetWidth             int                         `json:"targetWidth"`
	TargetHeight            int                         `json:"targetHeight"`
	EffectiveMode           string                      `json:"effectiveMode"`
	TotalCalls              int                         `json:"totalCalls"`
	StageCount              int                         `json:"stageCount"`
	EstimatedUpscaleFactor  float64                     `json:"estimatedUpscaleFactor"`
	PriceEstimate           *ResolvedModelPriceEstimate `json:"priceEstimate"`
	PriceEstimateText       string                      `json:"priceEstimateText"`
	Expansion               OutpaintExpansion           `json:"expansion"`
	OriginalRectInTarget    OutpaintRect                `json:"originalRectInTarget"`
	Reason                  string                      `json:"reason"`
	WillScaleForNativeLimit bool                        `json:"willScaleForNativeLimit"`
}

// ManagedLlmModel mirrors protocol.ts SerializedManagedLlmModel.
type ManagedLlmModel struct {
	ID             string `json:"id"`
	Label          string `json:"label"`
	SupportsVision bool   `json:"supportsVision"`
	Recommended    bool   `json:"recommended"`
	Enabled        bool   `json:"enabled"`
	Removable      bool   `json:"removable"`
}

// ManagedLlmProvider mirrors protocol.ts SerializedManagedLlmProvider.
type ManagedLlmProvider struct {
	ID                     string            `json:"id"`
	DisplayName            string            `json:"displayName"`
	Enabled                bool              `json:"enabled"`
	HasKey                 bool              `json:"hasKey"`
	KeySource              string            `json:"keySource"`
	BaseURL                string            `json:"baseUrl"`
	BaseURLPlaceholder     string            `json:"baseUrlPlaceholder"`
	RequiresBaseURL        bool              `json:"requiresBaseUrl"`
	OptionalBaseURL        bool              `json:"optionalBaseUrl"`
	SupportsModelDiscovery bool              `json:"supportsModelDiscovery"`
	APIKeyURL              string            `json:"apiKeyUrl"`
	IsDual                 bool              `json:"isDual"`
	Models                 []ManagedLlmModel `json:"models"`
}

// UnifiedSettingsState mirrors settings.getUnifiedState RPC result.
type UnifiedSettingsState struct {
	ProviderKeys         map[string]string               `json:"providerKeys"`
	AllImageModels       []SerializedModelSummary        `json:"allImageModels"`
	ComfyToken           string                          `json:"comfyToken"`
	ComfyRecords         []SerializedComfyWorkflowRecord `json:"comfyRecords"`
	LlmProviders         []ManagedLlmProvider            `json:"llmProviders"`
	PromptOptConfig      PromptOptimizationConfig        `json:"promptOptConfig"`
	PromptOptRecommended *RecommendedPromptOptCandidate  `json:"promptOptRecommended"`
	PromptOptResolved    struct {
		Ready        bool   `json:"ready"`
		ProviderID   string `json:"providerId,omitempty"`
		ProviderName string `json:"providerName,omitempty"`
		ModelID      string `json:"modelId,omitempty"`
		KeySource    string `json:"keySource,omitempty"`
	} `json:"promptOptResolved"`
}

// OptimizePromptResult mirrors protocol.ts OptimizePromptRpcResult.
type OptimizePromptResult struct {
	OK               bool   `json:"ok"`
	OptimizedPrompt  string `json:"optimizedPrompt,omitempty"`
	ProviderName     string `json:"providerName,omitempty"`
	ModelID          string `json:"modelId,omitempty"`
	UsedVisualContext bool  `json:"usedVisualContext,omitempty"`
	ForceEnglish     bool   `json:"forceEnglish,omitempty"`
	Code             string `json:"code,omitempty"`
	Message          string `json:"message,omitempty"`
}

// PendingAddRefImage carries an image sent from Task Center or Lightbox -> Create reference grid.
type PendingAddRefImage struct {
	Seq  int
	URL  string
	Name string
}

const (
	RunningHubSiteCN        = "cn"
	RunningHubSiteIntl      = "intl"
	RunningHubAPIKeyURLCN   = "https://www.runninghub.cn/enterprise-api/consumerApi"
	RunningHubAPIKeyURLIntl = "https://www.runninghub.ai/enterprise-api/consumerApi"
)

// NormalizeRunningHubSite normalizes site values to "cn" (default) or "intl".
func NormalizeRunningHubSite(site string) string {
	if strings.EqualFold(strings.TrimSpace(site), RunningHubSiteIntl) {
		return RunningHubSiteIntl
	}
	return RunningHubSiteCN
}

// RunningHubAPIKeyURL returns the API key console URL for the given site.
func RunningHubAPIKeyURL(site string) string {
	if NormalizeRunningHubSite(site) == RunningHubSiteIntl {
		return RunningHubAPIKeyURLIntl
	}
	return RunningHubAPIKeyURLCN
}

// RunningHubKeys mirrors the keys object returned by runninghub.* RPCs.
type RunningHubKeys struct {
	CN   string `json:"cn"`
	Intl string `json:"intl"`
}

// RunningHubEntry mirrors one AI App or Workflow entry returned by runninghub.* RPCs.
type RunningHubEntry struct {
	Key     string `json:"key"`
	Kind    string `json:"kind"` // "app" | "workflow"
	ID      string `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
	Error   string `json:"error,omitempty"`
}

// RunningHubState mirrors runninghub.getState and mutation RPC results.
type RunningHubState struct {
	Site    string            `json:"site"`
	Keys    RunningHubKeys    `json:"keys"`
	Entries []RunningHubEntry `json:"entries"`
	Message string            `json:"message,omitempty"`
}

// NormalizedSite returns the normalized site ("cn" or "intl").
func (s *RunningHubState) NormalizedSite() string {
	if s == nil {
		return RunningHubSiteCN
	}
	return NormalizeRunningHubSite(s.Site)
}

// KeyForSite returns the stored key string for the requested site.
func (s *RunningHubState) KeyForSite(site string) string {
	if s == nil {
		return ""
	}
	if NormalizeRunningHubSite(site) == RunningHubSiteIntl {
		return s.Keys.Intl
	}
	return s.Keys.CN
}

// RunningHubScalar unmarshals either a JSON string or JSON number into a trimmed string
// without losing numeric precision or failing on string/number type differences.
type RunningHubScalar string

func (v *RunningHubScalar) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*v = ""
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*v = RunningHubScalar(strings.TrimSpace(s))
		return nil
	}
	var num json.Number
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := dec.Decode(&num); err == nil {
		*v = RunningHubScalar(strings.TrimSpace(num.String()))
		return nil
	}
	*v = ""
	return nil
}

// Value returns the trimmed string value and whether a non-empty value is present.
func (v *RunningHubScalar) Value() (string, bool) {
	if v == nil {
		return "", false
	}
	s := strings.TrimSpace(string(*v))
	return s, s != ""
}

// RunningHubBalance mirrors runninghub.getBalance RPC result (missing fields omitted).
type RunningHubBalance struct {
	Site         string            `json:"site"`
	Points       *RunningHubScalar `json:"points,omitempty"`
	Coins        *RunningHubScalar `json:"coins,omitempty"`
	Money        *RunningHubScalar `json:"money,omitempty"`
	Currency     string            `json:"currency,omitempty"`
	RunningTasks *RunningHubScalar `json:"runningTasks,omitempty"`
}
