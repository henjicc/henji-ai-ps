import { app, action, constants } from "../host";
import { runInModal } from "../modal";
import { convertToSmartObject } from "../batch-play/upscale";
import type { UpscaleSource } from "../queries/upscale-source";
import {
  downloadLayerFile,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import { t } from "../../i18n";

export type UpscaleDestination = "new-document" | "fit-original";

interface HistoryControl {
  suspendHistory(options: {
    documentID: number;
    name: string;
  }): Promise<number>;
  resumeHistory(id: number, commit: boolean): Promise<void>;
}

export async function placeUpscaleResult(
  url: string,
  source: UpscaleSource,
  destination: UpscaleDestination,
  name: string,
  isCancelled: () => boolean,
) {
  const check = () => {
    if (isCancelled()) throw new Error("Cancelled");
  };
  const file = await downloadLayerFile(url, "png", isCancelled);
  try {
    check();
    return await runInModal("AI Upscale", async (context) => {
      check();
      const previous = app.activeDocument;
      const target =
        destination === "fit-original"
          ? app.documents.find((doc) => doc.id === source.documentId)
          : undefined;
      if (
        destination === "fit-original" &&
        (!target ||
          target.width !== source.width ||
          target.height !== source.height)
      )
        throw new Error(t("upscale_source_changed"));
      const image = await app.open(file);
      let outputDocument: typeof image | undefined;
      let imported: (typeof image.activeLayers)[number] | undefined;
      let success = false;
      // Runtime history IDs are numeric; the bundled Adobe declarations describe an object.
      const history = context.hostControl as unknown as HistoryControl;
      let suspension: number | undefined;
      try {
        check();
        const dimensions = { width: image.width, height: image.height };
        if (destination === "new-document") {
          // Return an unsaved document, not a document backed by a disposable download file.
          outputDocument = await image.duplicate(`${source.name} - ${name}`);
          check();
        } else if (target) {
          await action.batchPlay([convertToSmartObject()], {
            synchronousExecution: true,
          });
          const original = image.activeLayers[0];
          if (!original) throw new Error(t("upscale_empty_result"));
          const bounds = original.bounds;
          const scaleX = source.width / image.width;
          const scaleY = source.height / image.height;
          const top = target.layers[0];
          suspension = await history.suspendHistory({
            documentID: target.id,
            name,
          });
          imported = (await original.duplicate(target)) ?? undefined;
          if (!imported) throw new Error(t("upscale_empty_result"));
          app.activeDocument = target;
          if (top)
            await imported.move(top, constants.ElementPlacement.PLACEBEFORE);
          imported.name = name;
          imported.opacity = 100;
          imported.blendMode = constants.BlendMode.NORMAL;
          imported.visible = true;
          // Scale against the image canvas, not opaque layer bounds, to retain transparent padding.
          await imported.scale(
            scaleX * 100,
            scaleY * 100,
            constants.AnchorPosition.TOPLEFT,
          );
          await imported.translate(
            bounds.left * scaleX - imported.bounds.left,
            bounds.top * scaleY - imported.bounds.top,
          );
          check();
        }
        if (suspension !== undefined) {
          await history.resumeHistory(suspension, true);
          suspension = undefined;
        }
        success = true;
        return dimensions;
      } finally {
        if (!success) {
          if (suspension !== undefined)
            await history.resumeHistory(suspension, false);
          if (outputDocument) await outputDocument.closeWithoutSaving();
        }
        await image.closeWithoutSaving();
        const next = success ? (outputDocument ?? target) : previous;
        if (next && app.documents.find((doc) => doc.id === next.id))
          app.activeDocument = next;
      }
    });
  } finally {
    await removeImageTempFile(file);
  }
}
