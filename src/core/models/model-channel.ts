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

  return {
    channel,
    capabilities: {
      ...model.capabilities,
      ...channel?.capabilities,
    },
    defaultParams: {
      ...(model.defaultParams || {}),
      ...(channel?.defaultParams || {}),
      ...(channel ? { channel: channel.id } : {}),
    },
    supportedRatios: channel?.supportedRatios || model.supportedRatios,
    resolutionOptions: channel?.resolutionOptions || model.resolutionOptions,
    qualityOptions: channel?.qualityOptions || model.qualityOptions,
  };
}
