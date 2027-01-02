import { appRpcHandlers } from "./app";
import { comfyRpcHandlers } from "./comfy";
import { createRpcHandlers } from "./create";
import { eraseRpcHandlers } from "./erase";
import { layerDecompositionRpcHandlers } from "./layer-decomposition";
import { modelsRpcHandlers } from "./models";
import { outpaintRpcHandlers } from "./outpaint";
import { promptOptimizationRpcHandlers } from "./prompt-optimization";
import { runningHubRpcHandlers } from "./runninghub";
import { settingsRpcHandlers } from "./settings";
import { tasksRpcHandlers } from "./tasks";
import { toolsRpcHandlers } from "./tools";
import { upscaleRpcHandlers } from "./upscale";
import type { RpcArgs, RpcHandlers } from "./types";

export const rpcHandlers: ReadonlyMap<string, RpcHandlers[string]> = new Map(
  [
    appRpcHandlers,
    modelsRpcHandlers,
    createRpcHandlers,
    settingsRpcHandlers,
    promptOptimizationRpcHandlers,
    comfyRpcHandlers,
    runningHubRpcHandlers,
    tasksRpcHandlers,
    toolsRpcHandlers,
    upscaleRpcHandlers,
    eraseRpcHandlers,
    outpaintRpcHandlers,
    layerDecompositionRpcHandlers,
  ].flatMap((handlers) => Object.entries(handlers)),
);

export async function handleRpc(
  method: string,
  args: unknown,
): Promise<unknown> {
  const handler = rpcHandlers.get(method);
  if (!handler) throw new Error(`Unknown host RPC method: ${method}`);
  return handler(
    typeof args === "object" && args !== null ? (args as RpcArgs) : {},
  );
}
