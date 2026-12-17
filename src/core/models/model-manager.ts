import { MODELS } from "../../models";
import { STANDARD_PARAMS, MODEL_SPECIFIC_PARAMS } from "./param-schema";
import type { ParamSchema } from "./param-schema";
import {
  getHiddenModels,
  setHiddenModels,
  getDefaultEditModel,
  getDefaultGenModel,
  setDefaultEditModel,
  setDefaultGenModel,
  getProviders,
  isProviderEnabled,
} from "../../infrastructure/storage";
import type { Model } from "../types";

type Listener = () => void;

class ModelManagerClass {
  models: Model[];
  private dynamicModels = new Map<string, Model[]>();
  private originalOrder = new Map<string, number>();
  private providerOrder = new Map<string, number>();
  private listeners: Listener[] = [];

  constructor() {
    this.models = MODELS;

    this.models.forEach((model, index) => {
      this.originalOrder.set(model.id, index);
      if (!this.providerOrder.has(model.provider)) {
        this.providerOrder.set(model.provider, index);
      }
    });
  }

  getOriginalIndex(model: Model): number {
    return this.originalOrder.get(model.id) ?? Number.MAX_SAFE_INTEGER;
  }

  getProviderIndex(model: Model): number {
    return this.providerOrder.get(model.provider) ?? Number.MAX_SAFE_INTEGER;
  }

  private static PROVIDER_PRIORITY: Map<string, number> | null = null;

  private static getProviderPriorityMap(): Map<string, number> {
    if (!ModelManagerClass.PROVIDER_PRIORITY) {
      ModelManagerClass.PROVIDER_PRIORITY = new Map(
        getProviders().map((provider, index) => [provider.id, index]),
      );
    }
    return ModelManagerClass.PROVIDER_PRIORITY;
  }

  private static DEFAULT_HIDDEN_VERSIONS: Record<string, readonly string[]> = {
    "gpt image": ["1.5"],
    seedream: ["4.5"],
  };

  private providerPriority(model: Model): number {
    const providerId = (model.providerId || model.provider).toLowerCase();
    const p = ModelManagerClass.getProviderPriorityMap().get(providerId);
    if (p !== undefined) return p;
    const providerIdx = this.providerOrder.get(model.provider);
    if (providerIdx !== undefined) return 50 + providerIdx;
    return 1000;
  }

  // Family display order within a provider: GPT Image → Nano Banana → Seedream → others.
  private familyPriority(model: Model): number {
    const name = model.name.toLowerCase();
    const fam = (model.sortFamily || "").toLowerCase();
    if (fam.includes("gpt") || name.includes("gpt image")) return 0;
    if (name.includes("nano banana")) return 1;
    if (fam.includes("seedream") || name.includes("seedream")) return 2;
    return 3;
  }

  tokenizeVersion(version: string | undefined): string[] {
    const value = String(version || "").toLowerCase();
    return value.match(/[0-9]+|[a-z]+/g) || [];
  }

  compareVersionDesc(
    versionA: string | undefined,
    versionB: string | undefined,
  ): number {
    const tokensA = this.tokenizeVersion(versionA);
    const tokensB = this.tokenizeVersion(versionB);
    const maxLen = Math.max(tokensA.length, tokensB.length);

    for (let i = 0; i < maxLen; i++) {
      const tokenA = tokensA[i];
      const tokenB = tokensB[i];

      if (tokenA === undefined && tokenB === undefined) {
        return 0;
      }
      if (tokenA === undefined) {
        return 1;
      }
      if (tokenB === undefined) {
        return -1;
      }

      const numA = Number(tokenA);
      const numB = Number(tokenB);
      const isNumA = !Number.isNaN(numA);
      const isNumB = !Number.isNaN(numB);

      if (isNumA && isNumB && numA !== numB) {
        return numB - numA;
      }

      if (isNumA !== isNumB) {
        return isNumA ? -1 : 1;
      }

      if (!isNumA && tokenA !== tokenB) {
        return tokenA < tokenB ? 1 : -1;
      }
    }

    return 0;
  }

  sortModels(models: Model[]): Model[] {
    return [...models].sort((a, b) => {
      const providerDiff = this.providerPriority(a) - this.providerPriority(b);
      if (providerDiff !== 0) {
        return providerDiff;
      }

      const familyDiff = this.familyPriority(a) - this.familyPriority(b);
      if (familyDiff !== 0) {
        return familyDiff;
      }

      const familyA = a.sortFamily || null;
      const familyB = b.sortFamily || null;
      if (familyA && familyA === familyB) {
        const versionDiff = this.compareVersionDesc(a.sortVersion, b.sortVersion);
        if (versionDiff !== 0) {
          return versionDiff;
        }
      }

      return this.getOriginalIndex(a) - this.getOriginalIndex(b);
    });
  }

  addListener(callback: Listener): void {
    this.listeners.push(callback);
  }

  removeListener(callback: Listener): void {
    this.listeners = this.listeners.filter((cb) => cb !== callback);
  }

  notifyListeners(): void {
    this.listeners.forEach((cb) => cb());
  }

