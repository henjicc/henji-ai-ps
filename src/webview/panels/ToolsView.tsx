import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { create } from "zustand";
import { Check, Save, Trash2 } from "lucide-react";
import {
  isToolParamVisible,
  type SaveTarget,
  type ToolParamDef,
} from "../../core/types/tool";
import type { UpscaleDestination } from "../../photoshop/commands/upscale-result";
import type {
  ArtboardContextResult,
  CreateControls,
  EraseConfirmRpcResult,
  HostSnapshot,
  LayerDecompRunRpcResult,
  ResolvedModelPriceEstimate,
  SerializedUpscaleParam,
  UpscaleRunRpcResult,
} from "../../webview-bridge/protocol";
import { rpc, showToast, useHostBridge } from "../../webview-bridge/client";
import { debounce } from "../../shared/utils";
import { t } from "../../i18n";
import { CancelConfirmDialog } from "../components/CancelConfirmDialog";
import { PromptEditor } from "../components/prompt-editor/PromptEditor";
import type {
  PromptReferenceItem,
  ReferenceImageItem,
} from "../components/prompt-editor/types";
import {
  PsButton,
  PsCheckbox,
  PsInput,
  PsModelSelect,
  PsSegmented,
  PsSelect,
  PsSliderField,
} from "../components/ui";
import { usePromptOptimization } from "../hooks/usePromptOptimization";
import { shouldUseSegmentedControl } from "../utils/controlLayout";
import { OutpaintToolView } from "./OutpaintToolView";

const MAX_ADJUST = 500;
const SIZE_SLIDER_MAX = MAX_ADJUST * 2;
const EMPTY_PROMPT_REFS: readonly PromptReferenceItem[] = [];
const EMPTY_REF_IMAGES: readonly ReferenceImageItem[] = [];
const EMPTY_CONTROLS: CreateControls = {};

/** Shared batch count (1..6) across ImageEraseToolView and its active overlays. */
const useEraseBatchStore = create<{
  count: number;
  setCount: (next: number) => void;
}>((set) => ({
  count: 1,
  setCount: (next) =>
    set({ count: Math.max(1, Math.min(6, Math.round(next))) }),
}));

function normalizeOptions(def: ToolParamDef) {
  return (def.options || []).map((o) =>
    typeof o === "string" ? { value: o, label: o } : o,
  );
}

function ToolPanelShell({
  toolSelector,
  children,
  miniDock,
  footer,
}: {
  toolSelector: ReactNode;
  children: ReactNode;
  miniDock?: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="ps-shell">
      <div className="ps-scroll">
        <div className="ps-panel-body">
          {toolSelector}
          {children}
        </div>
      </div>
      {miniDock}
      {footer ? <div className="ps-footer">{footer}</div> : null}
    </div>
  );
}

/* ==========================================================================
 * Erase Drawing & Selection-Adjustment Full-Page Takeovers
 * ========================================================================== */
