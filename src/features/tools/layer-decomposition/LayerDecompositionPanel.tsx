import { useEffect, useRef, useState } from "react";
import { runToolTask } from "../../task-center/run-tool-task";
import { placeToolTaskResult } from "../../task-center/place-tool-result";
import { t } from "../../../i18n";
import { ModelManager } from "../../../core/models/model-manager";
import { getToolParams, saveToolParams } from "../../../infrastructure/storage";
import { SpPicker } from "../../../shared/components/SpPicker";
import { SpTextfield } from "../../../shared/components/SpTextfield";
import { getLayerDecompositionModels } from "./models";
import { sanitizeLogValue } from "../../../infrastructure/ai-sdk/logger";
import {
  runLayerDecomposition,
  type DecompositionResult,
} from "./use-cases/run-layer-decomposition";

function resolveLayerModelId(models: { id: string }[]): string {
  const saved = getToolParams("layer-decomposition").modelId;
  if (typeof saved === "string" && models.some((item) => item.id === saved)) {
    return saved;
  }
  return models[0]?.id ?? "";
}

export function LayerDecompositionPanel() {
  const [, setAvailabilityTick] = useState(0);
  useEffect(() => {
    const listener = () => setAvailabilityTick((tick) => tick + 1);
    ModelManager.addListener(listener);
    return () => ModelManager.removeListener(listener);
  }, []);

  const models = getLayerDecompositionModels();
  const preferredModelId = resolveLayerModelId(models);
  const [modelId, setModelId] = useState(preferredModelId);
  const effectiveModelId = models.some((item) => item.id === modelId)
    ? modelId
    : preferredModelId;
  const model = models.find((item) => item.id === effectiveModelId);
  const [size, setSize] = useState("auto");
  const [prompt, setPrompt] = useState("");
  const [stage, setStage] = useState("");
  const [message, setMessage] = useState("");
  const [result, setResult] = useState<
    (DecompositionResult & { taskId: string }) | null
  >(null);
  const cancelled = useRef(false);
  const running = useRef(false);

  useEffect(() => {
    if (modelId !== preferredModelId) {
      const saved = getToolParams("layer-decomposition").modelId;
      const shouldRestoreSaved =
        typeof saved === "string" &&
        saved === preferredModelId &&
        modelId !== saved;
      if (!models.some((item) => item.id === modelId) || shouldRestoreSaved) {
        setModelId(preferredModelId);
        setSize("auto");
      }
    }
  }, [models, modelId, preferredModelId]);

  const run = async (retry = false) => {
    if (running.current || (!retry && !model)) return;
    running.current = true;
    cancelled.current = false;
    setMessage("");
    let activeStage = "capture";
    const changeStage = (next: string) => {
      activeStage = next;
      setStage(next);
    };
    changeStage(retry ? "import" : "capture");
    try {
      if (!retry) setResult(null);
      const output =
        retry && result
          ? result
          : await runToolTask({
              kind: "layer-decomposition",
              parameters: { size },
              modelId: model!.id,
              prompt: prompt || t("tool_layer_decomposition"),
              isCancelled: () => cancelled.current,
              generate: (context) =>
                runLayerDecomposition({
                  modelId: model!.id,
                  size,
                  prompt,
                  requestId: context.requestId,
                  targetDocument: context.targetDocument,
                  isCancelled: context.isCancelled,
                  onPending: context.onPending,
                  onStage: changeStage,
                  onCaptured: (source) =>
                    context.onCaptured({ kind: "layer-decomposition", source }),
                }),
              result: (output) => ({
                urls: output.stack.outputs.map((layer) => layer.url),
                metadata: { kind: "layer-decomposition", ...output },
              }),
            });
      setResult(output);
      changeStage("import");
      const placed = await placeToolTaskResult(output.taskId, {
        isCancelled: () => cancelled.current,
      });
      setResult(null);
      setMessage(
        t("layer_decomposition_done", {
          count: String(
            placed?.kind === "layer-decomposition"
              ? placed.count
              : output.stack.outputs.length,
          ),
        }),
      );
    } catch (error) {
      if (!cancelled.current) {
        console.error(
          "[LayerDecomposition]",
          sanitizeLogValue({
            modelId: effectiveModelId,
            stage: activeStage,
            error,
            stack: error instanceof Error ? error.stack : undefined,
          }),
        );
      }
      setMessage(
        cancelled.current
          ? t("layer_decomposition_cancelled")
          : error instanceof Error
            ? `${t(`layer_decomposition_failed_${activeStage}`)} ${error.message}`
            : String(error),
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
      <div>
        <sp-label>{t("label_model")}</sp-label>
        <SpPicker
          value={effectiveModelId}
          options={models.map((item) => ({
            value: item.id,
            label: item.name,
          }))}
          onChange={(id) => {
            if (running.current) return;
            setModelId(id);
            setSize("auto");
            saveToolParams("layer-decomposition", {
              ...getToolParams("layer-decomposition"),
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
      <div>
        <sp-label>{t("label_resolution")}</sp-label>
        <SpPicker
          value={size}
          options={[
            { value: "auto", label: t("option_background_auto") },
            ...(model?.sizes.filter((value) => value !== "auto") ?? []).map(
              (value) => ({ value, label: value }),
            ),
          ]}
          onChange={setSize}
          style={{ width: "100%" }}
        />
      </div>
      <div>
        <sp-label>{t("layer_decomposition_prompt")}</sp-label>
        <SpTextfield
          multiline
          value={prompt}
          onChange={setPrompt}
          style={{ width: "100%" }}
        />
      </div>
      <sp-button
        variant="cta"
        disabled={Boolean(stage) || !model}
        onClick={() => void run()}
        style={{ width: "100%" }}
      >
        {stage
          ? t(`layer_decomposition_${stage}`)
          : t("tool_layer_decomposition")}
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
          {t("layer_decomposition_retry")}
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
