import { FalApi } from "../../providers/fal";
import type { EraseModel } from "../../core/types/erase";

// https://fal.ai/models/fal-ai/flux-pro/v1/erase/api
const MODEL_ID = "fal-ai/flux-pro/v1/erase";

const model: EraseModel = {
  id: "fal-flux-pro-erase",
  name: "Flux Pro Erase",
  provider: "FAL",
  providerId: "fal",
  outputFormats: ["jpeg", "png"],
  defaultOutputFormat: "jpeg",

  createPayload: ({ image, mask, outputFormat }) => ({
    // Resolved to real URLs in `submit()` — FAL's erase endpoint takes
    // `image_url`/`mask_url`, not base64.
    _image: image,
    _mask: mask,
    output_format: outputFormat || "jpeg",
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
