import { app, core, constants, fs, action, imaging } from "../host";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { saveCompositeJpeg } from "../batch-play/document-composite";
import {
  assertDocumentMatchesSnapshot,
  type DocumentTargetSnapshot,
} from "./document-identity";
import {
  copyTypedPixelData,
  DocumentIdentityError,
  restoreRgbToWhiteCanvas,
  STANDARD_SRGB_PROFILE,
  type RawImagingPixelRead,
} from "./imaging-capture";
import {
  createImageTempFile,
  readImageDataUrl,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import { uint8ArrayToDataUrl } from "../../infrastructure/comfyui/png-encoder";
import type { DocumentSnapshot } from "../../core/types/layer-stack";

const COMPOSITE_JPEG_QUALITY = 92;

function computeCompositeInputDimensions(
  width: number,
  height: number,
): { inputWidth: number; inputHeight: number } {
  const pixels = width * height;
  const scale =
    pixels < 262144
      ? Math.sqrt(262144 / pixels)
      : Math.min(1, Math.sqrt(36000000 / pixels));
  return {
    inputWidth:
      scale > 1 ? Math.ceil(width * scale) : Math.floor(width * scale),
    inputHeight:
      scale > 1 ? Math.ceil(height * scale) : Math.floor(height * scale),
  };
}

async function captureDocumentCompositeViaImaging(
  documentId: number,
  width: number,
  height: number,
  isCancelled?: () => boolean,
): Promise<DocumentSnapshot> {
  const { inputWidth, inputHeight } = computeCompositeInputDimensions(
    width,
    height,
  );
  const fullBounds = {
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
  };
  let pixelRead: RawImagingPixelRead | null = null;

  await core.executeAsModal(
    async () => {
      if (isCancelled?.()) throw new DocumentIdentityError("Cancelled");
      try {
        assertDocumentMatchesSnapshot(
          app.documents.find((doc) => doc.id === documentId),
          { documentId, width, height },
          {
            closedMessage: "原文档已关闭",
            resizedMessage: "文档尺寸已改变，请重新执行图层分离",
          },
        );
      } catch (err) {
        throw new DocumentIdentityError(err);
      }

      // Only pass targetSize when downscaling; upscaling tiny canvases is handled
      // cleanly in restoreRgbToWhiteCanvas so Photoshop doesn't reject targetSize > source.
      const isDownscaling = inputWidth < width || inputHeight < height;
      const result = await imaging.getPixels({
        documentID: documentId,
        sourceBounds: { left: 0, top: 0, right: width, bottom: height },
        ...(isDownscaling
          ? { targetSize: { width: inputWidth, height: inputHeight } }
          : {}),
        colorSpace: "RGB",
        colorProfile: STANDARD_SRGB_PROFILE,
        componentSize: 8,
        applyAlpha: true,
      });

      const imageData = result?.imageData;
      if (!imageData) return;
      try {
        if (imageData.width <= 0 || imageData.height <= 0) return;
        const raw = await imageData.getData({ chunky: true });
        pixelRead = {
          width: imageData.width,
          height: imageData.height,
          components: imageData.components,
          data: copyTypedPixelData(raw),
          sourceBounds: result.sourceBounds ?? {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
          },
          level: result.level ?? 0,
        };
      } finally {
        await imageData.dispose?.();
      }
    },
    { commandName: "Capture Document Composite" },
  );

  if (isCancelled?.()) throw new DocumentIdentityError("Cancelled");
  const rgb = restoreRgbToWhiteCanvas(
    pixelRead,
    fullBounds,
    inputWidth,
    inputHeight,
  );
  const jpegBytes = encodeJpeg(
    rgb,
    inputWidth,
    inputHeight,
    COMPOSITE_JPEG_QUALITY,
    3,
  );
  return {
    documentId,
    width,
    height,
    inputWidth,
    inputHeight,
    image: uint8ArrayToDataUrl(jpegBytes, "image/jpeg"),
  };
}

export async function captureDocumentComposite(
  target?: DocumentTargetSnapshot,
  isCancelled?: () => boolean,
): Promise<DocumentSnapshot> {
  const source = target
    ? assertDocumentMatchesSnapshot(
        app.documents.find((doc) => doc.id === target.documentId),
        target,
        {
          closedMessage: "原文档已关闭",
          resizedMessage: "文档尺寸已改变，请重新执行图层分离",
        },
      )
    : app.activeDocument;
  if (!source) throw new Error("请先打开 Photoshop 文档");
  const documentId = source.id;
  const width = target?.width ?? source.width;
  const height = target?.height ?? source.height;
  if (width / height > 16 || height / width > 16)
    throw new Error("文档宽高比需在 1:16 至 16:1 之间");

  if (typeof imaging?.getPixels === "function") {
    try {
      return await captureDocumentCompositeViaImaging(
        documentId,
        width,
        height,
        isCancelled,
      );
    } catch (error) {
      if (error instanceof DocumentIdentityError) {
        throw new Error(error.message);
      }
      console.warn(
        "[document-composite] Imaging API capture unavailable, falling back to duplicate:",
        error,
      );
    }
  }

  const file = await createImageTempFile("jpg");
  let { inputWidth, inputHeight } = computeCompositeInputDimensions(
    width,
    height,
  );
  try {
    await core.executeAsModal(
      async () => {
        if (isCancelled?.()) throw new Error("Cancelled");
        const currentDoc = assertDocumentMatchesSnapshot(
          app.documents.find((doc) => doc.id === documentId),
          { documentId, width, height },
          {
            closedMessage: "原文档已关闭",
            resizedMessage: "文档尺寸已改变，请重新执行图层分离",
          },
        );
        const previous = app.activeDocument;
        // A merged duplicate captures all visible layers and ignores the active layer and selection.
        const copy = await currentDoc.duplicate("Seedream composite", true);
        try {
          app.activeDocument = copy;
          await copy.flatten();
          await copy.changeMode(constants.ChangeMode.RGB);
          copy.bitsPerChannel = constants.BitsPerChannelType.EIGHT;
          await copy.convertProfile(
            STANDARD_SRGB_PROFILE,
            constants.Intent.RELATIVECOLORIMETRIC,
            true,
            true,
          );
          const dims = computeCompositeInputDimensions(width, height);
          inputWidth = dims.inputWidth;
          inputHeight = dims.inputHeight;
          if (inputWidth !== width || inputHeight !== height)
            await copy.resizeImage(inputWidth, inputHeight);
          if (isCancelled?.()) throw new Error("Cancelled");
          const saveRes = await action.batchPlay(
            [saveCompositeJpeg(fs.createSessionToken(file))],
            { synchronousExecution: true },
          );
          if (Array.isArray(saveRes) && saveRes.length > 0) {
            assertBatchPlaySucceeded(saveRes, {
              fallbackMessage: "导出合成图失败",
            });
          }
        } finally {
          await copy.closeWithoutSaving();
          if (previous && app.documents.find((doc) => doc.id === previous.id))
            app.activeDocument = previous;
        }
      },
      { commandName: "Capture Document Composite" },
    );
    if (isCancelled?.()) throw new Error("Cancelled");
    return {
      documentId,
      width,
      height,
      inputWidth,
      inputHeight,
      image: await readImageDataUrl(file),
    };
  } finally {
    await removeImageTempFile(file);
  }
}
