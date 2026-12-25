import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AlertTriangle, Check, Crop, RotateCcw, X } from "lucide-react";
import {
  computeExpansionFromPreset,
  type OutpaintAnchor,
  type OutpaintExpansion,
  type OutpaintMode,
  type OutpaintPresetId,
} from "../../core/outpaint";
import type {
  CreateControls,
  HostSnapshot,
  HostToWebViewMessage,
  OutpaintCanvasContext,
  OutpaintPlanPreview,
  OutpaintPlanRpcArgs,
  OutpaintRunRpcArgs,
  OutpaintRunRpcResult,
  OutpaintStateResult,
  ResolvedModelUiState,
  SerializedOutpaintModelSummary,
} from "../../webview-bridge/protocol";
import { rpc, showToast } from "../../webview-bridge/client";
import { t } from "../../i18n";
import {
  PsButton,
  PsModelSelect,
  PsSegmented,
  PsTextarea,
  PsTooltip,
} from "../components/ui";
import { CancelConfirmDialog } from "../components/CancelConfirmDialog";
import { ModelControlsView } from "../components/ModelControlsView";
import { ComfyTelemetryStrip } from "../components/ComfyTelemetryStrip";

const ZERO_EXPANSION: OutpaintExpansion = {
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

const PRESET_ITEMS: ReadonlyArray<{ id: OutpaintPresetId; label: string }> = [
  { id: "16:9", label: "16:9" },
  { id: "9:16", label: "9:16" },
  { id: "4:3", label: "4:3" },
  { id: "3:2", label: "3:2" },
  { id: "1:1", label: "1:1" },
  { id: "1.25x", label: "1.25×" },
  { id: "1.5x", label: "1.5×" },
  { id: "2x", label: "2×" },
];

const ANCHOR_CELLS: ReadonlyArray<{ id: OutpaintAnchor; labelKey: string }> = [
  { id: "top-left", labelKey: "outpaint_anchor_top_left" },
  { id: "top", labelKey: "outpaint_anchor_top" },
  { id: "top-right", labelKey: "outpaint_anchor_top_right" },
  { id: "left", labelKey: "outpaint_anchor_left" },
  { id: "center", labelKey: "outpaint_anchor_center" },
  { id: "right", labelKey: "outpaint_anchor_right" },
  { id: "bottom-left", labelKey: "outpaint_anchor_bottom_left" },
  { id: "bottom", labelKey: "outpaint_anchor_bottom" },
  { id: "bottom-right", labelKey: "outpaint_anchor_bottom_right" },
];

const SIDE_FIELDS: ReadonlyArray<{
  key: keyof OutpaintExpansion;
  labelKey: string;
  ariaKey: string;
}> = [
  {
    key: "top",
    labelKey: "outpaint_side_top",
    ariaKey: "outpaint_side_top_aria",
  },
  {
    key: "bottom",
    labelKey: "outpaint_side_bottom",
    ariaKey: "outpaint_side_bottom_aria",
  },
  {
    key: "left",
    labelKey: "outpaint_side_left",
    ariaKey: "outpaint_side_left_aria",
  },
  {
    key: "right",
    labelKey: "outpaint_side_right",
    ariaKey: "outpaint_side_right_aria",
  },
];

function redistributeExpansionByAnchor(
  current: OutpaintExpansion,
  anchor: OutpaintAnchor,
): OutpaintExpansion {
  const extraW = Math.max(0, Math.round(current.left + current.right));
  const extraH = Math.max(0, Math.round(current.top + current.bottom));

  let left: number;
  let right: number;
  if (anchor === "top-left" || anchor === "left" || anchor === "bottom-left") {
    left = 0;
    right = extraW;
  } else if (
    anchor === "top-right" ||
    anchor === "right" ||
    anchor === "bottom-right"
  ) {
    left = extraW;
    right = 0;
  } else {
    left = Math.floor(extraW / 2);
    right = extraW - left;
  }

  let top: number;
  let bottom: number;
  if (anchor === "top-left" || anchor === "top" || anchor === "top-right") {
    top = 0;
    bottom = extraH;
  } else if (
    anchor === "bottom-left" ||
    anchor === "bottom" ||
    anchor === "bottom-right"
  ) {
    top = extraH;
    bottom = 0;
  } else {
    top = Math.floor(extraH / 2);
    bottom = extraH - top;
  }

  return { top, right, bottom, left };
}

function SidePixelInput({
  label,
  ariaLabel,
  value,
  disabled,
  onCommit,
}: {
  label: string;
  ariaLabel: string;
  value: number;
  disabled: boolean;
  onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState(() => String(value));
  const lastCommittedRef = useRef<number>(value);

  useEffect(() => {
    if (value !== lastCommittedRef.current) {
      lastCommittedRef.current = value;
      setDraft(String(value));
    }
  }, [value]);

  const commitValue = (raw: number) => {
    const clean = Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
    lastCommittedRef.current = clean;
    setDraft(String(clean));
    if (clean !== value) {
      onCommit(clean);
    }
  };

  const handleChange = (rawText: string) => {
    const digitsOnly = rawText.replace(/[^0-9]/g, "");
    setDraft(digitsOnly);
    if (digitsOnly === "") {
      lastCommittedRef.current = 0;
      if (value !== 0) onCommit(0);
      return;
    }
    const parsed = Number.parseInt(digitsOnly, 10);
    if (Number.isFinite(parsed)) {
      const clean = Math.max(0, parsed);
      lastCommittedRef.current = clean;
      if (clean !== value) onCommit(clean);
    }
  };

  const handleBlur = () => {
    if (draft.trim() === "") {
      commitValue(0);
      return;
    }
    const parsed = Number.parseInt(draft, 10);
    commitValue(Number.isFinite(parsed) ? parsed : 0);
  };

  return (
    <label className={`ps-outpaint-side-cell${disabled ? " disabled" : ""}`}>
      <span className="ps-outpaint-side-label">{label}</span>
      <input
        type="text"
        inputMode="numeric"
        className="ps-outpaint-side-input"
        aria-label={ariaLabel}
        value={draft}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => handleChange(e.target.value)}
        onBlur={handleBlur}
        onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const step = e.shiftKey ? 10 : 1;
            const delta = e.key === "ArrowUp" ? step : -step;
            commitValue(value + delta);
          } else if (e.key === "Enter") {
            e.currentTarget.blur();
          }
        }}
      />
      <span className="ps-outpaint-side-unit" aria-hidden="true">
        px
      </span>
    </label>
  );
}

