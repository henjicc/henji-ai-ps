import type { EraseModel } from "../../core/types/erase";
import { sdkManagedEraseSubmit } from "./sdk-managed-submit";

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
    _image: image,
    _mask: mask,
    mode: options?.mode || "standard",
  }),

  submit: sdkManagedEraseSubmit,
};

export default model;
