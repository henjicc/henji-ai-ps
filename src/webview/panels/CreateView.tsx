import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Check } from "lucide-react";
import type {
  ActiveCanvasPreviewResult,
  CreateControls,
  CreateRunRpcArgs,
  CreateRunRpcResult,
  HostSnapshot,
  LayerThumbnailListResult,
  MaskMode,
  PreflightRpcResult,
  ResolvedModelUiState,
} from "../../webview-bridge/protocol";
import {
  clearPendingApplyTask,
  rpc,
  showToast,
  useHostBridge,
} from "../../webview-bridge/client";
import { t } from "../../i18n";
import { isSvgUrlHint } from "../../core/media/svg-sanitize";
import {
  EDIT_RATIO_SAME,
  resolveCreateOutputDestination,
  type OutputDestination,
} from "../../core/types/artboard";
import {
  PsButton,
  PsCheckbox,
  PsModelSelect,
  PsSegmented,
  PsSelect,
  PsSliderField,
} from "../components/ui";
import {
  createRefImageId,
  ReferenceImagesView,
  type LeadingRefAction,
  type PinnedFirstSlot,
} from "../components/ReferenceImagesView";
import { ModelControlsView } from "../components/ModelControlsView";
import { CancelConfirmDialog } from "../components/CancelConfirmDialog";
import { ComfyPreflightCard } from "../components/ComfyPreflightCard";
import { ComfyTelemetryStrip } from "../components/ComfyTelemetryStrip";
import { PromptEditor } from "../components/prompt-editor/PromptEditor";
import { usePromptOptimization } from "../hooks/usePromptOptimization";
import type {
  PromptAttachCanvasAction,
  PromptLayerSuggestionItem,
  PromptReferenceItem,
  ReferenceImageItem,
} from "../components/prompt-editor/types";
import {
  buildSelectionKey,
  deriveCanvasAttached,
  reconcileDetachedSelectionKey,
} from "../utils/createCanvasState";
import type { PendingAddRefImage } from "./AiGenApp";

const CANVAS_SELECTION_REF_ID = "__canvas_selection__";
const FULL_CANVAS_REF_ID = "__full_canvas_ref__";
const AUTO_RATIO = EDIT_RATIO_SAME;
const PREVIEW_RETRY_DELAYS_MS = [300, 700, 1500] as const;

const keepNewDocumentChoice = (
  prev: OutputDestination | null,
): OutputDestination | null => (prev === "new-document" ? prev : null);

