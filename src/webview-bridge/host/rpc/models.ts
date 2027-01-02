import { initControls } from "../../../core/models/init-controls";
import {
  getAvailableModelChannels,
  getEffectiveModelSettings,
  resolveEffectiveResolution,
} from "../../../core/models/model-channel";
import { ModelManager } from "../../../core/models/model-manager";
import {
  getVisibleModelUiControls,
  initModelUiControlValues,
  isModelUiControlDisabled,
  normalizeModelUiControlValues,
  resolveModelUiControlOptions,
} from "../../../core/models/model-ui-controls";
import type { Model } from "../../../core/types";
import {
  clampBatchCount,
  isComfyWorkflowBatchCountSupported,
  resolveEffectiveRatios,
} from "../../../core/use-cases/run-generation";
import type { CreateControls } from "../../../features/create/use-cases/run-create-generation";
import { t } from "../../../i18n";
import { warmProviderEndpointIfConfigured } from "../../../infrastructure/ai-sdk/endpoint-warmup";
import { estimateModelPrice } from "../../../infrastructure/ai-sdk/price-estimate";
import {
  compileWorkflowToModel,
  extractComfyWorkflowId,
  findComfyWorkflowRecordByModelId,
  getComfyObjectInfoCache,
  getComfyWorkflowPackage,
  isComfyModelId,
} from "../../../infrastructure/comfyui";
import {
  findExtensionModelById,
  isExtensionModelId,
} from "../../../infrastructure/extensions/runtime";
import {
  getRatioPresets,
  getShowPriceEstimate,
  getUnifiedProviderApiKey,
  setDefaultModel,
  setProviderEnabled,
} from "../../../infrastructure/storage";
import { listDocumentLayers } from "../../../photoshop/queries/comfy-capture";
import {
  listDocumentLayersFast,
  listDocumentLayersWithThumbnails,
} from "../../../photoshop/queries/thumbnails";
import { useAppStore } from "../../../store/app-store";
import type { ResolveModelUiArgs, ResolvedModelUiState } from "../../protocol";
import { scheduleSnapshotBroadcast } from "../snapshot";
import { notifyOutpaintStateChanged } from "./outpaint";
import type { RpcHandlers } from "./types";

export function resolveModelSupportsBatchCount(model: Model): boolean {
  const isComfy =
    (model.providerId || model.provider).toLowerCase() === "comfyui" ||
    isComfyModelId(model.id);
  if (!isComfy) return true;
  const workflowId = extractComfyWorkflowId(model.id);
  const pkg = workflowId ? getComfyWorkflowPackage(workflowId) : undefined;
  return isComfyWorkflowBatchCountSupported(pkg);
}

function resolveHostModelById(modelId: string): Model | undefined {
  const registered = ModelManager.getModel(modelId);
  if (registered) return registered;
  if (isComfyModelId(modelId)) {
    const rec = findComfyWorkflowRecordByModelId(modelId);
    if (rec) {
      return compileWorkflowToModel(rec.pkg, getComfyObjectInfoCache());
    }
  }
  if (isExtensionModelId(modelId)) {
    return findExtensionModelById(modelId)?.model;
  }
  return undefined;
}

