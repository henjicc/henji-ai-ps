import { FalApi } from "../../providers/fal";
import type { EraseModel } from "../../core/types/erase";

// https://fal.ai/models/fal-ai/bria/eraser/api
const MODEL_ID = "fal-ai/bria/eraser";

const model: EraseModel = {
  id: "fal-bria-eraser",
  name: "Bria Eraser",
  provider: "fal",
  providerId: "fal",
  outputFormats: ["png"],
  defaultOutputFormat: "png",

  createPayload: ({ image, mask }) => ({
    // Resolved to real URLs in `submit()` — fal's erase endpoint takes
    // `image_url`/`mask_url`, not base64.
    _image: image,
    _mask: mask,
    // Our mask always comes from a user-painted/selection-derived shape, not
    // an algorithmic one like SAM.
    mask_type: "manual",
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
