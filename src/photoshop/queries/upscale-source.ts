import { app, constants, imaging } from "../host";
import { runInModal } from "../modal";
import {
  assertDocumentMatchesSnapshot,
  type DocumentTargetSnapshot,
} from "./document-identity";
import {
  copyTypedPixelData,
  DocumentIdentityError,
  restorePixelsToTransparentCanvas,
  STANDARD_SRGB_PROFILE,
  type RawImagingPixelRead,
} from "./imaging-capture";
import {
  createImageTempFile,
  readImageDataUrl,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import {
  encodeCompressedPng,
  uint8ArrayToDataUrl,
} from "../../infrastructure/comfyui/png-encoder";
import {
  clampBoundsToDocumentPixels,
  resolveActiveScopeBounds,
} from "./artboards";
import { t } from "../../i18n";

export interface UpscaleSource {
  documentId: number;
  name: string;
  width: number;
  height: number;
  bounds?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  artboardId?: number;
  artboardName?: string;
}

async function captureUpscaleSourceViaImaging(
  snapshot: UpscaleSource,
  isCancelled: () => boolean,
): Promise<{ source: UpscaleSource; image: string }> {
  const fullDocBounds = {
    left: 0,
    top: 0,
    right: snapshot.width,
    bottom: snapshot.height,
    width: snapshot.width,
    height: snapshot.height,
  };
  const captureBounds = snapshot.bounds
    ? (clampBoundsToDocumentPixels(snapshot.bounds, snapshot.width, snapshot.height) ??
      fullDocBounds)
    : fullDocBounds;
  let pixelRead: RawImagingPixelRead | null = null;

  await runInModal("Capture AI Upscale", async () => {
    if (isCancelled()) throw new DocumentIdentityError("Cancelled");
    try {
      assertDocumentMatchesSnapshot(
        app.documents.find((doc) => doc.id === snapshot.documentId),
        {
          documentId: snapshot.documentId,
          width: snapshot.width,
          height: snapshot.height,
        },
        {
          closedMessage: t("upscale_source_changed"),
          resizedMessage: t("upscale_source_changed"),
        },
      );
    } catch (err) {
      throw new DocumentIdentityError(err);
    }

    const result = await imaging.getPixels({
      documentID: snapshot.documentId,
      sourceBounds: {
        left: captureBounds.left,
        top: captureBounds.top,
        right: captureBounds.right,
        bottom: captureBounds.bottom,
      },
      colorSpace: "RGB",
      colorProfile: STANDARD_SRGB_PROFILE,
      componentSize: 8,
      applyAlpha: false,
    });

    const imageData = result?.imageData;
    if (!imageData) return;
    try {
      if (imageData.width <= 0 || imageData.height <= 0) return;
      const raw = await imageData.getData({ chunky: true, fullRange: true });
      pixelRead = {
        width: imageData.width,
        height: imageData.height,
        components: imageData.components,
        data: copyTypedPixelData(raw),
        sourceBounds: result.sourceBounds ?? {
          left: captureBounds.left,
          top: captureBounds.top,
          right: captureBounds.right,
          bottom: captureBounds.bottom,
        },
        level: result.level ?? 0,
      };
    } finally {
      await imageData.dispose?.();
    }
  });

  if (isCancelled()) throw new DocumentIdentityError("Cancelled");
  const { data, channels } = restorePixelsToTransparentCanvas(
    pixelRead,
    captureBounds,
    captureBounds.width,
    captureBounds.height,
  );
  const pngBytes = encodeCompressedPng(
    data,
    captureBounds.width,
    captureBounds.height,
    channels,
  );
  return {
    source: snapshot,
    image: uint8ArrayToDataUrl(pngBytes, "image/png"),
  };
}

export async function captureUpscaleSource(
  isCancelled: () => boolean,
  target?: DocumentTargetSnapshot,
) {
  const source = target
    ? assertDocumentMatchesSnapshot(
        app.documents.find((doc) => doc.id === target.documentId),
        target,
        {
          closedMessage: t("upscale_source_changed"),
          resizedMessage: t("upscale_source_changed"),
        },
      )
    : app.activeDocument;
  if (!source) throw new Error(t("upscale_no_document"));
  const scopeInfo = await resolveActiveScopeBounds(source.id).catch(() => null);
  const activeArtboard =
    scopeInfo?.isArtboardDocument && scopeInfo.activeArtboard
      ? scopeInfo.activeArtboard
      : null;
  const snapshot: UpscaleSource = {
    documentId: source.id,
    name: source.title,
    width: target?.width ?? source.width,
    height: target?.height ?? source.height,
    ...(activeArtboard
      ? {
          bounds: activeArtboard.bounds,
          artboardId: activeArtboard.id,
          artboardName: activeArtboard.name,
        }
      : {}),
  };

  if (typeof imaging?.getPixels === "function") {
    try {
      return await captureUpscaleSourceViaImaging(snapshot, isCancelled);
    } catch (error) {
      if (error instanceof DocumentIdentityError) {
        throw new Error(error.message);
      }
      console.warn(
        "[upscale-source] Imaging API capture unavailable, falling back to duplicate:",
        error,
      );
    }
  }

  const file = await createImageTempFile("png");
  try {
    await runInModal("Capture AI Upscale", async () => {
      if (isCancelled()) throw new Error("Cancelled");
      const currentDoc = assertDocumentMatchesSnapshot(
        app.documents.find((doc) => doc.id === snapshot.documentId),
        {
          documentId: snapshot.documentId,
          width: snapshot.width,
          height: snapshot.height,
        },
        {
          closedMessage: t("upscale_source_changed"),
          resizedMessage: t("upscale_source_changed"),
        },
      );
      const previous = app.activeDocument;
      // Merged duplicate ignores the selection. Do not flatten: it would discard alpha.
      const copy = await currentDoc.duplicate("AI Upscale input", true);
      try {
        app.activeDocument = copy;
        if (snapshot.bounds) {
          await (copy as unknown as { crop?: (b: unknown) => Promise<void> }).crop?.({
            left: snapshot.bounds.left,
            top: snapshot.bounds.top,
            right: snapshot.bounds.right,
            bottom: snapshot.bounds.bottom,
          });
        }
        await copy.changeMode(constants.ChangeMode.RGB);
        copy.bitsPerChannel = constants.BitsPerChannelType.EIGHT;
        await copy.convertProfile(
          STANDARD_SRGB_PROFILE,
          constants.Intent.RELATIVECOLORIMETRIC,
          true,
          true,
        );
        if (isCancelled()) throw new Error("Cancelled");
        await copy.saveAs.png(file, undefined, true);
      } finally {
        try {
          await copy.closeWithoutSaving();
        } catch {
          // Preserve original error if temporary copy already closed.
        }
        if (previous && app.documents.find((doc) => doc.id === previous.id))
          app.activeDocument = previous;
      }
    });
    if (isCancelled()) throw new Error("Cancelled");
    return {
      source: snapshot,
      image: await readImageDataUrl(file, "image/png"),
    };
  } finally {
    await removeImageTempFile(file);
  }
}