async function resolveModelUiStateRpc(
  args: ResolveModelUiArgs,
): Promise<ResolvedModelUiState | null> {
  const model = resolveHostModelById(args.modelId);
  if (!model) return null;

  const settings = getEffectiveModelSettings(
    model,
    args.controls.channel,
    args.isEditMode,
    args.hasImageInputs,
  );
  const channels = getAvailableModelChannels(
    model,
    args.isEditMode,
    args.hasImageInputs,
  ).map((ch) => ({
    id: ch.id,
    label: t(ch.labelKey),
    tooltip: ch.tooltipKey ? t(ch.tooltipKey) : undefined,
  }));

  const context = {
    isEditMode: args.isEditMode,
    hasImageInputs: args.hasImageInputs,
  };
  const normalizedModelParams = normalizeModelUiControlValues(
    model,
    args.controls.modelParams || initModelUiControlValues(model, context),
    context,
  );

  const mapControls = (placement: "primary" | "advanced") =>
    getVisibleModelUiControls(
      model,
      placement,
      normalizedModelParams,
      context,
    ).map((control) => {
      const value = normalizedModelParams[control.id] ?? control.defaultValue;
      const options = resolveModelUiControlOptions(
        control,
        normalizedModelParams,
        context,
      ).map((opt) => ({
        value: opt.value,
        label: opt.labelKey ? t(opt.labelKey) : opt.label || opt.value,
        tooltip: opt.tooltipKey ? t(opt.tooltipKey) : opt.tooltip,
        ...(opt.missing ? { missing: true } : {}),
      }));
      if (
        control.preserveUnknownValue &&
        typeof value === "string" &&
        value.length > 0 &&
        !options.some((opt) => opt.value === value)
      ) {
        options.push({
          value,
          label: value,
          tooltip: undefined,
          missing: true,
        });
      }
      const disabled = isModelUiControlDisabled(
        control,
        normalizedModelParams,
        context,
      );
      return {
        id: control.id,
        label: control.label || t(control.labelKey),
        tooltip: control.tooltipKey ? t(control.tooltipKey) : control.tooltip,
        type: control.type,
        placement: control.placement,
        value,
        options,
        min: control.min,
        max: control.max,
        step: control.step,
        ...(control.maxItems !== undefined ? { maxItems: control.maxItems } : {}),
        disabled,
        disabledHint:
          disabled && control.disabledHintKey
            ? t(control.disabledHintKey)
            : undefined,
      };
    });

  const caps = settings.capabilities;
  const ratioDisabled =
    caps.aspect_ratio === false ||
    (Array.isArray(settings.supportedRatios) &&
      settings.supportedRatios.length === 0);

  let supportedRatios: string[] = [];
  if (!ratioDisabled) {
    if (model.resolveSupportedRatios) {
      try {
        const dynamic = await resolveEffectiveRatios(
          model,
          { ...args.controls, modelParams: normalizedModelParams },
          args.isEditMode,
          args.hasImageInputs,
        );
        if (dynamic && dynamic.length > 0) {
          supportedRatios = [...dynamic];
        }
      } catch {
        // Fall through to static ratios.
      }
    }
    if (supportedRatios.length === 0) {
      if (settings.supportedRatios && settings.supportedRatios.length > 0) {
        supportedRatios = [...settings.supportedRatios];
      } else if (
        !args.isEditMode ||
        caps.aspect_ratio === true ||
        (model.providerId || model.provider).toLowerCase() === "comfyui"
      ) {
        supportedRatios = getRatioPresets();
      }
    }
  }

  const supportsBatchCount = resolveModelSupportsBatchCount(model);
  const effectiveCapabilities = {
    ...caps,
    multi_image: false,
  };
  const resolutionOptions = [
    ...(settings.resolutionOptions || ["1K", "2K", "4K"]),
  ];
  const effectiveResolution =
    resolveEffectiveResolution(settings, args.controls.resolution) ||
    resolutionOptions[0] ||
    "1K";
  const qualityOptions = [
    ...(settings.qualityOptions || ["auto", "low", "medium", "high"]),
  ];
  const showQualitySelect = Boolean(
    caps.quality_select &&
    !(settings.channel?.qualityTextOnly && args.hasImageInputs),
  );

  const effectivePriceCount = supportsBatchCount
    ? clampBatchCount(args.count)
    : 1;
  const priceEstimate = getShowPriceEstimate()
    ? await estimateModelPrice({
        model,
        controls: {
          ...args.controls,
          channel: settings.channel?.id,
          resolution: effectiveResolution as CreateControls["resolution"],
          modelParams: normalizedModelParams,
        },
        isEditMode: args.isEditMode,
        refImageCount:
          args.refImageCount ??
          (args.hasImageInputs && !args.isEditMode ? 1 : 0),
        language: useAppStore.getState().language,
        count: effectivePriceCount,
      })
    : null;

  return {
    modelId: model.id,
    refImagesEnabled: Boolean(settings.refImagesEnabled),
    maxRefImages: settings.maxRefImages ?? 0,
    promptOptional: Boolean(caps.promptOptional),
    capabilities: effectiveCapabilities,
    supportsBatchCount,
    paramLimits: model.paramLimits || {},
    channels,
    activeChannelId: settings.channel?.id,
    activeChannelTooltip: settings.channel?.tooltipKey
      ? t(settings.channel.tooltipKey)
      : undefined,
    resolutionOptions,
    effectiveResolution,
    qualityOptions,
    showQualitySelect,
    supportedRatios,
    primaryControls: mapControls("primary"),
    advancedControls: mapControls("advanced"),
    normalizedModelParams,
    priceEstimate,
  };
}

export const modelsRpcHandlers: RpcHandlers = {
  "models.initControls": async (args) => {
    const model = resolveHostModelById(String(args?.modelId ?? ""));
    const isEditMode = Boolean(args?.isEditMode);
    const hasImageInputs =
      args?.hasImageInputs !== undefined
        ? Boolean(args.hasImageInputs)
        : isEditMode;
    return model ? initControls(model, isEditMode, hasImageInputs) : {};
  },
  "models.resolveUiState": async (args) => {
    return resolveModelUiStateRpc(args as unknown as ResolveModelUiArgs);
  },
  "models.listDocumentLayers": async () => {
    return listDocumentLayers().catch(() => []);
  },
  "models.listDocumentLayersFast": async () => {
    return listDocumentLayersFast().catch(() => []);
  },
  "models.listDocumentLayersWithThumbnails": async () => {
    return listDocumentLayersWithThumbnails().catch(() => []);
  },
  "models.toggleVisibility": async (args) => {
    const ok = ModelManager.toggleModelVisibility(String(args?.modelId ?? ""));
    scheduleSnapshotBroadcast();
    void notifyOutpaintStateChanged();
    return { ok };
  },
  "models.setProviderModelsVisibility": async (args) => {
    const modelIds = Array.isArray(args?.modelIds)
      ? args.modelIds.filter(
          (id: unknown): id is string => typeof id === "string",
        )
      : undefined;
    const ok = ModelManager.setProviderModelsVisibility(
      String(args?.providerId ?? ""),
      Boolean(args?.visible),
      modelIds,
    );
    scheduleSnapshotBroadcast();
    void notifyOutpaintStateChanged();
    return { ok };
  },
  "models.setDefault": async (args) => {
    const rawModelId =
      typeof args?.modelId === "string" && args.modelId.trim()
        ? args.modelId.trim()
        : null;
    setDefaultModel(rawModelId);
    scheduleSnapshotBroadcast();
    return null;
  },
  "models.setProviderEnabled": async (args) => {
    const pid = String(args?.providerId ?? "")
      .trim()
      .toLowerCase();
    const enabled = Boolean(args?.enabled);
    if (enabled && pid !== "comfyui") {
      const key = await getUnifiedProviderApiKey(pid);
      if (!key.trim()) return null;
    }
    setProviderEnabled(pid, enabled);
    ModelManager.handleProviderAvailabilityChange();
    scheduleSnapshotBroadcast();
    if (enabled) {
      void warmProviderEndpointIfConfigured(pid);
    }
    return null;
  },
};
