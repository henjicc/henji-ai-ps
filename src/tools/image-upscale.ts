import type { Tool } from "../core/types/tool";
import { t } from "../i18n";

export const imageUpscaleTool: Tool = {
  id: "image-upscale",
  get name() {
    return t("tool_upscale");
  },
  description: "",
  custom: true,
  hideRunButton: true,
  parameters: [],
  async execute() {
    throw new Error("AI Upscale uses a custom panel");
  },
};
