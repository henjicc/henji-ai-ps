import { t } from "../i18n";
import type { Tool } from "../core/types/tool";

export const registrationLabTool: Tool = {
  id: "registration-lab",
  get name() {
    return t("tool_registration_lab_name");
  },
  get description() {
    return t("tool_registration_lab_desc");
  },
  custom: true,
  hideRunButton: true,
  parameters: [],
  async execute() {
    throw new Error("registration-lab is rendered by a custom component");
  },
};
