import { app, core, constants, fs, action } from "../host";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import { saveCompositeJpeg } from "../batch-play/document-composite";
import {
  assertDocumentMatchesSnapshot,
  type DocumentTargetSnapshot,
} from "./document-identity";
import {
  createImageTempFile,
  readImageDataUrl,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import type { DocumentSnapshot } from "../../core/types/layer-stack";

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
  const file = await createImageTempFile("jpg");
  let inputWidth = width;
  let inputHeight = height;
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
            "sRGB IEC61966-2.1",
            constants.Intent.RELATIVECOLORIMETRIC,
            true,
            true,
          );
          const pixels = width * height;
          const scale =
            pixels < 262144
              ? Math.sqrt(262144 / pixels)
              : Math.min(1, Math.sqrt(36000000 / pixels));
          inputWidth =
            scale > 1 ? Math.ceil(width * scale) : Math.floor(width * scale);
          inputHeight =
            scale > 1 ? Math.ceil(height * scale) : Math.floor(height * scale);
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
