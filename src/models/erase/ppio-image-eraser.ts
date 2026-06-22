import { PpioApi } from "../../providers/ppio";
import { t } from "../../i18n";
import type { EraseModel } from "../../core/types/erase";

// PPIO async image-erase endpoint. Same backend/host as the existing PPIO
// generation + task-result polling (api.ppinfra.com), reachable via the
// manifest's `domains: "all"`.
const ERASE_ENDPOINT = "https://api.ppinfra.com/v3/async/image-eraser";

const model: EraseModel = {
  id: "ppio-image-eraser",
  get name() {
    return t("model_ppio_image_eraser_name");
  },
  provider: "PPIO",
  outputFormats: ["jpeg", "png", "webp"],
  defaultOutputFormat: "png",

  createPayload: ({ image, mask, prompt, outputFormat }) => {
    const payload: Record<string, unknown> = {
      image,
      output_format: outputFormat || "png",
    };
    if (mask) payload.mask = mask;
    if (prompt && prompt.trim()) payload.prompt = prompt.trim();
    return payload;
  },

  submit: async (payload, apiKey, isCancelled) => {
    return await PpioApi.sendAsyncRequest(
      payload,
      apiKey,
      ERASE_ENDPOINT,
      isCancelled,
    );
  },
};

export default model;
