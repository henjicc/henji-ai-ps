import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Save, Trash2 } from "lucide-react";
import type { SaveTarget, ToolParamDef } from "../../core/types/tool";
import type { UpscaleDestination } from "../../photoshop/commands/upscale-result";
import type {
  HostSnapshot,
  SerializedUpscaleParam,
} from "../../webview-bridge/protocol";
import { rpc, showToast, useHostBridge } from "../../webview-bridge/client";
import { debounce } from "../../shared/utils";
import { t } from "../../i18n";
import {
  PsButton,
  PsCheckbox,
  PsInput,
  PsSelect,
  PsSliderField,
  PsTextarea,
} from "../components/ui";

const MAX_ADJUST = 500;
const SIZE_SLIDER_MAX = MAX_ADJUST * 2;

function normalizeOptions(def: ToolParamDef) {
  return (def.options || []).map((o) =>
    typeof o === "string" ? { value: o, label: o } : o,
  );
}

/* ==========================================================================
 * Erase Drawing & Selection-Adjustment Full-Page Takeovers
 * ========================================================================== */
export function EraseDrawingOverlay({ busy }: { busy: boolean }) {
  const handle = async (method: string) => {
    try {
      await rpc(method);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  return (
    <div className="ps-shell">
      <div className="ps-panel-body" style={{ flex: 1 }}>
        <div className="ps-label ps-label-strong">
          {t("title_erase_drawing")}
        </div>
        <p className="ps-hint" style={{ fontSize: "12px", flex: 1 }}>
          {t("erase_drawing_hint")}
        </p>
        <div style={{ display: "flex", gap: "10px" }}>
          <PsButton
            variant="secondary"
            size="lg"
            fullWidth
            disabled={busy}
            onClick={() => void handle("erase.cancelDrawing")}
          >
            {t("btn_erase_cancel")}
          </PsButton>
          <PsButton
            variant="primary"
            size="lg"
            fullWidth
            disabled={busy}
            onClick={() => void handle("erase.confirmDrawing")}
          >
            {busy ? t("btn_erase_confirming") : t("btn_erase_confirm")}
          </PsButton>
        </div>
      </div>
    </div>
  );
}

export function EraseSelectionAdjustOverlay({ busy }: { busy: boolean }) {
  const [size, setSize] = useState(0);
  const [smooth, setSmooth] = useState(0);

  const applyDebounced = useMemo(
    () =>
      debounce((sz: number, sm: number) => {
        void rpc("erase.adjustSelection", { size: sz, smooth: sm }).catch(
          () => {},
        );
      }, 100),
    [],
  );

  const update = (patch: Partial<{ size: number; smooth: number }>) => {
    const nextSize = patch.size ?? size;
    const nextSmooth = patch.smooth ?? smooth;
    setSize(nextSize);
    setSmooth(nextSmooth);
    applyDebounced(nextSize, nextSmooth);
  };

  const handle = async (method: string) => {
    try {
      await rpc(method);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  return (
    <div className="ps-shell">
      <div className="ps-panel-body" style={{ flex: 1 }}>
        <div className="ps-label ps-label-strong">
          {t("title_erase_adjust_selection")}
        </div>
        <p className="ps-hint" style={{ fontSize: "12px" }}>
          {t("erase_adjust_selection_hint")}
        </p>

        <PsSliderField
          label={t("label_selection_size")}
          min={0}
          max={SIZE_SLIDER_MAX}
          value={size + MAX_ADJUST}
          defaultValue={MAX_ADJUST}
          formatValue={(v) => {
            const delta = v - MAX_ADJUST;
            return delta > 0 ? `+${delta}` : String(delta);
          }}
          onChange={(v) => update({ size: v - MAX_ADJUST })}
        />

        <PsSliderField
          label={t("label_selection_smooth")}
          min={0}
          max={MAX_ADJUST}
          value={smooth}
          defaultValue={0}
          onChange={(v) => update({ smooth: v })}
        />

        <div style={{ flex: 1 }} />
        <div style={{ display: "flex", gap: "10px" }}>
          <PsButton
            variant="secondary"
            size="lg"
            fullWidth
            disabled={busy}
            onClick={() => void handle("erase.cancelSelectionAdjust")}
          >
            {t("btn_erase_cancel")}
          </PsButton>
          <PsButton
            variant="primary"
            size="lg"
            fullWidth
            disabled={busy}
            onClick={() => void handle("erase.confirmSelectionAdjust")}
          >
            {busy ? t("btn_erase_confirming") : t("btn_erase_confirm")}
          </PsButton>
        </div>
      </div>
    </div>
  );
}

/* ==========================================================================
 * Custom Tool Panels
 * ========================================================================== */
function ImageEraseToolView({ snapshot }: { snapshot: HostSnapshot }) {
  const models = snapshot.eraseModels;
  const saved = snapshot.settings.eraseModelId;
  const fallbackId =
    saved && models.some((m) => m.id === saved)
      ? saved
      : (models[0]?.id ?? "");

  const [modelId, setModelId] = useState(fallbackId);
  const [optionValues, setOptionValues] = useState<Record<string, string>>({});
  const [starting, setStarting] = useState(false);
  const [openingSelection, setOpeningSelection] = useState(false);

  useEffect(() => {
    if (!models.some((m) => m.id === modelId) && fallbackId) {
      setModelId(fallbackId);
    }
  }, [fallbackId, modelId, models]);

  const model = models.find((m) => m.id === modelId);
  useEffect(() => {
    const initial: Record<string, string> = {};
    model?.options.forEach((opt) => {
      initial[opt.id] = opt.default;
    });
    setOptionValues(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  const runMode = async (mode: "draw" | "selection") => {
    if (!modelId) return;
    if (mode === "draw") setStarting(true);
    else setOpeningSelection(true);
    try {
      await rpc(
        mode === "draw" ? "erase.startDrawing" : "erase.startSelectionAdjust",
        { modelId, options: optionValues },
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setStarting(false);
      setOpeningSelection(false);
    }
  };

  return (
    <div className="ps-stack">
      <div className="ps-field">
        <span className="ps-label">{t("label_erase_model")}</span>
        <PsSelect
          value={modelId}
          options={models.map((m) => ({
            value: m.id,
            label: `${m.provider} - ${m.name}`,
          }))}
          disabled={models.length === 0}
          onChange={(v) => {
            setModelId(v);
            void rpc("erase.setModelId", { modelId: v });
          }}
        />
        {models.length === 0 && (
          <p className="ps-hint">{t("info_no_available_erase_models")}</p>
        )}
      </div>

      {model?.options.map((opt) => (
        <div className="ps-field" key={opt.id}>
          <span className="ps-label">{t(opt.labelKey)}</span>
          <PsSelect
            value={optionValues[opt.id] ?? opt.default}
            options={opt.choices.map((c) => ({
              value: c.value,
              label: t(c.labelKey),
            }))}
            onChange={(v) =>
              setOptionValues((prev) => ({ ...prev, [opt.id]: v }))
            }
          />
        </div>
      ))}

      <div style={{ display: "flex", gap: "8px" }}>
        <PsButton
          variant="primary"
          size="lg"
          fullWidth
          disabled={starting || !modelId}
          onClick={() => void runMode("draw")}
        >
          {t("btn_start_draw_mask")}
        </PsButton>
        <PsButton
          variant="secondary"
          size="lg"
          fullWidth
          disabled={openingSelection || !modelId}
          onClick={() => void runMode("selection")}
        >
          {t("btn_use_existing_selection")}
        </PsButton>
      </div>
    </div>
  );
}

function ImageUpscaleToolView({ snapshot }: { snapshot: HostSnapshot }) {
  const stage = useHostBridge((s) => s.upscaleStage);
  const models = snapshot.upscaleModels;
  const [modelId, setModelId] = useState("");
  const [destination, setDestination] =
    useState<UpscaleDestination>("new-document");
  const [params, setParams] = useState<
    Record<string, string | number | boolean>
  >({});
  const [visibleParams, setVisibleParams] = useState<SerializedUpscaleParam[]>(
    [],
  );
  const [message, setMessage] = useState("");

  useEffect(() => {
    void rpc<{
      modelId: string;
      destination: UpscaleDestination;
      params: Record<string, string | number | boolean>;
      visibleParams: SerializedUpscaleParam[];
    }>("upscale.getInit")
      .then((init) => {
        setModelId(init.modelId);
        setDestination(init.destination);
        setParams(init.params);
        setVisibleParams(init.visibleParams);
      })
      .catch(() => {});
  }, [models.length, snapshot.settings.language]);

  const handleModelChange = async (id: string) => {
    if (stage) return;
    setModelId(id);
    const next = await rpc<{
      modelId: string;
      params: Record<string, string | number | boolean>;
      visibleParams: SerializedUpscaleParam[];
    }>("upscale.selectModel", { modelId: id });
    setParams(next.params);
    setVisibleParams(next.visibleParams);
  };

  const patchParam = (id: string, value: string | number | boolean) => {
    if (stage) return;
    const nextParams = { ...params, [id]: value };
    setParams(nextParams);
    void rpc<SerializedUpscaleParam[]>("upscale.resolveParams", {
      modelId,
      params: nextParams,
    })
      .then((resolved) => setVisibleParams(resolved))
      .catch(() => {});
  };

  const run = async (reuse: boolean) => {
    setMessage("");
    const res = await rpc<{ message: string }>(
      "upscale.run",
      { modelId, params, destination, reuse },
      600_000,
    );
    if (res?.message) setMessage(res.message);
  };

  return (
    <div className="ps-stack">
      <div className="ps-field">
        <span className="ps-label">{t("label_model")} · Fal</span>
        <PsSelect
          value={modelId}
          options={models.map((m) => ({ value: m.id, label: m.name }))}
          disabled={Boolean(stage) || models.length === 0}
          onChange={(id) => void handleModelChange(id)}
        />
        {models.length === 0 && (
          <p className="ps-hint">{t("info_no_available_models")}</p>
        )}
      </div>

      {visibleParams.map((param) => {
        if (param.type === "switch") {
          return (
            <PsCheckbox
              key={param.id}
              checked={params[param.id] === true}
              onChange={(v) => patchParam(param.id, v)}
            >
              {param.label}
            </PsCheckbox>
          );
        }
        if (param.type === "number") {
          return (
            <PsSliderField
              key={param.id}
              label={param.label}
              min={param.min ?? 0}
              max={param.max ?? 100}
              step={param.step ?? 1}
              value={Number(params[param.id])}
              disabled={Boolean(stage)}
              onChange={(v) => patchParam(param.id, v)}
            />
          );
        }
        return (
          <div className="ps-field" key={param.id}>
            <span className="ps-label">{param.label}</span>
            {param.type === "dropdown" && param.options && (
              <PsSelect
                value={String(params[param.id])}
                options={param.options.map((o) => ({
                  value: String(o.value),
                  label: o.label,
                }))}
                disabled={Boolean(stage)}
                onChange={(v) =>
                  patchParam(
                    param.id,
                    param.isNumericDropdown ? Number(v) : v,
                  )
                }
              />
            )}
          </div>
        );
      })}

      <div className="ps-field">
        <span className="ps-label">{t("upscale_destination")}</span>
        <PsSelect
          value={destination}
          options={[
            { value: "new-document", label: t("upscale_new_document") },
            { value: "fit-original", label: t("upscale_fit_original") },
          ]}
          disabled={Boolean(stage)}
          onChange={(v) => {
            const next = v as UpscaleDestination;
            setDestination(next);
            void rpc("upscale.setDestination", { destination: next });
          }}
        />
      </div>

      <PsButton
        variant="primary"
        size="lg"
        fullWidth
        disabled={Boolean(stage) || !modelId}
        onClick={() => void run(false)}
      >
        {stage ? t(`upscale_${stage}`) : t("tool_upscale")}
      </PsButton>

      {stage && (
        <PsButton
          variant="secondary"
          fullWidth
          onClick={() => void rpc("upscale.cancel")}
        >
          {t("btn_cancel")}
        </PsButton>
      )}

      {!stage && snapshot.upscaleLastResult && (
        <PsButton
          variant="secondary"
          fullWidth
          onClick={() => void run(true)}
        >
          {t("upscale_reuse")} · {snapshot.upscaleLastResult.sourceName}
        </PsButton>
      )}

      {message && (
        <div className="ps-feedback" role="status">
          {message}
        </div>
      )}
    </div>
  );
}

function LayerDecompositionToolView({ snapshot }: { snapshot: HostSnapshot }) {
  const stage = useHostBridge((s) => s.layerStage);
  const models = snapshot.layerModels;
  const [modelId, setModelId] = useState("");
  const [size, setSize] = useState("auto");
  const [prompt, setPrompt] = useState("");
  const [hasRetry, setHasRetry] = useState(false);
  const [message, setMessage] = useState("");

  const modelIdsKey = models.map((m) => m.id).join(",");

  useEffect(() => {
    void rpc<{ modelId: string; hasRetry: boolean }>("layerDecomp.getInit")
      .then((init) => {
        setModelId(init.modelId);
        setHasRetry(init.hasRetry);
      })
      .catch(() => {});
  }, [modelIdsKey]);

  const model = models.find((m) => m.id === modelId);

  useEffect(() => {
    if (model && size !== "auto" && !model.sizes.includes(size)) {
      setSize("auto");
    }
  }, [model, size]);

  const run = async (retry: boolean) => {
    setMessage("");
    const res = await rpc<{ message: string; hasRetry: boolean }>(
      "layerDecomp.run",
      { modelId, size, prompt, retry },
      600_000,
    );
    if (res) {
      setMessage(res.message);
      setHasRetry(res.hasRetry);
    }
  };

  return (
    <div className="ps-stack">
      <div className="ps-field">
        <span className="ps-label">{t("label_model")}</span>
        <PsSelect
          value={modelId}
          options={models.map((m) => ({ value: m.id, label: m.name }))}
          disabled={Boolean(stage) || models.length === 0}
          onChange={(id) => {
            setModelId(id);
            setSize("auto");
            void rpc("layerDecomp.selectModel", { modelId: id });
          }}
        />
        {models.length === 0 && (
          <p className="ps-hint">{t("info_no_available_models")}</p>
        )}
      </div>

      <div className="ps-field">
        <span className="ps-label">{t("label_resolution")}</span>
        <PsSelect
          value={size}
          options={[
            { value: "auto", label: t("option_background_auto") },
            ...(model?.sizes.filter((v) => v !== "auto") ?? []).map((v) => ({
              value: v,
              label: v,
            })),
          ]}
          disabled={Boolean(stage)}
          onChange={setSize}
        />
      </div>

      <div className="ps-field">
        <span className="ps-label">{t("layer_decomposition_prompt")}</span>
        <PsTextarea value={prompt} onChange={setPrompt} rows={2} />
      </div>

      <PsButton
        variant="primary"
        size="lg"
        fullWidth
        disabled={Boolean(stage) || !modelId}
        onClick={() => void run(false)}
      >
        {stage
          ? t(`layer_decomposition_${stage}`)
          : t("tool_layer_decomposition")}
      </PsButton>

      {stage && (
        <PsButton
          variant="secondary"
          fullWidth
          onClick={() => void rpc("layerDecomp.cancel")}
        >
          {t("btn_cancel")}
        </PsButton>
      )}

      {!stage && hasRetry && (
        <PsButton
          variant="secondary"
          fullWidth
          onClick={() => void run(true)}
        >
          {t("layer_decomposition_retry")}
        </PsButton>
      )}

      {message && (
        <div className="ps-feedback" role="status">
          {message}
        </div>
      )}
    </div>
  );
}

/* ==========================================================================
 * Main Tools Tab
 * ========================================================================== */
export function ToolsView({
  snapshot,
  miniDock,
}: {
  snapshot: HostSnapshot;
  miniDock?: ReactNode;
}) {
  const tools = snapshot.tools;
  const [toolId, setToolId] = useState<string>(tools[0]?.id ?? "");
  const [paramValues, setParamValues] = useState<Record<string, unknown>>({});
  const [running, setRunning] = useState(false);

  const tool = tools.find((tl) => tl.id === toolId);

  useEffect(() => {
    if (!tool && tools[0]) {
      setToolId(tools[0].id);
    }
  }, [tool, tools]);

  useEffect(() => {
    if (!tool || tool.custom) return;
    void rpc<Record<string, unknown>>("tools.getParams", { toolId: tool.id })
      .then((saved) => setParamValues(saved || {}))
      .catch(() => {});
  }, [tool]);

  const patchParam = (id: string, value: unknown) => {
    setParamValues((prev) => {
      const next = { ...prev, [id]: value };
      if (tool) {
        void rpc("tools.saveParams", { toolId: tool.id, params: next });
      }
      return next;
    });
  };

  const handleRun = async (overrideParams?: Record<string, unknown>) => {
    if (!tool) return;
    setRunning(true);
    try {
      await rpc("tools.run", {
        toolId: tool.id,
        params: overrideParams || paramValues,
      });
    } catch (e) {
      showToast(
        `Error: ${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    } finally {
      setRunning(false);
    }
  };

  const handleAddTarget = async () => {
    const picked = await rpc<SaveTarget | null>("tools.pickFolder");
    if (!picked) return;
    const targets = (paramValues.targets as SaveTarget[]) || [];
    patchParam("targets", [...targets, picked]);
  };

  const renderParam = (def: ToolParamDef) => {
    const value = paramValues[def.id];
    if (def.type === "checkbox") {
      return (
        <PsCheckbox
          key={def.id}
          checked={Boolean(value)}
          onChange={(v) => patchParam(def.id, v)}
        >
          {def.label}
        </PsCheckbox>
      );
    }
    if (def.type === "slider") {
      return (
        <PsSliderField
          key={def.id}
          label={def.label || def.id}
          min={def.min ?? 0}
          max={def.max ?? 100}
          step={def.step ?? 1}
          value={Number(value ?? def.min ?? 0)}
          defaultValue={typeof def.default === "number" ? def.default : undefined}
          onChange={(v) => patchParam(def.id, v)}
        />
      );
    }
    return (
      <div className="ps-field" key={def.id}>
        {def.label && <span className="ps-label">{def.label}</span>}
        {def.type === "select" && (
          <PsSelect
            value={String(value ?? "")}
            options={normalizeOptions(def)}
            onChange={(v) => patchParam(def.id, v)}
          />
        )}
        {(def.type === "textfield" || def.type === "number") && (
          <PsInput
            value={String(value ?? "")}
            placeholder={def.placeholder}
            onChange={(v) =>
              patchParam(def.id, def.type === "number" ? Number(v) : v)
            }
          />
        )}
        {def.type === "save_target_list" && (
          <div className="ps-stack" style={{ gap: "6px" }}>
            {((value as SaveTarget[]) || []).map((target, index) => (
              <div className="ps-list-card" key={target.token}>
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: "11px",
                  }}
                >
                  {target.name}
                </span>
                <div style={{ display: "flex", gap: "2px", flexShrink: 0 }}>
                  <PsButton
                    variant="quiet"
                    title={t("btn_save_to")}
                    onClick={() =>
                      void handleRun({ ...paramValues, _actionTarget: target })
                    }
                  >
                    <Save size={14} color="var(--ps-accent)" />
                  </PsButton>
                  <PsButton
                    variant="quiet"
                    className="ps-btn-danger-icon"
                    title={t("btn_delete")}
                    onClick={() => {
                      const next = [...((paramValues.targets as SaveTarget[]) || [])];
                      next.splice(index, 1);
                      patchParam("targets", next);
                    }}
                  >
                    <Trash2 size={14} />
                  </PsButton>
                </div>
              </div>
            ))}
            <PsButton
              variant="secondary"
              fullWidth
              onClick={() => void handleAddTarget()}
            >
              + {t("btn_add_target")}
            </PsButton>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="ps-shell">
      <div className="ps-scroll">
        <div className="ps-panel-body">
          <div className="ps-field">
            <span className="ps-label">{t("label_tool_select")}</span>
            <PsSelect
              value={toolId}
              options={tools.map((tl) => ({ value: tl.id, label: tl.name }))}
              onChange={setToolId}
            />
          </div>

          {tool?.id === "image-erase" && <ImageEraseToolView snapshot={snapshot} />}
          {tool?.id === "image-upscale" && (
            <ImageUpscaleToolView snapshot={snapshot} />
          )}
          {tool?.id === "layer-decomposition" && (
            <LayerDecompositionToolView snapshot={snapshot} />
          )}
          {tool && !tool.custom && tool.parameters.map(renderParam)}

          {tool && !tool.custom && !tool.hideRunButton && (
            <PsButton
              variant="primary"
              size="lg"
              fullWidth
              disabled={running}
              onClick={() => void handleRun()}
            >
              {running ? t("btn_running") : t("btn_run_tool")}
            </PsButton>
          )}
        </div>
      </div>
      {miniDock}
    </div>
  );
}
