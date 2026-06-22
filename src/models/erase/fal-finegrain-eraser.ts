import { FalApi } from "../../providers/fal";
import type { EraseModel } from "../../core/types/erase";

// https://fal.ai/models/fal-ai/finegrain-eraser/mask/api
const MODEL_ID = "fal-ai/finegrain-eraser/mask";

const model: EraseModel = {
  id: "fal-finegrain-eraser",
  name: "Finegrain Eraser",
  provider: "fal",
  providerId: "fal",
  outputFormats: ["jpeg"],
  defaultOutputFormat: "jpeg",

  options: [
    {
      id: "mode",
      labelKey: "label_finegrain_mode",
      type: "select",
      default: "standard",
      choices: [
        { value: "express", labelKey: "option_finegrain_mode_express" },
        { value: "standard", labelKey: "option_finegrain_mode_standard" },
        { value: "premium", labelKey: "option_finegrain_mode_premium" },
      ],
    },
  ],

  createPayload: ({ image, mask, options }) => ({
    // Resolved to real URLs in `submit()` — fal's erase endpoint takes
    // `image_url`/`mask_url`, not base64.
    _image: image,
    _mask: mask,
    mode: options?.mode || "standard",
  }),

  submit: async (payload, apiKey, isCancelled) => {
    const { _image, _mask, ...rest } = payload;

    FalApi.throwIfCancelled(isCancelled, "image upload");
    const [imageUrl, maskUrl] = await Promise.all([
      FalApi.uploadBase64(_image as string, apiKey),
      FalApi.uploadBase64(_mask as string, apiKey),
    ]);
    FalApi.throwIfCancelled(isCancelled, "image upload");

    return await FalApi.runQueueModel(
      MODEL_ID,
      { ...rest, image_url: imageUrl, mask_url: maskUrl },
      apiKey,
      isCancelled,
    );
  },
};

export default model;
