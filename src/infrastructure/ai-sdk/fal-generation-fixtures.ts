import type { GenerateOptions, Model } from "../../core/types";
import {
  falGptImage2,
  falGrokImagine20,
  falNanoBanana2,
  falNanoBananaPro,
  falQwenImage30,
  falSeedream50Lite,
  falSeedream50Pro,
  falZImageTurbo,
} from "../../models/fal/catalog";

export interface GenerationFixture {
  legacyModelId: string;
  model: Model;
  textBody: Record<string, unknown>;
  mediaBody?: Record<string, unknown>;
  mediaOptions?: Partial<GenerateOptions>;
  textRoute: string;
  mediaRoute?: string;
}

export const FAL_FIXTURES: readonly GenerationFixture[] = [
  {
    legacyModelId: "fal-seedream-5-0-pro",
    model: falSeedream50Pro,
    textRoute: "bytedance/seedream/v5/pro/text-to-image",
    mediaRoute: "bytedance/seedream/v5/pro/edit",
    textBody: {
      prompt: "fixture prompt",
      image_size: { width: 1376, height: 768 },
      num_images: 1,
      enable_safety_checker: true,
    },
  },
  {
    legacyModelId: "fal-seedream-5-0-lite",
    model: falSeedream50Lite,
    textRoute: "bytedance/seedream/v5/lite/text-to-image",
    mediaRoute: "bytedance/seedream/v5/lite/edit",
    textBody: {
      prompt: "fixture prompt",
      image_size: { width: 1376, height: 768 },
      num_images: 1,
      max_images: 1,
      enable_safety_checker: true,
    },
  },
  {
    legacyModelId: "fal-qwen-image-3-0",
    model: falQwenImage30,
    textRoute: "alibaba/qwen-image-3/text-to-image",
    mediaRoute: "alibaba/qwen-image-3/edit",
    textBody: {
      prompt: "fixture prompt",
      enable_prompt_expansion: false,
      enable_safety_checker: true,
      num_images: 1,
      image_size: { width: 1376, height: 768 },
    },
    mediaBody: {
      prompt: "fixture prompt",
      enable_prompt_expansion: false,
      enable_safety_checker: true,
      num_images: 1,
      image_urls: ["https://files.fixture/1.png"],
    },
  },
  {
    legacyModelId: "fal-z-image-turbo",
    model: falZImageTurbo,
    textRoute: "fal-ai/z-image/turbo",
    mediaRoute: "fal-ai/z-image/turbo/image-to-image",
    textBody: {
      prompt: "fixture prompt",
      image_size: { width: 1376, height: 768 },
      num_inference_steps: 8,
      num_images: 1,
      enable_safety_checker: true,
      acceleration: "regular",
      enable_prompt_expansion: false,
    },
    mediaBody: {
      prompt: "fixture prompt",
      image_size: { width: 1376, height: 768 },
      num_inference_steps: 8,
      num_images: 1,
      enable_safety_checker: true,
      acceleration: "regular",
      enable_prompt_expansion: false,
      image_url: "https://files.fixture/1.png",
      strength: 0.75,
    },
  },
  {
    legacyModelId: "fal-gpt-image-2",
    model: falGptImage2,
    textRoute: "openai/gpt-image-2",
    mediaRoute: "openai/gpt-image-2/edit",
    textBody: {
      prompt: "fixture prompt",
      image_size: { width: 1376, height: 768 },
      quality: "medium",
      num_images: 1,
    },
  },
  {
    legacyModelId: "fal-nano-banana-2",
    model: falNanoBanana2,
    textRoute: "fal-ai/nano-banana-2",
    mediaRoute: "fal-ai/nano-banana-2/edit",
    textBody: {
      prompt: "fixture prompt",
      aspect_ratio: "16:9",
      resolution: "2K",
      num_images: 1,
      limit_generations: true,
      enable_web_search: false,
    },
  },
  {
    legacyModelId: "fal-nano-banana-pro",
    model: falNanoBananaPro,
    textRoute: "fal-ai/nano-banana-pro",
    mediaRoute: "fal-ai/nano-banana-pro/edit",
    textBody: {
      prompt: "fixture prompt",
      aspect_ratio: "16:9",
      resolution: "2K",
      num_images: 1,
      limit_generations: true,
      enable_web_search: false,
    },
  },
  {
    legacyModelId: "fal-grok-imagine-2-0",
    model: falGrokImagine20,
    textRoute: "xai/grok-imagine-image/v2.0/text-to-image",
    mediaRoute: "xai/grok-imagine-image/v2.0/edit",
    textBody: {
      prompt: "fixture prompt",
      aspect_ratio: "16:9",
      resolution: "2k",
      quality: "medium",
      num_images: 1,
    },
  },
];
