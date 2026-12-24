import { action, app, constants, core, fs, imaging } from "../host";
import { uxp } from "../../globals";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import {
  clampBoundsToDocumentPixels,
  queryArtboardContext,
} from "../queries/artboards";
import {
  readCompositePixelsResilient,
  restorePixelsToTransparentCanvas,
  restoreRgbToWhiteCanvas,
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

async function tryEncodeWebpViaCanvas(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  quality1To12: number,
): Promise<Uint8Array | null> {
  if (
    typeof document === "undefined" ||
    typeof document.createElement !== "function"
  ) {
    return null;
  }
  const canvas = document.createElement("canvas");
  if (!canvas || typeof canvas.getContext !== "function") return null;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof ctx.createImageData !== "function") return null;
  const imgData = ctx.createImageData(width, height);
  if (channels === 4) {
    imgData.data.set(pixels);
  } else {
    const out = imgData.data;
    for (let i = 0, s = 0, d = 0; i < width * height; i += 1, s += 3, d += 4) {
      out[d] = pixels[s];
      out[d + 1] = pixels[s + 1];
      out[d + 2] = pixels[s + 2];
      out[d + 3] = 255;
    }
  }
  ctx.putImageData(imgData, 0, 0);
  const q = Math.max(0.1, Math.min(1, quality1To12 / 12));
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((b) => resolve(b), "image/webp", q);
  });
  if (!blob || blob.type !== "image/webp" || blob.size === 0) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

async function saveRegionAsWebpViaImaging(
  targetEntry: any,
  filename: string,
  quality: number,
  targetDocumentId: number,
  bounds?: { left: number; top: number; right: number; bottom: number; width: number; height: number },
): Promise<boolean> {
  if (typeof imaging?.getPixels !== "function") return false;
  let pixelRead: RawImagingPixelRead | null = null;
  let effectiveBounds = bounds ?? null;
  await core.executeAsModal(
    async () => {
      const doc = app.documents.find((d) => d.id === targetDocumentId);
      if (!doc) throw new Error("Target document is not open");
      const docW = Math.max(1, Math.round(Number(doc.width) || 1));
      const docH = Math.max(1, Math.round(Number(doc.height) || 1));
      effectiveBounds = bounds
        ? (clampBoundsToDocumentPixels(bounds, docW, docH) ?? {
            left: 0,
            top: 0,
            right: docW,
            bottom: docH,
            width: docW,
            height: docH,
          })
        : {
            left: 0,
            top: 0,
            right: docW,
            bottom: docH,
            width: docW,
            height: docH,
          };
      pixelRead = await readCompositePixelsResilient(
        doc.id,
        effectiveBounds,
        undefined,
        { applyAlpha: false, diagnosticTarget: "quick-save-webp-fallback" },
      );
    },
    { commandName: "Quick Save WebP" },
  );
  if (!effectiveBounds) return false;
  const resolved = effectiveBounds as {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  const { data, channels } = restorePixelsToTransparentCanvas(
    pixelRead,
    resolved,
    resolved.width,
    resolved.height,
  );
  const webpBytes = await tryEncodeWebpViaCanvas(
    data,
    resolved.width,
    resolved.height,
    channels,
    quality,
  );
  if (!webpBytes) return false;
  await writeBinaryEntry(targetEntry, filename, "webp", webpBytes);
  return true;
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
  try {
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
  } catch (err) {
    // Photoshop 2021 (22.x) predates built-in WebPFormat save (added in PS 23.2).
    // Fall back to pixel read + Chromium WebP encoder when available in desktop companion.
    if (format === "webp") {
      const ok = await saveRegionAsWebpViaImaging(
        targetEntry,
        safeName,
        quality,
        targetDocumentId,
      ).catch(() => false);
      if (ok) return;
      throw new Error(
        "当前 Photoshop 版本不支持原生 WebP 导出，请改用 PNG 或 JPEG 格式",
      );
    }
    throw err;
  }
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

            pixelRead = await readCompositePixelsResilient(
              targetDocument.id,
              safeBounds,
              undefined,
              {
                applyAlpha: format === "jpg",
                diagnosticTarget: "quick-save-artboard",
              },
            );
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

    try {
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
    } catch (err) {
      if (format === "webp") {
        const ok = await saveRegionAsWebpViaImaging(
          targetEntry,
          name,
          quality,
          targetDocumentId,
          artboard.bounds,
        ).catch(() => false);
        if (ok) {
          writtenFiles.push(`${name}.webp`);
          continue;
        }
        throw new Error(
          "当前 Photoshop 版本不支持原生 WebP 导出，请改用 PNG 或 JPEG 格式",
        );
      }
      throw err;
    }
  }

  return writtenFiles;
}
