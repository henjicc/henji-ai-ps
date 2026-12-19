import {
  cancelLlmChatTask,
  discoverModels,
  parseModelProviderError,
  runLlmChatStream,
  type DiscoveredModelItem,
  type LlmApiProtocol,
  type LlmChatMessageDto,
  type LlmChatRequestDto,
  type LlmContentPart,
  type LlmReasoningConfig,
  type RuntimeContext,
  type Transport,
} from "@henjicc/ai-sdk/llm/streaming";
import {
  buildPromptOptimizationPlan,
  cleanOptimizedPromptOutput,
  type ConcreteLlmProviderId,
  type PromptGuideId,
  type PromptModelStyleId,
  type PromptOptimizationConfig,
  type PromptOptimizationReasoningEffort,
  type PromptOptimizationTargetContext,
} from "../../core/prompt-optimization";
import {
  getApiKey,
  getCustomLlmModels,
  getDisabledLlmModels,
  getEffectiveLlmApiKey,
  getLlmApiKey,
  getLlmProviderBaseUrl,
  getPromptOptimizationConfig,
  isLlmProviderEnabled,
  isProviderEnabled,
  KEY_REUSABLE_LLM_PROVIDERS,
  llmModelStorageKey,
  type StoredCustomLlmModel,
} from "../storage";
import { createRedactingLogger, type UxpLogSink } from "./logger";
import { createUxpTransport, type UxpFetch } from "./runtime";

export interface PromptOptRecommendedModel {
  id: string;
  label: string;
  supportsVision: boolean;
  /** Low-cost, vision-capable Flash/Lite tier recommended for prompt polish. */
  recommended?: boolean;
}

export interface PromptOptProviderPresetSummary {
  id: ConcreteLlmProviderId;
  displayName: string;
  defaultModelId: string;
  recommendedModels: PromptOptRecommendedModel[];
  apiKeyUrl: string;
  baseUrlPlaceholder: string;
  supportsKeyReuse: boolean;
  requiresBaseUrl: boolean;
  optionalBaseUrl: boolean;
  supportsModelDiscovery: boolean;
}

export type PromptOptResolutionFailureReason =
  | "not_configured"
  | "missing_api_key"
  | "missing_base_url"
  | "missing_model";

export interface ResolvedPromptOptTarget {
  ok: true;
  providerId: ConcreteLlmProviderId;
  providerName: string;
  modelId: string;
  baseUrl?: string;
  /** Optional explicit protocol override; omitted for built-in presets so SDK auto-selects Chat/Responses/Gemini. */
  apiProtocol?: LlmApiProtocol;
  apiKey: string;
  keySource: "dedicated" | "reused";
  supportsVision: boolean;
  /** True when the model is not in the curated table and may reject `image_url`. */
  unverifiedVision: boolean;
}

export interface UnresolvedPromptOptTarget {
  ok: false;
  reason: PromptOptResolutionFailureReason;
  providerId?: ConcreteLlmProviderId;
}

export type PromptOptTargetResolution =
  | ResolvedPromptOptTarget
  | UnresolvedPromptOptTarget;

export interface PromptOptimizationRuntimeDeps {
  fetcher?: UxpFetch;
  readLlmCredential?: (
    providerId: ConcreteLlmProviderId,
  ) => Promise<{
    apiKey: string | null;
    source: "dedicated" | "reused" | "none";
  }>;
  readDedicatedLlmKey?: (providerId: string) => Promise<string | null>;
  readMainApiKey?: (providerId: string) => Promise<string | null>;
  isMainProviderEnabled?: (providerId: string) => boolean;
  isLlmProviderEnabled?: (providerId: ConcreteLlmProviderId) => boolean;
  readProviderBaseUrl?: (providerId: ConcreteLlmProviderId) => string;
  readDisabledModels?: () => string[];
  readCustomModels?: (
    providerId: ConcreteLlmProviderId,
  ) => StoredCustomLlmModel[];
  logSink?: UxpLogSink;
}

export interface ManagedLlmModelSummary {
  id: string;
  label: string;
  supportsVision: boolean;
  recommended: boolean;
  enabled: boolean;
  removable: boolean;
}

export interface ManagedLlmProviderSummary {
  id: ConcreteLlmProviderId;
  displayName: string;
  enabled: boolean;
  hasKey: boolean;
  keySource: "dedicated" | "reused" | "none";
  baseUrl: string;
  baseUrlPlaceholder: string;
  requiresBaseUrl: boolean;
  optionalBaseUrl: boolean;
  supportsModelDiscovery: boolean;
  apiKeyUrl: string;
  isDual: boolean;
  models: ManagedLlmModelSummary[];
}

export interface RecommendedPromptOptCandidate {
  providerId: ConcreteLlmProviderId;
  providerName: string;
  modelId: string;
  modelLabel: string;
  supportsVision: boolean;
  recommended: boolean;
  baseUrl: string;
}

export interface OptimizePromptRunInput {
  requestId: string;
  prompt: string;
  target: PromptOptimizationTargetContext;
  /** Optional ordered visual context data URLs (`data:image/...` or `https://...`). */
  visualImages?: readonly string[];
  configOverride?: PromptOptimizationConfig;
  onToken?: (delta: string, accumulated: string) => void;
}

