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
  private dynamicTools = new Map<string, Tool[]>();

  setDynamicTools(source: string, tools: Tool[]): void {
    const key = source.trim().toLowerCase();
    if (!key) return;
    if (tools.length === 0) {
      this.dynamicTools.delete(key);
      return;
    }
    this.dynamicTools.set(key, [...tools]);
  }

  clearDynamicTools(source: string): void {
    this.dynamicTools.delete(source.trim().toLowerCase());
  }

  getTools(): Tool[] {
    if (this.dynamicTools.size === 0) return TOOLS;
    const dynamic: Tool[] = [];
    for (const list of this.dynamicTools.values()) {
      dynamic.push(...list);
    }
    return [...TOOLS, ...dynamic];
  }

  getTool(id: string): Tool | undefined {
    return this.getTools().find((tool) => tool.id === id);
  }

  getDefaultTool(): Tool | undefined {
    return this.getTools()[0];
  }
}

export const ToolManager = new ToolManagerClass();
