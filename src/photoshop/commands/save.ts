import { action, app, constants, core, fs, imaging } from "../host";
import { uxp } from "../../globals";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import {
  clampBoundsToDocumentPixels,
  queryArtboardContext,
} from "../queries/artboards";
import {
  copyTypedPixelData,
  restorePixelsToTransparentCanvas,
  restoreRgbToWhiteCanvas,
  STANDARD_SRGB_PROFILE,
  type RawImagingPixelRead,
} from "../queries/imaging-capture";
import { encodeJpeg } from "../../shared/utils/jpeg-encoder";
import { encodeCompressedPng } from "../../infrastructure/comfyui/png-encoder";
import type {
  ArtboardDocumentContext,
  ArtboardInfo,
} from "../../core/types/artboard";

/* eslint-disable @typescript-eslint/no-explicit-any */

export type SaveFormat = "jpg" | "png" | "webp";
export type ArtboardExportScope = "active" | "all";

function buildSaveFormatOptions(
  format: SaveFormat,
  quality: number,
): Record<string, unknown> {
  const safeQuality = Math.max(1, Math.min(12, Math.round(quality || 10)));
  if (format === "jpg") {
    return {
      _obj: "JPEGFormat",
      extendedQuality: safeQuality,
      matte: { _enum: "matteColor", _value: "none" },
    };
  }
  if (format === "png") {
    return { _obj: "PNGFormat", compression: 0 };
  }
  return {
    _obj: "WebPFormat",
    compression: { _enum: "WebPCompression", _value: "compressionLossy" },
    quality: Math.max(1, Math.min(100, Math.round((safeQuality / 12) * 100))),
  };
}

/** Save a specific open document as a copy into `targetEntry` (a folder Entry). */
export async function quickSaveDocument(
  targetEntry: any,
  filename: string,
  format: SaveFormat,
  quality: number,
  targetDocumentId: number,
): Promise<void> {
  const safeName = sanitizeExportSegment(filename);
  await core.executeAsModal(
    async () => {
      const targetDocument = app.documents.find(
        (document) => document.id === targetDocumentId,
      );
      if (!targetDocument) throw new Error("Target document is not open");
      const previous = app.activeDocument;
      try {
        if (app.activeDocument?.id !== targetDocument.id) {
          app.activeDocument = targetDocument;
        }

        const saveFile = await targetEntry.createFile(`${safeName}.${format}`, {
          overwrite: true,
        });
        const saveSession = await fs.createSessionToken(saveFile);

        const asOptions = buildSaveFormatOptions(format, quality);
        const res = await action.batchPlay(
          [
            {
              _obj: "save",
              as: asOptions,
              in: { _path: saveSession, _kind: "local" },
              copy: true,
              lowerCase: true,
            },
          ],
          {},
        );
        if (Array.isArray(res) && res.length > 0) {
          assertBatchPlaySucceeded(res, {
            fallbackMessage: "Photoshop failed to save document copy",
          });
        }
      } finally {
        if (
          previous &&
          previous.id !== targetDocument.id &&
          app.documents.find((candidate) => candidate.id === previous.id)
        ) {
          app.activeDocument = previous;
        }
      }
    },
    { commandName: "Quick Save" },
  );
}

function sanitizeExportSegment(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.\s]+$/g, "");
  return cleaned || "Artboard";
}

