import type { Tool } from "../core/types/tool";
import { t } from "../i18n";

export const layerDecompositionTool: Tool = {
  id: "layer-decomposition",
  get name() {
    return t("tool_layer_decomposition");
  },
  get description() {
    return t("tool_layer_decomposition");
  },
  custom: true,
  hideRunButton: true,
  parameters: [],
  async execute() {
    throw new Error("Layer decomposition uses a custom panel");
  },
};