export function CreateView({
  snapshot,
  active,
  pendingRefImage,
  onConsumePendingRef,
  onRequirePromptOptSetup,
  miniDock,
}: {
  snapshot: HostSnapshot;
  active: boolean;
  pendingRefImage?: PendingAddRefImage | null;
  onConsumePendingRef?: (seq: number) => void;
  onRequirePromptOptSetup?: () => void;
  miniDock?: ReactNode;
}) {
  const models = snapshot.visibleModels;
  const defaultId = snapshot.settings.defaultModelId ?? "";
  const pendingApplyTask = useHostBridge((s) => s.pendingApplyTask);

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [promptSyncKey, setPromptSyncKey] = useState(0);
  const [refImages, setRefImages] = useState<ReferenceImageItem[]>([]);
  const [includeFullCanvasRef, setIncludeFullCanvasRef] = useState(false);
  const [previewRefId, setPreviewRefId] = useState<string | null>(null);
  const [canvasPreview, setCanvasPreview] =
    useState<ActiveCanvasPreviewResult>(null);
  const [detachedSelectionKey, setDetachedSelectionKey] = useState<
    string | null
  >(null);
  const [manualCanvasAttached, setManualCanvasAttached] = useState(false);
  const [maskMode, setMaskMode] = useState<MaskMode>(
    snapshot.settings.maskMode,
  );
  const [feather, setFeather] = useState(25);
  const [outputRatio, setOutputRatio] = useState<string>(AUTO_RATIO);
  const [destOverride, setDestOverride] = useState<OutputDestination | null>(
    null,
  );
  const [controls, setControls] = useState<CreateControls>({});
  const [controlsModelId, setControlsModelId] = useState<string>("");
  const [count, setCount] = useState(1);
  const [uiState, setUiState] = useState<ResolvedModelUiState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [queuedFlash, setQueuedFlash] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [preflightBlock, setPreflightBlock] = useState<{
    workflowId: string;
    result: PreflightRpcResult;
  } | null>(null);

  const queuedTimerRef = useRef<number | null>(null);
  const previewRequestSeqRef = useRef(0);
  const lastPreviewSuccessKeyRef = useRef("");
  const skipInitForModelRef = useRef<string | null>(null);
  const skipDocResetForDocRef = useRef<number | null>(null);
  const pendingForceDetachRef = useRef<{
    docId: number | null;
    expiresAt: number;
  } | null>(null);
  const refImagesRef = useRef(refImages);
  refImagesRef.current = refImages;
  const activeDocumentIdRef = useRef(snapshot.activeDocumentId);
  activeDocumentIdRef.current = snapshot.activeDocumentId;

  useEffect(() => {
    return () => {
      if (queuedTimerRef.current !== null) {
        window.clearTimeout(queuedTimerRef.current);
      }
    };
  }, []);

  const selectedModel = useMemo(
    () => models.find((m) => m.id === modelId) ?? null,
    [models, modelId],
  );
  const modelEditEnabled = Boolean(selectedModel?.editEnabled);
  const modelGenerateEnabled = Boolean(selectedModel?.generateEnabled);

  const selectionKey = buildSelectionKey(canvasPreview);
  const hasSelection = Boolean(canvasPreview?.hasSelection);

  const isCanvasAttached = selectedModel
    ? deriveCanvasAttached({
        editEnabled: modelEditEnabled,
        generateEnabled: modelGenerateEnabled,
        selectionKey,
        detachedSelectionKey,
        manualCanvasAttached,
      })
    : false;
  const isCanvasAttachedRef = useRef(isCanvasAttached);
  isCanvasAttachedRef.current = isCanvasAttached;

  const effectiveIsEditMode = isCanvasAttached;
  const uiStateMatchesModel = Boolean(uiState && uiState.modelId === modelId);
  const supportsBatchCount = uiStateMatchesModel
    ? uiState?.supportsBatchCount !== false
    : true;
  const effectiveCount = supportsBatchCount ? count : 1;
  const refImagesAllowed = uiStateMatchesModel
    ? Boolean(uiState?.refImagesEnabled)
    : Boolean(
        selectedModel &&
          (effectiveIsEditMode
            ? selectedModel.refImagesEnabled
            : selectedModel.refImagesGenerateEnabled),
      );
  const maxRefImages = uiStateMatchesModel
    ? (uiState?.maxRefImages ?? 0)
    : selectedModel
      ? effectiveIsEditMode
        ? selectedModel.maxRefImages
        : selectedModel.maxRefImagesGenerate
      : 0;
  const hasImageInputs =
    effectiveIsEditMode || (refImagesAllowed && refImages.length > 0);

  const showReferenceArea = Boolean(
    selectedModel && (modelEditEnabled || uiState?.refImagesEnabled),
  );
  const canShowFullCanvasToggle = Boolean(
    canvasPreview?.isPartialSelection &&
      isCanvasAttached &&
      uiState?.refImagesEnabled &&
      (uiState?.maxRefImages ?? 0) >= 1,
  );
  const fullCanvasRefActive = Boolean(
    includeFullCanvasRef &&
      canShowFullCanvasToggle &&
      refImages.length < (uiState?.maxRefImages ?? 0),
  );
  const effectiveMaxUserRefs = fullCanvasRefActive
    ? Math.max(0, (uiState?.maxRefImages ?? 0) - 1)
    : uiState?.refImagesEnabled
      ? (uiState?.maxRefImages ?? 0)
      : 0;

  // Keep latest derived flags in refs so `models.initControls` only fires on `modelId` change.
  const initInputsRef = useRef({
    effectiveIsEditMode,
    hasImageInputs,
  });
  initInputsRef.current = { effectiveIsEditMode, hasImageInputs };

  // Reconcile detached selection signature when selection bounds appear/change/clear.
  useEffect(() => {
    if (selectionKey === null) {
      setDetachedSelectionKey(null);
      return;
    }
    const pendingDetach = pendingForceDetachRef.current;
    if (pendingDetach) {
      pendingForceDetachRef.current = null;
      if (
        Date.now() <= pendingDetach.expiresAt &&
        (pendingDetach.docId == null ||
          canvasPreview?.documentId === pendingDetach.docId)
      ) {
        setDetachedSelectionKey(selectionKey);
        setManualCanvasAttached(false);
        return;
      }
    }
    setDetachedSelectionKey((prev) =>
      reconcileDetachedSelectionKey(prev, selectionKey),
    );
  }, [selectionKey, canvasPreview?.documentId]);

  useEffect(() => {
    if (!pendingRefImage || !uiState || uiState.modelId !== modelId) return;
    if (isSvgUrlHint(pendingRefImage.url)) {
      showToast(t("toast_svg_ref_not_supported"), "error");
    } else if (!uiState.refImagesEnabled || uiState.maxRefImages <= 0) {
      showToast(t("toast_ref_not_supported"), "error");
    } else if (refImagesRef.current.length >= effectiveMaxUserRefs) {
      showToast(
        t("ref_limit_reached", { max: uiState.maxRefImages }),
        "error",
      );
    } else {
      setRefImages((prev) => [
        ...prev,
        {
          id: createRefImageId(),
          url: pendingRefImage.url,
          name: pendingRefImage.name,
        },
      ]);
      showToast(t("toast_ref_added_from_task"), "success");
    }
    onConsumePendingRef?.(pendingRefImage.seq);
  }, [
    effectiveMaxUserRefs,
    modelEditEnabled,
    modelId,
    onConsumePendingRef,
    pendingRefImage,
    uiState,
  ]);

  useEffect(() => {
    if (!pendingApplyTask || pendingApplyTask.tabType !== "create") return;
    if (pendingApplyTask.modelId !== modelId) {
      skipInitForModelRef.current = pendingApplyTask.modelId;
    }
    setModelId(pendingApplyTask.modelId);
    setPrompt(pendingApplyTask.prompt);
    setPromptSyncKey((k) => k + 1);
    setControls(pendingApplyTask.controls || {});
    setControlsModelId(pendingApplyTask.modelId);
    if (pendingApplyTask.followSelection === true) {
      setOutputRatio(AUTO_RATIO);
    } else if (pendingApplyTask.outputAspectRatio?.trim()) {
      setOutputRatio(pendingApplyTask.outputAspectRatio.trim());
    } else {
      setOutputRatio(AUTO_RATIO);
    }
    setDestOverride(pendingApplyTask.outputDestination ?? null);
    if (
      pendingApplyTask.targetDocumentId != null &&
      pendingApplyTask.targetDocumentId !== snapshot.activeDocumentId
    ) {
      skipDocResetForDocRef.current = pendingApplyTask.targetDocumentId;
    }
    if (pendingApplyTask.attachCanvas) {
      pendingForceDetachRef.current = null;
      setDetachedSelectionKey(null);
      setManualCanvasAttached(true);
    } else {
      setManualCanvasAttached(false);
      const targetDocId =
        pendingApplyTask.targetDocumentId ?? snapshot.activeDocumentId ?? null;
      if (
        selectionKey !== null &&
        (targetDocId == null || canvasPreview?.documentId === targetDocId)
      ) {
        setDetachedSelectionKey(selectionKey);
      } else {
        setDetachedSelectionKey(null);
      }
      pendingForceDetachRef.current = {
        docId: targetDocId,
        expiresAt: Date.now() + 1500,
      };
    }
    setIncludeFullCanvasRef(Boolean(pendingApplyTask.includeFullCanvasRef));
    if (pendingApplyTask.maskMode) setMaskMode(pendingApplyTask.maskMode);
    if (typeof pendingApplyTask.feather === "number") {
      setFeather(pendingApplyTask.feather);
    }
    if (Array.isArray(pendingApplyTask.referenceImages)) {
      setRefImages(
        pendingApplyTask.referenceImages.map((img) => ({
          id: createRefImageId(),
          url: img.url,
          ...(img.name ? { name: img.name } : {}),
          ...(img.layerId != null ? { layerId: img.layerId } : {}),
          ...(img.artboardId != null ? { artboardId: img.artboardId } : {}),
          ...(img.artboardDocumentId != null
            ? { artboardDocumentId: img.artboardDocumentId }
            : {}),
        })),
      );
    }
    clearPendingApplyTask(pendingApplyTask.seq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingApplyTask]);

  const isSelectedAvailable = models.some((m) => m.id === modelId);
  useEffect(() => {
    if (!isSelectedAvailable && modelId !== defaultId) {
      setModelId(defaultId);
    }
  }, [defaultId, isSelectedAvailable, modelId]);

  useEffect(() => {
    if (
      skipDocResetForDocRef.current != null &&
      skipDocResetForDocRef.current === snapshot.activeDocumentId
    ) {
      skipDocResetForDocRef.current = null;
      return;
    }
    skipDocResetForDocRef.current = null;
    pendingForceDetachRef.current = null;
    // The new canvas itself becomes active after placement, so keep that choice.
    setDestOverride(keepNewDocumentChoice);
    setDetachedSelectionKey(null);
    setManualCanvasAttached(false);
  }, [snapshot.activeDocumentId]);

  useEffect(() => {
    setPreflightBlock(null);
    if (!modelId) {
      setUiState(null);
      setControlsModelId("");
      return;
    }
    if (skipInitForModelRef.current === modelId) {
      skipInitForModelRef.current = null;
      setControlsModelId(modelId);
      return;
    }
    setOutputRatio(AUTO_RATIO);
    setDestOverride(null);
    let cancelled = false;
    const {
      effectiveIsEditMode: initEditMode,
      hasImageInputs: initHasImageInputs,
    } = initInputsRef.current;
    void rpc<CreateControls>("models.initControls", {
      modelId,
      isEditMode: initEditMode,
      hasImageInputs: initHasImageInputs,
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
  }, [modelId]);

  const ratioPresetsKey = snapshot.settings.ratioPresets.join(",");
  const controlsKey = JSON.stringify({
    channel: controls.channel,
    resolution: controls.resolution,
    qualityHigh: controls.qualityHigh,
    qualitySelect: controls.qualitySelect,
    quantity: controls.quantity,
    modelParams: controls.modelParams,
  });

  useEffect(() => {
    if (!modelId || controlsModelId !== modelId) return;
    let cancelled = false;
    void rpc<ResolvedModelUiState | null>("models.resolveUiState", {
      modelId,
      controls,
      isEditMode: effectiveIsEditMode,
      hasImageInputs,
      refImageCount: refImages.length + (fullCanvasRefActive ? 1 : 0),
      count,
    })
      .then((resolved) => {
        if (cancelled || !resolved) return;
        setUiState(resolved);
        const validRatios = effectiveIsEditMode
          ? resolved.supportedRatios
          : resolved.supportedRatios.length > 0
            ? resolved.supportedRatios
            : snapshot.settings.ratioPresets;
        setOutputRatio((prev) =>
          prev === AUTO_RATIO || validRatios.includes(prev) ? prev : AUTO_RATIO,
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    modelId,
    controlsModelId,
    controlsKey,
    count,
    effectiveIsEditMode,
    hasImageInputs,
    refImages.length,
    fullCanvasRefActive,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
    ratioPresetsKey,
  ]);

  const needCanvasThumb = modelEditEnabled;
  const needFullCanvasThumb = Boolean(isCanvasAttached && includeFullCanvasRef);

  // Refresh active canvas/selection thumbnail whenever Create tab is visible
  // and document/selection/layer state changes or the panel regains focus.
  useEffect(() => {
    const activeDocumentId = snapshot.activeDocumentId;
    if (activeDocumentId == null) {
      setCanvasPreview(null);
      return;
    }
    setCanvasPreview((prev) =>
      prev && prev.documentId !== activeDocumentId ? null : prev,
    );
    if (!active) return;

    const previewKey = `${activeDocumentId}:${snapshot.canvasRevision}:${needCanvasThumb ? 1 : 0}:${needFullCanvasThumb ? 1 : 0}`;
    let cancelled = false;
    let retryTimer: number | null = null;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const refreshPreview = (attempt = 0) => {
      clearRetryTimer();
      const seq = ++previewRequestSeqRef.current;
      void rpc<ActiveCanvasPreviewResult>(
        "canvas.getPreview",
        needCanvasThumb
          ? { includeFullCanvasPreview: needFullCanvasThumb }
          : { maxEdge: 64 },
      )
        .then((preview) => {
          if (cancelled || seq !== previewRequestSeqRef.current) return;
          lastPreviewSuccessKeyRef.current = previewKey;
          setCanvasPreview(preview);
        })
        .catch(() => {
          if (cancelled || seq !== previewRequestSeqRef.current) return;
          // Preserve the current same-document thumbnail while Photoshop's modal lock is busy.
          if (attempt < PREVIEW_RETRY_DELAYS_MS.length) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (!cancelled) refreshPreview(attempt + 1);
            }, PREVIEW_RETRY_DELAYS_MS[attempt]);
          }
        });
    };

    // Clicking the prompt input activates the companion window and fires `focus`;
    // skip redundant full-canvas pixel captures when the current canvasRevision
    // preview has already succeeded so `@` mention lookups are never blocked.
    const handleFocus = () => {
      if (lastPreviewSuccessKeyRef.current === previewKey) return;
      refreshPreview(0);
    };
    refreshPreview(0);
    window.addEventListener("focus", handleFocus);
    return () => {
      cancelled = true;
      clearRetryTimer();
      window.removeEventListener("focus", handleFocus);
    };
  }, [
    active,
    needCanvasThumb,
    needFullCanvasThumb,
    snapshot.activeDocumentId,
    snapshot.canvasRevision,
  ]);

  const patchControls = (patch: Partial<CreateControls>) => {
    setControls((prev) => ({ ...prev, ...patch }));
  };

  const ratioOptions = effectiveIsEditMode
    ? (uiState?.supportedRatios ?? [])
    : uiState && uiState.supportedRatios.length > 0
      ? uiState.supportedRatios
      : snapshot.settings.ratioPresets;

  const isExplicitRatio = outputRatio !== AUTO_RATIO;
  const hasDocument = snapshot.activeDocumentId != null;
  const effectiveFollowSelection =
    !isCanvasAttached && !isExplicitRatio && hasSelection;

  const effectiveDestination = resolveCreateOutputDestination({
    attachCanvas: isCanvasAttached,
    selectedRatio: isExplicitRatio ? outputRatio : EDIT_RATIO_SAME,
    sourceWidth: canvasPreview?.width,
    sourceHeight: canvasPreview?.height,
    followSelection: effectiveFollowSelection,
    hasSelection,
    manualOverride: destOverride,
    hasDocument,
  });

  const handleAttachCanvas = useCallback(() => {
    pendingForceDetachRef.current = null;
    if (selectionKey !== null) {
      setDetachedSelectionKey(null);
    } else {
      setManualCanvasAttached(true);
    }
  }, [selectionKey]);

  const handleDetachCanvas = useCallback(() => {
    pendingForceDetachRef.current = null;
    if (selectionKey !== null) {
      setDetachedSelectionKey(selectionKey);
    }
    setManualCanvasAttached(false);
  }, [selectionKey]);

  const indexOffset = isCanvasAttached ? 1 : 0;

  const isArtboardDoc = Boolean(canvasPreview?.isArtboardDocument);
  const fullCanvasLabel =
    canvasPreview?.activeArtboardName ||
    (isArtboardDoc ? t("prompt_ref_artboard_full") : t("prompt_ref_canvas_full"));

  // Ordered prompt references: Image 1 is canvas/selection when attached,
  // followed by user reference images (and red-box full canvas if enabled).
  const promptReferences = useMemo<PromptReferenceItem[]>(() => {
    if (!modelEditEnabled && !refImagesAllowed) return [];
    const items: PromptReferenceItem[] = [];
    if (modelEditEnabled && isCanvasAttached) {
      const canvasMeta = canvasPreview?.hasSelection
        ? t("prompt_ref_canvas_meta")
        : fullCanvasLabel;
      items.push({
        resourceId: CANVAS_SELECTION_REF_ID,
        label: t("prompt_ref_image", { index: 1 }),
        meta: canvasMeta,
        thumbnailSrc: canvasPreview?.thumbnailSrc,
        kind: "canvas",
      });
    }
    if (refImagesAllowed) {
      refImages.forEach((img, index) => {
        items.push({
          resourceId: img.id,
          label: t("prompt_ref_image", { index: index + 1 + indexOffset }),
          meta: img.name,
          thumbnailSrc: img.url,
          sourceLayerId: img.layerId,
          sourceArtboardId: img.artboardId,
          kind: "image",
        });
      });
      if (fullCanvasRefActive) {
        items.push({
          resourceId: FULL_CANVAS_REF_ID,
          label: t("prompt_ref_image", {
            index: refImages.length + 1 + indexOffset,
          }),
          meta: t("label_full_canvas_ref"),
          thumbnailSrc: canvasPreview?.fullCanvasThumbnailSrc,
          kind: "canvas",
        });
      }
    }
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    fullCanvasLabel,
    canvasPreview?.fullCanvasThumbnailSrc,
    canvasPreview?.hasSelection,
    canvasPreview?.thumbnailSrc,
    fullCanvasRefActive,
    indexOffset,
    isCanvasAttached,
    modelEditEnabled,
    refImages,
    refImagesAllowed,
    snapshot.settings.language,
  ]);

  const attachCanvasAction = useMemo<PromptAttachCanvasAction | null>(() => {
    if (
      !modelEditEnabled ||
      isCanvasAttached ||
      snapshot.activeDocumentId == null
    ) {
      return null;
    }
    return {
      label: hasSelection ? t("prompt_ref_canvas_meta") : fullCanvasLabel,
      meta: `@${t("prompt_ref_image", { index: 1 })}`,
      thumbnailSrc: canvasPreview?.thumbnailSrc,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canvasPreview?.thumbnailSrc,
    fullCanvasLabel,
    hasSelection,
    isCanvasAttached,
    modelEditEnabled,
    snapshot.activeDocumentId,
    snapshot.settings.language,
  ]);

  const handleAttachCanvasFromMention =
    useCallback((): PromptReferenceItem | null => {
      if (!modelEditEnabled) return null;
      handleAttachCanvas();
      const canvasMeta = canvasPreview?.hasSelection
        ? t("prompt_ref_canvas_meta")
        : fullCanvasLabel;
      return {
        resourceId: CANVAS_SELECTION_REF_ID,
        label: t("prompt_ref_image", { index: 1 }),
        meta: canvasMeta,
        thumbnailSrc: canvasPreview?.thumbnailSrc,
        kind: "canvas",
      };
    }, [
      canvasPreview?.hasSelection,
      canvasPreview?.thumbnailSrc,
      fullCanvasLabel,
      handleAttachCanvas,
      modelEditEnabled,
    ]);

  const mapLayerSuggestions = useCallback(
    (layers: LayerThumbnailListResult | null | undefined): PromptLayerSuggestionItem[] =>
      (layers || []).map((layer) => ({
        layerId: layer.id,
        name: layer.name || `#${layer.id}`,
        depth: layer.depth,
        thumbnailSrc: layer.thumbnailSrc,
        isArtboard: layer.isArtboard,
        isActiveArtboard: layer.isActiveArtboard,
        artboardName: layer.artboardName,
        artboardWidth: layer.artboardWidth,
        artboardHeight: layer.artboardHeight,
      })),
    [],
  );

  const loadDocumentLayersFast = useCallback(async (): Promise<
    PromptLayerSuggestionItem[]
  > => {
    const layers = await rpc<LayerThumbnailListResult>(
      "models.listDocumentLayersFast",
    );
    return mapLayerSuggestions(layers);
  }, [mapLayerSuggestions]);

  const loadDocumentLayers = useCallback(async (): Promise<
    PromptLayerSuggestionItem[]
  > => {
    const layers = await rpc<LayerThumbnailListResult>(
      "models.listDocumentLayersWithThumbnails",
    );
    return mapLayerSuggestions(layers);
  }, [mapLayerSuggestions]);

  const handleSelectLayerForMention = useCallback(
    async (
      layer: PromptLayerSuggestionItem,
    ): Promise<PromptReferenceItem | null> => {
      const current = refImagesRef.current;
      const offset = isCanvasAttachedRef.current ? 1 : 0;
      const existingIdx = layer.isArtboard
        ? current.findIndex(
            (item) =>
              item.artboardId === layer.layerId &&
              (item.artboardDocumentId == null ||
                item.artboardDocumentId === snapshot.activeDocumentId),
          )
        : current.findIndex(
            (item) => !item.artboardId && item.layerId === layer.layerId,
          );
      if (existingIdx >= 0) {
        const existing = current[existingIdx];
        return {
          resourceId: existing.id,
          label: t("prompt_ref_image", { index: existingIdx + 1 + offset }),
          meta: existing.name,
          thumbnailSrc: existing.url,
          sourceLayerId: existing.layerId,
          sourceArtboardId: existing.artboardId,
          kind: "image",
        };
      }
      const maxAllowed = effectiveMaxUserRefs;
      if (!uiState?.refImagesEnabled || current.length >= maxAllowed) {
        showToast(
          t("ref_limit_reached", { max: uiState?.maxRefImages ?? 0 }),
          "error",
        );
        return null;
      }
      const activeDocIdAtStart = snapshot.activeDocumentId ?? undefined;
      const exported = layer.isArtboard
        ? await rpc<{ url: string; artboardId: number; name: string } | null>(
            "refImages.exportArtboardById",
            { artboardId: layer.layerId },
          )
        : await rpc<{ url: string; layerId: number } | null>(
            "refImages.exportLayerById",
            { layerId: layer.layerId },
          );
      if (!exported?.url) return null;
      if (activeDocIdAtStart !== (activeDocumentIdRef.current ?? undefined)) {
        return null;
      }
      const latest = refImagesRef.current;
      if (latest.length >= maxAllowed) {
        showToast(
          t("ref_limit_reached", { max: uiState?.maxRefImages ?? maxAllowed }),
          "error",
        );
        return null;
      }
      const created: ReferenceImageItem = layer.isArtboard
        ? {
            id: createRefImageId(),
            url: exported.url,
            name: layer.name,
            artboardId: layer.layerId,
            artboardDocumentId: activeDocIdAtStart,
          }
        : {
            id: createRefImageId(),
            url: exported.url,
            name: layer.name,
            layerId: layer.layerId,
          };
      const next = [...latest, created];
      setRefImages(next);
      const latestOffset = isCanvasAttachedRef.current ? 1 : 0;
      return {
        resourceId: created.id,
        label: t("prompt_ref_image", { index: next.length + latestOffset }),
        meta: created.name,
        thumbnailSrc: created.url,
        sourceLayerId: created.layerId,
        sourceArtboardId: created.artboardId,
        kind: "image",
      };
    },
    [
      effectiveMaxUserRefs,
      snapshot.activeDocumentId,
      uiState?.maxRefImages,
      uiState?.refImagesEnabled,
    ],
  );

  const handleToggleFullCanvasRef = useCallback(
    (next: boolean) => {
      if (next && uiState && refImages.length >= uiState.maxRefImages) {
        showToast(
          t("ref_full_canvas_no_slot", { max: uiState.maxRefImages }),
          "error",
        );
        return;
      }
      setIncludeFullCanvasRef(next);
    },
    [refImages.length, uiState],
  );

  const handleReplacePrompt = useCallback((nextText: string) => {
    setPrompt(nextText);
    setPromptSyncKey((k) => k + 1);
  }, []);

  const promptOpt = usePromptOptimization({
    modelId,
    isEditMode: effectiveIsEditMode,
    controls,
    promptReferences,
    refImages,
    refImagesEnabled: Boolean(refImagesAllowed),
    hasCanvasSelection: Boolean(isCanvasAttached && canvasPreview?.hasSelection),
    includeFullCanvasRef: fullCanvasRefActive,
    includeVisualContext:
      snapshot.settings.promptOptimization.config.includeVisualContext,
    isConfigured: snapshot.settings.promptOptimization.ready,
    onReplacePrompt: handleReplacePrompt,
    onRequireConfigure: onRequirePromptOptSetup,
  });

  const showMaskControls =
    effectiveDestination === "current" && isCanvasAttached;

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

  const dispatchCreateRun = useCallback(async () => {
    setSubmitting(true);
    const submitRefsEnabled = Boolean(refImagesAllowed);
    const artboardRefs = submitRefsEnabled
      ? refImages
          .map((img, index) =>
            img.artboardId != null
              ? {
                  index,
                  artboardId: img.artboardId,
                  ...(img.artboardDocumentId != null
                    ? { artboardDocumentId: img.artboardDocumentId }
                    : {}),
                }
              : null,
          )
          .filter(
            (
              slot,
            ): slot is {
              index: number;
              artboardId: number;
              artboardDocumentId?: number;
            } => slot !== null,
          )
      : [];
    const referenceImageMeta = submitRefsEnabled
      ? refImages.map((img) => ({
          ...(img.name ? { name: img.name } : {}),
          ...(img.layerId != null ? { layerId: img.layerId } : {}),
          ...(img.artboardId != null ? { artboardId: img.artboardId } : {}),
          ...(img.artboardDocumentId != null
            ? { artboardDocumentId: img.artboardDocumentId }
            : {}),
        }))
      : [];
    const payload: CreateRunRpcArgs = {
      modelId,
      prompt,
      attachCanvas: effectiveIsEditMode,
      referenceImages: submitRefsEnabled
        ? refImages.map((img) => img.url)
        : [],
      ...(referenceImageMeta.length > 0 ? { referenceImageMeta } : {}),
      ...(artboardRefs.length > 0 ? { artboardRefs } : {}),
      controls,
      count: effectiveCount,
      maskMode: showMaskControls ? maskMode : "none",
      feather: showMaskControls ? feather : 0,
      followSelection: effectiveFollowSelection,
      includeFullCanvasRef: effectiveIsEditMode ? fullCanvasRefActive : false,
      outputDestination: effectiveDestination,
      outputAspectRatio: isExplicitRatio ? outputRatio : undefined,
    };
    try {
      const res = await rpc<CreateRunRpcResult | null>("create.run", payload);
      if (res?.taskId) {
        triggerQueuedFlash();
      }
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    } finally {
      setSubmitting(false);
    }
  }, [
    controls,
    effectiveCount,
    effectiveDestination,
    effectiveFollowSelection,
    effectiveIsEditMode,
    feather,
    fullCanvasRefActive,
    isExplicitRatio,
    maskMode,
    modelId,
    outputRatio,
    prompt,
    refImages,
    refImagesAllowed,
    showMaskControls,
    triggerQueuedFlash,
  ]);

  const handleGenerate = async () => {
    if (!modelId || preflightBusy || submitting) return;
    if (modelId.startsWith("comfyui:")) {
      const workflowId = modelId.slice("comfyui:".length);
      setPreflightBusy(true);
      try {
        const res = await rpc<PreflightRpcResult>("comfy.preflight", {
          workflowId,
        });
        if (!res.ok) {
          setPreflightBlock({ workflowId, result: res });
          return;
        }
        setPreflightBlock(null);
      } catch (error) {
        showToast(
          error instanceof Error ? error.message : String(error),
          "error",
        );
        return;
      } finally {
        setPreflightBusy(false);
      }
    }
    await dispatchCreateRun();
  };

  const handleApplyPreflightOverrides = async (
    overrides: Record<string, string>,
  ) => {
    if (!preflightBlock || preflightBusy || submitting) return;
    setPreflightBusy(true);
    try {
      await rpc("comfy.saveModelOverrides", {
        workflowId: preflightBlock.workflowId,
        overrides,
      });
      const recheck = await rpc<PreflightRpcResult>("comfy.preflight", {
        workflowId: preflightBlock.workflowId,
      });
      if (!recheck.ok) {
        setPreflightBlock({
          workflowId: preflightBlock.workflowId,
          result: recheck,
        });
        return;
      }
      setPreflightBlock(null);
      await dispatchCreateRun();
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    } finally {
      setPreflightBusy(false);
    }
  };

  const runningCreateTaskIds = useMemo(
    () =>
      snapshot.tasks
        .filter(
          (task) => task.tabType === "create" && task.status === "running",
        )
        .map((task) => task.taskId),
    [snapshot.tasks],
  );

  const hasRunningComfyTask = snapshot.tasks.some(
    (task) => task.status === "running" && task.modelId.startsWith("comfyui:"),
  );
  const showComfyTelemetry = Boolean(
    active &&
      snapshot.settings.showComfyTelemetry &&
      snapshot.settings.comfyConfig.enabled &&
      (modelId.startsWith("comfyui:") || hasRunningComfyTask),
  );

  const pinnedFirstSlot: PinnedFirstSlot | null = isCanvasAttached
    ? {
        id: CANVAS_SELECTION_REF_ID,
        thumbnailSrc: canvasPreview?.thumbnailSrc,
        badge: "1",
        title: `@${t("prompt_ref_image", { index: 1 })} · ${
          hasSelection ? t("prompt_ref_canvas_meta") : fullCanvasLabel
        }${
          canvasPreview
            ? ` (${canvasPreview.width}×${canvasPreview.height})`
            : ""
        }`,
        loadHdPreview: async () => {
          const hd = await rpc<ActiveCanvasPreviewResult>("canvas.getPreview", {
            maxEdge: 1400,
          });
          return hd?.thumbnailSrc ?? null;
        },
        ...(modelGenerateEnabled
          ? {
              onRemove: handleDetachCanvas,
              removeLabel: hasSelection
                ? t("ref_detach_selection_label")
                : isArtboardDoc
                  ? t("ref_detach_artboard_label")
                  : t("ref_detach_canvas_label"),
            }
          : {}),
      }
    : null;

  const leadingCanvasAction: LeadingRefAction | null =
    !isCanvasAttached && modelEditEnabled
      ? {
          label: hasSelection
            ? t("ref_btn_selection_short")
            : isArtboardDoc
              ? t("ref_btn_artboard_short")
              : t("ref_btn_canvas_short"),
          tooltip: hasSelection
            ? t("ref_attach_selection_tip", {
                ref: t("prompt_ref_image", { index: 1 }),
              })
            : isArtboardDoc
              ? t("ref_attach_artboard_tip", {
                  ref: t("prompt_ref_image", { index: 1 }),
                })
              : t("ref_attach_canvas_tip", {
                  ref: t("prompt_ref_image", { index: 1 }),
                }),
          onClick: handleAttachCanvas,
        }
      : null;

  const pinnedLastSlot: PinnedFirstSlot | null = fullCanvasRefActive
    ? {
        id: FULL_CANVAS_REF_ID,
        thumbnailSrc: canvasPreview?.fullCanvasThumbnailSrc,
        badge: String(refImages.length + 2),
        title: `@${t("prompt_ref_image", { index: refImages.length + 2 })} · ${t("label_full_canvas_ref")}${
          canvasPreview?.documentWidth && canvasPreview?.documentHeight
            ? ` (${canvasPreview.documentWidth}×${canvasPreview.documentHeight})`
            : ""
        }`,
        loadHdPreview: async () => {
          const hd = await rpc<ActiveCanvasPreviewResult>("canvas.getPreview", {
            maxEdge: 1400,
            fullCanvasOnly: true,
          });
          return hd?.fullCanvasThumbnailSrc ?? null;
        },
      }
    : null;

  const firstRatioLabel =
    !isCanvasAttached && hasSelection
      ? t("btn_follow_selection")
      : t("option_ratio_same");

  const ratioField = ratioOptions.length > 0 && (
            <div className="ps-field">
              <span className="ps-label">{t("label_output_ratio")}</span>
              <PsSelect
                value={outputRatio}
                options={[
                  { value: AUTO_RATIO, label: firstRatioLabel },
                  ...ratioOptions.map((ratio) => ({
                    value: ratio,
                    label: ratio,
                  })),
                ]}
                onChange={(nextRatio) => {
                  setOutputRatio(nextRatio);
                }}
              />
            </div>
          );

  return (
    <div className="ps-shell">
      <div className="ps-scroll">
        <div className="ps-panel-body">
          <div className="ps-field">
            <span className="ps-label">{t("label_model")}</span>
            <PsModelSelect
              value={modelId}
              models={models}
              onChange={setModelId}
              tourTarget={active ? "main-model-select" : undefined}
            />
            {models.length === 0 && (
              <p className="ps-hint">{t("info_no_available_models")}</p>
            )}
          </div>

          {showReferenceArea && (
            <ReferenceImagesView
              images={refImagesAllowed ? refImages : []}
              maxImages={refImagesAllowed ? maxRefImages : 0}
              indexOffset={indexOffset}
              leadingAction={leadingCanvasAction}
              headerAction={
                canShowFullCanvasToggle ? (
                  <PsCheckbox
                    className="ps-checkbox-compact"
                    checked={includeFullCanvasRef}
                    onChange={handleToggleFullCanvasRef}
                  >
                    {t("label_full_canvas_ref")}
                  </PsCheckbox>
                ) : null
              }
              pinnedFirst={pinnedFirstSlot}
              pinnedLast={pinnedLastSlot}
              active={active}
              previewId={previewRefId}
              onPreviewIdChange={setPreviewRefId}
              onChange={setRefImages}
            />
          )}

          <div className="ps-field">
            <span className="ps-label">
              {uiState?.promptOptional
                ? t("label_prompt_optional")
                : t("label_prompt")}
            </span>
            <PromptEditor
              value={prompt}
              externalSyncKey={promptSyncKey}
              placeholder={
                uiState?.promptOptional
                  ? t("placeholder_prompt_optional")
                  : t("placeholder_prompt")
              }
              references={promptReferences}
              mentionsEnabled={modelEditEnabled || refImagesAllowed}
              attachCanvasAction={attachCanvasAction}
              onAttachCanvas={handleAttachCanvasFromMention}
              canImportLayers={Boolean(
                refImagesAllowed && refImages.length < effectiveMaxUserRefs,
              )}
              layersCacheKey={`${snapshot.activeDocumentId ?? "none"}:${snapshot.canvasRevision}`}
              onLoadLayersFast={loadDocumentLayersFast}
              onLoadLayers={loadDocumentLayers}
              onSelectLayer={handleSelectLayerForMention}
              onPreviewReference={setPreviewRefId}
              onChange={(next, meta) => {
                setPrompt(next);
                if (meta?.source === "user") {
                  promptOpt.clearRevert();
                }
              }}
              onSubmit={() => void handleGenerate()}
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

          {uiState ? (
            <ModelControlsView
              uiState={uiState}
              controls={controls}
              onChange={patchControls}
              ratioField={ratioField}
            />
          ) : (
            ratioField
          )}

          {showMaskControls && (
            <>
              <div className="ps-field">
                <span className="ps-label">{t("label_mask_mode")}</span>
                <PsSegmented
                  value={maskMode}
                  options={[
                    {
                      value: "auto",
                      label: t("label_create_auto_mask"),
                      tooltip: t("tooltip_create_auto_mask"),
                    },
                    {
                      value: "selection",
                      label: t("label_create_result_mask"),
                    },
                    { value: "hidden", label: t("label_create_hidden_mask") },
                    { value: "none", label: t("label_no_mask") },
                  ]}
                  onChange={(value) => {
                    const next = value as MaskMode;
                    setMaskMode(next);
                    void rpc("settings.setMaskMode", { mode: next });
                  }}
                />
              </div>

              {(maskMode === "selection" || maskMode === "auto") && (
                <PsSliderField
                  label={t("label_feather")}
                  min={0}
                  max={100}
                  value={feather}
                  defaultValue={25}
                  inline
                  onChange={setFeather}
                />
              )}
            </>
          )}

          {supportsBatchCount && (
            <PsSliderField
              label={t("label_batch_count")}
              min={1}
              max={6}
              step={1}
              value={count}
              defaultValue={1}
              inline
              onChange={setCount}
            />
          )}

          {!isCanvasAttached && (
            <div className="ps-field">
              <span className="ps-label">{t("label_output_destination")}</span>
              <PsSegmented
                value={effectiveDestination}
                options={[
                  {
                    value: "current",
                    label: canvasPreview?.isArtboardDocument
                      ? t("dest_current_artboard")
                      : t("dest_current_canvas"),
                    disabled: !hasDocument,
                  },
                  {
                    value: "new-artboard",
                    label: t("dest_new_artboard"),
                    disabled: !hasDocument,
                  },
                  { value: "new-document", label: t("dest_new_document") },
                ]}
                onChange={(value) => {
                  if (!hasDocument) return;
                  setDestOverride(value as OutputDestination);
                }}
              />
            </div>
          )}

          {preflightBlock && (
            <ComfyPreflightCard
              result={preflightBlock.result}
              submitLabel={t("comfy_preflight_apply_retry")}
              busy={preflightBusy}
              onApply={handleApplyPreflightOverrides}
              onDismiss={() => setPreflightBlock(null)}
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
          disabled={!modelId || preflightBusy || submitting}
          tooltip={
            runningCreateTaskIds.length > 0
              ? t("tooltip_btn_right_click_cancel")
              : undefined
          }
          tourTarget={active ? "main-generate-btn" : undefined}
          onClick={() => void handleGenerate()}
          onContextMenu={(e) => {
            e.preventDefault();
            if (runningCreateTaskIds.length > 0) {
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
              <span>{t("btn_generate")}</span>
              {uiState?.priceEstimate && (
                <span className="ps-btn-price-pill">
                  {uiState.priceEstimate.text}
                </span>
              )}
            </>
          )}
        </PsButton>
      </div>

      <CancelConfirmDialog
        open={cancelDialogOpen}
        taskIds={runningCreateTaskIds}
        onClose={() => setCancelDialogOpen(false)}
      />
    </div>
  );
}
