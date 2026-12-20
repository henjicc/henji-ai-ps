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
  resolveGenerateOutputDestination,
  type OutputDestination,
} from "../../core/types/artboard";
import { PsButton, PsModelSelect, PsSegmented } from "../components/ui";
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

const FOLLOW_SELECTION = "__follow__";
const PREVIEW_RETRY_DELAYS_MS = [300, 700, 1500] as const;

export function GenerateView({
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
  const models = snapshot.visibleGenModels;
  const defaultId = snapshot.settings.defaultGenModelId;
  const pendingApplyTask = useHostBridge((s) => s.pendingApplyTask);

  const [modelId, setModelId] = useState<string>(defaultId);
  const [prompt, setPrompt] = useState("");
  const [promptSyncKey, setPromptSyncKey] = useState(0);
  const [refImages, setRefImages] = useState<ReferenceImageItem[]>([]);
  const [previewRefId, setPreviewRefId] = useState<string | null>(null);
  const [ratioMode, setRatioMode] = useState<string>(FOLLOW_SELECTION);
  const [destOverride, setDestOverride] = useState<OutputDestination | null>(
    null,
  );
  const [canvasPreview, setCanvasPreview] =
    useState<ActiveCanvasPreviewResult>(null);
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

  useEffect(() => {
    if (!pendingRefImage || !uiState) return;
    if (isSvgUrlHint(pendingRefImage.url)) {
      showToast(t("toast_svg_ref_not_supported"), "error");
    } else if (!uiState.refImagesEnabled || uiState.maxRefImages <= 0) {
      showToast(t("toast_ref_not_supported"), "error");
    } else if (refImagesRef.current.length >= uiState.maxRefImages) {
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
  }, [pendingRefImage, uiState, onConsumePendingRef]);

  useEffect(() => {
    if (!pendingApplyTask || pendingApplyTask.tabType !== "generate") return;
    if (pendingApplyTask.modelId !== modelId) {
      skipInitForModelRef.current = pendingApplyTask.modelId;
    }
    setModelId(pendingApplyTask.modelId);
    setPrompt(pendingApplyTask.prompt);
    setPromptSyncKey((k) => k + 1);
    setControls(pendingApplyTask.controls || {});
    if (pendingApplyTask.followSelection === true) {
      setRatioMode(FOLLOW_SELECTION);
    } else if (pendingApplyTask.outputAspectRatio?.trim()) {
      setRatioMode(pendingApplyTask.outputAspectRatio.trim());
    } else {
      setRatioMode(FOLLOW_SELECTION);
    }
    setDestOverride(pendingApplyTask.outputDestination ?? null);
    if (
      pendingApplyTask.targetDocumentId != null &&
      pendingApplyTask.targetDocumentId !== snapshot.activeDocumentId
    ) {
      skipDestResetForDocRef.current = pendingApplyTask.targetDocumentId;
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
    setPreflightBlock(null);
    if (!modelId) {
      setUiState(null);
      return;
    }
    if (skipInitForModelRef.current === modelId) {
      skipInitForModelRef.current = null;
      return;
    }
    setRatioMode(FOLLOW_SELECTION);
    setDestOverride(null);
    let cancelled = false;
    void rpc<EditControls>("models.initControls", {
      modelId,
      isEditMode: false,
    })
      .then((initial) => {
        if (!cancelled) setControls(initial || {});
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [modelId]);

  const hasImageInputs = Boolean(
    uiState?.refImagesEnabled && refImages.length > 0,
  );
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
    if (!modelId) return;
    let cancelled = false;
    void rpc<ResolvedModelUiState | null>("models.resolveUiState", {
      modelId,
      controls,
      isEditMode: false,
      hasImageInputs,
      refImageCount: refImages.length,
    })
      .then((resolved) => {
        if (cancelled || !resolved) return;
        setUiState(resolved);
        if (resolved.supportedRatios.length > 0) {
          setRatioMode((current) =>
            current === FOLLOW_SELECTION ||
            resolved.supportedRatios.includes(current)
              ? current
              : FOLLOW_SELECTION,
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
    hasImageInputs,
    refImages.length,
    snapshot.settings.language,
    snapshot.settings.showPriceEstimate,
    ratioPresetsKey,
  ]);

  const patchControls = (patch: Partial<EditControls>) => {
    if (patch.channel) setRatioMode(FOLLOW_SELECTION);
    setControls((prev) => ({ ...prev, ...patch }));
  };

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

    const refresh = (attempt = 0) => {
      clearRetryTimer();
      const seq = ++previewRequestSeqRef.current;
      void rpc<ActiveCanvasPreviewResult>("canvas.getPreview", { maxEdge: 64 })
        .then((preview) => {
          if (cancelled || seq !== previewRequestSeqRef.current) return;
          setCanvasPreview(preview);
        })
        .catch(() => {
          if (cancelled || seq !== previewRequestSeqRef.current) return;
          // Preserve the current same-document state while Photoshop's modal lock is busy.
          if (attempt < PREVIEW_RETRY_DELAYS_MS.length) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (!cancelled) refresh(attempt + 1);
            }, PREVIEW_RETRY_DELAYS_MS[attempt]);
          }
        });
    };

    const handleFocus = () => refresh(0);
    refresh(0);
    window.addEventListener("focus", handleFocus);
    return () => {
      cancelled = true;
      clearRetryTimer();
      window.removeEventListener("focus", handleFocus);
    };
  }, [active, snapshot.activeDocumentId, snapshot.canvasRevision]);

  const effectiveDestination = resolveGenerateOutputDestination({
    followSelection: ratioMode === FOLLOW_SELECTION,
    hasSelection: Boolean(canvasPreview?.hasSelection),
    manualOverride: destOverride,
  });

  const promptReferences = useMemo<PromptReferenceItem[]>(() => {
    if (!uiState?.refImagesEnabled) return [];
    return refImages.map((img, index) => ({
      resourceId: img.id,
      label: t("prompt_ref_image", { index: index + 1 }),
      meta: img.name,
      thumbnailSrc: img.url,
      sourceLayerId: img.layerId,
      sourceArtboardId: img.artboardId,
      kind: "image",
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refImages, uiState?.refImagesEnabled, snapshot.settings.language]);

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
          label: t("prompt_ref_image", { index: existingIdx + 1 }),
          meta: existing.name,
          thumbnailSrc: existing.url,
          sourceLayerId: existing.layerId,
          sourceArtboardId: existing.artboardId,
          kind: "image",
        };
      }
      const maxImages = uiState?.maxRefImages ?? 0;
      if (!uiState?.refImagesEnabled || current.length >= maxImages) {
        showToast(t("ref_limit_reached", { max: maxImages }), "error");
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
        label: t("prompt_ref_image", { index: next.length }),
        meta: created.name,
        thumbnailSrc: created.url,
        sourceLayerId: created.layerId,
        sourceArtboardId: created.artboardId,
        kind: "image",
      };
    },
    [
      snapshot.activeDocumentId,
      uiState?.maxRefImages,
      uiState?.refImagesEnabled,
    ],
  );

  const ratioOptions =
    uiState && uiState.supportedRatios.length > 0
      ? uiState.supportedRatios
      : snapshot.settings.ratioPresets;

  const handleRatioClick = (ratio: string) => {
    setRatioMode(ratio);
    setDestOverride(null);
    const nextDest = resolveGenerateOutputDestination({
      followSelection: false,
      hasSelection: Boolean(canvasPreview?.hasSelection),
      manualOverride: null,
    });
    if (nextDest === "current") {
      void rpc("generate.createRatioSelection", { ratio });
    }
  };

  const handleReplacePrompt = useCallback((nextText: string) => {
    setPrompt(nextText);
    setPromptSyncKey((k) => k + 1);
  }, []);

  const promptOpt = usePromptOptimization({
    modelId,
    isEditMode: false,
    controls,
    promptReferences,
    refImages,
    refImagesEnabled: Boolean(uiState?.refImagesEnabled),
    includeVisualContext:
      snapshot.settings.promptOptimization.config.includeVisualContext,
    isConfigured: snapshot.settings.promptOptimization.ready,
    onReplacePrompt: handleReplacePrompt,
    onRequireConfigure: onRequirePromptOptSetup,
  });

  const dispatchGenerate = useCallback(() => {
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
    void rpc("generate.run", {
      modelId,
      prompt,
      referenceImages: uiState?.refImagesEnabled
        ? refImages.map((img) => img.url)
        : [],
      ...(referenceImageMeta.length > 0 ? { referenceImageMeta } : {}),
      ...(artboardRefs.length > 0 ? { artboardRefs } : {}),
      controls,
      followSelection: ratioMode === FOLLOW_SELECTION,
      outputDestination: effectiveDestination,
      outputAspectRatio:
        ratioMode !== FOLLOW_SELECTION ? ratioMode : undefined,
    });
  }, [
    controls,
    effectiveDestination,
    modelId,
    prompt,
    ratioMode,
    refImages,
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
    dispatchGenerate();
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
      dispatchGenerate();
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
              indexOffset={0}
              active={active}
              previewId={previewRefId}
              onPreviewIdChange={setPreviewRefId}
              onChange={setRefImages}
            />
          )}

          <div className="ps-field">
            <span className="ps-label">{t("label_ratio")}</span>
            <div className="ps-segmented">
              <button
                type="button"
                className={`ps-seg-btn${ratioMode === FOLLOW_SELECTION ? " selected" : ""}`}
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur();
                  setRatioMode(FOLLOW_SELECTION);
                  setDestOverride(null);
                }}
              >
                {t("btn_follow_selection")}
              </button>
              {ratioOptions.map((ratioStr) => (
                <button
                  key={ratioStr}
                  type="button"
                  className={`ps-seg-btn${ratioMode === ratioStr ? " selected" : ""}`}
                  onClick={(e) => {
                    if (e.detail > 0) e.currentTarget.blur();
                    handleRatioClick(ratioStr);
                  }}
                >
                  {ratioStr}
                </button>
              ))}
            </div>
          </div>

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
                  refImages.length < (uiState?.maxRefImages ?? 0),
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
              onChange={(value) => {
                const nextDest = value as OutputDestination;
                setDestOverride(nextDest);
                if (nextDest === "current" && ratioMode !== FOLLOW_SELECTION) {
                  void rpc("generate.createRatioSelection", {
                    ratio: ratioMode,
                  });
                }
              }}
            />
          </div>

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
