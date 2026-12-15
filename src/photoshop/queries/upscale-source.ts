import { app, constants } from "../host";
import { runInModal } from "../modal";
import {
  assertDocumentMatchesSnapshot,
  type DocumentTargetSnapshot,
} from "./document-identity";
import {
  createImageTempFile,
  readImageDataUrl,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import { t } from "../../i18n";

export interface UpscaleSource {
  documentId: number;
  name: string;
  width: number;
  height: number;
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
  const snapshot: UpscaleSource = {
    documentId: source.id,
    name: source.title,
    width: target?.width ?? source.width,
    height: target?.height ?? source.height,
  };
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
        await copy.changeMode(constants.ChangeMode.RGB);
        copy.bitsPerChannel = constants.BitsPerChannelType.EIGHT;
        await copy.convertProfile(
          "sRGB IEC61966-2.1",
          constants.Intent.RELATIVECOLORIMETRIC,
          true,
          true,
        );
        if (isCancelled()) throw new Error("Cancelled");
        await copy.saveAs.png(file, undefined, true);
      } finally {
        await copy.closeWithoutSaving();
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
