import { t } from "../i18n";
import type { Tool } from "../core/types/tool";

/**
 * Dropdown entry for the "图像擦除" tool. Its UI is fully custom (independent
 * model picker + full-page drawing mode), so `ToolsPanel` renders a dedicated
 * component instead of going through the generic `parameters` form; this
 * `execute` is never called.
 */
export const imageEraseTool: Tool = {
  id: "image-erase",
  get name() {
    return t("tool_image_erase_name");
  },
  get description() {
    return t("tool_image_erase_desc");
  },
  custom: true,
  hideRunButton: true,
  parameters: [],

  async execute() {
    throw new Error("image-erase is rendered by a custom component");
  },
};
