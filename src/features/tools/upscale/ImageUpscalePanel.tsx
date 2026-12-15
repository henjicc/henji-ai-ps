import { useEffect, useRef, useState } from "react";
import { runToolTask } from "../../task-center/run-tool-task";
import { placeToolTaskResult } from "../../task-center/place-tool-result";
import { t } from "../../../i18n";
import { ModelManager } from "../../../core/models/model-manager";
import {
  getUpscaleModels,
  upscaleDefaults,
  visibleUpscaleParams,
} from "../../../infrastructure/ai-sdk/upscale-models";
import { sanitizeLogValue } from "../../../infrastructure/ai-sdk/logger";
import { getToolParams, saveToolParams } from "../../../infrastructure/storage";
import { SpPicker } from "../../../shared/components/SpPicker";
import { SpCheckbox } from "../../../shared/components/SpCheckbox";
import { SpSlider } from "../../../shared/components/SpSlider";
import { useUpscaleStore } from "../../../store/upscale-store";
import type { UpscaleDestination } from "../../../photoshop/commands/upscale-result";
import { runUpscale } from "./use-cases/run-upscale";

function resolveUpscaleModelId(models: { id: string }[]): string {
  const saved = getToolParams("image-upscale").modelId;
  if (typeof saved === "string" && models.some((item) => item.id === saved)) {
    return saved;
  }
  return models[0]?.id ?? "";
}

