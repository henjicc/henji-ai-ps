import type { Tool } from "../core/types/tool";
import { quickSaveTool } from "./quick-save";
import { imageEraseTool } from "./image-erase";

// Registry of available tools. Order determines dropdown display order.
const TOOLS: Tool[] = [quickSaveTool, imageEraseTool];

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
