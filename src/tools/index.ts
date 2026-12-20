import type { Tool } from "../core/types/tool";
import { t } from "../i18n";
import { quickSaveTool } from "./quick-save";
import { imageEraseTool } from "./image-erase";
import { registrationLabTool } from "./registration-lab";
import { autoMaskLabTool } from "./auto-mask-lab";
import { layerDecompositionTool } from "./layer-decomposition";
import { imageUpscaleTool } from "./image-upscale";

export const outpaintTool: Tool = {
  id: "outpaint",
  get name() {
    return t("tool_outpaint_name");
  },
  get description() {
    return t("tool_outpaint_desc");
  },
  custom: true,
  hideRunButton: true,
  parameters: [],
  async execute() {
    throw new Error("outpaint is rendered by a custom component");
  },
};

// Registry of available tools. Order determines dropdown display order.
const isDevelopmentBuild = ["dev", "build"].includes(
  String(import.meta.env.VITE_BOLT_MODE || ""),
);
const TOOLS: Tool[] = [
  quickSaveTool,
  imageEraseTool,
  outpaintTool,
  imageUpscaleTool,
  layerDecompositionTool,
  ...(isDevelopmentBuild ? [registrationLabTool, autoMaskLabTool] : []),
];

class ToolManagerClass {
  getTools(): Tool[] {
    return TOOLS;
  }

  getTool(id: string): Tool | undefined {
    return TOOLS.find((tool) => tool.id === id);
  }

  getDefaultTool(): Tool | undefined {
    return TOOLS[0];
  }
}

export const ToolManager = new ToolManagerClass();