export interface OptimizePromptRunResult {
  optimizedPrompt: string;
  providerId: ConcreteLlmProviderId;
  providerName: string;
  modelId: string;
  usedVisualContext: boolean;
  taskGuide: PromptGuideId;
  styleGuide?: PromptModelStyleId;
  forceEnglish: boolean;
}

interface CuratedProviderSpec {
  id: ConcreteLlmProviderId;
  displayName: string;
  defaultModelId: string;
  recommendedModels: readonly PromptOptRecommendedModel[];
  apiKeyUrl: string;
  baseUrlPlaceholder: string;
  discoveryProtocol: LlmApiProtocol;
  requiresBaseUrl?: boolean;
  optionalBaseUrl?: boolean;
  supportsModelDiscovery?: boolean;
}

/**
 * Curated LLM provider catalog aligned with `@henjicc/ai-sdk@0.26.1` without
 * importing the full `@henjicc/ai-sdk/llm` barrel (which pulls non-UXP AI SDK
 * adapters). Actual request formatting, reasoning translation, multi-origin
 * failover (APIMart / Grsai), SSE streaming, and model discovery all delegate
 * to `@henjicc/ai-sdk/llm/streaming`.
 *
 * Note: `runLlmChatStream` supports OpenAI Chat Completions, OpenAI Responses,
 * and Google Gemini (not `anthropic-messages`), so `claude-*` models on APIMart
 * and KIE are intentionally excluded here.
 */
