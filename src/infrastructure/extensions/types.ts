import type { ModelCapabilities } from "../../core/types";
import type { ToolParamDef, ToolResult } from "../../core/types/tool";

export interface HjpsSettingField {
  id: string;
  label: string;
  type?: "text" | "password" | "url" | "select" | "boolean";
  placeholder?: string;
  default?: string;
  options?: string[];
  secret?: boolean;
}

export interface HjpsAuthSpec {
  type?: "apiKey" | "webLogin" | "mcp" | "oauth" | "none" | string;
  loginUrl?: string;
  keyUrl?: string;
  label?: string;
  cookieDomains?: string[];
}

export type HjpsModelKind = "image" | "upscale" | "outpaint" | "erase";

export interface HjpsModelContrib {
  id: string;
  name: string;
  kind?: HjpsModelKind;
  capabilities?: string[] | ModelCapabilities;
  supportedRatios?: string[];
  resolutionOptions?: string[];
  qualityOptions?: string[];
  defaultParams?: Record<string, unknown>;
}

export interface HjpsToolContrib {
  id: string;
  name: string;
  category?: string;
  description?: string;
  parameters?: ToolParamDef[];
}

export interface HjpsManifest {
  schemaVersion?: number;
  id: string;
  name: string;
  version: string;
  author?: string;
  description?: string;
  homepage?: string;
  entry?: string;
  trust?: "official" | "third-party" | string;
  auth?: HjpsAuthSpec;
  settings?: HjpsSettingField[];
  permissions?: {
    network?: string[];
    photoshop?: string[];
    webLogin?: boolean;
    mcp?: boolean;
    storage?: boolean;
    fs?: string;
  };
  contributes?: {
    provider?: {
      id: string;
      name: string;
    };
    models?: HjpsModelContrib[];
    tools?: HjpsToolContrib[];
    commands?: HjpsToolContrib[];
  };
}

export interface LoadedExtensionPayload {
  id: string;
  manifest: HjpsManifest;
  code: string;
  config: Record<string, string>;
  hasWebSession: boolean;
  installDir: string;
}

export interface ExtListLoadedResponse {
  revision: string;
  extensions: LoadedExtensionPayload[];
}

export interface ExtFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Record<string, unknown>;
  bodyBase64?: string;
  timeoutMs?: number;
  useSessionCookies?: boolean;
  useOAuthToken?: boolean;
  responseType?: "text" | "base64" | "auto";
}

export interface ExtFetchResult {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  text: string;
  base64: string;
  isBinary: boolean;
  json<T = unknown>(): T;
}

export interface ExtensionPhotoshopAPI {
  getActiveDocument(): {
    id: number;
    title: string;
    width: number;
    height: number;
    layers: Array<{ id: number; name: string; visible: boolean }>;
  } | null;
  batchPlay?(
    descriptors: Record<string, unknown>[],
    options?: Record<string, unknown>,
  ): Promise<unknown[]>;
}

export interface ExtensionContext {
  readonly id: string;
  readonly manifest: HjpsManifest;
  readonly config: Readonly<Record<string, string>>;
  readonly hasWebSession: boolean;
  readonly secrets: {
    get(key: string): Promise<string>;
    set(key: string, value: string): Promise<void>;
  };
  readonly storage: {
    get(key: string): string | null;
    set(key: string, value: string): void;
    remove(key: string): void;
  };
  readonly http: {
    fetch(url: string, init?: ExtFetchInit): Promise<ExtFetchResult>;
    fetchJson<T = unknown>(url: string, init?: ExtFetchInit): Promise<T>;
  };
  readonly ps?: ExtensionPhotoshopAPI;
  toast(message: string, kind?: "info" | "success" | "warning" | "error"): void;
}

export interface ExtensionGenerateImageRequest {
  modelId: string;
  task?: HjpsModelKind;
  prompt: string;
  isEditMode: boolean;
  width?: number;
  height?: number;
  aspectRatio?: string;
  resolution?: string;
  quality?: string;
  inputImages: string[];
  maskImage?: string;
  params: Record<string, unknown>;
  requestId?: string;
  isCancelled?: () => boolean;
}

export type ExtensionGenerateImageOutput =
  | string
  | string[]
  | { images?: string[]; urls?: string[]; url?: string };

export interface ExtensionModule {
  generateImage?: (
    ctx: ExtensionContext,
    req: ExtensionGenerateImageRequest,
  ) => Promise<ExtensionGenerateImageOutput> | ExtensionGenerateImageOutput;
  runTool?: (
    ctx: ExtensionContext,
    toolId: string,
    params: Record<string, unknown>,
  ) => Promise<ToolResult | string | void> | ToolResult | string | void;
  runCommand?: (
    ctx: ExtensionContext,
    commandId: string,
    params: Record<string, unknown>,
  ) => Promise<ToolResult | string | void> | ToolResult | string | void;
}
