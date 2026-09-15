import { useRef, useState } from "react";
import {
  runToolTask,
  markToolResultPlaced,
} from "../../task-center/run-tool-task";
import { t } from "../../../i18n";
import {
  UPSCALE_MODELS,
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
import { runUpscale, placeUpscaleResult } from "./use-cases/run-upscale";

export function ImageUpscalePanel() {
  const [modelId, setModelId] = useState(UPSCALE_MODELS[0].id);
  const [params, setParams] = useState(() => upscaleDefaults(modelId));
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
  const model = UPSCALE_MODELS.find((item) => item.id === modelId)!;

  const patch = (id: string, value: string | number | boolean) => {
    if (!running.current) setParams((current) => ({ ...current, [id]: value }));
  };
  const run = async (reuse: boolean) => {
    if (running.current || (reuse && !result)) return;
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
              modelId,
              prompt: model.name,
              isCancelled: () => cancelled.current,
              generate: (context) =>
                runUpscale({
                  modelId,
                  params,
                  requestId: context.requestId,
                  isCancelled: context.isCancelled,
                  onPending: context.onPending,
                  onStage: changeStage,
                  onCaptured: (source) =>
                    context.onCaptured({
                      kind: "upscale",
                      source,
                      destination,
                      name: model.name,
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
      changeStage("import");
      const size = await placeUpscaleResult(
        output.url,
        output.source,
        destination,
        output.name,
        () => cancelled.current,
      );
      markToolResultPlaced(output.taskId);
      setMessage(
        t(
          destination === "new-document"
            ? "upscale_done_new"
            : "upscale_done_fit",
          { width: String(size.width), height: String(size.height) },
        ),
      );
    } catch (error) {
      if (!cancelled.current)
        console.error(
          "[Upscale]",
          sanitizeLogValue({ modelId, stage: activeStage, error }),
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
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        minWidth: 0,
      }}
    >
      <div style={{ fontSize: "12px", whiteSpace: "normal" }}>
        {t("upscale_input_hint")}
      </div>
      <div>
        <sp-label>{t("label_model")} · Fal</sp-label>
        <SpPicker
          value={modelId}
          options={UPSCALE_MODELS.map((item) => ({
            value: item.id,
            label: item.name,
          }))}
          onChange={(id) => {
            if (running.current) return;
            setModelId(id);
            setParams(upscaleDefaults(id));
          }}
          style={{ width: "100%" }}
        />
      </div>
      <div style={{ fontSize: "12px", whiteSpace: "normal" }}>
        {t(model.hintKey)}
      </div>
      {visibleUpscaleParams(modelId, params).map((param) => {
        const label = t(`upscale_param_${param.transferKey}`);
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
                      param.transferKey === "upscaleFactor"
                        ? `${o.value}×`
                        : t(`upscale_option_${o.value}`) ===
                            `upscale_option_${o.value}`
                          ? String(o.value)
                          : t(`upscale_option_${o.value}`),
                  }))}
                onChange={(value) =>
                  patch(
                    param.id,
                    param.valueType === "number" ? Number(value) : value,
                  )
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
            saveToolParams("image-upscale", { destination: value });
          }}
          style={{ width: "100%" }}
        />
      </div>
      <div style={{ fontSize: "12px", whiteSpace: "normal" }}>
        {t(
          destination === "new-document"
            ? "upscale_new_hint"
            : "upscale_fit_hint",
        )}
      </div>
      <sp-button
        variant="cta"
        disabled={Boolean(stage)}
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
