import { KieApi } from "../../providers/kie";
import type { Model } from "../../core/types";

const ASPECT_RATIOS = [
  { str: "1:1", ratio: 1 },
  { str: "4:3", ratio: 4 / 3 },
  { str: "3:4", ratio: 3 / 4 },
  { str: "16:9", ratio: 16 / 9 },
  { str: "9:16", ratio: 9 / 16 },
];

function findClosestAspectRatio(width: number, height: number): string {
  const currentRatio = width / height;

  let closest = ASPECT_RATIOS[0];
  let minDiff = Math.abs(closest.ratio - currentRatio);

  for (const ar of ASPECT_RATIOS) {
    const diff = Math.abs(ar.ratio - currentRatio);
    if (diff < minDiff) {
      minDiff = diff;
      closest = ar;
    }
  }

  console.log(
    `[KIE-Z-Image] Calculated aspect ratio: ${width}x${height} -> ${closest.str}`,
  );
  return closest.str;
}

const model: Model = {
  id: "kie-z-image-turbo",
  name: "Z-Image-Turbo",
  provider: "KIE",
  providerId: "kie",

  capabilities: {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: false,
    maxRefImages: 0,
    forceRatioLimit: true,
    edit: false,
    generate: true,
  },

  supportedRatios: ["1:1", "4:3", "3:4", "16:9", "9:16"],

  defaultParams: {},

  createPayload: (options) => {
    const { prompt, width, height } = options;

    const aspectRatio = findClosestAspectRatio(width, height);

    const payload = {
      model: "z-image",
      input: {
        prompt,
        aspect_ratio: aspectRatio,
      },
    };

    console.log(`[KIE-Z-Image] Payload created: ratio=${aspectRatio}`);
    return payload;
  },

  generate: async (payload, apiKey, isCancelled) => {
    return await KieApi.sendRequest(payload, apiKey, isCancelled);
  },
};

export default model;
