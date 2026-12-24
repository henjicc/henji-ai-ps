import { app, constants } from "../host";
import { runInModal } from "../modal";
import {
  findLayerById,
  inferExtension,
  inspectLocalFileMedia,
} from "./artboard";
import {
  canPlaceFileDirectly,
  placeFileAsSmartObjectLayer,
} from "./place-file-layer";
import {
  downloadLayerFile,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";
import type { CancelCheck } from "../../core/types";

type PsDoc = NonNullable<typeof app.activeDocument>;

/** SVG viewBoxes are often icon-sized (e.g. 24×24); enlarge to a usable canvas. */
const MIN_VECTOR_CANVAS_EDGE = 1024;

export interface PlaceImageToNewDocumentOptions {
  url: string;
  /** Document the task was started from; focus only moves away from it, never from unrelated work. */
  sourceDocumentId?: number | null;
  documentName: string;
  layerName?: string;
  /** Document created earlier for the same task, reused when switching results. */
  reuseDocumentId?: number | null;
  replaceLayerId?: number | null;
  allowedHttpOrigins?: readonly string[];
  isCancelled?: CancelCheck;
}

export interface PlaceImageToNewDocumentResult {
  documentId: number;
  layerId: number;
}

function resolveCanvasSize(media: {
  width: number;
  height: number;
  isVector: boolean;
}): { width: number; height: number } {
  const known = media.width > 0 && media.height > 0;
  if (!known && !media.isVector) {
    throw new Error("Unable to read result image dimensions");
  }
  const width = known ? media.width : MIN_VECTOR_CANVAS_EDGE;
  const height = known ? media.height : MIN_VECTOR_CANVAS_EDGE;
  const scale = media.isVector
    ? Math.max(1, MIN_VECTOR_CANVAS_EDGE / Math.max(width, height))
    : 1;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

async function deleteLayer(doc: PsDoc, layerId: number): Promise<void> {
  try {
    await findLayerById(
      doc.layers as unknown as Parameters<typeof findLayerById>[0],
      layerId,
    )?.delete?.();
  } catch {
    // The new result is already placed; a leftover layer must not discard it.
  }
}

/** Place a result into its own new document, or swap it inside the one already created for the task. */
export async function placeImageToNewDocument(
  options: PlaceImageToNewDocumentOptions,
): Promise<PlaceImageToNewDocumentResult> {
  const isCancelled = options.isCancelled ?? (() => false);
  const checkCancelled = () => {
    if (isCancelled()) throw new Error("Cancelled");
  };
  checkCancelled();
  const file = await downloadLayerFile(
    options.url,
    inferExtension(options.url),
    isCancelled,
    { allowedHttpOrigins: options.allowedHttpOrigins },
  );

  try {
    checkCancelled();
    const media = await inspectLocalFileMedia(file, options.url);

    return await runInModal("Place Result to New Document", async () => {
      checkCancelled();
      if (!canPlaceFileDirectly()) {
        throw new Error("Photoshop placeEvent is unavailable");
      }
      const previous = app.activeDocument;
      const reused =
        options.reuseDocumentId != null
          ? (app.documents.find((doc) => doc.id === options.reuseDocumentId) ??
            null)
          : null;
      let created: PsDoc | null = null;
      let success = false;
      try {
        if (!reused) {
          // Start from a white Background rather than an empty transparent layer:
          // Photoshop may consume an empty active layer when placing a file.
          created = await app.documents.add({
            ...resolveCanvasSize(media),
            name: options.documentName.slice(0, 200),
            resolution: 72,
            mode: constants.NewDocumentMode.RGB,
            fill: constants.DocumentFill.WHITE,
            profile: "sRGB IEC61966-2.1",
          });
          if (!created) throw new Error("Photoshop failed to create a document");
        }
        const target = (reused ?? created)!;
        if (app.activeDocument?.id !== target.id) app.activeDocument = target;
        const backgroundIds = created ? created.layers.map((l) => l.id) : [];

        const { layer } = await placeFileAsSmartObjectLayer({
          target,
          file,
          bounds: {
            left: 0,
            top: 0,
            width: target.width,
            height: target.height,
          },
          fitMode: "contain",
          allowBoundsFallback: media.isVector,
        });
        if (options.layerName) layer.name = options.layerName.slice(0, 200);
        checkCancelled();

        if (media.hasAlpha || media.isVector) {
          for (const id of backgroundIds) {
            await deleteLayer(target, id);
          }
        }
        if (reused && options.replaceLayerId != null) {
          await deleteLayer(target, options.replaceLayerId);
        }
        success = true;
        return { documentId: target.id, layerId: layer.id };
      } finally {
        if (!success && created) {
          try {
            await created.closeWithoutSaving();
          } catch {
            // Preserve the original error.
          }
        }
        const wasElsewhere =
          previous != null &&
          previous.id !== options.sourceDocumentId &&
          previous.id !== reused?.id;
        if (
          previous &&
          (!success || wasElsewhere) &&
          app.documents.find((doc) => doc.id === previous.id)
        ) {
          app.activeDocument = previous;
        }
      }
    });
  } finally {
    await removeImageTempFile(file);
  }
}
