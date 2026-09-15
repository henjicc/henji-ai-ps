import { useRef, useState } from "react";
import {
  runToolTask,
  markToolResultPlaced,
} from "../../task-center/run-tool-task";
import { Layers } from "lucide-react";
import { t } from "../../../i18n";
import { SpPicker } from "../../../shared/components/SpPicker";
import { SpTextfield } from "../../../shared/components/SpTextfield";
import { UXPIcon } from "../../../shared/components/UXPIcon";
import { LAYER_DECOMPOSITION_MODELS } from "./models";
import { sanitizeLogValue } from "../../../infrastructure/ai-sdk/logger";
import {
  runLayerDecomposition,
  placeDecompositionResult,
  type DecompositionResult,
} from "./use-cases/run-layer-decomposition";

export function LayerDecompositionPanel() {
  const [modelId, setModelId] = useState(
    LAYER_DECOMPOSITION_MODELS[0]?.id ?? "",
  );
  const model = LAYER_DECOMPOSITION_MODELS.find((item) => item.id === modelId);
  const [size, setSize] = useState("auto");
  const [prompt, setPrompt] = useState("");
  const [stage, setStage] = useState("");
  const [message, setMessage] = useState("");
  const [result, setResult] = useState<
    (DecompositionResult & { taskId: string }) | null
  >(null);
  const cancelled = useRef(false);
  const running = useRef(false);

  const run = async (retry = false) => {
    if (running.current) return;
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
              modelId,
              prompt: prompt || t("tool_layer_decomposition"),
              isCancelled: () => cancelled.current,
              generate: (context) =>
                runLayerDecomposition({
                  modelId,
                  size,
                  prompt,
                  requestId: context.requestId,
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
      await placeDecompositionResult(output, () => cancelled.current);
      markToolResultPlaced(output.taskId);
      setResult(null);
      setMessage(
        t("layer_decomposition_done", {
          count: String(output.stack.outputs.length),
        }),
      );
    } catch (error) {
      if (!cancelled.current) {
        console.error(
          "[LayerDecomposition]",
          sanitizeLogValue({
            modelId,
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
          value={modelId}
          options={LAYER_DECOMPOSITION_MODELS.map((item) => ({
            value: item.id,
            label: item.name,
          }))}
          onChange={(id) => {
            if (running.current) return;
            setModelId(id);
            setSize("auto");
          }}
          style={{ width: "100%" }}
        />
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
          value={prompt}
          onChange={setPrompt}
          style={{ width: "100%" }}
        />
      </div>
      <sp-button
        variant="cta"
        disabled={Boolean(stage)}
        onClick={() => void run()}
        style={{ width: "100%" }}
      >
        <UXPIcon icon={Layers} size={16} />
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
