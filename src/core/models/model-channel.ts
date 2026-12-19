import type {
  Model,
  ModelCapabilities,
  ModelChannel,
} from "../types";

export interface EffectiveModelSettings {
  channel?: ModelChannel;
  capabilities: ModelCapabilities;
  defaultParams: Record<string, unknown>;
  supportedRatios?: string[];
  resolutionOptions?: string[];
  qualityOptions?: string[];
  /** Whether reference images are accepted in the active mode + channel. */
  refImagesEnabled: boolean;
  /**
   * Maximum reference images allowed in the active mode + channel.
   * Edit reserves 1 slot for the selection image (sent first); Generate does
   * not include the selection image.
   */
  maxRefImages: number;
}

export interface ReferenceImageValidation {
  valid: boolean;
  enabled: boolean;
  count: number;
  maxAllowed: number;
  excess: number;
}

export function getAvailableModelChannels(
  model: Model,
  isEditMode: boolean,
): ModelChannel[] {
  return (model.channels || []).filter(
    (channel) => !isEditMode || channel.capabilities?.edit !== false,
  );
}

export function getEffectiveModelSettings(
  model: Model,
  channelId?: string,
  isEditMode = false,
): EffectiveModelSettings {
  const availableChannels = getAvailableModelChannels(model, isEditMode);
  const channel =
    availableChannels.find((item) => item.id === channelId) ||
    availableChannels.find((item) => item.id === model.defaultChannel) ||
    availableChannels[0];

  const capabilities: ModelCapabilities = {
    ...model.capabilities,
    ...channel?.capabilities,
  };
  const resolvedPromptOptional = isEditMode
    ? (capabilities.promptOptionalEdit ?? capabilities.promptOptional)
    : (capabilities.promptOptionalGenerate ?? capabilities.promptOptional);
  if (resolvedPromptOptional !== undefined) {
    capabilities.promptOptional = Boolean(resolvedPromptOptional);
  }
  const refImagesEnabled = isEditMode
    ? Boolean(capabilities.ref_images)
    : Boolean(
        capabilities.ref_images_generate !== undefined
          ? capabilities.ref_images_generate
          : capabilities.ref_images,
      );
  const rawMaxRefImages = isEditMode
    ? capabilities.maxRefImages
    : (capabilities.maxRefImagesGenerate ?? capabilities.maxRefImages);
  const maxRefImages = refImagesEnabled
    ? Math.max(0, typeof rawMaxRefImages === "number" ? rawMaxRefImages : 8)
    : 0;

  return {
    channel,
    capabilities,
    defaultParams: {
      ...(model.defaultParams || {}),
      ...(channel?.defaultParams || {}),
      ...(channel ? { channel: channel.id } : {}),
    },
    supportedRatios: channel?.supportedRatios || model.supportedRatios,
    resolutionOptions: channel?.resolutionOptions || model.resolutionOptions,
    qualityOptions: channel?.qualityOptions || model.qualityOptions,
    refImagesEnabled,
    maxRefImages,
  };
}

/**
 * Resolve a valid resolution value for the current effective model settings so
 * switching models or channels never retains a stale unsupported resolution.
 */
export function resolveEffectiveResolution(
  settings: Pick<EffectiveModelSettings, "resolutionOptions" | "defaultParams">,
  requested?: string,
): string | undefined {
  const options = settings.resolutionOptions;
  const fallback =
    (typeof settings.defaultParams.resolution === "string"
      ? settings.defaultParams.resolution
      : undefined) ||
    options?.[0] ||
    requested;
  if (!options || options.length === 0) {
    return requested || fallback;
  }
  if (requested && options.includes(requested)) {
    return requested;
  }
  if (fallback && options.includes(fallback)) {
    return fallback;
  }
  return options[0];
}

/**
 * Validate whether `referenceCount` is allowed for the active model, mode, and
 * channel. Used by both Edit/Generate UI and pre-capture submission checks.
 */
export function validateReferenceImageCount(
  model: Model,
  referenceCount: number,
  isEditMode: boolean,
  channelId?: string,
): ReferenceImageValidation {
  const settings = getEffectiveModelSettings(model, channelId, isEditMode);
  const count = Math.max(0, referenceCount);
  const maxAllowed = settings.maxRefImages;
  const excess = Math.max(0, count - maxAllowed);
  return {
    valid: excess === 0,
    enabled: settings.refImagesEnabled,
    count,
    maxAllowed,
    excess,
  };
}