const CURATED_PROVIDERS: readonly CuratedProviderSpec[] = [
  {
    id: "apimart",
    displayName: "APIMart",
    defaultModelId: "deepseek-v4.1-flash",
    recommendedModels: [
      {
        id: "deepseek-v4.1-flash",
        label: "DeepSeek V4.1 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gpt-6-luna",
        label: "GPT-6 Luna",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gemini-3.8-flash",
        label: "Gemini 3.8 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        supportsVision: true,
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        supportsVision: true,
      },
      {
        id: "qwen4-max",
        label: "Qwen4-Max",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://apimart.ai/register?aff=cGPOZd",
    baseUrlPlaceholder: "https://api.apimart.ai/v1",
    discoveryProtocol: "openai-compatible",
    optionalBaseUrl: true,
  },
  {
    id: "kie",
    displayName: "KIE",
    defaultModelId: "deepseek-v4-1-flash",
    recommendedModels: [
      {
        id: "deepseek-v4-1-flash",
        label: "DeepSeek V4.1 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gemini-3-8-flash",
        label: "Gemini 3.8 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gpt-6-1-terra",
        label: "GPT-6.1 Terra",
        supportsVision: true,
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        supportsVision: true,
      },
      {
        id: "gpt-6-2-sol",
        label: "GPT-6.2 Sol",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://kie.ai?ref=eef20ef0b0595cad227d45b29c635f6c",
    baseUrlPlaceholder: "https://api.kie.ai",
    discoveryProtocol: "openai-responses",
  },
  {
    id: "volcengine",
    displayName: "火山引擎（豆包）",
    defaultModelId: "doubao-seed-2-1-lite-260915",
    recommendedModels: [
      {
        id: "doubao-seed-2-1-lite-260915",
        label: "Doubao-Seed-2.1-Lite",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "doubao-seed-2-0-mini-260428",
        label: "Doubao-Seed-2.0-Mini",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "deepseek-v4-1-flash-261214",
        label: "DeepSeek V4.1 Flash (方舟)",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "glm-5-3-flash-260828",
        label: "GLM-5.3-Flash (方舟)",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "doubao-seed-2-2-turbo-261215",
        label: "Doubao-Seed-2.2-Turbo",
        supportsVision: true,
      },
      {
        id: "doubao-seed-2-1-pro-260915",
        label: "Doubao-Seed-2.1-Pro",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://console.volcengine.com/ark/region:cn-beijing/apiKey",
    baseUrlPlaceholder: "https://ark.cn-beijing.volces.com/api/v3",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "bailian",
    displayName: "阿里云百炼（Qwen）",
    defaultModelId: "qwen3.8-flash",
    recommendedModels: [
      {
        id: "qwen3.8-flash",
        label: "Qwen3.8-Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "qwen4-35b-a3b",
        label: "Qwen4-35B-A3B",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "deepseek-v4.1-flash",
        label: "DeepSeek V4.1 Flash (百炼)",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "MiniMax/MiniMax-M3.1-Flash",
        label: "MiniMax-M3.1-Flash (百炼)",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "qwen3.8-omni-flash",
        label: "Qwen3.8-Omni-Flash",
        supportsVision: true,
      },
      {
        id: "qwen4-max",
        label: "Qwen4-Max",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://bailian.console.aliyun.com/?apiKey=1#/api-key",
    baseUrlPlaceholder: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    discoveryProtocol: "openai-compatible",
    optionalBaseUrl: true,
  },
  {
    id: "grsai",
    displayName: "Grsai",
    defaultModelId: "gemini-3.5-flash-lite",
    recommendedModels: [
      {
        id: "gemini-3.5-flash-lite",
        label: "Gemini 3.5 Flash-Lite",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gemini-3.8-flash",
        label: "Gemini 3.8 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gemini-3.1-flash-lite",
        label: "Gemini 3.1 Flash-Lite",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gpt-6.2-sol",
        label: "GPT-6.2 Sol",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://grsai.com/zh/dashboard/api-keys",
    baseUrlPlaceholder: "https://grsaiapi.com/v1",
    discoveryProtocol: "openai-compatible",
    optionalBaseUrl: true,
    supportsModelDiscovery: false,
  },
  {
    id: "modelscope",
    displayName: "魔搭（ModelScope）",
    defaultModelId: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    recommendedModels: [
      {
        id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
        label: "DeepSeek V4.1 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "Qwen/Qwen4-35B-A3B",
        label: "Qwen4-35B-A3B",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "Qwen/Qwen3.8-27B",
        label: "Qwen3.8-27B",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "MiniMax/MiniMax-M3",
        label: "MiniMax-M3",
        supportsVision: true,
      },
      {
        id: "moonshotai/Kimi-K3.1-Pro",
        label: "Kimi K3.1 Pro",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://modelscope.cn/my/myaccesstoken",
    baseUrlPlaceholder: "https://api-inference.modelscope.cn/v1",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "fal",
    displayName: "fal",
    defaultModelId: "deepseek/deepseek-v4.1-flash",
    recommendedModels: [
      {
        id: "deepseek/deepseek-v4.1-flash",
        label: "DeepSeek V4.1 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "google/gemini-3.8-flash",
        label: "Gemini 3.8 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "openai/gpt-6-luna",
        label: "GPT-6 Luna",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "minimax/minimax-m3",
        label: "MiniMax-M3",
        supportsVision: true,
      },
      {
        id: "openai/gpt-6-sol",
        label: "GPT-6 Sol",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://fal.ai/dashboard/keys",
    baseUrlPlaceholder: "https://fal.run/openrouter/router/openai/v1",
    discoveryProtocol: "openai-compatible",
    supportsModelDiscovery: false,
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    defaultModelId: "deepseek-flash",
    recommendedModels: [
      {
        id: "deepseek-flash",
        label: "DeepSeek V4.1 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "deepseek-v4-pro",
        label: "DeepSeek V4 Pro",
        supportsVision: false,
      },
    ],
    apiKeyUrl: "https://platform.deepseek.com/api_keys",
    baseUrlPlaceholder: "https://api.deepseek.com",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "google-ai-studio",
    displayName: "Google AI Studio（Gemini）",
    defaultModelId: "gemini-3.5-flash-lite",
    recommendedModels: [
      {
        id: "gemini-3.5-flash-lite",
        label: "Gemini 3.5 Flash-Lite",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gemini-3.8-flash",
        label: "Gemini 3.8 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        supportsVision: true,
      },
      {
        id: "gemini-helium",
        label: "Gemini Helium",
        supportsVision: true,
      },
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://aistudio.google.com/apikey",
    baseUrlPlaceholder: "https://generativelanguage.googleapis.com/v1beta",
    discoveryProtocol: "google-gemini",
  },
  {
    id: "bigmodel",
    displayName: "智谱 GLM",
    defaultModelId: "glm-5.3-flash",
    recommendedModels: [
      {
        id: "glm-5.3-flash",
        label: "GLM-5.3-Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "glm-5.3-flashx",
        label: "GLM-5.3-FlashX",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "glm-5v-turbo",
        label: "GLM-5V-Turbo",
        supportsVision: true,
      },
      {
        id: "glm-5.4",
        label: "GLM-5.4",
        supportsVision: true,
      },
      {
        id: "glm-5.3",
        label: "GLM-5.3",
        supportsVision: false,
      },
    ],
    apiKeyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
    baseUrlPlaceholder: "https://open.bigmodel.cn/api/paas/v4",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "siliconflow",
    displayName: "硅基流动",
    defaultModelId: "deepseek-ai/DeepSeek-V4.1-Flash",
    recommendedModels: [
      {
        id: "deepseek-ai/DeepSeek-V4.1-Flash",
        label: "DeepSeek-V4.1-Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "zai-org/GLM-5.3-Flash",
        label: "GLM-5.3-Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "Qwen/Qwen3.8-27B",
        label: "Qwen3.8-27B",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "deepseek-ai/DeepSeek-V4-Pro",
        label: "DeepSeek-V4-Pro",
        supportsVision: false,
      },
    ],
    apiKeyUrl: "https://cloud.siliconflow.cn/account/ak",
    baseUrlPlaceholder: "https://api.siliconflow.cn/v1",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "mimo",
    displayName: "小米 MiMo",
    defaultModelId: "mimo-v2.6-flash",
    recommendedModels: [
      {
        id: "mimo-v2.6-flash",
        label: "MiMo-V2.6-Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "mimo-v2.6-pro",
        label: "MiMo-V2.6-Pro",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://platform.xiaomimimo.com/#/console/api-keys",
    baseUrlPlaceholder: "https://api.xiaomimimo.com/v1",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "minimax",
    displayName: "MiniMax",
    defaultModelId: "MiniMax-M3.1-Flash",
    recommendedModels: [
      {
        id: "MiniMax-M3.1-Flash",
        label: "MiniMax-M3.1-Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "DeepSeek-Flash",
        label: "DeepSeek V4.1 Flash",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "MiniMax-M3",
        label: "MiniMax-M3",
        supportsVision: true,
      },
      {
        id: "MiniMax-M4",
        label: "MiniMax-M4",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    baseUrlPlaceholder: "https://api.minimax.cn/v1",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "kimi",
    displayName: "Kimi（月之暗面）",
    defaultModelId: "kimi-k3",
    recommendedModels: [
      {
        id: "kimi-k3",
        label: "Kimi K3",
        supportsVision: true,
      },
      {
        id: "kimi-k3.1-pro",
        label: "Kimi K3.1 Pro",
        supportsVision: true,
      },
      {
        id: "kimi-k3.1-pro-highspeed",
        label: "Kimi K3.1 Pro Highspeed",
        supportsVision: true,
      },
    ],
    apiKeyUrl: "https://platform.moonshot.cn/console/api-keys",
    baseUrlPlaceholder: "https://api.moonshot.cn/v1",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "groq",
    displayName: "GroqCloud",
    defaultModelId: "qwen/qwen3.8-27b",
    recommendedModels: [
      {
        id: "qwen/qwen3.8-27b",
        label: "Qwen3.8-27B",
        supportsVision: true,
        recommended: true,
      },
      {
        id: "openai/gpt-oss-20b",
        label: "GPT-OSS 20B",
        supportsVision: false,
      },
      {
        id: "openai/gpt-oss-120b",
        label: "GPT-OSS 120B",
        supportsVision: false,
      },
    ],
    apiKeyUrl: "https://console.groq.com/keys",
    baseUrlPlaceholder: "https://api.groq.com/openai/v1",
    discoveryProtocol: "openai-compatible",
  },
  {
    id: "custom",
    displayName: "自定义 OpenAI 兼容",
    defaultModelId: "",
    recommendedModels: [],
    apiKeyUrl: "",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    discoveryProtocol: "openai-compatible",
    requiresBaseUrl: true,
  },
];

const CURATED_BY_ID = new Map<ConcreteLlmProviderId, CuratedProviderSpec>(
  CURATED_PROVIDERS.map((spec) => [spec.id, spec]),
);

/**
 * Vision-first, cost-first provider priority when recommending models or
 * resolving explicit `auto` mode: favors DeepSeek Flash, Gemini Flash, and
 * other low-cost Flash/Lite tiers with image input support.
 */
export const AUTO_LLM_PROVIDER_ORDER: readonly ConcreteLlmProviderId[] = [
  "deepseek",
  "google-ai-studio",
  "apimart",
  "kie",
  "grsai",
  "bigmodel",
  "mimo",
  "siliconflow",
  "modelscope",
  "fal",
  "volcengine",
  "bailian",
  "minimax",
  "groq",
  "kimi",
  "custom",
];

const AUTO_REUSABLE_PROVIDER_ORDER: readonly ConcreteLlmProviderId[] = [
  "apimart",
  "kie",
  "grsai",
  "volcengine",
  "bailian",
  "modelscope",
  "fal",
];

export const DEFAULT_PROMPT_OPT_REASONING = {
  enabled: true,
  effort: "medium",
} as const;

export function resolvePromptOptReasoningConfig(
  effort?: PromptOptimizationReasoningEffort,
): LlmReasoningConfig {
  if (effort === "off") {
    return { enabled: false, effort: "medium" };
  }
  if (effort === "low" || effort === "medium" || effort === "high") {
    return { enabled: true, effort };
  }
  return { ...DEFAULT_PROMPT_OPT_REASONING };
}

const DEFAULT_OPTIMIZE_TIMEOUT_MS = 60_000;
const DEFAULT_OPTIMIZE_MAX_OUTPUT_TOKENS = 8_192;
const MAX_VISUAL_IMAGES = 4;

const activeOptimizeTasks = new Map<
  string,
  { controller: AbortController; sdkTaskId: string }
>();

/**
 * Polyfill `AbortSignal.prototype.throwIfAborted` for UXP runtimes that omit it.
 */
function ensureAbortSignalThrowIfAborted(): void {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.prototype.throwIfAborted !== "function"
  ) {
    AbortSignal.prototype.throwIfAborted = function throwIfAborted() {
      if (this.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
    };
  }
}

/**
 * Ensure `response.body.getReader()` is available even on UXP `fetch` builds
 * that return a Response without a standard Web Streams `ReadableStream`.
 */
export function ensureStreamReadableResponse(response: Response): Response {
  const body = response.body as
    | { getReader?: () => ReadableStreamDefaultReader<Uint8Array> }
    | null
    | undefined;
  if (body && typeof body.getReader === "function") {
    return response;
  }

  let consumed = false;
  const fallbackBody = {
    getReader() {
      return {
        async read(): Promise<ReadableStreamReadResult<Uint8Array>> {
          if (consumed) {
            return { done: true, value: undefined };
          }
          consumed = true;
          const buffer = await response.arrayBuffer();
          return { done: false, value: new Uint8Array(buffer) };
        },
        async cancel(): Promise<void> {
          consumed = true;
        },
        releaseLock(): void {
          // no-op for synthetic single-chunk reader
        },
      };
    },
  };

  return new Proxy(response, {
    get(target, prop, receiver) {
      if (prop === "body") return fallbackBody;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function createLlmTransport(fetcher: UxpFetch): Transport {
  // Reuse UXP multipart serialization so SDK LLM media preprocessors
  // (APIMart / KIE / Fal / ModelScope) send valid FormData bodies when
  // visual context thumbnails are attached in Photoshop.
  const baseTransport = createUxpTransport(fetcher);
  return {
    async fetch(url, init) {
      const response = await baseTransport.fetch(url, init);
      return ensureStreamReadableResponse(response);
    },
  };
}

function createLlmRuntimeContext(
  providerId: ConcreteLlmProviderId,
  apiKey: string,
  deps?: PromptOptimizationRuntimeDeps,
): RuntimeContext {
  const fetcher: UxpFetch =
    deps?.fetcher ?? ((url, init) => globalThis.fetch(url, init));
  const readMain = deps?.readMainApiKey ?? getApiKey;
  return {
    transport: createLlmTransport(fetcher),
    credentials: {
      async get(scope, requestedProviderId) {
        const reqPid = requestedProviderId?.trim().toLowerCase();
        if (scope === "llm" || !reqPid || reqPid === providerId) {
          return apiKey || undefined;
        }
        try {
          return (await readMain(reqPid))?.trim() || undefined;
        } catch {
          return undefined;
        }
      },
    },
    media: {
      async read() {
        throw new Error(
          "Local file media reading is not used for prompt optimization",
        );
      },
    },
    logger: deps?.logSink ? createRedactingLogger(deps.logSink) : undefined,
  };
}

export function formatPromptOptimizationError(
  error: unknown,
  fallback: string,
): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const parsed = parseModelProviderError(raw);
  if (parsed) {
    const detail = parsed.status
      ? `HTTP ${parsed.status}`
      : parsed.code || undefined;
    return detail ? `${parsed.message}（${detail}）` : parsed.message;
  }
  return raw.trim() || fallback;
}

export function getPromptOptimizationProviderPresets(): PromptOptProviderPresetSummary[] {
  return CURATED_PROVIDERS.map((spec) => ({
    id: spec.id,
    displayName: spec.displayName,
    defaultModelId: spec.defaultModelId,
    recommendedModels: [...spec.recommendedModels],
    apiKeyUrl: spec.apiKeyUrl,
    baseUrlPlaceholder: spec.baseUrlPlaceholder,
    supportsKeyReuse: KEY_REUSABLE_LLM_PROVIDERS.has(spec.id),
    requiresBaseUrl: Boolean(spec.requiresBaseUrl),
    optionalBaseUrl: Boolean(spec.optionalBaseUrl),
    supportsModelDiscovery: spec.supportsModelDiscovery !== false,
  }));
}

function buildModelsForProvider(
  spec: CuratedProviderSpec,
  disabledSet: ReadonlySet<string>,
  customModels: readonly StoredCustomLlmModel[],
): ManagedLlmModelSummary[] {
  const seen = new Set<string>();
  const models: ManagedLlmModelSummary[] = [];

  for (const item of spec.recommendedModels) {
    seen.add(item.id.toLowerCase());
    models.push({
      id: item.id,
      label: item.label,
      supportsVision: item.supportsVision,
      recommended: Boolean(item.recommended),
      enabled: !disabledSet.has(llmModelStorageKey(spec.id, item.id)),
      removable: false,
    });
  }

  for (const custom of customModels) {
    const key = custom.id.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    models.push({
      id: custom.id.trim(),
      label: custom.label.trim() || custom.id.trim(),
      supportsVision: custom.supportsVision !== false,
      recommended: false,
      enabled: !disabledSet.has(llmModelStorageKey(spec.id, custom.id)),
      removable: true,
    });
  }

  return models;
}

export async function listManagedLlmProviders(
  deps?: PromptOptimizationRuntimeDeps,
): Promise<ManagedLlmProviderSummary[]> {
  const readEffective = deps?.readLlmCredential ?? getEffectiveLlmApiKey;
  const checkLlmEnabled = deps?.isLlmProviderEnabled ?? isLlmProviderEnabled;
  const readBaseUrl = deps?.readProviderBaseUrl ?? getLlmProviderBaseUrl;
  const readDisabled = deps?.readDisabledModels ?? getDisabledLlmModels;
  const readCustom = deps?.readCustomModels ?? getCustomLlmModels;
  const disabledSet = new Set(readDisabled());

  return Promise.all(
    CURATED_PROVIDERS.map(async (spec) => {
      const cred = await readEffective(spec.id);
      const models = buildModelsForProvider(
        spec,
        disabledSet,
        readCustom(spec.id),
      );
      const hasKey = Boolean(cred.apiKey?.trim());
      return {
        id: spec.id,
        displayName: spec.displayName,
        enabled: hasKey && checkLlmEnabled(spec.id),
        hasKey,
        keySource: cred.source,
        baseUrl: readBaseUrl(spec.id),
        baseUrlPlaceholder: spec.baseUrlPlaceholder,
        requiresBaseUrl: Boolean(spec.requiresBaseUrl),
        optionalBaseUrl: Boolean(spec.optionalBaseUrl),
        supportsModelDiscovery: spec.supportsModelDiscovery !== false,
        apiKeyUrl: spec.apiKeyUrl,
        isDual: KEY_REUSABLE_LLM_PROVIDERS.has(spec.id),
        models,
      };
    }),
  );
}

/**
 * Pick the best ready model across configured & enabled LLM providers:
 * strictly prioritizes vision-capable recommended Flash/Lite models,
 * then other vision-capable models, then text-only models.
 */
export function findRecommendedPromptOptCandidate(
  providers: readonly ManagedLlmProviderSummary[],
): RecommendedPromptOptCandidate | null {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const ordered = AUTO_LLM_PROVIDER_ORDER.map((id) => byId.get(id)).filter(
    (p): p is ManagedLlmProviderSummary =>
      Boolean(p && p.enabled && p.hasKey && (!p.requiresBaseUrl || p.baseUrl.trim())),
  );

  const pickTier = (
    predicate: (model: ManagedLlmModelSummary) => boolean,
  ): RecommendedPromptOptCandidate | null => {
    for (const p of ordered) {
      const match = p.models.find((m) => m.enabled && predicate(m));
      if (match) {
        return {
          providerId: p.id,
          providerName: p.displayName,
          modelId: match.id,
          modelLabel: match.label,
          supportsVision: match.supportsVision,
          recommended: match.recommended,
          baseUrl: p.baseUrl,
        };
      }
    }
    return null;
  };

  return (
    pickTier((m) => m.recommended && m.supportsVision) ??
    pickTier((m) => m.supportsVision) ??
    pickTier(() => true)
  );
}

export async function resolveEffectivePromptOptimizationTarget(
  config: PromptOptimizationConfig = getPromptOptimizationConfig(),
  deps?: PromptOptimizationRuntimeDeps,
): Promise<PromptOptTargetResolution> {
  const readEffective = deps?.readLlmCredential ?? getEffectiveLlmApiKey;
  const readDedicated = deps?.readDedicatedLlmKey ?? getLlmApiKey;
  const readMain = deps?.readMainApiKey ?? getApiKey;
  const checkMainEnabled = deps?.isMainProviderEnabled ?? isProviderEnabled;
  const safeCall = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  const checkLlmEnabled =
    deps?.isLlmProviderEnabled ??
    ((pid: ConcreteLlmProviderId) =>
      KEY_REUSABLE_LLM_PROVIDERS.has(pid)
        ? safeCall(() => checkMainEnabled(pid), true)
        : safeCall(() => isLlmProviderEnabled(pid), true));
  const readBaseUrl =
    deps?.readProviderBaseUrl ??
    ((pid: ConcreteLlmProviderId) => {
      if (config.providerId === pid && config.baseUrl.trim()) {
        return config.baseUrl.trim();
      }
      return safeCall(() => getLlmProviderBaseUrl(pid), "");
    });
  const disabledSet = new Set(
    deps?.readDisabledModels
      ? deps.readDisabledModels()
      : safeCall(() => getDisabledLlmModels(), []),
  );
  const readCustom =
    deps?.readCustomModels ??
    ((pid: ConcreteLlmProviderId) =>
      safeCall(() => getCustomLlmModels(pid), []));

  const pickPreferredEnabledModel = (
    spec: CuratedProviderSpec,
  ): ManagedLlmModelSummary | null => {
    const models = buildModelsForProvider(
      spec,
      disabledSet,
      readCustom(spec.id),
    ).filter((m) => m.enabled);
    if (models.length === 0) return null;
    if (spec.defaultModelId) {
      const preferred = models.find(
        (m) =>
          m.id.toLowerCase() === spec.defaultModelId.toLowerCase() &&
          m.supportsVision,
      );
      if (preferred) return preferred;
    }
    const recommendedVision = models.find(
      (m) => m.recommended && m.supportsVision,
    );
    if (recommendedVision) return recommendedVision;
    const anyVision = models.find((m) => m.supportsVision);
    if (anyVision) return anyVision;
    if (spec.defaultModelId) {
      const defaultNonVision = models.find(
        (m) => m.id.toLowerCase() === spec.defaultModelId.toLowerCase(),
      );
      if (defaultNonVision) return defaultNonVision;
    }
    return models[0];
  };

  const buildResolved = (
    providerId: ConcreteLlmProviderId,
    modelId: string,
    baseUrl: string | undefined,
    apiKey: string,
    keySource: "dedicated" | "reused",
  ): ResolvedPromptOptTarget => {
    const spec = CURATED_BY_ID.get(providerId)!;
    const known = spec.recommendedModels.find(
      (item) => item.id.toLowerCase() === modelId.trim().toLowerCase(),
    );
    const supportsVision = known ? known.supportsVision : true;
    const unverifiedVision = !known;
    return {
      ok: true,
      providerId,
      providerName: spec.displayName,
      modelId,
      baseUrl: baseUrl?.trim() || undefined,
      apiProtocol: providerId === "custom" ? "openai-compatible" : undefined,
      apiKey,
      keySource,
      supportsVision,
      unverifiedVision,
    };
  };

  if (config.providerId === "none") {
    return { ok: false, reason: "not_configured" };
  }

  if (config.providerId === "auto") {
    // 1. Prefer low-cost vision-capable Flash/Lite providers with a dedicated LLM key.
    let dedicatedFallback: ResolvedPromptOptTarget | null = null;
    for (const providerId of AUTO_LLM_PROVIDER_ORDER) {
      const spec = CURATED_BY_ID.get(providerId);
      if (!spec || !checkLlmEnabled(spec.id)) continue;
      const dedicated = (await readDedicated(spec.id))?.trim();
      if (!dedicated) continue;
      const effectiveBaseUrl = readBaseUrl(spec.id) || config.baseUrl.trim();
      if (spec.id === "custom") {
        const pickedCustom =
          config.modelId.trim() || pickPreferredEnabledModel(spec)?.id;
        if (effectiveBaseUrl && pickedCustom) {
          const candidate = buildResolved(
            "custom",
            pickedCustom,
            effectiveBaseUrl,
            dedicated,
            "dedicated",
          );
          if (candidate.supportsVision) return candidate;
          if (!dedicatedFallback) dedicatedFallback = candidate;
        }
        continue;
      }
      const picked = pickPreferredEnabledModel(spec);
      if (!picked) continue;
      const candidate = buildResolved(
        spec.id,
        picked.id,
        spec.optionalBaseUrl && effectiveBaseUrl ? effectiveBaseUrl : undefined,
        dedicated,
        "dedicated",
      );
      if (candidate.supportsVision) return candidate;
      if (!dedicatedFallback) dedicatedFallback = candidate;
    }

    // 2. Otherwise reuse an existing enabled dual-provider key (vision-first, cost-first).
    let reusedFallback: ResolvedPromptOptTarget | null = null;
    for (const reusableId of AUTO_REUSABLE_PROVIDER_ORDER) {
      if (!checkMainEnabled(reusableId)) continue;
      const mainKey = (await readMain(reusableId))?.trim();
      if (!mainKey) continue;
      const spec = CURATED_BY_ID.get(reusableId);
      if (!spec) continue;
      const picked = pickPreferredEnabledModel(spec);
      if (!picked) continue;
      const effectiveBaseUrl = readBaseUrl(reusableId) || config.baseUrl.trim();
      const candidate = buildResolved(
        reusableId,
        picked.id,
        spec.optionalBaseUrl && effectiveBaseUrl ? effectiveBaseUrl : undefined,
        mainKey,
        "reused",
      );
      if (candidate.supportsVision) return candidate;
      if (!reusedFallback) reusedFallback = candidate;
    }

    return dedicatedFallback ?? reusedFallback ?? { ok: false, reason: "not_configured" };
  }

  const providerId = config.providerId;
  const spec = CURATED_BY_ID.get(providerId);
  if (!spec) {
    return { ok: false, reason: "not_configured" };
  }

  const effectiveBaseUrl =
    (config.baseUrl.trim() || readBaseUrl(providerId)).trim() || undefined;
  if (spec.requiresBaseUrl && !effectiveBaseUrl) {
    return { ok: false, reason: "missing_base_url", providerId };
  }

  const modelId =
    config.modelId.trim() ||
    pickPreferredEnabledModel(spec)?.id ||
    spec.defaultModelId;
  if (!modelId) {
    return { ok: false, reason: "missing_model", providerId };
  }

  const cred = await readEffective(providerId);
  if (!cred.apiKey || cred.source === "none") {
    return { ok: false, reason: "missing_api_key", providerId };
  }

  return buildResolved(
    providerId,
    modelId,
    spec.requiresBaseUrl || spec.optionalBaseUrl ? effectiveBaseUrl : undefined,
    cred.apiKey,
    cred.source,
  );
}

function isLikelyVisionUnsupportedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /(?:image_url|input_image|multimodal|vision|does not support image|unsupported content|invalid content type|images? (?:are |is )?not supported|cannot read image)/i.test(
    msg,
  );
}

function buildUserMessageContent(
  userPrompt: string,
  modelId: string,
  images: readonly string[],
): string | LlmContentPart[] {
  if (images.length > 0) {
    return [
      { type: "text", text: userPrompt },
      ...images.map<LlmContentPart>((url) => ({
        type: "image_url",
        imageUrl: { url, detail: "low" },
      })),
    ];
  }
  // qwen3.8-max requires multimodal content array even for text-only chat messages.
  if (modelId.trim().toLowerCase().startsWith("qwen3.8-max")) {
    return [{ type: "text", text: userPrompt }];
  }
  return userPrompt;
}

export function cancelPromptOptimization(requestId: string): void {
  const active = activeOptimizeTasks.get(requestId);
  if (!active) return;
  active.controller.abort();
  cancelLlmChatTask(active.sdkTaskId);
  activeOptimizeTasks.delete(requestId);
}

export async function optimizePromptWithLlm(
  input: OptimizePromptRunInput,
  deps?: PromptOptimizationRuntimeDeps,
): Promise<OptimizePromptRunResult> {
  ensureAbortSignalThrowIfAborted();
  const trimmedPrompt = input.prompt.trim();
  if (!trimmedPrompt) {
    throw new Error("EMPTY_PROMPT");
  }

  const config = input.configOverride ?? getPromptOptimizationConfig();
  const resolved = await resolveEffectivePromptOptimizationTarget(config, deps);
  if (!resolved.ok) {
    const err = new Error(`PROMPT_OPT_${resolved.reason.toUpperCase()}`);
    err.name = "PromptOptimizationConfigError";
    throw err;
  }

  const sanitizedImages =
    config.includeVisualContext && resolved.supportsVision
      ? (input.visualImages ?? [])
          .map((u) => u.trim())
          .filter(
            (u) =>
              u.startsWith("data:image/") ||
              u.startsWith("https://") ||
              u.startsWith("http://"),
          )
          .slice(0, MAX_VISUAL_IMAGES)
      : [];

  const controller = new AbortController();
  const sdkTaskId = `prompt-opt-${input.requestId}`;
  activeOptimizeTasks.set(input.requestId, { controller, sdkTaskId });

  const executeAttempt = async (
    images: readonly string[],
    attemptSuffix: string,
  ): Promise<{
    text: string;
    plan: ReturnType<typeof buildPromptOptimizationPlan>;
  }> => {
    const plan = buildPromptOptimizationPlan(trimmedPrompt, input.target, {
      attachedImageCount: images.length,
    });
    const messages: LlmChatMessageDto[] = [
      { role: "system", content: plan.systemPrompt },
      {
        role: "user",
        content: buildUserMessageContent(
          plan.userPrompt,
          resolved.modelId,
          images,
        ),
      },
    ];

    const request: LlmChatRequestDto = {
      requestId: `${sdkTaskId}${attemptSuffix}`,
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      ...(resolved.apiProtocol ? { apiProtocol: resolved.apiProtocol } : {}),
      ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
      messages,
      reasoning: resolvePromptOptReasoningConfig(config.reasoningEffort),
      temperature: 0.4,
      maxOutputTokens: DEFAULT_OPTIMIZE_MAX_OUTPUT_TOKENS,
    };

    const runtime = createLlmRuntimeContext(
      resolved.providerId,
      resolved.apiKey,
      deps,
    );
    let accumulated = "";
    const outcome = await runLlmChatStream(
      request,
      `${sdkTaskId}${attemptSuffix}`,
      (event) => {
        if (event.type === "Token" && event.data) {
          accumulated += event.data;
          input.onToken?.(event.data, accumulated);
        }
      },
      runtime,
      undefined,
      {
        signal: controller.signal,
        timeoutMs: DEFAULT_OPTIMIZE_TIMEOUT_MS,
      },
    );

    const finalRaw = outcome.output || accumulated;
    return { text: cleanOptimizedPromptOutput(finalRaw), plan };
  };

  try {
    let usedVisualContext = sanitizedImages.length > 0;
    let result: {
      text: string;
      plan: ReturnType<typeof buildPromptOptimizationPlan>;
    };
    try {
      result = await executeAttempt(sanitizedImages, "");
    } catch (error) {
      // Custom or unknown models may reject image blocks; gracefully retry text-only once.
      if (
        !controller.signal.aborted &&
        sanitizedImages.length > 0 &&
        resolved.unverifiedVision &&
        isLikelyVisionUnsupportedError(error)
      ) {
        usedVisualContext = false;
        result = await executeAttempt([], "-text-fallback");
      } else {
        throw error;
      }
    }

    if (!result.text) {
      throw new Error("LLM returned an empty prompt");
    }

    return {
      optimizedPrompt: result.text,
      providerId: resolved.providerId,
      providerName: resolved.providerName,
      modelId: resolved.modelId,
      usedVisualContext,
      taskGuide: result.plan.taskGuide,
      styleGuide: result.plan.styleGuide,
      forceEnglish: result.plan.forceEnglish,
    };
  } finally {
    const current = activeOptimizeTasks.get(input.requestId);
    if (current?.controller === controller) {
      activeOptimizeTasks.delete(input.requestId);
    }
  }
}

export async function discoverPromptOptimizationModels(
  args: {
    providerId: ConcreteLlmProviderId;
    baseUrl?: string;
    apiKeyOverride?: string;
  },
  deps?: PromptOptimizationRuntimeDeps,
): Promise<DiscoveredModelItem[]> {
  ensureAbortSignalThrowIfAborted();
  const readEffective = deps?.readLlmCredential ?? getEffectiveLlmApiKey;
  const spec = CURATED_BY_ID.get(args.providerId);
  if (!spec) {
    throw new Error(`Unsupported LLM provider: ${args.providerId}`);
  }
  const effectiveBaseUrl = args.baseUrl?.trim() || undefined;
  if (spec.requiresBaseUrl && !effectiveBaseUrl) {
    throw new Error("Base URL is required");
  }

  let apiKey = args.apiKeyOverride?.trim() || "";
  if (!apiKey) {
    const cred = await readEffective(args.providerId);
    apiKey = cred.apiKey ?? "";
  }
  if (!apiKey) {
    throw new Error(
      `[api_key_missing] API key is not configured for ${args.providerId}`,
    );
  }

  const runtime = createLlmRuntimeContext(args.providerId, apiKey, deps);
  const discovered = await discoverModels(
    args.providerId,
    effectiveBaseUrl,
    runtime,
    {
      apiProtocol: spec.discoveryProtocol,
      requireCredential: true,
      activeOnly: true,
      timeoutMs: 15_000,
    },
  );
  // `runLlmChatStream` does not support `anthropic-messages`; exclude Claude
  // entries discovered from official APIMart/KIE gateways so users cannot pick
  // a model that would always fail with PROTOCOL_UNSUPPORTED.
  if (
    !effectiveBaseUrl &&
    (args.providerId === "apimart" || args.providerId === "kie")
  ) {
    return discovered.filter((item) => !/^claude[-/]/i.test(item.modelId));
  }
  return discovered;
}