export function OutpaintToolView({
  snapshot,
  active = true,
  toolSelector,
  miniDock,
}: {
  snapshot: HostSnapshot;
  active?: boolean;
  toolSelector: ReactNode;
  miniDock?: ReactNode;
}) {
  const [canvas, setCanvas] = useState<OutpaintCanvasContext | null>(null);
  const [models, setModels] = useState<SerializedOutpaintModelSummary[]>([]);
  const [modelId, setModelId] = useState("");
  const [cropState, setCropState] = useState<HostSnapshot["outpaintState"]>(
    snapshot.outpaintState,
  );

  const [executionMode, setExecutionMode] = useState<OutpaintMode>("auto");
  const [presetId, setPresetId] = useState<OutpaintPresetId | null>(null);
  const [anchor, setAnchor] = useState<OutpaintAnchor>("center");
  const [manualExpansion, setManualExpansion] = useState<OutpaintExpansion>({
    ...ZERO_EXPANSION,
  });
  const [prompt, setPrompt] = useState("");

  const [controls, setControls] = useState<CreateControls>({});
  const [controlsModelId, setControlsModelId] = useState<string>("");
  const [uiState, setUiState] = useState<ResolvedModelUiState | null>(null);
  const [planPreview, setPlanPreview] = useState<OutpaintPlanPreview | null>(
    null,
  );
  const [cropActionBusy, setCropActionBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [queuedFlash, setQueuedFlash] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);

  const queuedTimerRef = useRef<number | null>(null);
  const stateReqSeqRef = useRef(0);
  const planReqSeqRef = useRef(0);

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

  const runningOutpaintTaskIds = useMemo(
    () =>
      snapshot.tasks
        .filter(
          (task) => task.tabType === "outpaint" && task.status === "running",
        )
        .map((task) => task.taskId),
    [snapshot.tasks],
  );

  const applyOutpaintState = useCallback((data: OutpaintStateResult) => {
    setCanvas(data.canvas);
    setModels(data.models);
    setCropState({
      isCropSessionActive: data.state.isCropSessionActive,
      cropSessionDocId: data.state.cropSessionDocId,
      cropCommitted: data.state.cropCommitted,
      cropError: data.state.cropError,
      detectedExpansion: data.state.detectedExpansion,
      busy: data.state.busy,
    });
    setModelId((prev) => {
      if (prev && data.models.some((m) => m.id === prev)) {
        return prev;
      }
      return data.defaultModelId ?? data.models[0]?.id ?? "";
    });
  }, []);

  const refreshState = useCallback(async () => {
    const seq = ++stateReqSeqRef.current;
    try {
      const data = await rpc<OutpaintStateResult>("outpaint.getState", {});
      if (seq !== stateReqSeqRef.current || !data) return;
      applyOutpaintState(data);
    } catch {
      // Preserve last known state while host modal lock is busy.
    }
  }, [applyOutpaintState]);

  const snapshotOutpaintSig = useMemo(
    () =>
      JSON.stringify({
        active: snapshot.outpaintState.isCropSessionActive,
        docId: snapshot.outpaintState.cropSessionDocId,
        committed: snapshot.outpaintState.cropCommitted,
        error: snapshot.outpaintState.cropError,
        busy: snapshot.outpaintState.busy,
        exp: snapshot.outpaintState.detectedExpansion,
      }),
    [snapshot.outpaintState],
  );

  const providersSig = useMemo(
    () =>
      snapshot.providers
        .map((p) => `${p.id}:${p.enabled ? 1 : 0}:${p.hasKey ? 1 : 0}`)
        .join(","),
    [snapshot.providers],
  );
  const visibleModelsSig = useMemo(
    () => snapshot.visibleModels.map((m) => m.id).join(","),
    [snapshot.visibleModels],
  );

  // Keep crop session mirror aligned when host snapshot's outpaint fields actually change.
  useEffect(() => {
    setCropState(snapshot.outpaintState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshotOutpaintSig]);

  // Sync canvas context, selectable models, and crop state on mount and host changes.
  useEffect(() => {
    if (!active) return;
    void refreshState();
  }, [
    active,
    refreshState,
    snapshot.activeDocumentId,
    snapshot.canvasRevision,
    snapshotOutpaintSig,
    snapshot.settings.language,
    visibleModelsSig,
    providersSig,
  ]);

  // Subscribe directly to host `outpaint-state-changed` broadcasts so committing
  // a Photoshop Crop Tool drag refreshes captured expansion with zero delay.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as HostToWebViewMessage | null | undefined;
      if (
        !msg ||
        typeof msg !== "object" ||
        msg.kind !== "outpaint-state-changed" ||
        !msg.payload
      ) {
        return;
      }
      stateReqSeqRef.current += 1;
      applyOutpaintState(msg.payload);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [applyOutpaintState]);

  const selectedModel = useMemo(
    () => models.find((m) => m.id === modelId) ?? null,
    [models, modelId],
  );
  const isNativeModel = Boolean(selectedModel?.isNativeOutpaint);

  const cropSessionMatchesCanvas =
    !canvas ||
    cropState.cropSessionDocId === null ||
    cropState.cropSessionDocId === canvas.documentId;
  const hasCropResult = Boolean(
    cropSessionMatchesCanvas &&
      cropState.cropCommitted &&
      cropState.detectedExpansion,
  );
  const isWaitingCrop = Boolean(
    cropSessionMatchesCanvas &&
      cropState.isCropSessionActive &&
      !hasCropResult,
  );
  const isWaitingCropRef = useRef(isWaitingCrop);
  isWaitingCropRef.current = isWaitingCrop;

  useEffect(() => {
    return () => {
      if (isWaitingCropRef.current) {
        void rpc("outpaint.cancelCrop", { revertCropHistory: false }).catch(
          () => {},
        );
      }
    };
  }, []);

  // Re-evaluate preset deltas whenever the active canvas size changes.
  useEffect(() => {
    if (!presetId || !canvas || hasCropResult) return;
    setManualExpansion(
      computeExpansionFromPreset(
        canvas.workingWidth,
        canvas.workingHeight,
        presetId,
        anchor,
      ),
    );
  }, [presetId, anchor, canvas, hasCropResult]);

  const effectiveExpansion: OutpaintExpansion = useMemo(() => {
    if (hasCropResult && cropState.detectedExpansion) {
      return {
        top: cropState.detectedExpansion.top,
        right: cropState.detectedExpansion.right,
        bottom: cropState.detectedExpansion.bottom,
        left: cropState.detectedExpansion.left,
      };
    }
    return manualExpansion;
  }, [hasCropResult, cropState.detectedExpansion, manualExpansion]);

  const hasExpansion =
    effectiveExpansion.top > 0 ||
    effectiveExpansion.right > 0 ||
    effectiveExpansion.bottom > 0 ||
    effectiveExpansion.left > 0;

  // Initialize slim controls when switching to a non-native outpaint model.
  useEffect(() => {
    if (!modelId || isNativeModel) {
      setControls({});
      setControlsModelId(modelId);
      setUiState(null);
      return;
    }
    let cancelled = false;
    void rpc<CreateControls>("models.initControls", {
      modelId,
      isEditMode: true,
      hasImageInputs: true,
    })
      .then((initial) => {
        if (!cancelled) {
          setControls(initial || {});
          setControlsModelId(modelId);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setControls({});
          setControlsModelId(modelId);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [modelId, isNativeModel]);

  const controlsKey = useMemo(
    () =>
      JSON.stringify({
        channel: controls.channel,
        resolution: controls.resolution,
        qualityHigh: controls.qualityHigh,
        qualitySelect: controls.qualitySelect,
        autoSizeMode: controls.autoSizeMode,
        modelParams: controls.modelParams,
      }),
    [controls],
  );

  // Resolve slim UI controls for non-native edit / ComfyUI models.
  useEffect(() => {
    if (!modelId || isNativeModel) {
      setUiState(null);
      return;
    }
    if (controlsModelId !== modelId) return;
    let cancelled = false;
    void rpc<ResolvedModelUiState | null>("models.resolveUiState", {
      modelId,
      controls,
      isEditMode: true,
      hasImageInputs: true,
      refImageCount: 0,
    })
      .then((resolved) => {
        if (!cancelled) setUiState(resolved ?? null);
      })
      .catch(() => {
        if (!cancelled) setUiState(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    modelId,
    controlsModelId,
    isNativeModel,
    controlsKey,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
  ]);

  const slimUiState = useMemo<ResolvedModelUiState | null>(() => {
    if (!uiState || uiState.modelId !== modelId) return null;
    return {
      ...uiState,
      capabilities: {
        ...uiState.capabilities,
        // Outpaint operates on a single target expansion; hide batch quantity.
        multi_image: false,
      },
    };
  }, [uiState, modelId]);

  const cropOriginalWidth = hasCropResult
    ? cropState.detectedExpansion?.originalRect?.width
    : undefined;
  const cropOriginalHeight = hasCropResult
    ? cropState.detectedExpansion?.originalRect?.height
    : undefined;

  // Debounced (~120ms) live plan preview & price estimation via host RPC.
  useEffect(() => {
    if (!canvas || !modelId || !hasExpansion) {
      planReqSeqRef.current += 1;
      setPlanPreview(null);
      return;
    }
    if (!isNativeModel && controlsModelId !== modelId) return;

    let cancelled = false;
    const seq = ++planReqSeqRef.current;
    const timer = window.setTimeout(() => {
      const args: OutpaintPlanRpcArgs = {
        mode: isNativeModel ? "whole" : executionMode,
        modelId,
        documentId: canvas.documentId,
        ...(!isNativeModel ? { controls } : {}),
        ...(hasCropResult
          ? {
              expansion: effectiveExpansion,
              ...(cropOriginalWidth ? { origWidth: cropOriginalWidth } : {}),
              ...(cropOriginalHeight ? { origHeight: cropOriginalHeight } : {}),
            }
          : presetId
            ? {
                presetId,
                anchor,
                origWidth: canvas.workingWidth,
                origHeight: canvas.workingHeight,
              }
            : {
                expansion: effectiveExpansion,
                origWidth: canvas.workingWidth,
                origHeight: canvas.workingHeight,
              }),
      };

      void rpc<OutpaintPlanPreview | null>("outpaint.plan", args)
        .then((preview) => {
          if (!cancelled && seq === planReqSeqRef.current) {
            setPlanPreview(preview ?? null);
          }
        })
        .catch(() => {
          if (!cancelled && seq === planReqSeqRef.current) {
            setPlanPreview(null);
          }
        });
    }, 120);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canvas?.documentId,
    canvas?.workingWidth,
    canvas?.workingHeight,
    modelId,
    controlsModelId,
    isNativeModel,
    executionMode,
    presetId,
    anchor,
    hasCropResult,
    cropOriginalWidth,
    cropOriginalHeight,
    effectiveExpansion.top,
    effectiveExpansion.right,
    effectiveExpansion.bottom,
    effectiveExpansion.left,
    hasExpansion,
    controlsKey,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
  ]);

  const handleSelectPreset = (nextPreset: OutpaintPresetId) => {
    if (!canvas || cropActionBusy) return;
    setPresetId(nextPreset);
    setManualExpansion(
      computeExpansionFromPreset(
        canvas.workingWidth,
        canvas.workingHeight,
        nextPreset,
        anchor,
      ),
    );
  };

  const handleSelectAnchor = (nextAnchor: OutpaintAnchor) => {
    if (!canvas || cropActionBusy) return;
    setAnchor(nextAnchor);
    if (presetId) {
      setManualExpansion(
        computeExpansionFromPreset(
          canvas.workingWidth,
          canvas.workingHeight,
          presetId,
          nextAnchor,
        ),
      );
    } else if (hasExpansion) {
      setManualExpansion((prev) =>
        redistributeExpansionByAnchor(prev, nextAnchor),
      );
    }
  };

  const handleEditSide = (side: keyof OutpaintExpansion, value: number) => {
    setPresetId(null);
    setManualExpansion((prev) => ({
      ...prev,
      [side]: Math.max(0, Math.round(value)),
    }));
  };

  const handleStartCrop = async () => {
    if (!canvas || canvas.isArtboard || cropActionBusy) return;
    setCropActionBusy(true);
    try {
      await rpc("outpaint.startCrop", { documentId: canvas.documentId });
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setCropActionBusy(false);
    }
  };

  const handleCancelCrop = async (revertCropHistory: boolean) => {
    if (cropActionBusy) return;
    setCropActionBusy(true);
    try {
      await rpc("outpaint.cancelCrop", { revertCropHistory });
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setCropActionBusy(false);
    }
  };

  const handleUndoAndRecrop = async () => {
    if (cropActionBusy) return;
    setCropActionBusy(true);
    try {
      await rpc("outpaint.cancelCrop", { revertCropHistory: true });
      await rpc(
        "outpaint.startCrop",
        canvas ? { documentId: canvas.documentId } : {},
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setCropActionBusy(false);
    }
  };

  const canSubmit = Boolean(
    modelId &&
      canvas &&
      hasExpansion &&
      !isWaitingCrop &&
      !submitting &&
      !cropActionBusy,
  );

  const handleRun = async () => {
    if (!canSubmit || !canvas) return;
    setSubmitting(true);
    try {
      const payload: OutpaintRunRpcArgs = {
        modelId,
        mode: isNativeModel ? "whole" : executionMode,
        expansion: effectiveExpansion,
        originalRect: hasCropResult
          ? (cropState.detectedExpansion?.originalRect ?? null)
          : null,
        alreadyExpandedByCrop: hasCropResult,
        ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
        ...(!isNativeModel ? { controls } : {}),
        documentId: canvas.documentId,
      };
      const res = await rpc<OutpaintRunRpcResult>("outpaint.run", payload);
      if (res?.status === "running" && res.taskId) {
        setPresetId(null);
        setManualExpansion({ ...ZERO_EXPANSION });
        setPlanPreview(null);
        triggerQueuedFlash();
        void refreshState();
      } else if (res?.status === "completed") {
        setPresetId(null);
        setManualExpansion({ ...ZERO_EXPANSION });
        setPlanPreview(null);
        showToast(t("outpaint_toast_completed"), "success");
        void refreshState();
      } else if (res?.status === "cancelled") {
        showToast(t("outpaint_toast_cancelled"), "info");
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setSubmitting(false);
    }
  };

  const patchControls = (patch: Partial<CreateControls>) => {
    setControls((prev) => ({ ...prev, ...patch }));
  };

  const hasRunningComfyTask = snapshot.tasks.some(
    (task) => task.status === "running" && task.modelId.startsWith("comfyui:"),
  );
  const showComfyTelemetry = Boolean(
    active &&
      snapshot.settings.showComfyTelemetry &&
      snapshot.settings.comfyConfig.enabled &&
      (selectedModel?.isComfyUi || hasRunningComfyTask),
  );

  const previewOrigW =
    planPreview?.origWidth ??
    cropOriginalWidth ??
    canvas?.workingWidth ??
    0;
  const previewOrigH =
    planPreview?.origHeight ??
    cropOriginalHeight ??
    canvas?.workingHeight ??
    0;
  const previewTargetW =
    planPreview?.targetWidth ??
    previewOrigW + effectiveExpansion.left + effectiveExpansion.right;
  const previewTargetH =
    planPreview?.targetHeight ??
    previewOrigH + effectiveExpansion.top + effectiveExpansion.bottom;

  const previewModeSummary = useMemo(() => {
    if (!planPreview || planPreview.totalCalls <= 0) return null;
    if (planPreview.effectiveMode === "strip") {
      return t("outpaint_preview_strip", { count: planPreview.totalCalls });
    }
    return t("outpaint_preview_whole");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planPreview, snapshot.settings.language]);

  const ctaPillText = useMemo(() => {
    if (!planPreview || !hasExpansion) return null;
    const priceText = snapshot.settings.showPriceEstimate
      ? planPreview.priceEstimateText
      : null;
    if (planPreview.totalCalls > 1) {
      const callsText = t("outpaint_calls_count", {
        count: planPreview.totalCalls,
      });
      return priceText ? `${callsText} · ${priceText}` : callsText;
    }
    return priceText;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hasExpansion,
    planPreview,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
  ]);

  const modeOptions = useMemo(
    () => [
      { value: "auto", label: t("outpaint_mode_auto") },
      { value: "whole", label: t("outpaint_mode_whole") },
      { value: "strip", label: t("outpaint_mode_strip") },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot.settings.language],
  );

  const cropBtnArtboardDisabled = Boolean(canvas?.isArtboard);

  return (
    <div className="ps-shell">
      <div className="ps-scroll">
        <div className="ps-panel-body">
          {toolSelector}

          <div className="ps-field">
            <span className="ps-label">{t("label_model")}</span>
            <PsModelSelect
              value={modelId}
              models={models}
              disabled={models.length === 0}
              onChange={setModelId}
            />
            {models.length === 0 && (
              <p className="ps-hint">{t("info_no_available_models")}</p>
            )}
          </div>

          <div className="ps-field">
            <div className="ps-field-header">
              <span className="ps-label">{t("outpaint_label_expansion")}</span>
              {hasCropResult ? (
                <PsButton
                  variant="secondary"
                  size="sm"
                  className="ps-outpaint-crop-btn"
                  disabled={cropActionBusy}
                  onClick={() => void handleUndoAndRecrop()}
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  <span>{t("outpaint_btn_undo_redrag")}</span>
                </PsButton>
              ) : (
                <PsTooltip
                  content={
                    cropBtnArtboardDisabled
                      ? t("outpaint_crop_artboard_tip")
                      : undefined
                  }
                >
                  <PsButton
                    variant="secondary"
                    size="sm"
                    className="ps-outpaint-crop-btn"
                    disabled={
                      cropActionBusy ||
                      isWaitingCrop ||
                      !canvas ||
                      cropBtnArtboardDisabled
                    }
                    onClick={() => void handleStartCrop()}
                  >
                    <Crop size={11} aria-hidden="true" />
                    <span>{t("outpaint_btn_crop_drag")}</span>
                  </PsButton>
                </PsTooltip>
              )}
            </div>

            {hasCropResult && cropState.detectedExpansion ? (
              <div className="ps-outpaint-crop-summary" role="status">
                <span className="ps-outpaint-crop-summary-text">
                  {t("outpaint_crop_captured_summary", {
                    top: cropState.detectedExpansion.top,
                    bottom: cropState.detectedExpansion.bottom,
                    left: cropState.detectedExpansion.left,
                    right: cropState.detectedExpansion.right,
                  })}
                </span>
                <PsButton
                  variant="quiet"
                  className="ps-outpaint-summary-btn"
                  tooltip={t("outpaint_btn_undo_redrag")}
                  disabled={cropActionBusy}
                  onClick={() => void handleUndoAndRecrop()}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                </PsButton>
              </div>
            ) : isWaitingCrop ? (
              <div className="ps-outpaint-crop-card" role="status">
                <div className="ps-outpaint-crop-card-row">
                  <Crop
                    size={14}
                    className="ps-outpaint-crop-icon"
                    aria-hidden="true"
                  />
                  <span className="ps-outpaint-crop-text">
                    {t("outpaint_crop_waiting_guide")}
                  </span>
                  <PsButton
                    variant="quiet"
                    className="ps-task-icon-btn"
                    tooltip={t("btn_cancel")}
                    disabled={cropActionBusy}
                    onClick={() =>
                      void handleCancelCrop(Boolean(cropState.cropError))
                    }
                  >
                    <X size={12} />
                  </PsButton>
                </div>
                {cropState.cropError && (
                  <div className="ps-outpaint-crop-error" role="alert">
                    {cropState.cropError}
                  </div>
                )}
              </div>
            ) : (
              <>
                <div className="ps-outpaint-presets">
                  {PRESET_ITEMS.map((item) => {
                    const selected = presetId === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        disabled={!canvas || cropActionBusy}
                        aria-pressed={selected}
                        className={`ps-outpaint-preset-btn${selected ? " selected" : ""}`}
                        onClick={(e) => {
                          if (e.detail > 0) e.currentTarget.blur();
                          handleSelectPreset(item.id);
                        }}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>

                <div className="ps-outpaint-controls-row">
                  <div
                    className="ps-outpaint-anchor-grid"
                    role="group"
                    aria-label={t("outpaint_anchor_group_aria")}
                  >
                    {ANCHOR_CELLS.map((cell) => {
                      const selected = anchor === cell.id;
                      return (
                        <button
                          key={cell.id}
                          type="button"
                          disabled={!canvas || cropActionBusy}
                          aria-label={t(cell.labelKey)}
                          aria-pressed={selected}
                          className={`ps-outpaint-anchor-cell${selected ? " selected" : ""}`}
                          onClick={(e) => {
                            if (e.detail > 0) e.currentTarget.blur();
                            handleSelectAnchor(cell.id);
                          }}
                        />
                      );
                    })}
                  </div>

                  <div className="ps-outpaint-sides-grid">
                    {SIDE_FIELDS.map((side) => (
                      <SidePixelInput
                        key={side.key}
                        label={t(side.labelKey)}
                        ariaLabel={t(side.ariaKey)}
                        value={manualExpansion[side.key]}
                        disabled={!canvas || cropActionBusy}
                        onCommit={(val) => handleEditSide(side.key, val)}
                      />
                    ))}
                  </div>
                </div>
              </>
            )}

            {!canvas && (
              <p className="ps-hint">{t("outpaint_no_document")}</p>
            )}

            {canvas && hasExpansion && previewOrigW > 0 && previewOrigH > 0 && (
              <div className="ps-outpaint-preview-bar" role="status">
                <span className="ps-outpaint-preview-text">
                  {previewOrigW}×{previewOrigH} →{" "}
                  <span className="ps-outpaint-preview-target">
                    {previewTargetW}×{previewTargetH}
                  </span>
                  {previewModeSummary ? ` · ${previewModeSummary}` : ""}
                </span>
                {planPreview?.willScaleForNativeLimit && (
                  <PsTooltip content={t("outpaint_native_scale_limit_tip")}>
                    <span
                      className="ps-outpaint-scale-warn"
                      aria-label={t("outpaint_native_scale_limit_tip")}
                    >
                      <AlertTriangle size={12} aria-hidden="true" />
                    </span>
                  </PsTooltip>
                )}
              </div>
            )}
          </div>

          {selectedModel && !isNativeModel && (
            <div className="ps-field">
              <span className="ps-label">{t("outpaint_label_mode")}</span>
              <PsSegmented
                value={executionMode}
                options={modeOptions}
                disabled={cropActionBusy}
                onChange={(v) => setExecutionMode(v as OutpaintMode)}
              />
            </div>
          )}

          <div className="ps-field">
            <span className="ps-label">{t("label_prompt_optional")}</span>
            <PsTextarea
              value={prompt}
              placeholder={t("outpaint_placeholder_prompt")}
              rows={2}
              maxLength={selectedModel?.isNativeOutpaint ? 500 : undefined}
              onChange={setPrompt}
              onSubmit={() => {
                if (canSubmit) void handleRun();
              }}
            />
          </div>

          {!isNativeModel && slimUiState && (
            <ModelControlsView
              uiState={slimUiState}
              controls={controls}
              onChange={patchControls}
            />
          )}
        </div>
      </div>

      <ComfyTelemetryStrip
        active={showComfyTelemetry}
        fastPoll={hasRunningComfyTask}
      />

      {miniDock}

      <div className="ps-footer">
        <PsButton
          variant="primary"
          size="lg"
          fullWidth
          disabled={!canSubmit}
          tooltip={
            runningOutpaintTaskIds.length > 0
              ? t("tooltip_btn_right_click_cancel")
              : undefined
          }
          onClick={() => void handleRun()}
          onContextMenu={(e) => {
            e.preventDefault();
            if (runningOutpaintTaskIds.length > 0) {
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
              <span>{t("outpaint_btn_start")}</span>
              {ctaPillText && (
                <span className="ps-btn-price-pill">{ctaPillText}</span>
              )}
            </>
          )}
        </PsButton>
      </div>

      <CancelConfirmDialog
        open={cancelDialogOpen}
        taskIds={runningOutpaintTaskIds}
        onClose={() => setCancelDialogOpen(false)}
      />
    </div>
  );
}
