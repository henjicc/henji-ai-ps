import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Check } from "lucide-react";
import type { EditControls } from "../../features/edit/use-cases/run-edit-generation";
import type { MaskMode } from "../../photoshop/commands/layer";
import type {
  ActiveCanvasPreviewResult,
  HostSnapshot,
  LayerThumbnailListResult,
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
  resolveEditOutputDestination,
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
} from "../components/ReferenceImagesView";
import { ModelControlsView } from "../components/ModelControlsView";
import { ComfyPreflightCard } from "../components/ComfyPreflightCard";
import { ComfyTelemetryStrip } from "../components/ComfyTelemetryStrip";
import { PromptEditor } from "../components/prompt-editor/PromptEditor";
import { usePromptOptimization } from "../hooks/usePromptOptimization";
import type {
  PromptLayerSuggestionItem,
  PromptReferenceItem,
  ReferenceImageItem,
} from "../components/prompt-editor/types";
import type { PendingAddRefImage } from "./AiGenApp";

const CANVAS_SELECTION_REF_ID = "__canvas_selection__";
const FULL_CANVAS_REF_ID = "__full_canvas_ref__";
const PREVIEW_RETRY_DELAYS_MS = [300, 700, 1500] as const;

export function EditView({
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
  const models = snapshot.visibleEditModels;
  const defaultId = snapshot.settings.defaultEditModelId;
  const pendingApplyTask = useHostBridge((s) => s.pendingApplyTask);

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [promptSyncKey, setPromptSyncKey] = useState(0);
  const [refImages, setRefImages] = useState<ReferenceImageItem[]>([]);
  const [includeFullCanvasRef, setIncludeFullCanvasRef] = useState(false);
  const [previewRefId, setPreviewRefId] = useState<string | null>(null);
  const [canvasPreview, setCanvasPreview] =
    useState<ActiveCanvasPreviewResult>(null);
  const [maskMode, setMaskMode] = useState<MaskMode>(
    snapshot.settings.editMaskMode,
  );
  const [feather, setFeather] = useState(25);
  const [outputRatio, setOutputRatio] = useState<string>(EDIT_RATIO_SAME);
  const [destOverride, setDestOverride] = useState<OutputDestination | null>(
    null,
  );
  const [controls, setControls] = useState<EditControls>({});
  const [uiState, setUiState] = useState<ResolvedModelUiState | null>(null);
  const [queuedFlash, setQueuedFlash] = useState(false);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [preflightBlock, setPreflightBlock] = useState<{
    workflowId: string;
    result: PreflightRpcResult;
  } | null>(null);
  const queuedTimerRef = useRef<number | null>(null);
  const previewRequestSeqRef = useRef(0);
  const skipInitForModelRef = useRef<string | null>(null);
  const skipDestResetForDocRef = useRef<number | null>(null);
  const refImagesRef = useRef(refImages);
  refImagesRef.current = refImages;

  useEffect(() => {
    return () => {
      if (queuedTimerRef.current !== null) {
        window.clearTimeout(queuedTimerRef.current);
      }
    };
  }, []);

  const fullCanvasRefActive = Boolean(
    includeFullCanvasRef &&
      uiState?.refImagesEnabled &&
      (uiState?.maxRefImages ?? 0) > 0 &&
      refImages.length < (uiState?.maxRefImages ?? 0) &&
      canvasPreview?.isPartialSelection,
  );
  const effectiveMaxUserRefs = fullCanvasRefActive
    ? Math.max(0, (uiState?.maxRefImages ?? 0) - 1)
    : (uiState?.maxRefImages ?? 0);

  useEffect(() => {
    if (!pendingRefImage || !uiState) return;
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
  }, [effectiveMaxUserRefs, pendingRefImage, uiState, onConsumePendingRef]);

  useEffect(() => {
    if (!pendingApplyTask || pendingApplyTask.tabType !== "edit") return;
    if (pendingApplyTask.modelId !== modelId) {
      skipInitForModelRef.current = pendingApplyTask.modelId;
    }
    setModelId(pendingApplyTask.modelId);
    setPrompt(pendingApplyTask.prompt);
    setPromptSyncKey((k) => k + 1);
    setControls(pendingApplyTask.controls || {});
    setOutputRatio(
      pendingApplyTask.outputAspectRatio?.trim()
        ? pendingApplyTask.outputAspectRatio.trim()
        : EDIT_RATIO_SAME,
    );
    setDestOverride(pendingApplyTask.outputDestination ?? null);
    if (
      pendingApplyTask.targetDocumentId != null &&
      pendingApplyTask.targetDocumentId !== snapshot.activeDocumentId
    ) {
      skipDestResetForDocRef.current = pendingApplyTask.targetDocumentId;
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
      skipDestResetForDocRef.current != null &&
      skipDestResetForDocRef.current === snapshot.activeDocumentId
    ) {
      skipDestResetForDocRef.current = null;
      return;
    }
    skipDestResetForDocRef.current = null;
    setDestOverride(null);
  }, [snapshot.activeDocumentId]);

  useEffect(() => {
    setPreflightBlock(null);
    if (!modelId) {
      setUiState(null);
      return;
    }
    if (skipInitForModelRef.current === modelId) {
      skipInitForModelRef.current = null;
      return;
    }
    setOutputRatio(EDIT_RATIO_SAME);
    setDestOverride(null);
    let cancelled = false;
    void rpc<EditControls>("models.initControls", { modelId, isEditMode: true })
      .then((initial) => {
        if (!cancelled) setControls(initial || {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [modelId]);

  const controlsKey = JSON.stringify({
    channel: controls.channel,
    resolution: controls.resolution,
    qualityHigh: controls.qualityHigh,
    qualitySelect: controls.qualitySelect,
    quantity: controls.quantity,
    modelParams: controls.modelParams,
  });

  useEffect(() => {
    if (!modelId) return;
    let cancelled = false;
    void rpc<ResolvedModelUiState | null>("models.resolveUiState", {
      modelId,
      controls,
      isEditMode: true,
      hasImageInputs: true,
      refImageCount: refImages.length + (fullCanvasRefActive ? 1 : 0),
    })
      .then((resolved) => {
        if (!cancelled && resolved) {
          setUiState(resolved);
          setOutputRatio((prev) =>
            prev === EDIT_RATIO_SAME || resolved.supportedRatios.includes(prev)
              ? prev
              : EDIT_RATIO_SAME,
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    modelId,
    controlsKey,
    refImages.length,
    fullCanvasRefActive,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
  ]);

  // Refresh active canvas/selection thumbnail whenever Edit tab is visible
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
      void rpc<ActiveCanvasPreviewResult>("canvas.getPreview", {
        includeFullCanvasPreview: includeFullCanvasRef,
      })
        .then((preview) => {
          if (cancelled || seq !== previewRequestSeqRef.current) return;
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

    const handleFocus = () => refreshPreview(0);
    refreshPreview(0);
    window.addEventListener("focus", handleFocus);
    return () => {
      cancelled = true;
      clearRetryTimer();
      window.removeEventListener("focus", handleFocus);
    };
  }, [
    active,
    includeFullCanvasRef,
    snapshot.activeDocumentId,
    snapshot.canvasRevision,
  ]);

  const patchControls = (patch: Partial<EditControls>) => {
    setControls((prev) => ({ ...prev, ...patch }));
  };

  const effectiveDestination = resolveEditOutputDestination({
    selectedRatio: outputRatio,
    sourceWidth: canvasPreview?.width,
    sourceHeight: canvasPreview?.height,
    manualOverride: destOverride,
  });

  // In Edit mode, Image 1 is the active selection/canvas and reference images start at Image 2.
  const promptReferences = useMemo<PromptReferenceItem[]>(() => {
    const canvasMeta = canvasPreview?.hasSelection
      ? t("prompt_ref_canvas_meta")
      : canvasPreview?.activeArtboardName || t("prompt_ref_canvas_full");
    const items: PromptReferenceItem[] = [
      {
        resourceId: CANVAS_SELECTION_REF_ID,
        label: t("prompt_ref_image", { index: 1 }),
        meta: canvasMeta,
        thumbnailSrc: canvasPreview?.thumbnailSrc,
        kind: "canvas",
      },
    ];
    if (uiState?.refImagesEnabled) {
      refImages.forEach((img, index) => {
        items.push({
          resourceId: img.id,
          label: t("prompt_ref_image", { index: index + 2 }),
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
          label: t("prompt_ref_image", { index: refImages.length + 2 }),
          meta: t("label_full_canvas_ref"),
          thumbnailSrc: canvasPreview?.fullCanvasThumbnailSrc,
          kind: "canvas",
        });
      }
    }
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    canvasPreview?.activeArtboardName,
    canvasPreview?.fullCanvasThumbnailSrc,
    canvasPreview?.hasSelection,
    canvasPreview?.thumbnailSrc,
    fullCanvasRefActive,
    refImages,
    uiState?.refImagesEnabled,
    snapshot.settings.language,
  ]);

  const loadDocumentLayers = useCallback(async (): Promise<
    PromptLayerSuggestionItem[]
  > => {
    const layers = await rpc<LayerThumbnailListResult>(
      "models.listDocumentLayersWithThumbnails",
    );
    return (layers || []).map((layer) => ({
      layerId: layer.id,
      name: layer.name || `#${layer.id}`,
      depth: layer.depth,
      thumbnailSrc: layer.thumbnailSrc,
      isArtboard: layer.isArtboard,
      isActiveArtboard: layer.isActiveArtboard,
      artboardName: layer.artboardName,
      artboardWidth: layer.artboardWidth,
      artboardHeight: layer.artboardHeight,
    }));
  }, []);

  const handleSelectLayerForMention = useCallback(
    async (
      layer: PromptLayerSuggestionItem,
    ): Promise<PromptReferenceItem | null> => {
      const current = refImagesRef.current;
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
          label: t("prompt_ref_image", { index: existingIdx + 2 }),
          meta: existing.name,
          thumbnailSrc: existing.url,
          sourceLayerId: existing.layerId,
          sourceArtboardId: existing.artboardId,
          kind: "image",
        };
      }
      const maxImages = effectiveMaxUserRefs;
      if (!uiState?.refImagesEnabled || current.length >= maxImages) {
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
      const latest = refImagesRef.current;
      const next = [...latest, created].slice(0, maxImages);
      setRefImages(next);
      return {
        resourceId: created.id,
        label: t("prompt_ref_image", { index: next.length + 1 }),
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
    isEditMode: true,
    controls,
    promptReferences,
    refImages,
    refImagesEnabled: Boolean(uiState?.refImagesEnabled),
    hasCanvasSelection: canvasPreview?.hasSelection,
    includeFullCanvasRef: fullCanvasRefActive,
    includeVisualContext:
      snapshot.settings.promptOptimization.config.includeVisualContext,
    isConfigured: snapshot.settings.promptOptimization.ready,
    onReplacePrompt: handleReplacePrompt,
    onRequireConfigure: onRequirePromptOptSetup,
  });

  const dispatchEditGenerate = useCallback(() => {
    setQueuedFlash(true);
    if (queuedTimerRef.current !== null) {
      window.clearTimeout(queuedTimerRef.current);
    }
    queuedTimerRef.current = window.setTimeout(() => {
      queuedTimerRef.current = null;
      setQueuedFlash(false);
    }, 750);
    const artboardRefs = uiState?.refImagesEnabled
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
    const referenceImageMeta = uiState?.refImagesEnabled
      ? refImages.map((img) => ({
          ...(img.name ? { name: img.name } : {}),
          ...(img.layerId != null ? { layerId: img.layerId } : {}),
          ...(img.artboardId != null ? { artboardId: img.artboardId } : {}),
          ...(img.artboardDocumentId != null
            ? { artboardDocumentId: img.artboardDocumentId }
            : {}),
        }))
      : [];
    void rpc("edit.generate", {
      modelId,
      prompt,
      referenceImages: uiState?.refImagesEnabled
        ? refImages.map((img) => img.url)
        : [],
      ...(referenceImageMeta.length > 0 ? { referenceImageMeta } : {}),
      ...(artboardRefs.length > 0 ? { artboardRefs } : {}),
      controls,
      maskMode,
      feather,
      outputDestination: effectiveDestination,
      outputAspectRatio:
        outputRatio !== EDIT_RATIO_SAME ? outputRatio : undefined,
      includeFullCanvasRef: Boolean(
        includeFullCanvasRef &&
          uiState?.refImagesEnabled &&
          (uiState?.maxRefImages ?? 0) > 0 &&
          refImages.length < (uiState?.maxRefImages ?? 0),
      ),
    });
  }, [
    controls,
    effectiveDestination,
    feather,
    includeFullCanvasRef,
    maskMode,
    modelId,
    outputRatio,
    prompt,
    refImages,
    uiState?.maxRefImages,
    uiState?.refImagesEnabled,
  ]);

  const handleGenerate = async () => {
    if (!modelId || preflightBusy) return;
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
    dispatchEditGenerate();
  };

  const handleApplyPreflightOverrides = async (
    overrides: Record<string, string>,
  ) => {
    if (!preflightBlock || preflightBusy) return;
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
      dispatchEditGenerate();
    } catch (error) {
      showToast(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    } finally {
      setPreflightBusy(false);
    }
  };

  const hasRunningComfyTask = snapshot.tasks.some(
    (task) => task.status === "running" && task.modelId.startsWith("comfyui:"),
  );
  const showComfyTelemetry = Boolean(
    active &&
      snapshot.settings.comfyConfig.enabled &&
      (modelId.startsWith("comfyui:") || hasRunningComfyTask),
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

          {uiState?.refImagesEnabled && (
            <ReferenceImagesView
              images={refImages}
              maxImages={uiState.maxRefImages}
              indexOffset={1}
              headerAction={
                uiState.maxRefImages > 0 ? (
                  <PsCheckbox
                    className="ps-checkbox-compact"
                    checked={includeFullCanvasRef}
                    onChange={handleToggleFullCanvasRef}
                  >
                    {t("label_full_canvas_ref")}
                  </PsCheckbox>
                ) : null
              }
              pinnedFirst={{
                id: CANVAS_SELECTION_REF_ID,
                thumbnailSrc: canvasPreview?.thumbnailSrc,
                badge: "1",
                title: `@${t("prompt_ref_image", { index: 1 })} · ${
                  canvasPreview?.hasSelection
                    ? t("prompt_ref_canvas_meta")
                    : canvasPreview?.activeArtboardName ||
                      t("prompt_ref_canvas_full")
                }${
                  canvasPreview
                    ? ` (${canvasPreview.width}×${canvasPreview.height})`
                    : ""
                }`,
                loadHdPreview: async () => {
                  const hd = await rpc<ActiveCanvasPreviewResult>(
                    "canvas.getPreview",
                    { maxEdge: 1400 },
                  );
                  return hd?.thumbnailSrc ?? null;
                },
              }}
              pinnedLast={
                fullCanvasRefActive
                  ? {
                      id: FULL_CANVAS_REF_ID,
                      thumbnailSrc: canvasPreview?.fullCanvasThumbnailSrc,
                      badge: String(refImages.length + 2),
                      title: `@${t("prompt_ref_image", { index: refImages.length + 2 })} · ${t("label_full_canvas_ref")}${
                        canvasPreview?.documentWidth &&
                        canvasPreview?.documentHeight
                          ? ` (${canvasPreview.documentWidth}×${canvasPreview.documentHeight})`
                          : ""
                      }`,
                      loadHdPreview: async () => {
                        const hd = await rpc<ActiveCanvasPreviewResult>(
                          "canvas.getPreview",
                          { maxEdge: 1400, fullCanvasOnly: true },
                        );
                        return hd?.fullCanvasThumbnailSrc ?? null;
                      },
                    }
                  : null
              }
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
              canImportLayers={Boolean(
                uiState?.refImagesEnabled &&
                  refImages.length < effectiveMaxUserRefs,
              )}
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

          {uiState && (
            <ModelControlsView
              uiState={uiState}
              controls={controls}
              onChange={patchControls}
            />
          )}

          {uiState && uiState.supportedRatios.length > 0 && (
            <div className="ps-field">
              <span className="ps-label">{t("label_output_ratio")}</span>
              <PsSelect
                value={outputRatio}
                options={[
                  { value: EDIT_RATIO_SAME, label: t("option_ratio_same") },
                  ...uiState.supportedRatios.map((ratio) => ({
                    value: ratio,
                    label: ratio,
                  })),
                ]}
                onChange={(nextRatio) => {
                  setOutputRatio(nextRatio);
                  setDestOverride(null);
                }}
              />
            </div>
          )}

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
                },
                { value: "new-artboard", label: t("dest_new_artboard") },
              ]}
              onChange={(value) => setDestOverride(value as OutputDestination)}
            />
          </div>

          {effectiveDestination !== "new-artboard" && (
            <>
              <div className="ps-field">
                <span className="ps-label">{t("label_mask_mode")}</span>
                <PsSegmented
                  value={maskMode}
                  options={[
                    { value: "auto", label: t("label_create_auto_mask") },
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
                    void rpc("edit.setMaskMode", { mode: next });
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
                  onChange={setFeather}
                />
              )}
            </>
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
          disabled={!modelId || preflightBusy}
          tourTarget={active ? "main-generate-btn" : undefined}
          onClick={() => void handleGenerate()}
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
    </div>
  );
}
