import { useEffect, useRef, useState } from "react";
import { Layers } from "lucide-react";
import { t } from "../../../i18n";
import { SpPicker } from "../../../shared/components/SpPicker";
import { SpTextfield } from "../../../shared/components/SpTextfield";
import { UXPIcon } from "../../../shared/components/UXPIcon";
import {
  runLayerDecomposition,
  placeDecompositionResult,
  type DecompositionResult,
} from "./use-cases/run-layer-decomposition";

export function LayerDecompositionPanel() {
  const [size, setSize] = useState("auto");
  const [prompt, setPrompt] = useState("");
  const [stage, setStage] = useState("");
  const [message, setMessage] = useState("");
  const [result, setResult] = useState<DecompositionResult | null>(null);
  const cancelled = useRef(false);
  const running = useRef(false);
  useEffect(
    () => () => {
      cancelled.current = true;
    },
    [],
  );

  const run = async (retry = false) => {
    if (running.current) return;
    running.current = true;
    cancelled.current = false;
    setMessage("");
    try {
      if (!retry) setResult(null);
      const output =
        retry && result
          ? result
          : await runLayerDecomposition({
              size,
              prompt,
              isCancelled: () => cancelled.current,
              onStage: setStage,
            });
      setResult(output);
      setStage("import");
      await placeDecompositionResult(output, () => cancelled.current);
      setResult(null);
      setMessage(
        t("layer_decomposition_done", {
          count: String(output.stack.outputs.length),
        }),
      );
    } catch (error) {
      setMessage(
        cancelled.current
          ? t("layer_decomposition_cancelled")
          : error instanceof Error
            ? error.message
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
        <div style={{ fontSize: "12px" }}>Seedream 5.0 Pro · KIE</div>
      </div>
      <div>
        <sp-label>{t("label_resolution")}</sp-label>
        <SpPicker
          value={size}
          options={[
            { value: "auto", label: t("option_background_auto") },
            ...["1K", "1.5K", "2K"].map((value) => ({ value, label: value })),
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