  setDynamicModels(providerId: string, models: Model[]): void {
    const key = providerId.toLowerCase();
    if (models.length === 0) {
      this.clearDynamicModels(key);
      return;
    }
    this.dynamicModels.set(key, [...models]);
    this.notifyListeners();
  }

  clearDynamicModels(providerId: string): void {
    const key = providerId.toLowerCase();
    if (this.dynamicModels.delete(key)) {
      this.notifyListeners();
    }
  }

  getAllModels(): Model[] {
    return this.sortModels(this.getAllRegisteredModels());
  }

  getModel(id: string): Model | undefined {
    const model = this.getRegisteredModel(id);
    return model &&
      this.isModelProviderEnabled(model) &&
      !this.isModelHidden(model.id)
      ? model
      : undefined;
  }

  /** First visible model, or undefined when every provider/model is hidden. */
  getDefaultModel(): Model | undefined {
    return this.getVisibleModels()[0];
  }

  getModelsForEnabledProviders(): Model[] {
    return this.sortModels(
      this.getAllRegisteredModels().filter((model) =>
        this.isModelProviderEnabled(model),
      ),
    );
  }

  getVisibleModels(): Model[] {
    const hidden = this.getHiddenModelIds();
    return this.getModelsForEnabledProviders().filter(
      (model) => !hidden.includes(model.id),
    );
  }

  isModelHidden(id: string): boolean {
    return this.getHiddenModelIds().includes(id);
  }

  /** Toggle visibility; returns false if it would hide every model. */
  toggleModelVisibility(id: string): boolean {
    const hidden = this.getHiddenModelIds();
    const newHidden = hidden.includes(id)
      ? hidden.filter((h) => h !== id)
      : [...hidden, id];

    if (newHidden.length >= this.getAllRegisteredModels().length) {
      return false;
    }

    setHiddenModels(newHidden);
    this.reconcileDefaultModels();
    this.notifyListeners();
    return true;
  }

  getDefaultModelForTab(tabName: "edit" | "generate"): Model | undefined {
    const id = tabName === "edit" ? getDefaultEditModel() : getDefaultGenModel();
    const visible = this.getVisibleModels().filter((model) =>
      tabName === "edit"
        ? model.capabilities.edit !== false
        : model.capabilities.generate !== false,
    );
    const model = visible.find((m) => m.id === id);
    return model || visible[0];
  }

  reconcileDefaultModels(): void {
    const editModel = this.getDefaultModelForTab("edit");
    const genModel = this.getDefaultModelForTab("generate");
    setDefaultEditModel(editModel?.id ?? null);
    setDefaultGenModel(genModel?.id ?? null);
  }

  handleProviderAvailabilityChange(): void {
    // Keep persisted default model IDs intact so re-enabling a provider restores
    // the user's original preference; getDefaultModelForTab falls back dynamically.
    this.notifyListeners();
  }

  /** Resolve the schema of every param a model supports. */
  getSupportedParams(modelId: string): Record<string, ParamSchema> {
    const model = this.getRegisteredModel(modelId);
    if (!model) return { ...STANDARD_PARAMS };

    const supported: Record<string, ParamSchema> = { ...STANDARD_PARAMS };
    const caps = model.capabilities || {};

    if (caps.optimize_prompt) {
      supported.optimizePrompt = MODEL_SPECIFIC_PARAMS.optimizePrompt;
    }
    if (caps.negative_prompt) {
      supported.negativePrompt = MODEL_SPECIFIC_PARAMS.negativePrompt;
    }
    if (caps.steps) {
      supported.steps = MODEL_SPECIFIC_PARAMS.steps;
    }
    if (caps.max_size_input) {
      supported.maxSize = MODEL_SPECIFIC_PARAMS.maxSize;
    }
    if (caps.quality_select) {
      supported.quality = MODEL_SPECIFIC_PARAMS.quality;
    }

    return supported;
  }

  /** Keep only params the model supports. */
  filterParams(
    modelId: string,
    allParams: Record<string, unknown>,
  ): Record<string, unknown> {
    const supportedSchemas = this.getSupportedParams(modelId);
    const filtered: Record<string, unknown> = {};

    Object.keys(allParams).forEach((key) => {
      if (supportedSchemas[key]) {
        filtered[key] = allParams[key];
      }
    });

    return filtered;
  }

  private getAllRegisteredModels(): Model[] {
    if (this.dynamicModels.size === 0) return this.models;
    const dynamic: Model[] = [];
    for (const list of this.dynamicModels.values()) {
      dynamic.push(...list);
    }
    return [...this.models, ...dynamic];
  }

  private getRegisteredModel(id: string): Model | undefined {
    return this.getAllRegisteredModels().find((model) => model.id === id);
  }

  private getHiddenModelIds(): string[] {
    const defaultIds = this.models
      .filter((model) => {
        const family = (model.sortFamily || "").toLowerCase();
        return ModelManagerClass.DEFAULT_HIDDEN_VERSIONS[family]?.includes(
          model.sortVersion || "",
        );
      })
      .map((model) => model.id);
    return getHiddenModels(defaultIds);
  }

  private isModelProviderEnabled(model: Model): boolean {
    return isProviderEnabled(model.providerId || model.provider);
  }
}

export const ModelManager = new ModelManagerClass();
