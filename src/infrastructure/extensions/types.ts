import type { ModelCapabilities } from "../../core/types";
import type { ToolParamDef, ToolParamVisibleWhen } from "../../core/types/tool";

export interface HjpsSettingOption {
  value: string;
  label?: string;
}

export interface HjpsSettingField {
  id: string;
  label: string;
  type?: "text" | "password" | "url" | "select" | "boolean";
  placeholder?: string;
  default?: string;
  options?: (string | HjpsSettingOption)[];
  secret?: boolean;
  advanced?: boolean;
}

export interface HjpsAuthSpec {
  type?: "apiKey" | "webLogin" | "mcp" | "oauth" | "none" | string;
  loginUrl?: string;
  keyUrl?: string;
  label?: string;
  cookieDomains?: string[];
}

export type HjpsModelKind = "image" | "upscale" | "outpaint" | "erase";

export type HjpsModelControlType =
  | "picker"
  | "segments"
  | "slider"
  | "toggle"
  | "textfield"
  | "number";

export type HjpsModelControlPlacement = "primary" | "advanced";

export interface HjpsModelControlOption {
  value: string;
  label?: string;
}

export interface HjpsModelControlDef {
  id: string;
  label?: string;
  type: HjpsModelControlType;
  placement?: HjpsModelControlPlacement;
  default?: string | number | boolean;
  options?: (string | HjpsModelControlOption)[];
  min?: number;
  max?: number;
  step?: number;
  visibleWhen?: ToolParamVisibleWhen;
}

export interface HjpsModelContrib {
  id: string;
  name: string;
  kind?: HjpsModelKind;
  defaultHidden?: boolean;
  capabilities?: string[] | ModelCapabilities;
  supportedRatios?: string[];
  resolutionOptions?: string[];
  qualityOptions?: string[];
  defaultParams?: Record<string, unknown>;
  controls?: HjpsModelControlDef[];
}

export interface HjpsToolContrib {
  id: string;
  name: string;
  category?: string;
  description?: string;
  parameters?: ToolParamDef[];
}

export interface HjpsProviderAction {
  id: string;
  name: string;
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
      dynamicModels?: boolean;
    };
    models?: HjpsModelContrib[];
    providerActions?: HjpsProviderAction[];
    tools?: HjpsToolContrib[];
    commands?: HjpsToolContrib[];
  };
}

export interface LoadedExtensionPayload {
  id: string;
  manifest: HjpsManifest;
  models?: HjpsModelContrib[];
  hasWebSession?: boolean;
}

export interface ExtListLoadedResponse {
  revision: string;
  extensions: LoadedExtensionPayload[];
}

export type ExtAllowedFunctionName =
  | "generateImage"
  | "runTool"
  | "runCommand"
  | "listModels";

export interface ExtInvokeRequest {
  extId: string;
  fnName: ExtAllowedFunctionName;
  argsJson?: unknown[];
  callId?: string;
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
}

export type ExtensionGenerateImageOutput =
  | string
  | string[]
  | { images?: string[]; urls?: string[]; url?: string };
