/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  estimateErasePrice,
  estimateLayerDecompositionPrice,
  estimateOutpaintPrice,
  estimateUpscalePrice,
} from "../../../infrastructure/ai-sdk/price-estimate";
import {
  getShowPriceEstimate,
  getToolParams,
  saveToolParams,
} from "../../../infrastructure/storage";
import { app, fs } from "../../../photoshop/host";
import { resolveActiveScopeBounds } from "../../../photoshop/queries/artboards";
import { useAppStore } from "../../../store/app-store";
import { ToolManager } from "../../../tools";
import type { ToolPriceEstimateArgs } from "../../protocol";
import type { RpcArgs, RpcHandlers } from "./types";

function readParams(args: RpcArgs): Record<string, unknown> {
  return (args.params ?? {}) as Record<string, unknown>;
}

export const toolsRpcHandlers: RpcHandlers = {
  "tools.getParams": async (args) => {
    const toolId = String(args?.toolId ?? "");
    const tool = ToolManager.getTool(toolId);
    const saved = getToolParams(toolId);
    const merged: Record<string, unknown> = { ...saved };
    tool?.parameters.forEach((p) => {
      if (merged[p.id] === undefined) merged[p.id] = p.default;
    });
    return merged;
  },
  "tools.saveParams": async (args) => {
    saveToolParams(String(args?.toolId ?? ""), readParams(args));
    return null;
  },
  "tools.run": async (args) => {
    const tool = ToolManager.getTool(String(args?.toolId ?? ""));
    if (!tool) return null;
    const result = await tool.execute(readParams(args));
    return result ?? null;
  },
  "tools.pickFolder": async () => {
    try {
      const folder: any = await (fs as any).getFolder();
      if (!folder) return null;
      const token = await fs.createPersistentToken(folder);
      return {
        name: folder.name,
        nativePath: folder.nativePath,
        token,
      };
    } catch {
      return null;
    }
  },
  "tools.estimatePrice": async (args) => {
    if (!getShowPriceEstimate()) return null;
    const input = args as ToolPriceEstimateArgs | undefined;
    if (!input || !input.modelId) return null;
    const language = useAppStore.getState().language;
    if (input.kind === "erase") {
      return estimateErasePrice({
        modelId: input.modelId,
        options: input.options,
        count: input.count,
        language,
      });
    }
    if (input.kind === "layer-decomposition") {
      return estimateLayerDecompositionPrice({
        modelId: input.modelId,
        size: input.size,
        language,
      });
    }
    if (input.kind === "upscale") {
      let inputMegapixels: number | undefined;
      try {
        const doc = app.activeDocument;
        if (
          doc &&
          typeof doc.width === "number" &&
          typeof doc.height === "number"
        ) {
          const scope = await resolveActiveScopeBounds(doc.id).catch(
            () => null,
          );
          const scopeW = scope?.bounds.width ?? doc.width;
          const scopeH = scope?.bounds.height ?? doc.height;
          const mp = (scopeW * scopeH) / 1_000_000;
          if (Number.isFinite(mp) && mp > 0) inputMegapixels = mp;
        }
      } catch {
        // Ignore unavailable active document; estimateUpscalePrice falls back to 1 MP.
      }
      return estimateUpscalePrice({
        modelId: input.modelId,
        params: input.params,
        language,
        inputMegapixels,
      });
    }
    if (input.kind === "outpaint") {
      return estimateOutpaintPrice({
        modelId: input.modelId,
        targetWidth: input.targetWidth,
        targetHeight: input.targetHeight,
        totalCalls: input.totalCalls,
        controls: input.controls,
        language,
      });
    }
    return null;
  },
};
