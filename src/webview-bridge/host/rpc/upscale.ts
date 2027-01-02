import { psCaptureMutex } from "../../../core/use-cases/run-generation";
import { placeToolTaskResult } from "../../../features/task-center/place-tool-result";
import { runToolTask } from "../../../features/task-center/run-tool-task";
import { runUpscale } from "../../../features/tools/upscale/use-cases/run-upscale";
import { t } from "../../../i18n";
import { sanitizeLogValue } from "../../../infrastructure/ai-sdk/logger";
import {
  getEnabledUpscaleModel,
  getUpscaleModels,
  upscaleDefaults,
  visibleUpscaleParams,
} from "../../../infrastructure/ai-sdk/upscale-models";
import {
  assertExtensionModelEnabled,
  getEnabledExtensionProviders,
  isExtensionModelId,
} from "../../../infrastructure/extensions/runtime";
import {
  getComfyUiConfig,
  getProviders,
  getToolParams,
  getUnifiedProviderApiKey,
  isProviderEnabled,
  saveToolParams,
} from "../../../infrastructure/storage";
import type { UpscaleDestination } from "../../../photoshop/commands/upscale-result";
import { isTaskCancellationRequested } from "../../../store/task-store";
import { useUpscaleStore } from "../../../store/upscale-store";
import type {
  SerializedUpscaleParam,
  UpscaleRunArgs,
  UpscaleRunRpcResult,
} from "../../protocol";
import { emitToast } from "../connection";
import { notifyCanvasStateChanged } from "../snapshot";
import { isCancellationError } from "./cancellation";
import type { RpcHandlers } from "./types";

function toPlainUpscaleParams(
  raw: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      out[k] = v;
    }
  }
  return out;
}

function buildUpscaleVisibleParams(
  modelId: string,
  params: Record<string, string | number | boolean>,
): SerializedUpscaleParam[] {
  const result: SerializedUpscaleParam[] = [];
  for (const param of visibleUpscaleParams(modelId, params)) {
    if (
      param.type !== "dropdown" &&
      param.type !== "number" &&
      param.type !== "switch" &&
      param.type !== "text"
    ) {
      continue;
    }
    const paramKey = param.transferKey ?? param.id;
    const translatedLabel = t(`upscale_param_${paramKey}`);
    const label =
      param.label ||
      (translatedLabel === `upscale_param_${paramKey}`
        ? paramKey
        : translatedLabel);
    const isFactorParam =
      param.transferKey === "upscaleFactor" ||
      param.id === "falBriaExactFactor" ||
      param.id === "falKandinskyImgSrFactor";
    const isNumericDropdown =
      param.type === "dropdown" &&
      (param.valueType === "number" || typeof param.default === "number");
    result.push({
      id: param.id,
      label,
      type: param.type,
      value: params[param.id],
      ...(param.type === "number"
        ? { min: param.min, max: param.max, step: param.step }
        : {}),
      isNumericDropdown,
      options:
        param.type === "dropdown"
          ? (param.options ?? [])
              .filter((o) => !o.disabled)
              .map((o) => {
                const translated = t(`upscale_option_${o.value}`);
                return {
                  value: o.value,
                  label:
                    o.label ??
                    (isFactorParam && String(o.value) !== "auto"
                      ? `${o.value}×`
                      : translated === `upscale_option_${o.value}`
                        ? String(o.value)
                        : translated),
                };
              })
          : undefined,
    });
  }
  return result;
}

async function listAvailableUpscaleModels() {
  const rawProviders = getProviders();
  const keyFlags = await Promise.all(
    rawProviders.map(async (p) => {
      const key = await getUnifiedProviderApiKey(p.id);
      return [p.id, Boolean(key.trim())] as const;
    }),
  );
  const enabledProviderIds = new Set<string>();
  for (let i = 0; i < rawProviders.length; i += 1) {
    const p = rawProviders[i];
    if (keyFlags[i][1] && isProviderEnabled(p.id)) {
      enabledProviderIds.add(p.id);
    }
  }
  if (getComfyUiConfig().enabled) {
    enabledProviderIds.add("comfyui");
  }
  for (const extProv of getEnabledExtensionProviders()) {
    enabledProviderIds.add(extProv.id);
  }
  return getUpscaleModels().filter((m) =>
    enabledProviderIds.has(m.providerId.toLowerCase()),
  );
}

