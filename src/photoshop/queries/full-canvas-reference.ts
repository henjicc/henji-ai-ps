import { app, core, imaging } from "../host";
import {
  assertDocumentMatchesSnapshot,
  type DocumentTargetSnapshot,
} from "./document-identity";
import { clampBoundsToDocumentPixels } from "./artboards";
import {
  copyTypedPixelData,
  DocumentIdentityError,
  restoreRgbToWhiteCanvas,
  STANDARD_SRGB_PROFILE,
  type RawImagingPixelRead,
} from "./imaging-capture";
import type { SelectionBounds } from "./selection";
import {
  drawSelectionHighlightBox,
  isPartialSelectionBounds,
  type DocumentDimensions,
} from "../../core/media/full-canvas-reference";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import { uint8ArrayToDataUrl } from "../../infrastructure/comfyui/png-encoder";

const DEFAULT_FULL_CANVAS_MAX_EDGE = 1536;
const FULL_CANVAS_JPEG_QUALITY = 90;

function findDocument(documentId?: number) {
  return documentId
    ? (app.documents.find((candidate) => candidate.id === documentId) ?? null)
    : (app.activeDocument ?? null);
}

function computeTargetSize(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const scale = Math.min(1, maxEdge / Math.max(safeW, safeH));
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Capture a downscaled full-canvas sRGB composite with a crisp red bounding
 * box marking `selectionBounds` inside the full document. Non-destructive
 * (`imaging.getPixels`), never mutates document history or viewport zoom.
 */
export async function captureFullCanvasReference(
  selectionBounds: SelectionBounds,
  docSize: DocumentDimensions,
  maxEdge = DEFAULT_FULL_CANVAS_MAX_EDGE,
  documentId?: number,
  expectedSize?: DocumentDimensions,
  scopeBounds?: SelectionBounds | null,
): Promise<string | null> {
  if (typeof imaging?.getPixels !== "function") return null;
  const effectiveScopeW = scopeBounds ? scopeBounds.width : docSize.width;
  const effectiveScopeH = scopeBounds ? scopeBounds.height : docSize.height;
  const relativeSel: SelectionBounds = scopeBounds
    ? {
        left: selectionBounds.left - scopeBounds.left,
        top: selectionBounds.top - scopeBounds.top,
        right: selectionBounds.right - scopeBounds.left,
        bottom: selectionBounds.bottom - scopeBounds.top,
        width: selectionBounds.width,
        height: selectionBounds.height,
      }
    : selectionBounds;
  if (
    !isPartialSelectionBounds(relativeSel, {
      width: effectiveScopeW,
      height: effectiveScopeH,
    })
  ) {
    return null;
  }

  const effectiveMaxEdge = Math.max(
    128,
    Math.min(
      DEFAULT_FULL_CANVAS_MAX_EDGE,
      Math.round(Number.isFinite(maxEdge) ? maxEdge : DEFAULT_FULL_CANVAS_MAX_EDGE),
    ),
  );

  let fullBounds: SelectionBounds | null = null;
  let targetSize = { width: 1, height: 1 };
  let pixelRead: RawImagingPixelRead | null = null;
  const setFullBounds = (next: SelectionBounds) => {
    fullBounds = next;
  };
  const setPixelRead = (next: RawImagingPixelRead) => {
    pixelRead = next;
  };

  try {
    await core.executeAsModal(
      async () => {
        const target: DocumentTargetSnapshot | undefined = documentId
          ? { documentId, ...expectedSize }
          : expectedSize && app.activeDocument
            ? { documentId: app.activeDocument.id, ...expectedSize }
            : undefined;
        let doc;
        try {
          doc = assertDocumentMatchesSnapshot(
            findDocument(target?.documentId),
            target,
          );
        } catch (identityErr) {
          throw new DocumentIdentityError(identityErr);
        }

        const fullW = Math.max(1, Math.round(Number(doc.width) || 1));
        const fullH = Math.max(1, Math.round(Number(doc.height) || 1));
        const fallbackRect: SelectionBounds = {
          left: 0,
          top: 0,
          right: fullW,
          bottom: fullH,
          width: fullW,
          height: fullH,
        };
        const captureRect: SelectionBounds = scopeBounds
          ? (clampBoundsToDocumentPixels(scopeBounds, fullW, fullH) ??
            fallbackRect)
          : fallbackRect;
        setFullBounds(captureRect);
        targetSize = computeTargetSize(
          captureRect.width,
          captureRect.height,
          effectiveMaxEdge,
        );

        const result = await imaging.getPixels({
          documentID: doc.id,
          sourceBounds: {
            left: captureRect.left,
            top: captureRect.top,
            right: captureRect.right,
            bottom: captureRect.bottom,
          },
          targetSize,
          colorSpace: "RGB",
          colorProfile: STANDARD_SRGB_PROFILE,
          componentSize: 8,
          applyAlpha: true,
        });

        const imageData = result?.imageData;
        if (!imageData) return;
        try {
          if (imageData.width <= 0 || imageData.height <= 0) return;
          const raw = await imageData.getData({ chunky: true, fullRange: true });
          setPixelRead({
            width: imageData.width,
            height: imageData.height,
            components: imageData.components,
            data: copyTypedPixelData(raw),
            sourceBounds: result.sourceBounds ?? {
              left: captureRect.left,
              top: captureRect.top,
              right: captureRect.right,
              bottom: captureRect.bottom,
            },
            level: result.level ?? 0,
          });
        } finally {
          await imageData.dispose?.();
        }
      },
      { commandName: "Capture Full Canvas Reference" },
    );
  } catch (error) {
    if (error instanceof DocumentIdentityError) {
      throw new Error(error.message);
    }
    console.warn("[full-canvas-ref] Failed to capture full canvas:", error);
    return null;
  }

  const capturedBounds = fullBounds as SelectionBounds | null;
  const capturedPixels = pixelRead as RawImagingPixelRead | null;
  if (!capturedBounds || !capturedPixels) return null;

  const rgb = restoreRgbToWhiteCanvas(
    capturedPixels,
    capturedBounds,
    targetSize.width,
    targetSize.height,
  );
  const annotated = drawSelectionHighlightBox(
    rgb,
    targetSize.width,
    targetSize.height,
    3,
    relativeSel,
    { width: capturedBounds.width, height: capturedBounds.height },
  );
  const jpegBytes = encodeJpeg(
    annotated,
    targetSize.width,
    targetSize.height,
    FULL_CANVAS_JPEG_QUALITY,
    3,
  );
  return uint8ArrayToDataUrl(jpegBytes, "image/jpeg");
}