export function ImageUpscalePanel() {
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const listener = () => setAvailabilityTick((tick) => tick + 1);
    ModelManager.addListener(listener);
    return () => ModelManager.removeListener(listener);
  }, []);

  const models = getUpscaleModels();
  const preferredModelId = resolveUpscaleModelId(models);
  const [modelId, setModelId] = useState<string>(() => preferredModelId);
  const effectiveModelId = models.some((item) => item.id === modelId)
    ? modelId
    : preferredModelId;
  const [params, setParams] = useState(() =>
    effectiveModelId ? upscaleDefaults(effectiveModelId) : {},
  );
  const [destination, setDestination] = useState<UpscaleDestination>(() =>
    getToolParams("image-upscale").destination === "fit-original"
      ? "fit-original"
      : "new-document",
  );
  const [stage, setStage] = useState("");
  const [message, setMessage] = useState("");
  const { result, setResult } = useUpscaleStore();
  const running = useRef(false);
  const cancelled = useRef(false);
  const model = models.find((item) => item.id === effectiveModelId);

  useEffect(() => {
    if (modelId !== preferredModelId) {
      const saved = getToolParams("image-upscale").modelId;
      const shouldRestoreSaved =
        typeof saved === "string" &&
        saved === preferredModelId &&
        modelId !== saved;
      if (!models.some((item) => item.id === modelId) || shouldRestoreSaved) {
        setModelId(preferredModelId);
        setParams(preferredModelId ? upscaleDefaults(preferredModelId) : {});
      }
    }
  }, [models, modelId, preferredModelId]);

  const patch = (id: string, value: string | number | boolean) => {
    if (!running.current) setParams((current) => ({ ...current, [id]: value }));
  };
  const run = async (reuse: boolean) => {
    if (running.current || (reuse && !result) || (!reuse && !model)) return;
    running.current = true;
    cancelled.current = false;
    setMessage("");
    let activeStage = reuse ? "import" : "capture";
    const changeStage = (value: string) => {
      activeStage = value;
      setStage(value);
    };
    changeStage(activeStage);
    try {
      const output =
        reuse && result
          ? result
          : await runToolTask({
              kind: "upscale",
              parameters: { ...params, destination },
              modelId: model!.id,
              prompt: model!.name,
              isCancelled: () => cancelled.current,
              generate: (context) =>
                runUpscale({
                  modelId: model!.id,
                  params,
                  requestId: context.requestId,
                  targetDocument: context.targetDocument,
                  isCancelled: context.isCancelled,
                  onPending: context.onPending,
                  onStage: changeStage,
                  onCaptured: (source) =>
                    context.onCaptured({
                      kind: "upscale",
                      source,
                      destination,
                      name: model!.name,
                    }),
                }),
              result: (output) => ({
                urls: [output.url],
                metadata: {
                  kind: "upscale",
                  source: output.source,
                  name: output.name,
                  destination,
                },
              }),
            });
      setResult(output);
      if (!output.taskId) throw new Error("Missing upscale task ID");
      changeStage("import");
      const placed = await placeToolTaskResult(output.taskId, {
        destination,
        isCancelled: () => cancelled.current,
      });
      if (placed?.kind === "upscale") {
        setMessage(
          t(
            destination === "new-document"
              ? "upscale_done_new"
              : "upscale_done_fit",
            { width: String(placed.width), height: String(placed.height) },
          ),
        );
      }
    } catch (error) {
      if (!cancelled.current)
        console.error(
          "[Upscale]",
          sanitizeLogValue({
            modelId: effectiveModelId,
            stage: activeStage,
            error,
          }),
        );
      setMessage(
        cancelled.current
          ? t("upscale_cancelled")
          : `${t(`upscale_failed_${activeStage}`)} ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      running.current = false;
      setStage("");
    }
  };

  return (
    <div
      className="panel-stack"
      style={{
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
      }}
    >
      <div>
        <sp-label>{t("label_model")} · Fal</sp-label>
        <SpPicker
          value={effectiveModelId}
          options={models.map((item) => ({
            value: item.id,
            label: item.name,
          }))}
          onChange={(id) => {
            if (running.current) return;
            setModelId(id);
            setParams(upscaleDefaults(id));
            saveToolParams("image-upscale", {
              ...getToolParams("image-upscale"),
              modelId: id,
            });
          }}
          style={{ width: "100%" }}
        />
        {models.length === 0 && (
          <sp-body size="XS" style={{ color: "#888", display: "block" }}>
            {t("info_no_available_models")}
          </sp-body>
        )}
      </div>
      {model &&
        visibleUpscaleParams(model.id, params).map((param) => {
        const paramKey = param.transferKey ?? param.id;
        const label = t(`upscale_param_${paramKey}`);
        const isFactorParam =
          param.transferKey === "upscaleFactor" ||
          param.id === "falBriaExactFactor" ||
          param.id === "falKandinskyImgSrFactor";
        const isNumericDropdown =
          param.type === "dropdown" &&
          (param.valueType === "number" || typeof param.default === "number");
        if (param.type === "switch")
          return (
            <SpCheckbox
              key={param.id}
              checked={params[param.id] === true}
              onChange={(value) => patch(param.id, value)}
            >
              {label}
            </SpCheckbox>
          );
        return (
          <div key={param.id}>
            <sp-label>
              {label}
              {param.type === "number" ? ` · ${params[param.id]}` : ""}
            </sp-label>
            {param.type === "dropdown" && (
              <SpPicker
                value={String(params[param.id])}
                options={param.options
                  .filter((o) => !o.disabled)
                  .map((o) => ({
                    value: String(o.value),
                    label:
                      isFactorParam && String(o.value) !== "auto"
                        ? `${o.value}×`
                        : t(`upscale_option_${o.value}`) ===
                            `upscale_option_${o.value}`
                          ? String(o.value)
                          : t(`upscale_option_${o.value}`),
                  }))}
                onChange={(value) =>
                  patch(param.id, isNumericDropdown ? Number(value) : value)
                }
                style={{ width: "100%" }}
              />
            )}
            {param.type === "number" && (
              <SpSlider
                min={param.min ?? 0}
                max={param.max ?? 100}
                step={param.step ?? 1}
                value={Number(params[param.id])}
                disabled={Boolean(stage)}
                onChange={(value) => patch(param.id, value)}
              />
            )}
          </div>
        );
      })}
      <div>
        <sp-label>{t("upscale_destination")}</sp-label>
        <SpPicker
          value={destination}
          options={[
            { value: "new-document", label: t("upscale_new_document") },
            { value: "fit-original", label: t("upscale_fit_original") },
          ]}
          onChange={(value) => {
            if (
              running.current ||
              (value !== "new-document" && value !== "fit-original")
            )
              return;
            setDestination(value);
            saveToolParams("image-upscale", {
              ...getToolParams("image-upscale"),
              destination: value,
            });
          }}
          style={{ width: "100%" }}
        />
      </div>
      <sp-button
        variant="cta"
        disabled={Boolean(stage) || !model}
        onClick={() => void run(false)}
        style={{ width: "100%" }}
      >
        {stage ? t(`upscale_${stage}`) : t("tool_upscale")}
      </sp-button>
      {stage && (
        <sp-button
          variant="secondary"
          onClick={() => {
            cancelled.current = true;
          }}
        >
          {t("btn_cancel")}
        </sp-button>
      )}
      {!stage && result && (
        <sp-button variant="secondary" onClick={() => void run(true)}>
          {t("upscale_reuse")} · {result.source.name}
        </sp-button>
      )}
      {message && (
        <div
          role="status"
          style={{
            fontSize: "12px",
            whiteSpace: "normal",
            overflowWrap: "anywhere",
          }}
        >
          {message}
        </div>
      )}
    </div>
  );
}
