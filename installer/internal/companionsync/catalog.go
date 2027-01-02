package companionsync

import "strings"

// HiddenModelsPresetVersion must stay aligned with src/infrastructure/storage/index.ts.
const HiddenModelsPresetVersion = "2026-12-18"

const (
	RunningHubProviderID    = "runninghub"
	RunningHubIntlKeyID     = "runninghub-intl"
	RunningHubSitePrefKey   = "runninghub_site"
	RunningHubSiteCN        = "cn"
	RunningHubSiteIntl      = "intl"
	RunningHubPortalURLCN   = "https://www.runninghub.cn/enterprise-api/consumerApi"
	RunningHubPortalURLIntl = "https://www.runninghub.ai/enterprise-api/consumerApi"
)

// NormalizeRunningHubSite normalizes any site string to "cn" (default) or "intl".
func NormalizeRunningHubSite(site string) string {
	if strings.EqualFold(strings.TrimSpace(site), RunningHubSiteIntl) {
		return RunningHubSiteIntl
	}
	return RunningHubSiteCN
}

// RunningHubKeyProviderID returns the credential storage provider key ("runninghub" or "runninghub-intl").
func RunningHubKeyProviderID(site string) string {
	if NormalizeRunningHubSite(site) == RunningHubSiteIntl {
		return RunningHubIntlKeyID
	}
	return RunningHubProviderID
}

// RunningHubPortalURL returns the API key portal URL for the given RunningHub site.
func RunningHubPortalURL(site string) string {
	if NormalizeRunningHubSite(site) == RunningHubSiteIntl {
		return RunningHubPortalURLIntl
	}
	return RunningHubPortalURLCN
}

// ImageModelSpec describes a built-in cloud image model synced via prefs.json (hidden_models).
type ImageModelSpec struct {
	ID            string
	Name          string
	DefaultHidden bool
}

// LLMModelSpec describes a built-in prompt-optimization LLM model synced via prefs.json (llm_disabled_models).
type LLMModelSpec struct {
	ID          string
	Label       string
	Recommended bool
}

// CloudProviderSpec describes one built-in cloud provider shared between the Manager and PS Companion.
type CloudProviderSpec struct {
	ID             string
	Name           string
	ShortBadge     string
	PortalURL      string
	DefaultEnabled bool
	ImageModels    []ImageModelSpec
	LLMModels      []LLMModelSpec
}

