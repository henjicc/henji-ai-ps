import type { EraseModel } from "../../core/types/erase";

const model: EraseModel = {
  id: "fal-bria-eraser",
  name: "Bria Eraser",
  provider: "fal",
  providerId: "fal",
  outputFormats: ["png"],
  defaultOutputFormat: "png",

  createPayload: ({ image, mask }) => ({
    _image: image,
    _mask: mask,
    // Our mask always comes from a user-painted/selection-derived shape, not
    // an algorithmic one like SAM.
    mask_type: "manual",
  }),
};

export default model;
