import { PpioApi } from "../../providers/ppio";
import type { Model } from "../../core/types";

// 尺寸范围限制 (API 文档: 256-1536)
const SIZE_LIMITS = {
  min: 256,
  max: 1536,
};

/** Scale into the API's allowed range while keeping the original ratio. */
function constrainSize(
  width: number,
  height: number,
): { width: number; height: number } {
  let w = width;
  let h = height;

  const maxDim = Math.max(w, h);
  if (maxDim > SIZE_LIMITS.max) {
    const scale = SIZE_LIMITS.max / maxDim;
    w = w * scale;
    h = h * scale;
  }

  const minDim = Math.min(w, h);
  if (minDim < SIZE_LIMITS.min) {
    const scale = SIZE_LIMITS.min / minDim;
    w = w * scale;
    h = h * scale;
  }

  w = Math.round(Math.max(SIZE_LIMITS.min, Math.min(SIZE_LIMITS.max, w)));
  h = Math.round(Math.max(SIZE_LIMITS.min, Math.min(SIZE_LIMITS.max, h)));

  return { width: w, height: h };
}

const model: Model = {
  id: "ppio-z-image-turbo",
  name: "Z-Image-Turbo",
  provider: "PPIO",
  providerId: "ppio",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: false,
    maxRefImages: 0,
    edit: false,
    generate: true,
  },

  defaultParams: {},

  createPayload: (options) => {
    const { prompt, width, height } = options;

    const constrained = constrainSize(width, height);

    const payload = {
      prompt,
      size: `${constrained.width}*${constrained.height}`, // PPIO 使用 * 分隔符
    };

    console.log(
      `[PPIO-Z-Image] Payload created: ${constrained.width}*${constrained.height} (original: ${width}x${height})`,
    );
    return payload;
  },

  generate: async (payload, apiKey) => {
    return await PpioApi.sendAsyncRequest(
      payload,
      apiKey,
      "https://api.ppinfra.com/v3/async/z-image-turbo",
    );
  },
};

export default model;