function buildArtboardExportName(
  artboardName: string,
  naming: string,
  timeStr: string,
  usedNames: Set<string>,
): string {
  const base = sanitizeExportSegment(artboardName);
  const raw =
    naming === "timestamp"
      ? `${timeStr}_${base}`
      : naming === "doc_name"
        ? base
        : `${base}_${timeStr}`;
  let candidate = raw;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${raw}_${suffix}`;
    suffix += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function formatTimestamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

async function writeBinaryEntry(
  targetEntry: any,
  filename: string,
  format: SaveFormat,
  bytes: Uint8Array,
): Promise<string> {
  const fileName = `${filename}.${format}`;
  const saveFile = await targetEntry.createFile(fileName, { overwrite: true });
  const binaryFormat = (uxp?.storage?.formats as { binary?: symbol } | undefined)
    ?.binary;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  await saveFile.write(
    copy.buffer,
    binaryFormat ? { format: binaryFormat } : undefined,
  );
  return fileName;
}

async function exportSingleArtboardViaDuplicate(
  targetEntry: any,
  targetDocumentId: number,
  artboard: ArtboardInfo,
  name: string,
  format: SaveFormat,
  quality: number,
): Promise<string> {
  await core.executeAsModal(
    async () => {
      const targetDocument = app.documents.find(
        (document) => document.id === targetDocumentId,
      );
      if (!targetDocument) throw new Error("Target document is not open");
      const previous = app.activeDocument;
      try {
        app.activeDocument = targetDocument;
        const copy = await targetDocument.duplicate(
          `Export ${artboard.name}`,
          true,
        );
        try {
          app.activeDocument = copy;
          await (copy as any).crop({
            left: artboard.bounds.left,
            top: artboard.bounds.top,
            right: artboard.bounds.right,
            bottom: artboard.bounds.bottom,
          });
          if (format === "webp" || format === "jpg") {
            if (
              typeof copy.changeMode === "function" &&
              constants?.ChangeMode?.RGB !== undefined
            ) {
              await copy.changeMode(constants.ChangeMode.RGB);
            }
            if (constants?.BitsPerChannelType?.EIGHT !== undefined) {
              copy.bitsPerChannel = constants.BitsPerChannelType.EIGHT;
            }
          }
          const saveFile = await targetEntry.createFile(`${name}.${format}`, {
            overwrite: true,
          });
          const saveSession = await fs.createSessionToken(saveFile);
          const asOptions = buildSaveFormatOptions(format, quality);
          const saveRes = await action.batchPlay(
            [
              {
                _obj: "save",
                as: asOptions,
                in: { _path: saveSession, _kind: "local" },
                copy: true,
                lowerCase: true,
              },
            ],
            {},
          );
          if (Array.isArray(saveRes) && saveRes.length > 0) {
            assertBatchPlaySucceeded(saveRes, {
              fallbackMessage: "Photoshop failed to export artboard copy",
            });
          }
        } finally {
          try {
            await copy.closeWithoutSaving();
          } catch {
            // Preserve original export error if temporary copy already closed.
          }
        }
      } finally {
        if (
          previous &&
          app.documents.find((candidate) => candidate.id === previous.id)
        ) {
          app.activeDocument = previous;
        }
      }
    },
    { commandName: "Quick Save Artboards" },
  );
  return `${name}.${format}`;
}

/**
 * Export the active artboard or all artboards of an Artboard document into
 * `targetEntry` streaming one artboard at a time to keep peak memory bounded
 * (uses `imaging.getPixels` for JPG/PNG with automatic cropped-duplicate
 * fallback on errors or WebP).
 *
 * Returns the list of written filenames (`["画板 1.jpg", ...]`).
 */
export async function quickSaveArtboards(
  targetEntry: any,
  scope: ArtboardExportScope,
  format: SaveFormat,
  quality: number,
  naming: string,
  fallbackFilename: string,
  targetDocumentId: number,
  preQueriedContext?: ArtboardDocumentContext | null,
): Promise<string[]> {
  const ctx =
    preQueriedContext ?? (await queryArtboardContext(targetDocumentId));
  if (!ctx.isArtboardDocument || ctx.artboards.length === 0) {
    const safeFallback = sanitizeExportSegment(fallbackFilename);
    await quickSaveDocument(
      targetEntry,
      safeFallback,
      format,
      quality,
      targetDocumentId,
    );
    return [`${safeFallback}.${format}`];
  }

  const targets: ArtboardInfo[] =
    scope === "all"
      ? ctx.artboards
      : ctx.activeArtboard
        ? [ctx.activeArtboard]
        : [ctx.artboards[0]];

  const timeStr = formatTimestamp();
  const usedNames = new Set<string>();
  const writtenFiles: string[] = [];
  const jpegQuality = Math.max(
    10,
    Math.min(100, Math.round((quality / 12) * 100)),
  );
  const canUseImaging =
    (format === "jpg" || format === "png") &&
    typeof imaging?.getPixels === "function";

  for (const artboard of targets) {
    const name = buildArtboardExportName(
      artboard.name,
      naming,
      timeStr,
      usedNames,
    );

    if (canUseImaging) {
      let pixelRead: RawImagingPixelRead | null = null;
      let clampedBounds = artboard.bounds;
      let imagingFailed = false;

      try {
        await core.executeAsModal(
          async () => {
            const targetDocument = app.documents.find(
              (document) => document.id === targetDocumentId,
            );
            if (!targetDocument) throw new Error("Target document is not open");
            const docW = Math.max(1, Math.round(Number(targetDocument.width) || 1));
            const docH = Math.max(1, Math.round(Number(targetDocument.height) || 1));
            if (
              artboard.bounds.left < 0 ||
              artboard.bounds.top < 0 ||
              artboard.bounds.right > docW ||
              artboard.bounds.bottom > docH
            ) {
              throw new Error(
                "Artboard extends outside positive document pixel bounds; use cropped duplicate fallback",
              );
            }
            const safeBounds = clampBoundsToDocumentPixels(
              artboard.bounds,
              docW,
              docH,
            );
            if (!safeBounds) {
              throw new Error("Artboard bounds outside document pixel area");
            }
            clampedBounds = safeBounds;

            const result = await imaging.getPixels({
              documentID: targetDocument.id,
              sourceBounds: {
                left: safeBounds.left,
                top: safeBounds.top,
                right: safeBounds.right,
                bottom: safeBounds.bottom,
              },
              colorSpace: "RGB",
              colorProfile: STANDARD_SRGB_PROFILE,
              componentSize: 8,
              applyAlpha: format === "jpg",
            });
            const imageData = result?.imageData;
            if (imageData) {
              try {
                if (imageData.width > 0 && imageData.height > 0) {
                  const raw = await imageData.getData({
                    chunky: true,
                    fullRange: true,
                  });
                  pixelRead = {
                    width: imageData.width,
                    height: imageData.height,
                    components: imageData.components,
                    data: copyTypedPixelData(raw),
                    sourceBounds: result.sourceBounds ?? safeBounds,
                    level: result.level ?? 0,
                  };
                }
              } finally {
                await imageData.dispose?.();
              }
            }
          },
          { commandName: "Quick Save Artboards" },
        );
      } catch (err) {
        if (err instanceof Error && err.message === "Target document is not open") {
          throw err;
        }
        imagingFailed = true;
        console.warn(
          "[quick-save] imaging.getPixels failed for artboard, falling back to cropped duplicate:",
          err,
        );
      }

      if (!imagingFailed) {
        const { width, height } = clampedBounds;
        let bytes: Uint8Array;
        if (format === "jpg") {
          const rgb = restoreRgbToWhiteCanvas(
            pixelRead,
            clampedBounds,
            width,
            height,
          );
          bytes = encodeJpeg(rgb, width, height, jpegQuality, 3);
        } else {
          const { data, channels } = restorePixelsToTransparentCanvas(
            pixelRead,
            clampedBounds,
            width,
            height,
          );
          bytes = encodeCompressedPng(data, width, height, channels);
        }
        writtenFiles.push(await writeBinaryEntry(targetEntry, name, format, bytes));
        continue;
      }
    }

    writtenFiles.push(
      await exportSingleArtboardViaDuplicate(
        targetEntry,
        targetDocumentId,
        artboard,
        name,
        format,
        quality,
      ),
    );
  }

  return writtenFiles;
}
