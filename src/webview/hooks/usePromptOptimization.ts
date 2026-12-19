import { useCallback, useEffect, useRef, useState } from "react";
import type { EditControls } from "../../features/edit/use-cases/run-edit-generation";
import type {
  OptimizePromptRpcArgs,
  OptimizePromptRpcResult,
} from "../../webview-bridge/protocol";
import {
  rpc,
  showToast,
  subscribePromptOptStream,
} from "../../webview-bridge/client";
import { t } from "../../i18n";
import type {
  PromptReferenceItem,
  ReferenceImageItem,
} from "../components/prompt-editor/types";
import { downscaleImageDataUrl } from "../utils/downscaleImage";

const CONFIG_ERROR_CODES = new Set([
  "not_configured",
  "missing_api_key",
  "missing_base_url",
  "missing_model",
]);

export interface PromptOptimizationStreamPreview {
  active: boolean;
  reasoning: string;
  content: string;
}

const EMPTY_STREAM_PREVIEW: PromptOptimizationStreamPreview = {
  active: false,
  reasoning: "",
  content: "",
};

export function usePromptOptimization({
  modelId,
  isEditMode,
  isLayerDecomposition,
  controls,
  promptReferences,
  refImages,
  refImagesEnabled,
  hasCanvasSelection,
  includeFullCanvasRef,
  includeVisualContext,
  isConfigured,
  onReplacePrompt,
  onRequireConfigure,
}: {
  modelId: string;
  isEditMode: boolean;
  isLayerDecomposition?: boolean;
  controls: EditControls;
  promptReferences: readonly PromptReferenceItem[];
  refImages: readonly ReferenceImageItem[];
  refImagesEnabled: boolean;
  hasCanvasSelection?: boolean;
  includeFullCanvasRef?: boolean;
  includeVisualContext: boolean;
  isConfigured: boolean;
  onReplacePrompt: (nextPromptWithMentions: string) => void;
  onRequireConfigure?: () => void;
}) {
  const [optimizing, setOptimizing] = useState(false);
  const [revertPrompt, setRevertPrompt] = useState<string | null>(null);
  const [streamPreview, setStreamPreview] =
    useState<PromptOptimizationStreamPreview>(EMPTY_STREAM_PREVIEW);
  const seqRef = useRef(0);
  const activeRequestIdRef = useRef<string | null>(null);

  useEffect(() => {
    return subscribePromptOptStream((payload) => {
      if (!activeRequestIdRef.current) return;
      if (payload.requestId !== activeRequestIdRef.current) return;
      if (payload.phase === "done") {
        setStreamPreview((prev) => ({
          active: false,
          reasoning: payload.reasoning || prev.reasoning,
          content: payload.content || prev.content,
        }));
        return;
      }
      setStreamPreview({
        active: true,
        reasoning: payload.reasoning,
        content: payload.content,
      });
    });
  }, []);

  const cancelActive = useCallback(() => {
    seqRef.current += 1;
    const reqId = activeRequestIdRef.current;
    activeRequestIdRef.current = null;
    setOptimizing(false);
    setStreamPreview((prev) =>
      prev.active ? { ...prev, active: false } : prev,
    );
    if (reqId) {
      void rpc("promptOpt.cancel", { requestId: reqId }).catch(() => {});
    }
  }, []);

  // Cancel any in-flight optimization and drop stale revert snapshot when model changes.
  useEffect(() => {
    cancelActive();
    setRevertPrompt(null);
  }, [modelId, cancelActive]);

  useEffect(() => {
    return () => {
      const reqId = activeRequestIdRef.current;
      activeRequestIdRef.current = null;
      if (reqId) {
        void rpc("promptOpt.cancel", { requestId: reqId }).catch(() => {});
      }
    };
  }, []);

  const clearRevert = useCallback(() => {
    setRevertPrompt(null);
  }, []);

  const handleRevert = useCallback(() => {
    if (revertPrompt === null) return;
    const snapshot = revertPrompt;
    setRevertPrompt(null);
    onReplacePrompt(snapshot);
  }, [onReplacePrompt, revertPrompt]);

  const handleOptimize = useCallback(
    async (promptWithMentions: string) => {
      if (!isConfigured) {
        onRequireConfigure?.();
        return;
      }
      if (!modelId) return;
      const trimmed = promptWithMentions.trim();
      if (!trimmed) {
        showToast(t("prompt_opt_empty_prompt"), "info");
        return;
      }

      const seq = ++seqRef.current;
      const requestId = `po_${Date.now()}_${seq}`;
      activeRequestIdRef.current = requestId;
      setOptimizing(true);
      setStreamPreview({ active: true, reasoning: "", content: "" });

      try {
        const referenceLabels = promptReferences.map((item) => `@${item.label}`);
        let referenceImageThumbs: string[] | undefined;
        if (includeVisualContext && refImagesEnabled && refImages.length > 0) {
          const limit = isEditMode ? (includeFullCanvasRef ? 2 : 3) : 4;
          referenceImageThumbs = await Promise.all(
            refImages
              .slice(0, limit)
              .map((img) => downscaleImageDataUrl(img.url, 512, 0.78)),
          );
          if (seqRef.current !== seq) return;
        }

        const args: OptimizePromptRpcArgs = {
          requestId,
          modelId,
          prompt: trimmed,
          isEditMode,
          ...(isLayerDecomposition ? { isLayerDecomposition: true } : {}),
          controls,
          referenceLabels,
          ...(referenceImageThumbs ? { referenceImages: referenceImageThumbs } : {}),
          hasCanvasSelection,
          ...(includeFullCanvasRef ? { includeFullCanvasRef: true } : {}),
        };

        const result = await rpc<OptimizePromptRpcResult>(
          "promptOpt.optimize",
          args,
          60_000,
        );
        if (seqRef.current !== seq) return;

        if (!result.ok) {
          if (result.code === "cancelled") return;
          if (CONFIG_ERROR_CODES.has(result.code)) {
            onRequireConfigure?.();
            return;
          }
          showToast(result.message || t("prompt_opt_failed"), "error");
          return;
        }

        setRevertPrompt(promptWithMentions);
        onReplacePrompt(result.optimizedPrompt);
      } catch (error) {
        if (seqRef.current !== seq) return;
        showToast(
          error instanceof Error ? error.message : t("prompt_opt_failed"),
          "error",
        );
      } finally {
        if (seqRef.current === seq) {
          activeRequestIdRef.current = null;
          setOptimizing(false);
          setStreamPreview((prev) =>
            prev.active ? { ...prev, active: false } : prev,
          );
        }
      }
    },
    [
      controls,
      hasCanvasSelection,
      includeFullCanvasRef,
      includeVisualContext,
      isConfigured,
      isEditMode,
      isLayerDecomposition,
      modelId,
      onReplacePrompt,
      onRequireConfigure,
      promptReferences,
      refImages,
      refImagesEnabled,
    ],
  );

  return {
    optimizing,
    streamPreview,
    canRevertOptimize: revertPrompt !== null,
    handleOptimize,
    handleCancelOptimize: cancelActive,
    handleRevertOptimize: handleRevert,
    clearRevert,
  };
}
