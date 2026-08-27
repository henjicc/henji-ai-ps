import type { EraseModel } from "../../core/types/erase";

const model: EraseModel = {
  id: "fal-flux-pro-erase",
  name: "Flux Pro Erase",
  provider: "fal",
  providerId: "fal",
  outputFormats: ["jpeg"],
  defaultOutputFormat: "jpeg",

  createPayload: ({ image, mask }) => ({
    _image: image,
    _mask: mask,
  }),
};

export default model;
