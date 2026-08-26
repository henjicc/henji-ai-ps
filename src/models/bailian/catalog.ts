import type { Model } from "../../core/types";
import { BailianApi } from "../../providers/bailian";
import {
  COMMON_RATIOS,
  closestRatio,
  collectInputImages,
  defineModel,
  imageCapabilities,
} from "../shared/provider-model";

const Z_RATIOS = [...COMMON_RATIOS, "7:9", "9:7", "9:21"];

function sizeForRatio(ratio: string, edge = 1024): string {
  const [ratioWidth, ratioHeight] = ratio.split(":").map(Number);
  const targetArea = edge * edge;
  const width = Math.max(
    512,
    Math.round(Math.sqrt(targetArea * (ratioWidth / ratioHeight)) / 16) * 16,
  );
  const height = Math.max(512, Math.round(targetArea / width / 16) * 16);
  return `${width}*${height}`;
}

export const bailianQwenImage30: Model = defineModel({
  id: "bailian-qwen-image-3-0",
  name: "Qwen Image 3.0",
  provider: "百炼",
  providerId: "bailian",
  apiModelId: "qwen-image-3.0",
  sortFamily: "Qwen Image",
  sortVersion: "3.0",
  capabilities: imageCapabilities(3),
  supportedRatios: COMMON_RATIOS,
  defaultParams: {},
  createPayload: (options) => {
    const images = collectInputImages(options, 3);
    const content = [
      ...images.map((image) => ({ image })),
      { text: options.prompt },
    ];
    return {
      model: "qwen-image-3.0",
      input: { messages: [{ role: "user", content }] },
      parameters: {
        prompt_extend: true,
        prompt_extend_mode: "direct",
        enable_thinking: true,
        n: 1,
        size: sizeForRatio(
          closestRatio(options.width, options.height, COMMON_RATIOS),
        ),
        watermark: false,
      },
    };
  },
  generate: (payload, apiKey, isCancelled) =>
    BailianApi.sendRequest(payload, apiKey, isCancelled),
});

export const bailianZImageTurbo: Model = defineModel({
  id: "bailian-z-image-turbo",
  name: "Z-Image Turbo",
  provider: "百炼",
  providerId: "bailian",
  apiModelId: "z-image-turbo",
  sortFamily: "Z-Image",
  sortVersion: "Turbo",
  capabilities: imageCapabilities(0, { edit: false }),
  supportedRatios: Z_RATIOS,
  defaultParams: {},
  createPayload: (options) => ({
    model: "z-image-turbo",
    input: {
      messages: [
        { role: "user", content: [{ text: options.prompt.slice(0, 800) }] },
      ],
    },
    parameters: {
      size: sizeForRatio(closestRatio(options.width, options.height, Z_RATIOS)),
      prompt_extend: false,
    },
  }),
  generate: (payload, apiKey, isCancelled) =>
    BailianApi.sendRequest(payload, apiKey, isCancelled),
});

export const BAILIAN_MODELS: Model[] = [bailianQwenImage30, bailianZImageTurbo];
