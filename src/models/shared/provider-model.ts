import type {
  GenerateOptions,
  Model,
  ModelCapabilities,
} from "../../core/types";
import { parseRatio } from "../../shared/utils/size";

export const COMMON_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
];

export function closestRatio(
  width: number,
  height: number,
  ratios: string[],
): string {
  const current = width / height;
  return ratios.reduce((closest, candidate) => {
    const candidateParsed = parseRatio(candidate);
    const closestParsed = parseRatio(closest);
    if (!candidateParsed) return closest;
    if (!closestParsed) return candidate;
    return Math.abs(candidateParsed.ratio - current) <
      Math.abs(closestParsed.ratio - current)
      ? candidate
      : closest;
  }, ratios[0]);
}

export function collectInputImages(
  options: GenerateOptions,
  limit: number,
): string[] {
  const images = [...(options.referenceImages || [])];
  if (options.isEditMode && options.selectionImage)
    images.unshift(options.selectionImage);
  if (images.length > limit) {
    throw new Error(
      `Too many input images (${images.length} > ${limit})`,
    );
  }
  return images;
}

export function imageCapabilities(
  maxImages: number,
  options: {
    edit?: boolean;
    resolution?: boolean;
    quality?: boolean;
    googleSearch?: boolean;
  } = {},
): ModelCapabilities {
  const edit = options.edit !== false;
  const supportsEditReferences = edit && maxImages > 1;
  return {
    auto_size: false,
    multi_image: false,
    feather: false,
    optimize_prompt: false,
    ref_images: supportsEditReferences,
    ref_images_generate: edit,
    maxRefImages: supportsEditReferences ? maxImages - 1 : 0,
    maxRefImagesGenerate: edit ? maxImages : 0,
    resolution: options.resolution,
    quality_select: options.quality,
    google_search: options.googleSearch,
    forceRatioLimit: true,
    useModelRatios: true,
    edit,
    generate: true,
  };
}

export function falImageSize(ratio: string): { width: number; height: number } {
  const [ratioWidth, ratioHeight] = ratio.split(":").map(Number);
  const targetArea = 1024 * 1024;
  const width =
    Math.ceil(Math.sqrt(targetArea * (ratioWidth / ratioHeight)) / 16) * 16;
  const height =
    Math.ceil(Math.sqrt(targetArea * (ratioHeight / ratioWidth)) / 16) * 16;
  return { width, height };
}

export function defineModel(model: Model): Model {
  return model;
}