export const upscaleRpcHandlers: RpcHandlers = {
  "upscale.getInit": async () => {
    const models = await listAvailableUpscaleModels();
    const saved = getToolParams("image-upscale");
    const savedModel =
      typeof saved.modelId === "string" &&
      models.some((m) => m.id === saved.modelId)
        ? saved.modelId
        : (models[0]?.id ?? "");
    const destination: UpscaleDestination =
      saved.destination === "fit-original" ||
      saved.destination === "new-artboard"
        ? saved.destination
        : "new-document";
    const params = savedModel
      ? toPlainUpscaleParams(upscaleDefaults(savedModel))
      : {};
    return {
      modelId: savedModel,
      destination,
      params,
      visibleParams: savedModel
        ? buildUpscaleVisibleParams(savedModel, params)
        : [],
    };
  },
  "upscale.resolveParams": async (args) => {
    const modelId = String(args?.modelId ?? "");
    if (!modelId || !getEnabledUpscaleModel(modelId)) {
      return [];
    }
    const params = (args?.params ?? {}) as Record<
      string,
      string | number | boolean
    >;
    return buildUpscaleVisibleParams(modelId, params);
  },
  "upscale.selectModel": async (args) => {
    const requestedId = String(args?.modelId ?? "");
    const available = await listAvailableUpscaleModels();
    const isValid =
      Boolean(requestedId) &&
      (available.some((m) => m.id === requestedId) ||
        Boolean(getEnabledUpscaleModel(requestedId)));
    if (!isValid) {
      return {
        modelId: "",
        params: {},
        visibleParams: [],
      };
    }
    saveToolParams("image-upscale", {
      ...getToolParams("image-upscale"),
      modelId: requestedId,
    });
    const params = toPlainUpscaleParams(upscaleDefaults(requestedId));
    return {
      modelId: requestedId,
      params,
      visibleParams: buildUpscaleVisibleParams(requestedId, params),
    };
  },
  "upscale.setDestination": async (args) => {
    const destination: UpscaleDestination =
      args?.destination === "fit-original" ||
      args?.destination === "new-artboard"
        ? args.destination
        : "new-document";
    saveToolParams("image-upscale", {
      ...getToolParams("image-upscale"),
      destination,
    });
    return null;
  },
  "upscale.run": async (args) => {
    const input = args as UpscaleRunArgs;
    const existing = useUpscaleStore.getState().result;
    if (input.reuse) {
      if (!existing?.taskId) {
        const empty: UpscaleRunRpcResult = { taskId: null, message: "" };
        return empty;
      }
      try {
        const placed = await placeToolTaskResult(existing.taskId, {
          destination: input.destination,
          isCancelled: () => isTaskCancellationRequested(existing.taskId!),
        });
        const message =
          placed?.kind === "upscale"
            ? t(
                input.destination === "new-document"
                  ? "upscale_done_new"
                  : input.destination === "new-artboard"
                    ? "upscale_done_artboard"
                    : "upscale_done_fit",
                {
                  width: String(placed.width),
                  height: String(placed.height),
                },
              )
            : "";
        const res: UpscaleRunRpcResult = { taskId: existing.taskId, message };
        return res;
      } finally {
        notifyCanvasStateChanged();
      }
    }

    const model = getUpscaleModels().find((m) => m.id === input.modelId);
    if (!model) {
      if (isExtensionModelId(input.modelId)) {
        assertExtensionModelEnabled(input.modelId, { kind: "upscale" });
        throw new Error(`扩展模型「${input.modelId}」不可用或不支持当前工具`);
      }
      const empty: UpscaleRunRpcResult = { taskId: null, message: "" };
      return empty;
    }

    let createdTaskId: string | null = null;
    let activeStage: "capture" | "generate" | "import" = "capture";
    let readySettled = false;
    let resolveReady!: (value: UpscaleRunRpcResult) => void;
    const readyPromise = new Promise<UpscaleRunRpcResult>((resolve) => {
      resolveReady = (value) => {
        if (readySettled) return;
        readySettled = true;
        resolve(value);
      };
    });

    const detachedUpscale = runToolTask({
      kind: "upscale",
      parameters: { ...input.params, destination: input.destination },
      modelId: model.id,
      providerId: model.providerId,
      prompt: model.name,
      captureMutex: psCaptureMutex,
      onTaskCreated: (taskId) => {
        createdTaskId = taskId;
      },
      onReadyToDetach: (taskId) => {
        createdTaskId = taskId;
        resolveReady({ taskId });
      },
      generate: (context) =>
        runUpscale({
          modelId: model.id,
          params: input.params,
          requestId: context.requestId,
          targetDocument: context.targetDocument,
          isCancelled: context.isCancelled,
          onPending: context.onPending,
          onStage: (stage) => {
            activeStage = stage;
          },
          onCaptured: (source) =>
            context.onCaptured({
              kind: "upscale",
              source,
              destination: input.destination,
              name: model.name,
            }),
        }),
      result: (out) => ({
        urls: [out.url],
        metadata: {
          kind: "upscale",
          source: out.source,
          name: out.name,
          destination: input.destination,
        },
      }),
    });

    void detachedUpscale
      .then(async (output) => {
        useUpscaleStore.getState().setResult(output);
        if (!output.taskId) throw new Error("Missing upscale task ID");
        resolveReady({ taskId: output.taskId });
        activeStage = "import";
        const placed = await placeToolTaskResult(output.taskId, {
          destination: input.destination,
          isCancelled: () => isTaskCancellationRequested(output.taskId),
          trigger: "auto",
        });
        if (placed?.kind === "upscale") {
          const doneMsg = t(
            input.destination === "new-document"
              ? "upscale_done_new"
              : input.destination === "new-artboard"
                ? "upscale_done_artboard"
                : "upscale_done_fit",
            { width: String(placed.width), height: String(placed.height) },
          );
          emitToast(doneMsg, "success");
        }
      })
      .catch((error) => {
        const cancelled = isCancellationError(error, {
          taskId: createdTaskId,
        });
        if (!cancelled) {
          console.error(
            "[Upscale]",
            sanitizeLogValue({
              modelId: input.modelId,
              taskId: createdTaskId,
              stage: activeStage,
              error,
            }),
          );
          const errMsg = `${t(`upscale_failed_${activeStage}`)} ${
            error instanceof Error ? error.message : String(error)
          }`;
          emitToast(errMsg, "error");
          resolveReady({ taskId: createdTaskId, message: errMsg });
          return;
        }
        resolveReady({
          taskId: createdTaskId,
          message: t("upscale_cancelled"),
        });
      })
      .finally(() => {
        notifyCanvasStateChanged();
      });

    return await readyPromise;
  },
};
