import { app, core, constants, fs, action } from "../host";
import { saveCompositeJpeg } from "../batch-play/document-composite";
import {
  createImageTempFile,
  readImageDataUrl,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import type { DocumentSnapshot } from "../../core/types/layer-stack";

export async function captureDocumentComposite(): Promise<DocumentSnapshot> {
  const source = app.activeDocument;
  if (!source) throw new Error("请先打开 Photoshop 文档");
  const { id: documentId, width, height } = source;
  if (width / height > 16 || height / width > 16)
    throw new Error("文档宽高比需在 1:16 至 16:1 之间");
  const file = await createImageTempFile("jpg");
  let inputWidth = width;
  let inputHeight = height;
  try {
    await core.executeAsModal(
      async () => {
        if (!app.documents.find((doc) => doc.id === documentId))
          throw new Error("原文档已关闭");
        if (source.width !== width || source.height !== height)
          throw new Error("文档尺寸已改变，请重新执行图层分离");
        const previous = app.activeDocument;
        // A merged duplicate captures all visible layers and ignores the active layer and selection.
        const copy = await source.duplicate("Seedream composite", true);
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
          await action.batchPlay(
            [saveCompositeJpeg(fs.createSessionToken(file))],
            { synchronousExecution: true },
          );
        } finally {
          await copy.closeWithoutSaving();
          if (previous && app.documents.find((doc) => doc.id === previous.id))
            app.activeDocument = previous;
        }
      },
      { commandName: "Capture Document Composite" },
    );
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