export function EraseDrawingOverlay({ busy }: { busy: boolean }) {
  const snapshot = useHostBridge((s) => s.snapshot);
  const count = useEraseBatchStore((s) => s.count);
  const setCount = useEraseBatchStore((s) => s.setCount);
  const [submitting, setSubmitting] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);

  const runningEraseTaskIds = useMemo(
    () =>
      (snapshot?.tasks ?? [])
        .filter((task) => task.tabType === "erase" && task.status === "running")
        .map((task) => task.taskId),
    [snapshot?.tasks],
  );

  const handleCancel = async () => {
    if (busy || submitting) return;
    try {
      await rpc("erase.cancelDrawing");
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const handleConfirm = async () => {
    if (busy || submitting) return;
    setSubmitting(true);
    try {
      await rpc<EraseConfirmRpcResult>("erase.confirmDrawing", { count });
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="ps-shell">
      <div className="ps-scroll">
        <div className="ps-panel-body">
          <div className="ps-label ps-label-strong">
            {t("title_erase_drawing")}
          </div>
          <p className="ps-hint" style={{ fontSize: "12px" }}>
            {t("erase_drawing_hint")}
          </p>

          <PsSliderField
            label={t("label_batch_count")}
            min={1}
            max={6}
            step={1}
            value={count}
            defaultValue={1}
            onChange={setCount}
          />
        </div>
      </div>
      <div className="ps-footer">
        <div className="ps-footer-row">
          <PsButton
            variant="secondary"
            size="lg"
            fullWidth
            disabled={busy || submitting}
            onClick={() => void handleCancel()}
          >
            {t("btn_erase_cancel")}
          </PsButton>
          <PsButton
            variant="primary"
            size="lg"
            fullWidth
            disabled={busy || submitting}
            tooltip={
              runningEraseTaskIds.length > 0
                ? t("tooltip_btn_right_click_cancel")
                : undefined
            }
            onClick={() => void handleConfirm()}
            onContextMenu={(e) => {
              e.preventDefault();
              if (runningEraseTaskIds.length > 0) {
                setCancelDialogOpen(true);
              }
            }}
          >
            {busy || submitting
              ? t("btn_erase_confirming")
              : t("btn_erase_confirm")}
          </PsButton>
        </div>
      </div>
      <CancelConfirmDialog
        open={cancelDialogOpen}
        taskIds={runningEraseTaskIds}
        onClose={() => setCancelDialogOpen(false)}
      />
    </div>
  );
}

export function EraseSelectionAdjustOverlay({ busy }: { busy: boolean }) {
  const snapshot = useHostBridge((s) => s.snapshot);
  const count = useEraseBatchStore((s) => s.count);
  const setCount = useEraseBatchStore((s) => s.setCount);
  const [size, setSize] = useState(0);
  const [smooth, setSmooth] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);

  const runningEraseTaskIds = useMemo(
    () =>
      (snapshot?.tasks ?? [])
        .filter((task) => task.tabType === "erase" && task.status === "running")
        .map((task) => task.taskId),
    [snapshot?.tasks],
  );

  const latestAdjustRef = useRef({ size: 0, smooth: 0, dirty: false });

  const applyDebounced = useMemo(
    () =>
      debounce((sz: number, sm: number) => {
        latestAdjustRef.current.dirty = false;
        void rpc("erase.adjustSelection", { size: sz, smooth: sm }).catch(
          () => {},
        );
      }, 100),
    [],
  );

  useEffect(() => () => applyDebounced.cancel(), [applyDebounced]);

  const update = (patch: Partial<{ size: number; smooth: number }>) => {
    const nextSize = patch.size ?? size;
    const nextSmooth = patch.smooth ?? smooth;
    setSize(nextSize);
    setSmooth(nextSmooth);
    latestAdjustRef.current = { size: nextSize, smooth: nextSmooth, dirty: true };
    applyDebounced(nextSize, nextSmooth);
  };

  const handleCancel = async () => {
    if (busy || submitting) return;
    applyDebounced.cancel();
    latestAdjustRef.current.dirty = false;
    try {
      await rpc("erase.cancelSelectionAdjust");
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const handleConfirm = async () => {
    if (busy || submitting) return;
    applyDebounced.cancel();
    setSubmitting(true);
    try {
      if (latestAdjustRef.current.dirty) {
        latestAdjustRef.current.dirty = false;
        await rpc("erase.adjustSelection", {
          size: latestAdjustRef.current.size,
          smooth: latestAdjustRef.current.smooth,
        });
      }
      await rpc<EraseConfirmRpcResult>("erase.confirmSelectionAdjust", {
        count,
      });
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="ps-shell">
      <div className="ps-scroll">
        <div className="ps-panel-body">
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

          <PsSliderField
            label={t("label_batch_count")}
            min={1}
            max={6}
            step={1}
            value={count}
            defaultValue={1}
            onChange={setCount}
          />
        </div>
      </div>
      <div className="ps-footer">
        <div className="ps-footer-row">
          <PsButton
            variant="secondary"
            size="lg"
            fullWidth
            disabled={busy || submitting}
            onClick={() => void handleCancel()}
          >
            {t("btn_erase_cancel")}
          </PsButton>
          <PsButton
            variant="primary"
            size="lg"
            fullWidth
            disabled={busy || submitting}
            tooltip={
              runningEraseTaskIds.length > 0
                ? t("tooltip_btn_right_click_cancel")
                : undefined
            }
            onClick={() => void handleConfirm()}
            onContextMenu={(e) => {
              e.preventDefault();
              if (runningEraseTaskIds.length > 0) {
                setCancelDialogOpen(true);
              }
            }}
          >
            {busy || submitting
              ? t("btn_erase_confirming")
              : t("btn_erase_confirm")}
          </PsButton>
        </div>
      </div>
      <CancelConfirmDialog
        open={cancelDialogOpen}
        taskIds={runningEraseTaskIds}
        onClose={() => setCancelDialogOpen(false)}
      />
    </div>
  );
}

/* ==========================================================================
 * Custom Tool Panels
 * ========================================================================== */
function ImageEraseToolView({
  snapshot,
  toolSelector,
  miniDock,
}: {
  snapshot: HostSnapshot;
  toolSelector: ReactNode;
  miniDock?: ReactNode;
}) {
  const models = snapshot.eraseModels;
  const saved = snapshot.settings.eraseModelId;
  const fallbackId =
    saved && models.some((m) => m.id === saved)
      ? saved
      : (models[0]?.id ?? "");

  const count = useEraseBatchStore((s) => s.count);
  const setCount = useEraseBatchStore((s) => s.setCount);
  const [modelId, setModelId] = useState(fallbackId);
  const [optionValues, setOptionValues] = useState<Record<string, string>>({});
  const [priceEstimate, setPriceEstimate] =
    useState<ResolvedModelPriceEstimate | null>(null);
  const [starting, setStarting] = useState(false);
  const [openingSelection, setOpeningSelection] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);

  const runningEraseTaskIds = useMemo(
    () =>
      snapshot.tasks
        .filter((task) => task.tabType === "erase" && task.status === "running")
        .map((task) => task.taskId),
    [snapshot.tasks],
  );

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

  const optionsKey = JSON.stringify(optionValues);

  useEffect(() => {
    if (!modelId || !snapshot.settings.showPriceEstimate) {
      setPriceEstimate(null);
      return;
    }
    let cancelled = false;
    void rpc<ResolvedModelPriceEstimate | null>("tools.estimatePrice", {
      kind: "erase",
      modelId,
      options: optionValues,
      count,
    })
      .then((estimate) => {
        if (!cancelled) setPriceEstimate(estimate ?? null);
      })
      .catch(() => {
        if (!cancelled) setPriceEstimate(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    modelId,
    optionsKey,
    count,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
  ]);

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
    <>
      <ToolPanelShell
        toolSelector={toolSelector}
        miniDock={miniDock}
        footer={
          <>
            <PsButton
              variant="primary"
              size="lg"
              fullWidth
              disabled={starting || !modelId}
              tooltip={
                runningEraseTaskIds.length > 0
                  ? t("tooltip_btn_right_click_cancel")
                  : undefined
              }
              onClick={() => void runMode("draw")}
              onContextMenu={(e) => {
                e.preventDefault();
                if (runningEraseTaskIds.length > 0) {
                  setCancelDialogOpen(true);
                }
              }}
            >
              <span>{t("btn_start_draw_mask")}</span>
              {priceEstimate && (
                <span className="ps-btn-price-pill">{priceEstimate.text}</span>
              )}
            </PsButton>
            <PsButton
              variant="secondary"
              size="md"
              fullWidth
              disabled={openingSelection || !modelId}
              onClick={() => void runMode("selection")}
              onContextMenu={(e) => {
                e.preventDefault();
                if (runningEraseTaskIds.length > 0) {
                  setCancelDialogOpen(true);
                }
              }}
            >
              {t("btn_use_existing_selection")}
            </PsButton>
          </>
        }
      >
        <div className="ps-field">
          <span className="ps-label">{t("label_erase_model")}</span>
          <PsModelSelect
            value={modelId}
            models={models}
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

        {model?.options.map((opt) => {
          const mappedOptions = opt.choices.map((c) => ({
            value: c.value,
            label: t(c.labelKey),
          }));
          const useSegmented = shouldUseSegmentedControl(mappedOptions);
          return (
            <div className="ps-field" key={opt.id}>
              <span className="ps-label">{t(opt.labelKey)}</span>
              {useSegmented ? (
                <PsSegmented
                  value={optionValues[opt.id] ?? opt.default}
                  options={mappedOptions}
                  onChange={(v) =>
                    setOptionValues((prev) => ({ ...prev, [opt.id]: v }))
                  }
                />
              ) : (
                <PsSelect
                  value={optionValues[opt.id] ?? opt.default}
                  options={mappedOptions}
                  onChange={(v) =>
                    setOptionValues((prev) => ({ ...prev, [opt.id]: v }))
                  }
                />
              )}
            </div>
          );
        })}

        <PsSliderField
          label={t("label_batch_count")}
          min={1}
          max={6}
          step={1}
          value={count}
          defaultValue={1}
          onChange={setCount}
        />
      </ToolPanelShell>
      <CancelConfirmDialog
        open={cancelDialogOpen}
        taskIds={runningEraseTaskIds}
        onClose={() => setCancelDialogOpen(false)}
      />
    </>
  );
}

function ImageUpscaleToolView({
  snapshot,
  toolSelector,
  miniDock,
}: {
  snapshot: HostSnapshot;
  toolSelector: ReactNode;
  miniDock?: ReactNode;
}) {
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
  const [priceEstimate, setPriceEstimate] =
    useState<ResolvedModelPriceEstimate | null>(null);
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [reusing, setReusing] = useState(false);
  const [queuedFlash, setQueuedFlash] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const queuedTimerRef = useRef<number | null>(null);
  const upscaleParamSeqRef = useRef(0);
  const upscaleModelIdsKey = models.map((m) => m.id).join(",");

  useEffect(() => {
    return () => {
      if (queuedTimerRef.current !== null) {
        window.clearTimeout(queuedTimerRef.current);
      }
    };
  }, []);

  const triggerQueuedFlash = useCallback(() => {
    setQueuedFlash(true);
    if (queuedTimerRef.current !== null) {
      window.clearTimeout(queuedTimerRef.current);
    }
    queuedTimerRef.current = window.setTimeout(() => {
      queuedTimerRef.current = null;
      setQueuedFlash(false);
    }, 750);
  }, []);

  const runningUpscaleTaskIds = useMemo(
    () =>
      snapshot.tasks
        .filter(
          (task) => task.tabType === "upscale" && task.status === "running",
        )
        .map((task) => task.taskId),
    [snapshot.tasks],
  );

  useEffect(() => {
    let cancelled = false;
    const seq = ++upscaleParamSeqRef.current;
    void rpc<{
      modelId: string;
      destination: UpscaleDestination;
      params: Record<string, string | number | boolean>;
      visibleParams: SerializedUpscaleParam[];
    }>("upscale.getInit")
      .then((init) => {
        if (cancelled || seq !== upscaleParamSeqRef.current) return;
        setModelId(init.modelId);
        setDestination(init.destination);
        setParams(init.params);
        setVisibleParams(init.visibleParams);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [upscaleModelIdsKey, snapshot.settings.language]);

  const paramsKey = JSON.stringify(params);

  useEffect(() => {
    if (!modelId || !snapshot.settings.showPriceEstimate) {
      setPriceEstimate(null);
      return;
    }
    let cancelled = false;
    void rpc<ResolvedModelPriceEstimate | null>("tools.estimatePrice", {
      kind: "upscale",
      modelId,
      params,
    })
      .then((estimate) => {
        if (!cancelled) setPriceEstimate(estimate ?? null);
      })
      .catch(() => {
        if (!cancelled) setPriceEstimate(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    modelId,
    paramsKey,
    snapshot.activeDocumentId,
    snapshot.canvasRevision,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
  ]);

  const handleModelChange = async (id: string) => {
    const seq = ++upscaleParamSeqRef.current;
    setModelId(id);
    try {
      const next = await rpc<{
        modelId: string;
        params: Record<string, string | number | boolean>;
        visibleParams: SerializedUpscaleParam[];
      }>("upscale.selectModel", { modelId: id });
      if (seq !== upscaleParamSeqRef.current) return;
      setParams(next.params);
      setVisibleParams(next.visibleParams);
    } catch (e) {
      if (seq === upscaleParamSeqRef.current) {
        showToast(e instanceof Error ? e.message : String(e), "error");
      }
    }
  };

  const patchParam = (id: string, value: string | number | boolean) => {
    const seq = ++upscaleParamSeqRef.current;
    const nextParams = { ...params, [id]: value };
    setParams(nextParams);
    void rpc<SerializedUpscaleParam[]>("upscale.resolveParams", {
      modelId,
      params: nextParams,
    })
      .then((resolved) => {
        if (seq === upscaleParamSeqRef.current) {
          setVisibleParams(resolved);
        }
      })
      .catch(() => {});
  };

  const run = async (reuse: boolean) => {
    if (!modelId) return;
    if (reuse ? reusing : submitting) return;
    setMessage("");
    if (reuse) setReusing(true);
    else setSubmitting(true);
    try {
      const res = await rpc<UpscaleRunRpcResult>("upscale.run", {
        modelId,
        params,
        destination,
        reuse,
      });
      if (res?.message) {
        setMessage(res.message);
      } else if (!reuse && res?.taskId) {
        triggerQueuedFlash();
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      if (reuse) setReusing(false);
      else setSubmitting(false);
    }
  };

  return (
    <>
      <ToolPanelShell
        toolSelector={toolSelector}
        miniDock={miniDock}
        footer={
          <>
            <PsButton
              variant="primary"
              size="lg"
              fullWidth
              disabled={submitting || !modelId}
              tooltip={
                runningUpscaleTaskIds.length > 0
                  ? t("tooltip_btn_right_click_cancel")
                  : undefined
              }
              onClick={() => void run(false)}
              onContextMenu={(e) => {
                e.preventDefault();
                if (runningUpscaleTaskIds.length > 0) {
                  setCancelDialogOpen(true);
                }
              }}
            >
              {queuedFlash ? (
                <>
                  <Check size={14} />
                  {t("btn_task_queued")}
                </>
              ) : (
                <>
                  <span>{t("tool_upscale")}</span>
                  {priceEstimate && (
                    <span className="ps-btn-price-pill">
                      {priceEstimate.text}
                    </span>
                  )}
                </>
              )}
            </PsButton>
            {snapshot.upscaleLastResult && (
              <PsButton
                variant="secondary"
                size="md"
                fullWidth
                disabled={reusing}
                onClick={() => void run(true)}
              >
                {t("upscale_reuse")} · {snapshot.upscaleLastResult.sourceName}
              </PsButton>
            )}
          </>
        }
      >
        <div className="ps-field">
          <span className="ps-label">{t("label_model")}</span>
          <PsModelSelect
            value={modelId}
            models={models}
            disabled={models.length === 0}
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
                onChange={(v) => patchParam(param.id, v)}
              />
            );
          }
          if (param.type === "text") {
            return (
              <div className="ps-field" key={param.id}>
                <span className="ps-label">{param.label}</span>
                <PsInput
                  value={String(params[param.id] ?? "")}
                  onChange={(v) => patchParam(param.id, v)}
                />
              </div>
            );
          }
          const mappedOptions =
            param.type === "dropdown" && param.options
              ? param.options.map((o) => ({
                  value: String(o.value),
                  label: o.label,
                }))
              : [];
          const useSegmented = shouldUseSegmentedControl(mappedOptions);
          return (
            <div className="ps-field" key={param.id}>
              <span className="ps-label">{param.label}</span>
              {mappedOptions.length > 0 &&
                (useSegmented ? (
                  <PsSegmented
                    value={String(params[param.id])}
                    options={mappedOptions}
                    onChange={(v) =>
                      patchParam(
                        param.id,
                        param.isNumericDropdown ? Number(v) : v,
                      )
                    }
                  />
                ) : (
                  <PsSelect
                    value={String(params[param.id])}
                    options={mappedOptions}
                    onChange={(v) =>
                      patchParam(
                        param.id,
                        param.isNumericDropdown ? Number(v) : v,
                      )
                    }
                  />
                ))}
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
              { value: "new-artboard", label: t("upscale_new_artboard") },
            ]}
            onChange={(v) => {
              const next = v as UpscaleDestination;
              setDestination(next);
              void rpc("upscale.setDestination", { destination: next });
            }}
          />
        </div>

        {message && (
          <div className="ps-feedback" role="status">
            {message}
          </div>
        )}
      </ToolPanelShell>
      <CancelConfirmDialog
        open={cancelDialogOpen}
        taskIds={runningUpscaleTaskIds}
        onClose={() => setCancelDialogOpen(false)}
      />
    </>
  );
}

function LayerDecompositionToolView({
  snapshot,
  toolSelector,
  onRequirePromptOptSetup,
  miniDock,
}: {
  snapshot: HostSnapshot;
  toolSelector: ReactNode;
  onRequirePromptOptSetup?: () => void;
  miniDock?: ReactNode;
}) {
  const models = snapshot.layerModels;
  const [modelId, setModelId] = useState("");
  const [size, setSize] = useState("auto");
  const [prompt, setPrompt] = useState("");
  const [promptSyncKey, setPromptSyncKey] = useState(0);
  const [priceEstimate, setPriceEstimate] =
    useState<ResolvedModelPriceEstimate | null>(null);
  const [hasRetry, setHasRetry] = useState(
    Boolean(snapshot.layerDecompHasRetry),
  );
  useEffect(() => {
    if (typeof snapshot.layerDecompHasRetry === "boolean") {
      setHasRetry(snapshot.layerDecompHasRetry);
    }
  }, [snapshot.layerDecompHasRetry]);
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [queuedFlash, setQueuedFlash] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const queuedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (queuedTimerRef.current !== null) {
        window.clearTimeout(queuedTimerRef.current);
      }
    };
  }, []);

  const triggerQueuedFlash = useCallback(() => {
    setQueuedFlash(true);
    if (queuedTimerRef.current !== null) {
      window.clearTimeout(queuedTimerRef.current);
    }
    queuedTimerRef.current = window.setTimeout(() => {
      queuedTimerRef.current = null;
      setQueuedFlash(false);
    }, 750);
  }, []);

  const runningLayerTaskIds = useMemo(
    () =>
      snapshot.tasks
        .filter(
          (task) =>
            task.tabType === "layer-decomposition" && task.status === "running",
        )
        .map((task) => task.taskId),
    [snapshot.tasks],
  );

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

  useEffect(() => {
    if (!modelId || !snapshot.settings.showPriceEstimate) {
      setPriceEstimate(null);
      return;
    }
    let cancelled = false;
    void rpc<ResolvedModelPriceEstimate | null>("tools.estimatePrice", {
      kind: "layer-decomposition",
      modelId,
      size,
    })
      .then((estimate) => {
        if (!cancelled) setPriceEstimate(estimate ?? null);
      })
      .catch(() => {
        if (!cancelled) setPriceEstimate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    modelId,
    size,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
  ]);

  const handleReplacePrompt = useCallback((nextText: string) => {
    setPrompt(nextText);
    setPromptSyncKey((k) => k + 1);
  }, []);

  const promptOpt = usePromptOptimization({
    modelId,
    isEditMode: true,
    isLayerDecomposition: true,
    controls: EMPTY_CONTROLS,
    promptReferences: EMPTY_PROMPT_REFS,
    refImages: EMPTY_REF_IMAGES,
    refImagesEnabled: false,
    includeVisualContext:
      snapshot.settings.promptOptimization.config.includeVisualContext,
    isConfigured: snapshot.settings.promptOptimization.ready,
    onReplacePrompt: handleReplacePrompt,
    onRequireConfigure: onRequirePromptOptSetup,
  });

  const run = async (retry: boolean) => {
    if (!modelId) return;
    if (retry ? retrying : submitting) return;
    setMessage("");
    if (retry) setRetrying(true);
    else setSubmitting(true);
    try {
      const res = await rpc<LayerDecompRunRpcResult>("layerDecomp.run", {
        modelId,
        size,
        prompt,
        retry,
      });
      if (res) {
        if (res.message) setMessage(res.message);
        if (typeof res.hasRetry === "boolean") setHasRetry(res.hasRetry);
        if (!retry && res.taskId && !res.message) {
          triggerQueuedFlash();
        }
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      if (retry) setRetrying(false);
      else setSubmitting(false);
    }
  };

  const resolutionOptions = useMemo(
    () => [
      { value: "auto", label: t("option_background_auto") },
      ...(model?.sizes.filter((v) => v !== "auto") ?? []).map((v) => ({
        value: v,
        label: v,
      })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [model?.sizes, snapshot.settings.language],
  );

  return (
    <>
      <ToolPanelShell
        toolSelector={toolSelector}
        miniDock={miniDock}
        footer={
          <>
            <PsButton
              variant="primary"
              size="lg"
              fullWidth
              disabled={submitting || !modelId}
              tooltip={
                runningLayerTaskIds.length > 0
                  ? t("tooltip_btn_right_click_cancel")
                  : undefined
              }
              onClick={() => void run(false)}
              onContextMenu={(e) => {
                e.preventDefault();
                if (runningLayerTaskIds.length > 0) {
                  setCancelDialogOpen(true);
                }
              }}
            >
              {queuedFlash ? (
                <>
                  <Check size={14} />
                  {t("btn_task_queued")}
                </>
              ) : (
                <>
                  <span>{t("tool_layer_decomposition")}</span>
                  {priceEstimate && (
                    <span className="ps-btn-price-pill">
                      {priceEstimate.text}
                    </span>
                  )}
                </>
              )}
            </PsButton>
            {hasRetry && (
              <PsButton
                variant="secondary"
                size="md"
                fullWidth
                disabled={retrying}
                onClick={() => void run(true)}
              >
                {t("layer_decomposition_retry")}
              </PsButton>
            )}
          </>
        }
      >
        <div className="ps-field">
          <span className="ps-label">{t("label_model")}</span>
          <PsModelSelect
            value={modelId}
            models={models}
            disabled={models.length === 0}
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

        {resolutionOptions.length > 1 && (
          <div className="ps-field">
            <span className="ps-label">{t("label_resolution")}</span>
            <PsSegmented
              value={size}
              options={resolutionOptions}
              onChange={setSize}
            />
          </div>
        )}

        <div className="ps-field">
          <span className="ps-label">{t("layer_decomposition_prompt")}</span>
          <PromptEditor
            value={prompt}
            externalSyncKey={promptSyncKey}
            placeholder={t("placeholder_layer_decomposition_prompt")}
            references={EMPTY_PROMPT_REFS}
            onChange={(next, meta) => {
              setPrompt(next);
              if (meta?.source === "user") {
                promptOpt.clearRevert();
              }
            }}
            onSubmit={() => {
              if (!submitting && modelId) void run(false);
            }}
            onOptimize={(textWithMentions) =>
              void promptOpt.handleOptimize(textWithMentions)
            }
            optimizing={promptOpt.optimizing}
            streamPreview={promptOpt.streamPreview}
            onCancelOptimize={promptOpt.handleCancelOptimize}
            canRevertOptimize={promptOpt.canRevertOptimize}
            onRevertOptimize={promptOpt.handleRevertOptimize}
          />
        </div>

        {message && (
          <div className="ps-feedback" role="status">
            {message}
          </div>
        )}
      </ToolPanelShell>
      <CancelConfirmDialog
        open={cancelDialogOpen}
        taskIds={runningLayerTaskIds}
        onClose={() => setCancelDialogOpen(false)}
      />
    </>
  );
}

/* ==========================================================================
 * Main Tools Tab
 * ========================================================================== */
export function ToolsView({
  snapshot,
  active = true,
  onRequirePromptOptSetup,
  miniDock,
}: {
  snapshot: HostSnapshot;
  active?: boolean;
  onRequirePromptOptSetup?: () => void;
  miniDock?: ReactNode;
}) {
  const tools = snapshot.tools;
  const [toolId, setToolId] = useState<string>(tools[0]?.id ?? "");
  const [paramValues, setParamValues] = useState<Record<string, unknown>>({});
  const [running, setRunning] = useState(false);
  const [isArtboardDoc, setIsArtboardDoc] = useState(false);

  const tool = tools.find((tl) => tl.id === toolId);

  useEffect(() => {
    if (!active || tool?.id !== "quick-save") {
      if (tool?.id !== "quick-save") setIsArtboardDoc(false);
      return;
    }
    let cancelled = false;
    const refresh = () => {
      void rpc<ArtboardContextResult>("canvas.getArtboardContext")
        .then((ctx) => {
          if (!cancelled) {
            setIsArtboardDoc(
              Boolean(ctx?.isArtboardDocument && ctx.artboards.length > 0),
            );
          }
        })
        .catch(() => {
          if (!cancelled) setIsArtboardDoc(false);
        });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
    };
  }, [active, tool?.id, snapshot.activeDocumentId, snapshot.canvasRevision]);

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
      const result = await rpc<{ success?: boolean; message?: string } | null>(
        "tools.run",
        {
          toolId: tool.id,
          params: overrideParams || paramValues,
        },
      );
      if (result?.message) {
        showToast(
          result.message,
          result.success === false ? "error" : "success",
        );
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setRunning(false);
    }
  };

  const handleAddTarget = async () => {
    try {
      const picked = await rpc<SaveTarget | null>("tools.pickFolder");
      if (!picked) return;
      const targets = (paramValues.targets as SaveTarget[]) || [];
      patchParam("targets", [...targets, picked]);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const renderParam = (def: ToolParamDef) => {
    const value =
      paramValues[def.id] !== undefined ? paramValues[def.id] : def.default;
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
    const selectOptions = def.type === "select" ? normalizeOptions(def) : [];
    const useSegmented =
      def.type === "select" && shouldUseSegmentedControl(selectOptions);
    return (
      <div className="ps-field" key={def.id}>
        {def.label && <span className="ps-label">{def.label}</span>}
        {def.type === "select" &&
          (useSegmented ? (
            <PsSegmented
              value={String(value ?? "")}
              options={selectOptions}
              onChange={(v) => patchParam(def.id, v)}
            />
          ) : (
            <PsSelect
              value={String(value ?? "")}
              options={selectOptions}
              onChange={(v) => patchParam(def.id, v)}
            />
          ))}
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

  const toolSelector = (
    <div className="ps-field">
      <span className="ps-label">{t("label_tool_select")}</span>
      <PsSelect
        value={toolId}
        options={tools.map((tl) => ({ value: tl.id, label: tl.name }))}
        onChange={setToolId}
      />
    </div>
  );

  if (tool?.id === "image-erase") {
    return (
      <ImageEraseToolView
        snapshot={snapshot}
        toolSelector={toolSelector}
        miniDock={miniDock}
      />
    );
  }
  if (tool?.id === "outpaint") {
    return (
      <OutpaintToolView
        snapshot={snapshot}
        active={active}
        toolSelector={toolSelector}
        miniDock={miniDock}
      />
    );
  }
  if (tool?.id === "image-upscale") {
    return (
      <ImageUpscaleToolView
        snapshot={snapshot}
        toolSelector={toolSelector}
        miniDock={miniDock}
      />
    );
  }
  if (tool?.id === "layer-decomposition") {
    return (
      <LayerDecompositionToolView
        snapshot={snapshot}
        toolSelector={toolSelector}
        onRequirePromptOptSetup={onRequirePromptOptSetup}
        miniDock={miniDock}
      />
    );
  }

  return (
    <ToolPanelShell
      toolSelector={toolSelector}
      miniDock={miniDock}
      footer={
        tool && !tool.custom && !tool.hideRunButton ? (
          <PsButton
            variant="primary"
            size="lg"
            fullWidth
            disabled={running}
            onClick={() => void handleRun()}
          >
            {running ? t("btn_running") : t("btn_run_tool")}
          </PsButton>
        ) : undefined
      }
    >
      {tool?.id === "quick-save" && isArtboardDoc && (
        <div className="ps-field">
          <span className="ps-label">{t("label_export_scope")}</span>
          <PsSegmented
            value={
              paramValues.artboardScope === "all" ? "all" : "active"
            }
            options={[
              { value: "active", label: t("export_scope_active_artboard") },
              { value: "all", label: t("export_scope_all_artboards") },
            ]}
            onChange={(v) => patchParam("artboardScope", v)}
          />
        </div>
      )}
      {tool &&
        !tool.custom &&
        tool.parameters
          .filter((def) => isToolParamVisible(def, tool.parameters, paramValues))
          .map(renderParam)}
    </ToolPanelShell>
  );
}