var builtInProviders = []CloudProviderSpec{
	{
		ID:             "apimart",
		Name:           "APIMart",
		ShortBadge:     "A",
		PortalURL:      "https://apimart.ai/register?aff=cGPOZd",
		DefaultEnabled: true,
		ImageModels: []ImageModelSpec{
			{ID: "apimart-gpt-image-2-6", Name: "GPT Image 2.6"},
			{ID: "apimart-nano-banana-3", Name: "Nano Banana 3"},
			{ID: "apimart-seedream-5-5", Name: "Seedream 5.5"},
			{ID: "apimart-seedream-5-0-flash", Name: "Seedream 5.0 Flash"},
			{ID: "apimart-qwen-image-3-0", Name: "Qwen Image 3.0"},
			{ID: "apimart-z-image-turbo", Name: "Z-Image Turbo"},
			{ID: "apimart-grok-imagine-2-0", Name: "Grok Imagine 2.0"},
			{ID: "apimart-kling-image-4-0", Name: "Kling Image 4.0"},
			{ID: "apimart-minimax-h3-image", Name: "MiniMax H3 Image"},
			{ID: "apimart-flux-3-image", Name: "FLUX 3"},
			{ID: "apimart-mai-image-2-7", Name: "MAI Image 2.7"},
			{ID: "apimart-wan-2-7-image", Name: "Wan 2.7 Image"},
			{ID: "apimart-hy-image-3-5-preview", Name: "Hunyuan Image 3.5 Preview"},
			{ID: "apimart-muse-image", Name: "Muse Image"},
			{ID: "apimart-midjourney", Name: "Midjourney"},
			{ID: "apimart-gpt-image-2-5", Name: "GPT Image 2.5", DefaultHidden: true},
			{ID: "apimart-gpt-image-2", Name: "GPT Image 2", DefaultHidden: true},
			{ID: "apimart-nano-banana-2-1", Name: "Nano Banana 2.1", DefaultHidden: true},
			{ID: "apimart-nano-banana-2", Name: "Nano Banana 2", DefaultHidden: true},
			{ID: "apimart-nano-banana-2-lite", Name: "Nano Banana 2 Lite", DefaultHidden: true},
			{ID: "apimart-nano-banana-pro", Name: "Nano Banana Pro", DefaultHidden: true},
			{ID: "apimart-seedream-5-0-pro", Name: "Seedream 5.0 Pro", DefaultHidden: true},
			{ID: "apimart-seedream-5-0-lite", Name: "Seedream 5.0 Lite", DefaultHidden: true},
			{ID: "apimart-mai-image-2-6", Name: "MAI Image 2.6", DefaultHidden: true},
		},
		LLMModels: []LLMModelSpec{
			{ID: "deepseek-v4.1-flash", Label: "DeepSeek V4.1 Flash", Recommended: true},
			{ID: "gpt-6-luna", Label: "GPT-6 Luna", Recommended: true},
			{ID: "gemini-3.8-flash", Label: "Gemini 3.8 Flash", Recommended: true},
			{ID: "gpt-6.1-terra", Label: "GPT-6.1 Terra"},
			{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen"},
			{ID: "qwen4-max", Label: "Qwen4-Max"},
		},
	},
	{
		ID:             "kie",
		Name:           "KIE",
		ShortBadge:     "K",
		PortalURL:      "https://kie.ai?ref=eef20ef0b0595cad227d45b29c635f6c",
		DefaultEnabled: true,
		ImageModels: []ImageModelSpec{
			{ID: "kie-gpt-image-2-6", Name: "GPT Image 2.6"},
			{ID: "kie-nano-banana-3", Name: "Nano Banana 3"},
			{ID: "kie-seedream-5-5", Name: "Seedream 5.5"},
			{ID: "kie-seedream-5-0-flash", Name: "Seedream 5.0 Flash"},
			{ID: "kie-z-image-turbo", Name: "Z-Image-Turbo"},
			{ID: "kie-qwen-image-3-0", Name: "Qwen Image 3.0"},
			{ID: "kie-grok-imagine-2-0", Name: "Grok Imagine 2.0"},
			{ID: "kie-kling-image-4-0", Name: "Kling Image 4.0"},
			{ID: "kie-minimax-h3-image", Name: "MiniMax H3 Image"},
			{ID: "kie-flux-3-klein", Name: "FLUX 3 Klein"},
			{ID: "kie-gpt-image-2-5", Name: "GPT Image 2.5", DefaultHidden: true},
			{ID: "kie-gpt-image-2", Name: "GPT Image 2", DefaultHidden: true},
			{ID: "kie-nano-banana-2-1", Name: "Nano Banana 2.1", DefaultHidden: true},
			{ID: "kie-nano-banana-2", Name: "Nano Banana 2", DefaultHidden: true},
			{ID: "kie-nano-banana-2-lite", Name: "Nano Banana 2 Lite", DefaultHidden: true},
			{ID: "kie-nano-banana-pro", Name: "Nano Banana Pro", DefaultHidden: true},
			{ID: "kie-seedream-5-0-pro", Name: "Seedream 5.0 Pro", DefaultHidden: true},
			{ID: "kie-seedream-5-0-lite", Name: "Seedream 5.0 Lite", DefaultHidden: true},
			{ID: "kie-qwen-image-2-1", Name: "Qwen Image 2.1", DefaultHidden: true},
		},
		LLMModels: []LLMModelSpec{
			{ID: "deepseek-v4-1-flash", Label: "DeepSeek V4.1 Flash", Recommended: true},
			{ID: "gemini-3-8-flash", Label: "Gemini 3.8 Flash", Recommended: true},
			{ID: "gpt-6-1-terra", Label: "GPT-6.1 Terra"},
			{ID: "gemini-4-hydrogen", Label: "Gemini 4 Hydrogen"},
			{ID: "gpt-6-2-sol", Label: "GPT-6.2 Sol"},
		},
	},
	{
		ID:             "volcengine",
		Name:           "火山引擎",
		ShortBadge:     "火",
		PortalURL:      "https://console.volcengine.com/ark/region:cn-beijing/apiKey",
		DefaultEnabled: true,
		ImageModels: []ImageModelSpec{
			{ID: "volcengine-seedream-5-5", Name: "Seedream 5.5"},
			{ID: "volcengine-seedream-5-0-flash", Name: "Seedream 5.0 Flash"},
			{ID: "volcengine-seedream-5-0-pro", Name: "Seedream 5.0 Pro", DefaultHidden: true},
		},
		LLMModels: []LLMModelSpec{
			{ID: "doubao-seed-2-1-lite-260915", Label: "Doubao-Seed-2.1-Lite", Recommended: true},
			{ID: "doubao-seed-2-0-mini-260428", Label: "Doubao-Seed-2.0-Mini", Recommended: true},
			{ID: "deepseek-v4-1-flash-261214", Label: "DeepSeek V4.1 Flash (方舟)", Recommended: true},
			{ID: "glm-5-3-flash-260828", Label: "GLM-5.3-Flash (方舟)", Recommended: true},
			{ID: "doubao-seed-2-2-turbo-261215", Label: "Doubao-Seed-2.2-Turbo"},
			{ID: "doubao-seed-2-1-pro-260915", Label: "Doubao-Seed-2.1-Pro"},
		},
	},
	{
		ID:             "bailian",
		Name:           "阿里云百炼",
		ShortBadge:     "百",
		PortalURL:      "https://bailian.console.aliyun.com/?apiKey=1#/api-key",
		DefaultEnabled: true,
		ImageModels: []ImageModelSpec{
			{ID: "bailian-qwen-image-3-0", Name: "Qwen Image 3.0"},
			{ID: "bailian-z-image-turbo", Name: "Z-Image Turbo"},
			{ID: "bailian-kling-image-4-0", Name: "Kling Image 4.0"},
			{ID: "bailian-qwen-image-2-1", Name: "Qwen Image 2.1", DefaultHidden: true},
		},
		LLMModels: []LLMModelSpec{
			{ID: "qwen3.8-flash", Label: "Qwen3.8-Flash", Recommended: true},
			{ID: "qwen4-35b-a3b", Label: "Qwen4-35B-A3B", Recommended: true},
			{ID: "deepseek-v4.1-flash", Label: "DeepSeek V4.1 Flash (百炼)", Recommended: true},
			{ID: "MiniMax/MiniMax-M3.1-Flash", Label: "MiniMax-M3.1-Flash (百炼)", Recommended: true},
			{ID: "qwen3.8-omni-flash", Label: "Qwen3.8-Omni-Flash"},
			{ID: "qwen4-max", Label: "Qwen4-Max"},
		},
	},
	{
		ID:             "fal",
		Name:           "fal",
		ShortBadge:     "f",
		PortalURL:      "https://fal.ai/dashboard/keys",
		DefaultEnabled: true,
		ImageModels: []ImageModelSpec{
			{ID: "fal-gpt-image-2-6", Name: "GPT Image 2.6"},
			{ID: "fal-nano-banana-3", Name: "Nano Banana 3"},
			{ID: "fal-seedream-5-5", Name: "Seedream 5.5"},
			{ID: "fal-qwen-image-3-0", Name: "Qwen Image 3.0"},
			{ID: "fal-z-image-turbo", Name: "Z-Image Turbo"},
			{ID: "fal-grok-imagine-2-0", Name: "Grok Imagine 2.0"},
			{ID: "fal-kling-image-4-0", Name: "Kling Image 4.0"},
			{ID: "fal-minimax-h3-image", Name: "MiniMax H3 Image"},
			{ID: "fal-flux-3-1", Name: "FLUX 3.1"},
			{ID: "fal-mai-image-2-7", Name: "MAI Image 2.7"},
			{ID: "fal-ideogram-4-6", Name: "Ideogram 4.6"},
			{ID: "fal-krea-3", Name: "Krea 3"},
			{ID: "fal-recraft-v4-1-flash-v2", Name: "Recraft V4.1 Flash V2"},
			{ID: "fal-recraft-v4-1-vector", Name: "Recraft V4.1 Vector"},
			{ID: "fal-recraft-vectorize-pro", Name: "Recraft Vectorize Pro"},
			{ID: "fal-ideogram-vector", Name: "Ideogram Vector"},
			{ID: "fal-unlimited-svg", Name: "Unlimited SVG"},
			{ID: "fal-gpt-image-2-5", Name: "GPT Image 2.5", DefaultHidden: true},
			{ID: "fal-gpt-image-2", Name: "GPT Image 2", DefaultHidden: true},
			{ID: "fal-nano-banana-2-1", Name: "Nano Banana 2.1", DefaultHidden: true},
			{ID: "fal-nano-banana-2", Name: "Nano Banana 2", DefaultHidden: true},
			{ID: "fal-nano-banana-pro", Name: "Nano Banana Pro", DefaultHidden: true},
			{ID: "fal-seedream-5-0-pro", Name: "Seedream 5.0 Pro", DefaultHidden: true},
			{ID: "fal-seedream-5-0-lite", Name: "Seedream 5.0 Lite", DefaultHidden: true},
			{ID: "fal-flux-3", Name: "FLUX 3", DefaultHidden: true},
		},
		LLMModels: []LLMModelSpec{
			{ID: "deepseek/deepseek-v4.1-flash", Label: "DeepSeek V4.1 Flash", Recommended: true},
			{ID: "google/gemini-3.8-flash", Label: "Gemini 3.8 Flash", Recommended: true},
			{ID: "openai/gpt-6-luna", Label: "GPT-6 Luna", Recommended: true},
			{ID: "minimax/minimax-m3", Label: "MiniMax-M3"},
			{ID: "openai/gpt-6-sol", Label: "GPT-6 Sol"},
		},
	},
	{
		ID:             "grsai",
		Name:           "Grsai",
		ShortBadge:     "G",
		PortalURL:      "https://grsai.ai/zh/dashboard/api-keys",
		DefaultEnabled: true,
		ImageModels: []ImageModelSpec{
			{ID: "grsai-gpt-image-2-6", Name: "GPT Image 2.6"},
			{ID: "grsai-nano-banana-3", Name: "Nano Banana 3"},
			{ID: "grsai-gpt-image-2-5", Name: "GPT Image 2.5", DefaultHidden: true},
			{ID: "grsai-gpt-image-2", Name: "GPT Image 2", DefaultHidden: true},
			{ID: "grsai-nano-banana-2-1", Name: "Nano Banana 2.1", DefaultHidden: true},
			{ID: "grsai-nano-banana-2", Name: "Nano Banana 2", DefaultHidden: true},
			{ID: "grsai-nano-banana-2-lite", Name: "Nano Banana 2 Lite", DefaultHidden: true},
			{ID: "grsai-nano-banana-pro", Name: "Nano Banana Pro", DefaultHidden: true},
		},
		LLMModels: []LLMModelSpec{
			{ID: "gemini-3.5-flash-lite", Label: "Gemini 3.5 Flash-Lite", Recommended: true},
			{ID: "gemini-3.8-flash", Label: "Gemini 3.8 Flash", Recommended: true},
			{ID: "gemini-3.1-flash-lite", Label: "Gemini 3.1 Flash-Lite", Recommended: true},
			{ID: "gpt-6.2-sol", Label: "GPT-6.2 Sol"},
		},
	},
	{
		ID:             "modelscope",
		Name:           "魔搭 (ModelScope)",
		ShortBadge:     "M",
		PortalURL:      "https://modelscope.cn/my/myaccesstoken",
		DefaultEnabled: false,
		ImageModels: []ImageModelSpec{
			{ID: "modelscope-z-image-turbo", Name: "Z-Image-Turbo"},
			{ID: "modelscope-qwen-image-2512", Name: "Qwen Image 2512"},
			{ID: "modelscope-qwen-image-edit-2511", Name: "Qwen Image Edit 2511"},
		},
		LLMModels: []LLMModelSpec{
			{ID: "deepseek-ai/DeepSeek-V4.1-Flash-1214", Label: "DeepSeek V4.1 Flash", Recommended: true},
			{ID: "Qwen/Qwen4-35B-A3B", Label: "Qwen4-35B-A3B", Recommended: true},
			{ID: "Qwen/Qwen3.8-27B", Label: "Qwen3.8-27B", Recommended: true},
			{ID: "MiniMax/MiniMax-M3", Label: "MiniMax-M3"},
			{ID: "moonshotai/Kimi-K3.1-Pro", Label: "Kimi K3.1 Pro"},
		},
	},
	{
		ID:             RunningHubProviderID,
		Name:           "RunningHub",
		ShortBadge:     "R",
		PortalURL:      RunningHubPortalURLCN,
		DefaultEnabled: true,
	},
}

// CloudProviders returns the ordered built-in cloud provider catalog.
func CloudProviders() []CloudProviderSpec {
	out := make([]CloudProviderSpec, len(builtInProviders))
	for i, p := range builtInProviders {
		cp := p
		cp.ImageModels = append([]ImageModelSpec(nil), p.ImageModels...)
		cp.LLMModels = append([]LLMModelSpec(nil), p.LLMModels...)
		out[i] = cp
	}
	return out
}

// FindCloudProvider looks up a built-in cloud provider by ID.
func FindCloudProvider(id string) (CloudProviderSpec, bool) {
	for _, p := range builtInProviders {
		if p.ID == id {
			cp := p
			cp.ImageModels = append([]ImageModelSpec(nil), p.ImageModels...)
			cp.LLMModels = append([]LLMModelSpec(nil), p.LLMModels...)
			return cp, true
		}
	}
	return CloudProviderSpec{}, false
}

// DefaultHiddenImageModelIDs returns the default hidden model IDs aligned with ModelManager.
func DefaultHiddenImageModelIDs() []string {
	var out []string
	for _, p := range builtInProviders {
		for _, m := range p.ImageModels {
			if m.DefaultHidden {
				out = append(out, m.ID)
			}
		}
	}
	return out
}
