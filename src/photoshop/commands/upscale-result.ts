import { app, action, constants } from "../host";
import { runInModal } from "../modal";
import { convertToSmartObject } from "../batch-play/upscale";
import {
  canPlaceFileDirectly,
  placeFileAsSmartObjectLayer,
} from "./place-file-layer";
import type { UpscaleSource } from "../queries/upscale-source";
import {
  downloadLayerFile,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import { getComfyAllowedHttpOrigins } from "../../infrastructure/comfyui";
import {
  nestLayerInArtboardOrTop,
  placeImageToNewArtboard,
} from "./artboard";
import { t } from "../../i18n";

export type UpscaleDestination =
  | "new-document"
  | "fit-original"
  | "new-artboard";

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
  if (destination === "new-artboard") {
    check();
    const suffix = t("artboard_upscale_suffix");
    const placed = await placeImageToNewArtboard({
      url,
      documentId: source.documentId,
      layerName: name,
      baseName: source.artboardName
        ? `${source.artboardName} ${suffix}`
        : `${source.name} ${suffix}`,
      allowedHttpOrigins: getComfyAllowedHttpOrigins(),
      isCancelled,
    });
    return { width: placed.nativeWidth, height: placed.nativeHeight };
  }
  const file = await downloadLayerFile(url, "png", isCancelled, {
    allowedHttpOrigins: getComfyAllowedHttpOrigins(),
  });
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
          (!source.bounds &&
            (target.width !== source.width ||
              target.height !== source.height)))
      )
        throw new Error(t("upscale_source_changed"));

      // Runtime history IDs are numeric; the bundled Adobe declarations describe an object.
      const history = context.hostControl as unknown as HistoryControl;

      // In `fit-original` mode, place the full-resolution upscaled file directly as a Smart Object
      // via `placeEvent` + `smartObjectMore` alignment so no temporary document tab flashes open.
      if (destination === "fit-original" && target && canPlaceFileDirectly()) {
        let suspension: number | undefined;
        let success = false;
        try {
          check();
          app.activeDocument = target;
          const top = target.layers[0];
          suspension = await history.suspendHistory({
            documentID: target.id,
            name,
          });
          const placed = await placeFileAsSmartObjectLayer({
            target,
            file,
            bounds: source.bounds ?? {
              left: 0,
              top: 0,
              width: source.width,
              height: source.height,
            },
          });
          const imported = placed.layer;
          await nestLayerInArtboardOrTop(target, imported as never, {
            preferredArtboardId: source.artboardId,
            referenceBounds: source.bounds,
            fallbackTopLayer: top as never,
          });
          imported.name = name;
          imported.opacity = 100;
          imported.blendMode = constants.BlendMode.NORMAL;
          imported.visible = true;
          check();
          await history.resumeHistory(suspension, true);
          suspension = undefined;
          success = true;
          return { width: placed.nativeWidth, height: placed.nativeHeight };
        } catch (placeErr) {
          if (suspension !== undefined) {
            try {
              await history.resumeHistory(suspension, false);
            } catch {
              // Preserve the original failure when rollback fails.
            }
            suspension = undefined;
          }
          if (
            placeErr instanceof Error &&
            placeErr.message === "Cancelled"
          ) {
            throw placeErr;
          }
          console.warn(
            "[upscale-result] placeEvent unavailable, falling back to app.open:",
            placeErr,
          );
        } finally {
          if (!success && previous && app.documents.find((doc) => doc.id === previous.id)) {
            app.activeDocument = previous;
          }
        }
      }

      check();
      const image = await app.open(file);
      let outputDocument: typeof image | undefined;
      let imported: (typeof image.activeLayers)[number] | undefined;
      let success = false;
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
          const destBounds = source.bounds ?? {
            left: 0,
            top: 0,
            width: source.width,
            height: source.height,
          };
          const scaleX = destBounds.width / image.width;
          const scaleY = destBounds.height / image.height;
          const top = target.layers[0];
          suspension = await history.suspendHistory({
            documentID: target.id,
            name,
          });
          imported = (await original.duplicate(target)) ?? undefined;
          if (!imported) throw new Error(t("upscale_empty_result"));
          app.activeDocument = target;
          await nestLayerInArtboardOrTop(target, imported as never, {
            preferredArtboardId: source.artboardId,
            referenceBounds: source.bounds,
            fallbackTopLayer: top as never,
          });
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
            destBounds.left + bounds.left * scaleX - imported.bounds.left,
            destBounds.top + bounds.top * scaleY - imported.bounds.top,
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
          if (suspension !== undefined) {
            try {
              await history.resumeHistory(suspension, false);
            } catch {
              // Keep subsequent cleanup steps running.
            }
          }
          if (outputDocument) {
            try {
              await outputDocument.closeWithoutSaving();
            } catch {
              // Keep closing the temp source document below.
            }
          }
        }
        try {
          await image.closeWithoutSaving();
        } catch {
          // Best-effort cleanup of opened temp image.
        }
        const next = success ? (outputDocument ?? target) : previous;
        if (next && app.documents.find((doc) => doc.id === next.id))
          app.activeDocument = next;
      }
    });
  } finally {
    await removeImageTempFile(file);
  }
}
