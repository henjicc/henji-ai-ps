import type { Tool } from "../core/types/tool";
import { t } from "../i18n";

export const autoMaskLabTool: Tool = {
  id: "auto-mask-lab",
  get name() {
    return t("tool_auto_mask_lab_name");
  },
  get description() {
    return t("tool_auto_mask_lab_desc");
  },
  custom: true,
  hideRunButton: true,
  parameters: [],
  async execute() {
    throw new Error("auto-mask-lab is rendered by a custom component");
  },
};
