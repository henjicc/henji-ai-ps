import { MODELS } from "../../models";
import { STANDARD_PARAMS, MODEL_SPECIFIC_PARAMS } from "./param-schema";
import type { ParamSchema } from "./param-schema";
import {
  getHiddenModels,
  setHiddenModels,
  getShownExtensionModels,
  setShownExtensionModels,
  getDefaultModel,
  setDefaultModel,
  getProviders,
  isProviderEnabled,
} from "../../infrastructure/storage";
import {
  isExtensionModelDefaultHidden,
  isExtensionModelId,
  isExtensionProviderEnabled,
} from "../../infrastructure/extensions/runtime";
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

  private static readonly DEFAULT_HIDDEN_MODEL_IDS: ReadonlySet<string> = new Set([
    // Nano Banana: superseded by Nano Banana 3
    "apimart-nano-banana-pro",
    "fal-nano-banana-pro",
    "grsai-nano-banana-pro",
    "kie-nano-banana-pro",
    "apimart-nano-banana-2",
    "fal-nano-banana-2",
    "grsai-nano-banana-2",
    "kie-nano-banana-2",
    "apimart-nano-banana-2-1",
    "fal-nano-banana-2-1",
    "grsai-nano-banana-2-1",
    "kie-nano-banana-2-1",
    "apimart-nano-banana-2-lite",
    "grsai-nano-banana-2-lite",
    "kie-nano-banana-2-lite",
    // GPT Image: superseded by GPT Image 2.6
    "apimart-gpt-image-2",
    "fal-gpt-image-2",
    "grsai-gpt-image-2",
    "kie-gpt-image-2",
    "apimart-gpt-image-2-5",
    "fal-gpt-image-2-5",
    "grsai-gpt-image-2-5",
    "kie-gpt-image-2-5",
    // Seedream: 5.0 Pro & 5.0 Lite superseded by newer & cheaper Seedream 5.5
    "apimart-seedream-5-0-pro",
    "fal-seedream-5-0-pro",
    "kie-seedream-5-0-pro",
    "volcengine-seedream-5-0-pro",
    "apimart-seedream-5-0-lite",
    "fal-seedream-5-0-lite",
    "kie-seedream-5-0-lite",
    // Qwen Image: 2.1 superseded by Qwen Image 3.0 on Bailian & KIE
    "bailian-qwen-image-2-1",
    "kie-qwen-image-2-1",
    // FLUX: Fal FLUX 3 superseded by newer & cheaper FLUX 3.1
    "fal-flux-3",
    // MAI Image: APIMart MAI Image 2.6 superseded by newer & cheaper MAI Image 2.7
    "apimart-mai-image-2-6",
  ]);

  private getDynamicProviderIndex(providerId: string): number {
    let idx = 0;
    for (const key of this.dynamicModels.keys()) {
      if (key === providerId) return idx;
      idx += 1;
    }
    return -1;
  }

  private providerPriority(model: Model): number {
    const providerId = (model.providerId || model.provider).toLowerCase();
    const p = ModelManagerClass.getProviderPriorityMap().get(providerId);
    if (p !== undefined) return p;
    const providerIdx = this.providerOrder.get(model.provider);
    if (providerIdx !== undefined) return 50 + providerIdx;
    const dynamicIdx = this.getDynamicProviderIndex(providerId);
    if (dynamicIdx !== -1) return 1000 + dynamicIdx;
    return 1000 + this.dynamicModels.size;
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

  /** Return the saved default model if still visible, else the first visible model. */
  getDefaultModel(): Model | undefined {
    const id = getDefaultModel();
    const visible = this.getVisibleModels();
    const model = visible.find((m) => m.id === id);
    return model || visible[0];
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
    if (this.getPersistedHiddenModelIds().includes(id)) return true;
    if (isExtensionModelId(id) && this.isModelDefaultHidden(id)) {
      return !getShownExtensionModels().includes(id);
    }
    return false;
  }

  isModelDefaultHidden(id: string): boolean {
    if (ModelManagerClass.DEFAULT_HIDDEN_MODEL_IDS.has(id)) return true;
    if (isExtensionModelId(id)) {
      const registered = this.getRegisteredModel(id);
      if (registered) return registered.defaultHidden === true;
      return isExtensionModelDefaultHidden(id);
    }
    return false;
  }

  /** Toggle visibility; returns false if it would hide every model. */
  toggleModelVisibility(id: string): boolean {
    const currentlyHidden = this.isModelHidden(id);
    return this.applyModelsVisibility([{ id, enabled: currentlyHidden }]);
  }

  /** Batch show/hide registered models of a provider (optionally scoped to `modelIds`). */
  setProviderModelsVisibility(
    providerId: string,
    visible: boolean,
    modelIds?: readonly string[],
  ): boolean {
    const pid = providerId.trim().toLowerCase();
    const all = this.getAllRegisteredModels();
    const scopedIds = modelIds !== undefined ? new Set(modelIds) : null;
    const targetIds = all
      .filter(
        (model) =>
          (model.providerId || model.provider).toLowerCase() === pid &&
          (scopedIds === null || scopedIds.has(model.id)),
      )
      .map((model) => model.id);
    if (targetIds.length === 0) return false;

    return this.applyModelsVisibility(
      targetIds.map((id) => ({ id, enabled: visible })),
    );
  }

  private applyModelsVisibility(
    targets: ReadonlyArray<{ id: string; enabled: boolean }>,
  ): boolean {
    if (targets.length === 0) return false;
    const persistedHidden = new Set(this.getPersistedHiddenModelIds());
    const shownExt = new Set(getShownExtensionModels());
    let hiddenTouched = false;
    let shownTouched = false;

    for (const { id, enabled } of targets) {
      if (isExtensionModelId(id)) {
        const defaultHidden = this.isModelDefaultHidden(id);
        if (enabled) {
          if (persistedHidden.delete(id)) hiddenTouched = true;
          if (defaultHidden && !shownExt.has(id)) {
            shownExt.add(id);
            shownTouched = true;
          }
        } else {
          if (shownExt.delete(id)) shownTouched = true;
          if (!defaultHidden && !persistedHidden.has(id)) {
            persistedHidden.add(id);
            hiddenTouched = true;
          }
        }
      } else if (enabled) {
        if (persistedHidden.delete(id)) hiddenTouched = true;
      } else if (!persistedHidden.has(id)) {
        persistedHidden.add(id);
        hiddenTouched = true;
      }
    }

    const allRegistered = this.getAllRegisteredModels();
    if (allRegistered.length > 0) {
      const allHidden = allRegistered.every(
        (model) =>
          persistedHidden.has(model.id) ||
          (isExtensionModelId(model.id) &&
            model.defaultHidden === true &&
            !shownExt.has(model.id)),
      );
      if (allHidden) {
        return false;
      }
    }

    if (hiddenTouched) {
      setHiddenModels([...persistedHidden].sort());
    }
    if (shownTouched) {
      setShownExtensionModels([...shownExt].sort());
    }
    this.reconcileDefaultModel();
    this.notifyListeners();
    return true;
  }

  reconcileDefaultModel(): void {
    const model = this.getDefaultModel();
    setDefaultModel(model?.id ?? null);
  }

  handleProviderAvailabilityChange(): void {
    // Keep persisted default model ID intact so re-enabling a provider restores
    // the user's original preference; getDefaultModel falls back dynamically.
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

  private getPersistedHiddenModelIds(): string[] {
    const defaultIds = this.models
      .filter((model) => ModelManagerClass.DEFAULT_HIDDEN_MODEL_IDS.has(model.id))
      .map((model) => model.id);
    return getHiddenModels(defaultIds, true);
  }

  getHiddenModelIds(): string[] {
    const hiddenSet = new Set(this.getPersistedHiddenModelIds());
    const shownSet = new Set(getShownExtensionModels());
    for (const model of this.getAllRegisteredModels()) {
      if (
        isExtensionModelId(model.id) &&
        model.defaultHidden === true &&
        !shownSet.has(model.id)
      ) {
        hiddenSet.add(model.id);
      }
    }
    return [...hiddenSet];
  }

  private isModelProviderEnabled(model: Model): boolean {
    const pid = model.providerId || model.provider;
    if (isExtensionProviderEnabled(pid)) return true;
    return isProviderEnabled(pid);
  }
}

export const ModelManager = new ModelManagerClass();
