import type { Tool } from "../core/types/tool";
import { quickSaveTool } from "./quick-save";
import { imageEraseTool } from "./image-erase";
import { registrationLabTool } from "./registration-lab";
import { autoMaskLabTool } from "./auto-mask-lab";
import { layerDecompositionTool } from "./layer-decomposition";
import { imageUpscaleTool } from "./image-upscale";

// Registry of available tools. Order determines dropdown display order.
const isDevelopmentBuild = ["dev", "build"].includes(
  String(import.meta.env.VITE_BOLT_MODE || ""),
);
const TOOLS: Tool[] = [
  quickSaveTool,
  imageEraseTool,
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
