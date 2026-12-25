import { photoshop } from "../../globals";
import {
  getCompanionProxyOrigin,
  parseNativeHistoryAssetFile,
} from "../../companion/net-proxy";
import type {
  DesktopPlaceLayerStackItem,
  DesktopPlaceLayerStackRequest,
  DesktopPlaceLayerStackResult,
} from "../../companion/types";
import { recordDiagnostic } from "../../infrastructure/diagnostics/ring-buffer";
import { uint8ArrayToBase64 } from "../../infrastructure/comfyui/png-encoder";
import { action, app, constants, imaging } from "../host";
import { runInModal } from "../modal";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import {
  canPlaceFileDirectly,
  PlacedLayerValidationError,
  placeFileAsSmartObjectLayer,
} from "./place-file-layer";
import { nestLayerInArtboardOrTop } from "./artboard";
import { queryArtboardContext } from "../queries/artboards";
import type {
  DocumentSnapshot,
  LayerStack,
} from "../../core/types/layer-stack";
import type { CancelCheck } from "../../core/types";
import type { ComfyBlendMode } from "../../core/types/comfyui";
import type { SelectionBounds } from "../queries/selection";
import { layerPlacement } from "../../core/layer-stack";
import { resampleGrayscaleMask } from "../../tools/erase/geometry";
import {
  downloadLayerFile,
  removeImageTempFile,
} from "../../infrastructure/filesystem/layer-stack-files";

type PsBlendMode = (typeof constants.BlendMode)[keyof typeof constants.BlendMode];

const BLEND_MODE_CONSTANT_KEYS: Record<
  ComfyBlendMode,
  keyof typeof constants.BlendMode
> = {
  normal: "NORMAL",
  multiply: "MULTIPLY",
  screen: "SCREEN",
  overlay: "OVERLAY",
  softLight: "SOFTLIGHT",
  hardLight: "HARDLIGHT",
  colorDodge: "COLORDODGE",
  linearDodge: "LINEARDODGE",
  colorBurn: "COLORBURN",
  linearBurn: "LINEARBURN",
  darken: "DARKEN",
  lighten: "LIGHTEN",
  difference: "DIFFERENCE",
  exclusion: "EXCLUSION",
  hue: "HUE",
  saturation: "SATURATION",
  color: "COLOR",
  luminosity: "LUMINOSITY",
};

/** Safe mapping of all `ComfyBlendMode` values to Photoshop `constants.BlendMode.*`. */
export const BLEND_MODE_MAP: Readonly<Record<ComfyBlendMode, PsBlendMode>> = {
  normal: (constants?.BlendMode?.NORMAL ?? "normal") as PsBlendMode,
  multiply: (constants?.BlendMode?.MULTIPLY ?? "multiply") as PsBlendMode,
  screen: (constants?.BlendMode?.SCREEN ?? "screen") as PsBlendMode,
  overlay: (constants?.BlendMode?.OVERLAY ?? "overlay") as PsBlendMode,
  softLight: (constants?.BlendMode?.SOFTLIGHT ?? "softLight") as PsBlendMode,
  hardLight: (constants?.BlendMode?.HARDLIGHT ?? "hardLight") as PsBlendMode,
  colorDodge: (constants?.BlendMode?.COLORDODGE ?? "colorDodge") as PsBlendMode,
  linearDodge: (constants?.BlendMode?.LINEARDODGE ??
    "linearDodge") as PsBlendMode,
  colorBurn: (constants?.BlendMode?.COLORBURN ?? "colorBurn") as PsBlendMode,
  linearBurn: (constants?.BlendMode?.LINEARBURN ?? "linearBurn") as PsBlendMode,
  darken: (constants?.BlendMode?.DARKEN ?? "darken") as PsBlendMode,
  lighten: (constants?.BlendMode?.LIGHTEN ?? "lighten") as PsBlendMode,
  difference: (constants?.BlendMode?.DIFFERENCE ?? "difference") as PsBlendMode,
  exclusion: (constants?.BlendMode?.EXCLUSION ?? "exclusion") as PsBlendMode,
  hue: (constants?.BlendMode?.HUE ?? "hue") as PsBlendMode,
  saturation: (constants?.BlendMode?.SATURATION ?? "saturation") as PsBlendMode,
  color: (constants?.BlendMode?.COLOR ?? "color") as PsBlendMode,
  luminosity: (constants?.BlendMode?.LUMINOSITY ?? "luminosity") as PsBlendMode,
};

/** Resolve a `ComfyBlendMode` to the active Photoshop `constants.BlendMode` enum value. */
export function resolvePhotoshopBlendMode(
  mode?: ComfyBlendMode,
): PsBlendMode {
  if (!mode) {
    return (constants?.BlendMode?.NORMAL ?? BLEND_MODE_MAP.normal) as PsBlendMode;
  }
  const key = BLEND_MODE_CONSTANT_KEYS[mode];
  if (key && constants?.BlendMode?.[key] !== undefined) {
    return constants.BlendMode[key];
  }
  return BLEND_MODE_MAP[mode] ?? BLEND_MODE_MAP.normal;
}

export interface CompositeLayerSpec {
  name: string;
  url: string;
  format?: "png" | "svg";
  zIndex: number;
  blendMode?: ComfyBlendMode;
  opacity?: number;
  visible?: boolean;
  bounds?: SelectionBounds;
  maskData?: { width: number; height: number; data: Uint8Array };
}

export interface ImportCompositeLayerStackOptions {
  documentId?: number;
  groupName: string;
  sourceSize: { width: number; height: number };
  layers: CompositeLayerSpec[];
  allowedHttpOrigins?: readonly string[];
  isCancelled?: CancelCheck;
}

function inferImageExtension(url: string): string {
  if (/^data:image\/svg\+xml/i.test(url)) return "svg";
  if (/^data:image\/jpe?g/i.test(url)) return "jpg";
  if (/^data:image\/webp/i.test(url)) return "webp";
  if (/^data:image\/png/i.test(url)) return "png";
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    const filenameParam = (parsed.searchParams.get("filename") ?? "").toLowerCase();
    const formatParam = (parsed.searchParams.get("format") ?? "").toLowerCase();
    if (
      pathname.endsWith(".svg") ||
      filenameParam.endsWith(".svg") ||
      formatParam === "svg"
    ) {
      return "svg";
    }
    if (pathname.endsWith(".jpg") || pathname.endsWith(".jpeg")) return "jpg";
    if (pathname.endsWith(".webp")) return "webp";
  } catch {
    // Non-URL strings default to PNG.
  }
  return "png";
}

async function applyMaskToImportedLayer(
  documentId: number,
  docWidth: number,
  docHeight: number,
  layerId: number,
  maskData: { width: number; height: number; data: Uint8Array },
  targetBounds: { left: number; top: number; width: number; height: number },
): Promise<void> {
  if (
    maskData.width <= 0 ||
    maskData.height <= 0 ||
    !(maskData.data instanceof Uint8Array) ||
    maskData.data.length !== maskData.width * maskData.height
  ) {
    throw new Error("Invalid layer mask buffer");
  }
  if (
    typeof imaging?.createImageDataFromBuffer !== "function" ||
    typeof imaging?.putLayerMask !== "function"
  ) {
    throw new Error("Photoshop Imaging API putLayerMask is unavailable");
  }

  const rawLeft = Math.round(targetBounds.left);
  const rawTop = Math.round(targetBounds.top);
  const rawWidth = Math.max(1, Math.round(targetBounds.width));
  const rawHeight = Math.max(1, Math.round(targetBounds.height));
  const clampedLeft = Math.max(0, Math.min(docWidth, rawLeft));
  const clampedTop = Math.max(0, Math.min(docHeight, rawTop));
  const clampedRight = Math.max(
    clampedLeft,
    Math.min(docWidth, rawLeft + rawWidth),
  );
  const clampedBottom = Math.max(
    clampedTop,
    Math.min(docHeight, rawTop + rawHeight),
  );
  const width = clampedRight - clampedLeft;
  const height = clampedBottom - clampedTop;
  if (width <= 0 || height <= 0) {
    return;
  }

  const fullPixels = resampleGrayscaleMask(
    maskData.data,
    maskData.width,
    maskData.height,
    rawWidth,
    rawHeight,
  );
  let pixels: Uint8Array;
  if (
    clampedLeft === rawLeft &&
    clampedTop === rawTop &&
    width === rawWidth &&
    height === rawHeight
  ) {
    pixels = fullPixels;
  } else {
    pixels = new Uint8Array(width * height);
    const srcOffX = clampedLeft - rawLeft;
    const srcOffY = clampedTop - rawTop;
    for (let y = 0; y < height; y += 1) {
      const srcStart = (srcOffY + y) * rawWidth + srcOffX;
      pixels.set(fullPixels.subarray(srcStart, srcStart + width), y * width);
    }
  }

  const maskSetup = await action.batchPlay(
    [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: layerId }],
        makeVisible: false,
        _isCommand: true,
      },
      {
        _obj: "make",
        new: { _class: "channel" },
        at: { _ref: "channel", _enum: "channel", _value: "mask" },
        using: { _enum: "userMaskEnabled", _value: "hideAll" },
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
  assertBatchPlaySucceeded(maskSetup, {
    expectedCount: 2,
    fallbackMessage: "Failed to initialize imported layer mask",
  });

  const imageData = await imaging.createImageDataFromBuffer(pixels, {
    width,
    height,
    components: 1,
    chunky: false,
    colorSpace: "Grayscale",
    colorProfile: "Gray Gamma 2.2",
  });
  try {
    await imaging.putLayerMask({
      documentID: documentId,
      layerID: layerId,
      kind: "user",
      imageData,
      replace: false,
      targetBounds: {
        left: clampedLeft,
        top: clampedTop,
        width,
        height,
      },
      commandName: "Apply ComfyUI Layer Mask",
    });
  } finally {
    await imageData.dispose();
  }
}

function requireHistoryControl(context: unknown): HistoryControl {
  const hostControl = (
    context as { hostControl?: Partial<HistoryControl> } | null
  )?.hostControl;
  if (
    typeof hostControl?.suspendHistory !== "function" ||
    typeof hostControl?.resumeHistory !== "function"
  ) {
    throw new Error("Photoshop history control is unavailable");
  }
  return hostControl as HistoryControl;
}

function hasNonEmptyBounds(
  bounds:
    | { left?: number; top?: number; right?: number; bottom?: number }
    | null
    | undefined,
): bounds is { left: number; top: number; right?: number; bottom?: number } {
  if (
    !bounds ||
    typeof bounds.left !== "number" ||
    typeof bounds.top !== "number" ||
    !Number.isFinite(bounds.left) ||
    !Number.isFinite(bounds.top)
  ) {
    return false;
  }
  if (typeof bounds.right === "number" && bounds.right <= bounds.left) {
    return false;
  }
  if (typeof bounds.bottom === "number" && bounds.bottom <= bounds.top) {
    return false;
  }
  return true;
}

interface HistoryControl {
  suspendHistory(options: {
    documentID: number;
    name: string;
  }): Promise<number>;
  resumeHistory(id: number, commit: boolean): Promise<void>;
}

export interface ImportLayerStackOptions {
  groupName?: string;
  allowedHttpOrigins?: readonly string[];
  /** Optional local history cache filenames (parallel to `stack.outputs`) for zero-copy Companion import. */
  localAssetFiles?: ReadonlyArray<string | undefined>;
  /** Optional fallback remote URLs (parallel to `stack.outputs`) if a cached file fails dimension validation. */
  fallbackUrls?: ReadonlyArray<string | undefined>;
}

const LAYER_DOWNLOAD_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= items.length) return;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}

function extractCompanionLocalAssetFile(url: string): string | null {
  const nativeFile = parseNativeHistoryAssetFile(url);
  if (nativeFile) return nativeFile;
  const proxyOrigin = getCompanionProxyOrigin();
  if (!proxyOrigin || !/^http:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.origin !== proxyOrigin || parsed.pathname !== "/local-asset") {
      return null;
    }
    const file = (parsed.searchParams.get("file") ?? "").trim();
    return /^[a-zA-Z0-9._-]+$/.test(file) ? file : null;
  } catch {
    return null;
  }
}

function getDesktopPlaceLayerStack():
  | ((req: DesktopPlaceLayerStackRequest) => Promise<DesktopPlaceLayerStackResult>)
  | null {
  const fn = (
    photoshop as unknown as {
      __henjiPlaceLayerStack?: (
        req: DesktopPlaceLayerStackRequest,
      ) => Promise<DesktopPlaceLayerStackResult>;
    }
  )?.__henjiPlaceLayerStack;
  return typeof fn === "function" ? fn : null;
}

export async function importLayerStack(
  stack: LayerStack,
  source: Omit<DocumentSnapshot, "image">,
  isCancelled: () => boolean = () => false,
  options?: ImportLayerStackOptions,
): Promise<number> {
  if (
    stack.kind !== "layer-stack" ||
    stack.version !== 1 ||
    !stack.outputs.length
  )
    throw new Error("Invalid layer stack");
  const indexedOutputs = stack.outputs
    .map((layer, origIndex) => ({ layer, origIndex }))
    .sort((a, b) => a.layer.zIndex - b.layer.zIndex);
  const outputs = indexedOutputs.map((entry) => entry.layer);
  if (
    outputs[0].role !== "base" ||
    outputs.some((layer, index) => layer.zIndex !== index)
  )
    throw new Error("Invalid layer order");
  const placementSource = source.scopeBounds
    ? {
        ...source,
        width: source.scopeBounds.width,
        height: source.scopeBounds.height,
      }
    : source;
  const offsetX = source.scopeBounds?.left ?? 0;
  const offsetY = source.scopeBounds?.top ?? 0;
  const baseSize =
    outputs[0].width > 0 && outputs[0].height > 0
      ? { width: outputs[0].width, height: outputs[0].height }
      : null;
  const placements = outputs.map((layer) => {
    const p = layerPlacement(layer, placementSource, baseSize);
    return {
      ...p,
      left: p.left + offsetX,
      top: p.top + offsetY,
    };
  });
  const checkCancelled = () => {
    if (isCancelled()) throw new Error("Cancelled");
  };
  const resolvedGroupName =
    options?.groupName?.trim().slice(0, 200) || "图层分离";

  // Desktop Companion atomic fast path: prepare all images in parallel Go goroutines
  // (direct disk read for cached history / HTTP/2 parallel download for remote URLs /
  // zero-reencode sRGB PNGs) and place the entire layer group in ONE suspendHistory call.
  const desktopPlaceStack = getDesktopPlaceLayerStack();
  if (desktopPlaceStack) {
    const tTotal = Date.now();
    const tempFiles: Array<Awaited<ReturnType<typeof downloadLayerFile>>> = [];
    try {
      checkCancelled();
      const targetDoc = app.documents.find((doc) => doc.id === source.documentId);
      if (!targetDoc) throw new Error("原文档已关闭，无法导入图层");
      if (
        !source.scopeBounds &&
        (targetDoc.width !== source.width || targetDoc.height !== source.height)
      ) {
        throw new Error("原文档尺寸已改变，无法按原位置导入图层");
      }

      const items = await mapWithConcurrency(
        indexedOutputs,
        LAYER_DOWNLOAD_CONCURRENCY,
        async ({ layer, origIndex }, index): Promise<DesktopPlaceLayerStackItem> => {
          checkCancelled();
          const placement = placements[index];
          const explicitLocal = options?.localAssetFiles?.[origIndex]?.trim();
          const urlLocal = extractCompanionLocalAssetFile(layer.url);
          const localAssetFile = explicitLocal || urlLocal || undefined;
          const fallbackUrl = options?.fallbackUrls?.[origIndex]?.trim();
          let imageUrl: string | undefined;
          let imagePath: string | undefined;

          if (localAssetFile) {
            if (
              fallbackUrl &&
              (/^https:\/\//i.test(fallbackUrl) || /^http:\/\//i.test(fallbackUrl))
            ) {
              imageUrl = fallbackUrl;
            } else if (/^https:\/\//i.test(layer.url)) {
              imageUrl = layer.url;
            }
          } else if (
            /^https:\/\//i.test(layer.url) ||
            /^http:\/\//i.test(layer.url)
          ) {
            imageUrl = layer.url;
          } else {
            const file = await downloadLayerFile(
              layer.url,
              layer.format,
              isCancelled,
              { allowedHttpOrigins: options?.allowedHttpOrigins },
            );
            tempFiles.push(file);
            imagePath = (file as { nativePath?: string }).nativePath;
          }

          return {
            name:
              layer.name?.slice(0, 200) ||
              (layer.role === "base" ? "底图" : `图层 ${index}`),
            ...(localAssetFile ? { localAssetFile } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(imagePath ? { imagePath } : {}),
            extension: layer.format || "png",
            bounds: [
              placement.left,
              placement.top,
              placement.left + placement.width,
              placement.top + placement.height,
            ],
            fitMode: "exact",
            ...(layer.width > 0 && layer.height > 0
              ? {
                  expectedNativeWidth: layer.width,
                  expectedNativeHeight: layer.height,
                }
              : {}),
            blendMode: "normal",
            opacity: 100,
            visible: true,
          };
        },
      );
      checkCancelled();

      const res = await desktopPlaceStack({
        documentId: source.documentId,
        groupName: resolvedGroupName,
        checkDocSize: !source.scopeBounds,
        expectedDocWidth: source.width,
        expectedDocHeight: source.height,
        ...(source.artboardId != null ? { artboardId: source.artboardId } : {}),
        ...(options?.allowedHttpOrigins?.length
          ? { allowedHttpOrigins: [...options.allowedHttpOrigins] }
          : {}),
        layers: items,
      });
      recordDiagnostic("place", "layer_stack_placed", {
        path: "companion_atomic",
        layers: items.length,
        prepareMs: res.prepareMs ?? 0,
        psMs: res.psMs ?? 0,
        totalMs: Date.now() - tTotal,
      });
      return res.groupId;
    } finally {
      for (const file of tempFiles) await removeImageTempFile(file);
    }
  }

  const files: Awaited<ReturnType<typeof downloadLayerFile>>[] = [];
  const tStart = Date.now();
  try {
    const downloaded = await mapWithConcurrency(
      outputs,
      LAYER_DOWNLOAD_CONCURRENCY,
      async (layer) => {
        const f = await downloadLayerFile(layer.url, layer.format, isCancelled, {
          allowedHttpOrigins: options?.allowedHttpOrigins,
        });
        files.push(f);
        return f;
      },
    );
    files.length = 0;
    files.push(...downloaded);
    const downloadMs = Date.now() - tStart;
    checkCancelled();
    const tPs = Date.now();
    const groupId = await runInModal(resolvedGroupName, async (context) => {
      const target = app.documents.find((doc) => doc.id === source.documentId);
      if (!target) throw new Error("原文档已关闭，无法导入图层");
      if (
        !source.scopeBounds &&
        (target.width !== source.width || target.height !== source.height)
      )
        throw new Error("原文档尺寸已改变，无法按原位置导入图层");
      const previous = app.activeDocument;
      const history = requireHistoryControl(context);
      const suspension = await history.suspendHistory({
        documentID: target.id,
        name: resolvedGroupName,
      });
      let historyClosed = false;
      try {
        app.activeDocument = target;
        if (app.activeDocument?.id !== target.id) {
          throw new Error("无法切换到目标文档");
        }
          const topLayer = target.layers[0];
          const group = await target.createLayerGroup({
            name: resolvedGroupName,
          });
          if (!group) throw new Error("无法创建图层组");
          await nestLayerInArtboardOrTop(target, group as never, {
            preferredArtboardId: source.artboardId,
            referenceBounds: source.scopeBounds,
            fallbackTopLayer: topLayer as never,
          });
          group.blendMode = constants.BlendMode.NORMAL;
          let previousLayer: Awaited<ReturnType<typeof group.duplicate>> = null;
          for (let index = 0; index < files.length; index++) {
            checkCancelled();
            const layer = outputs[index];
            const placement = placements[index];
            const hasDeclaredNativeSize = layer.width > 0 && layer.height > 0;
            let imported: Awaited<ReturnType<typeof group.duplicate>> = null;
            let placedViaEvent = false;

            if (canPlaceFileDirectly()) {
              try {
                const placed = await placeFileAsSmartObjectLayer({
                  target,
                  file: files[index],
                  bounds: {
                    left: placement.left,
                    top: placement.top,
                    width: placement.width,
                    height: placement.height,
                  },
                  ...(hasDeclaredNativeSize
                    ? {
                        expectedNativeSize: {
                          width: layer.width,
                          height: layer.height,
                        },
                        expectedNativeSizeErrorMessage: `图层 ${index} 的实际尺寸与返回数据不一致`,
                      }
                    : {}),
                });
                imported = placed.layer;
                placedViaEvent = true;
              } catch (placeErr) {
                if (placeErr instanceof PlacedLayerValidationError) {
                  throw new Error(placeErr.message);
                }
                console.warn(
                  `[layer-stack] placeEvent unavailable for layer ${index}, falling back to app.open:`,
                  placeErr,
                );
              }
            }

            if (placedViaEvent && imported) {
              imported.name =
                layer.name?.slice(0, 200) ||
                (layer.role === "base" ? "底图" : `图层 ${index}`);
              imported.blendMode = constants.BlendMode.NORMAL;
              imported.opacity = 100;
              imported.visible = true;
              await imported.move(
                group,
                constants.ElementPlacement.PLACEINSIDE,
              );
              if (previousLayer)
                await imported.move(
                  previousLayer,
                  constants.ElementPlacement.PLACEBEFORE,
                );
              previousLayer = imported;
              continue;
            }

            const image = await app.open(files[index]);
            try {
              if (
                hasDeclaredNativeSize &&
                (image.width !== layer.width || image.height !== layer.height)
              )
                throw new Error(`图层 ${index} 的实际尺寸与返回数据不一致`);
              await image.resizeImage(placement.width, placement.height);
              const original = image.layers[0];
              if (!original) throw new Error(`图层 ${index} 没有可导入的像素`);
              const originalBounds = original.bounds;
              imported = await original.duplicate(target);
              if (!imported) throw new Error(`图层 ${index} 导入失败`);
              app.activeDocument = target;
              imported.name =
                layer.name?.slice(0, 200) ||
                (layer.role === "base" ? "底图" : `图层 ${index}`);
              imported.blendMode = constants.BlendMode.NORMAL;
              imported.opacity = 100;
              imported.visible = true;
              await imported.move(
                group,
                constants.ElementPlacement.PLACEINSIDE,
              );
              if (previousLayer)
                await imported.move(
                  previousLayer,
                  constants.ElementPlacement.PLACEBEFORE,
                );
              // Align by the resized image canvas, retaining transparent padding inside each PNG.
              const bounds = imported.bounds;
              if (
                hasNonEmptyBounds(originalBounds) &&
                hasNonEmptyBounds(bounds)
              ) {
                const dx = placement.left + originalBounds.left - bounds.left;
                const dy = placement.top + originalBounds.top - bounds.top;
                if (dx !== 0 || dy !== 0) {
                  await imported.translate(dx, dy);
                }
              }
              previousLayer = imported;
            } finally {
              try {
                await image.closeWithoutSaving();
              } catch {
                // Preserve original error if temporary image already closed.
              }
            }
          }
          checkCancelled();
          await history.resumeHistory(suspension, true);
          historyClosed = true;
          return group.id;
        } catch (error) {
          if (!historyClosed) {
            try {
              await history.resumeHistory(suspension, false);
            } catch {
              // Preserve the original error if history rollback fails.
            }
            historyClosed = true;
          }
          throw error;
        } finally {
          if (previous && app.documents.find((doc) => doc.id === previous.id))
            app.activeDocument = previous;
        }
      });
    recordDiagnostic("place", "layer_stack_placed", {
      path: "uxp_modal",
      layers: files.length,
      downloadMs,
      psMs: Date.now() - tPs,
      totalMs: Date.now() - tStart,
    });
    return groupId;
  } finally {
    for (const file of files) await removeImageTempFile(file);
  }
}

/**
 * Generalized atomic layer-group importer supporting blend modes, opacity,
 * visibility, explicit placement bounds (preserving transparent canvas padding),
 * and optional grayscale user masks via Photoshop Imaging API.
 */
export async function importCompositeLayerStack(
  options: ImportCompositeLayerStackOptions,
): Promise<number> {
  const {
    documentId,
    groupName,
    sourceSize,
    layers,
    allowedHttpOrigins,
    isCancelled = () => false,
  } = options;

  if (!layers.length) {
    throw new Error("Invalid layer stack: no layers provided");
  }

  const ordered = [...layers].sort((a, b) => a.zIndex - b.zIndex);
  const checkCancelled = () => {
    if (isCancelled()) throw new Error("Cancelled");
  };

  const desktopPlaceStack = getDesktopPlaceLayerStack();
  if (desktopPlaceStack) {
    const tTotal = Date.now();
    const tempFiles: Array<Awaited<ReturnType<typeof downloadLayerFile>>> = [];
    try {
      checkCancelled();
      const targetDoc =
        documentId != null
          ? app.documents.find((doc) => doc.id === documentId)
          : app.activeDocument;
      if (!targetDoc) throw new Error("原文档已关闭，无法导入图层");
      let checkDocSize = true;
      if (
        targetDoc.width !== sourceSize.width ||
        targetDoc.height !== sourceSize.height
      ) {
        const abCtx = await queryArtboardContext(targetDoc.id).catch(() => null);
        if (!abCtx?.isArtboardDocument) {
          throw new Error("原文档尺寸已改变，无法按原位置导入图层");
        }
        checkDocSize = false;
      }

      const items = await mapWithConcurrency(
        ordered,
        LAYER_DOWNLOAD_CONCURRENCY,
        async (layerSpec, index): Promise<DesktopPlaceLayerStackItem> => {
          checkCancelled();
          const placementBounds = layerSpec.bounds ?? {
            left: 0,
            top: 0,
            right: sourceSize.width,
            bottom: sourceSize.height,
            width: sourceSize.width,
            height: sourceSize.height,
          };
          const targetWidth = Math.max(1, Math.round(placementBounds.width));
          const targetHeight = Math.max(1, Math.round(placementBounds.height));
          const layerExt =
            layerSpec.format === "svg"
              ? "svg"
              : inferImageExtension(layerSpec.url);
          const isVectorLayer = layerSpec.format === "svg" || layerExt === "svg";
          const localAssetFile =
            extractCompanionLocalAssetFile(layerSpec.url) ?? undefined;
          let imageUrl: string | undefined;
          let imagePath: string | undefined;

          if (!localAssetFile) {
            if (
              /^https:\/\//i.test(layerSpec.url) ||
              /^http:\/\//i.test(layerSpec.url)
            ) {
              imageUrl = layerSpec.url;
            } else {
              const f = await downloadLayerFile(
                layerSpec.url,
                layerExt,
                isCancelled,
                { allowedHttpOrigins },
              );
              tempFiles.push(f);
              imagePath = (f as { nativePath?: string }).nativePath;
            }
          }

          return {
            name: layerSpec.name?.slice(0, 200) || `图层 ${index + 1}`,
            ...(localAssetFile ? { localAssetFile } : {}),
            ...(imageUrl ? { imageUrl } : {}),
            ...(imagePath ? { imagePath } : {}),
            extension: layerExt,
            bounds: [
              placementBounds.left,
              placementBounds.top,
              placementBounds.left + targetWidth,
              placementBounds.top + targetHeight,
            ],
            fitMode: isVectorLayer ? "contain" : "exact",
            blendMode: layerSpec.blendMode || "normal",
            opacity:
              layerSpec.opacity !== undefined
                ? Math.max(0, Math.min(100, layerSpec.opacity))
                : 100,
            visible: layerSpec.visible ?? true,
            ...(layerSpec.maskData
              ? {
                  maskBase64: uint8ArrayToBase64(layerSpec.maskData.data),
                  maskWidth: layerSpec.maskData.width,
                  maskHeight: layerSpec.maskData.height,
                  maskBounds: [
                    placementBounds.left,
                    placementBounds.top,
                    placementBounds.left + targetWidth,
                    placementBounds.top + targetHeight,
                  ] as [number, number, number, number],
                }
              : {}),
          };
        },
      );
      checkCancelled();

      const res = await desktopPlaceStack({
        documentId: targetDoc.id,
        groupName: groupName?.slice(0, 200) || "ComfyUI 图层组",
        checkDocSize,
        expectedDocWidth: sourceSize.width,
        expectedDocHeight: sourceSize.height,
        ...(allowedHttpOrigins?.length
          ? { allowedHttpOrigins: [...allowedHttpOrigins] }
          : {}),
        layers: items,
      });
      recordDiagnostic("place", "layer_stack_placed", {
        path: "companion_composite_atomic",
        layers: items.length,
        prepareMs: res.prepareMs ?? 0,
        psMs: res.psMs ?? 0,
        totalMs: Date.now() - tTotal,
      });
      return res.groupId;
    } finally {
      for (const file of tempFiles) await removeImageTempFile(file);
    }
  }

  const files: Array<Awaited<ReturnType<typeof downloadLayerFile>>> = [];
  try {
    checkCancelled();
    const downloaded = await mapWithConcurrency(
      ordered,
      LAYER_DOWNLOAD_CONCURRENCY,
      async (layer) => {
        const f = await downloadLayerFile(
          layer.url,
          layer.format === "svg" ? "svg" : inferImageExtension(layer.url),
          isCancelled,
          { allowedHttpOrigins },
        );
        files.push(f);
        return f;
      },
    );
    files.length = 0;
    files.push(...downloaded);
    checkCancelled();

    return await runInModal("Import ComfyUI Layer Stack", async (context) => {
      const target =
        documentId != null
          ? app.documents.find((doc) => doc.id === documentId)
          : app.activeDocument;
      if (!target) throw new Error("原文档已关闭，无法导入图层");
      if (
        target.width !== sourceSize.width ||
        target.height !== sourceSize.height
      ) {
        const abCtx = await queryArtboardContext(target.id).catch(() => null);
        if (!abCtx?.isArtboardDocument) {
          throw new Error("原文档尺寸已改变，无法按原位置导入图层");
        }
      }

      const previous = app.activeDocument;
      const history = requireHistoryControl(context);
      const suspension = await history.suspendHistory({
        documentID: target.id,
        name: groupName?.slice(0, 200) || "ComfyUI 图层组",
      });
      let historyClosed = false;

      try {
        app.activeDocument = target;
        if (app.activeDocument?.id !== target.id) {
          throw new Error("无法切换到目标文档");
        }
        const topLayer = target.layers[0];
        const group = await target.createLayerGroup({
          name: groupName?.slice(0, 200) || "ComfyUI Layers",
        });
        if (!group) throw new Error("无法创建图层组");
        await nestLayerInArtboardOrTop(target, group as never, {
          referenceBounds: ordered[0]?.bounds,
          fallbackTopLayer: topLayer as never,
        });
        group.blendMode = resolvePhotoshopBlendMode("normal");

        let previousLayer: Awaited<ReturnType<typeof group.duplicate>> = null;
        for (let index = 0; index < files.length; index++) {
          checkCancelled();
          const layerSpec = ordered[index];
          const placementBounds = layerSpec.bounds ?? {
            left: 0,
            top: 0,
            right: sourceSize.width,
            bottom: sourceSize.height,
            width: sourceSize.width,
            height: sourceSize.height,
          };
          const targetWidth = Math.max(1, Math.round(placementBounds.width));
          const targetHeight = Math.max(1, Math.round(placementBounds.height));

          const layerExt = inferImageExtension(layerSpec.url);
          const downloadedFile = files[index] as { name?: string };
          const isVectorLayer =
            layerSpec.format === "svg" ||
            layerExt === "svg" ||
            Boolean(downloadedFile?.name?.toLowerCase().endsWith(".svg"));
          let imported: Awaited<ReturnType<typeof group.duplicate>> = null;
          let placedViaEvent = false;
          if (canPlaceFileDirectly()) {
            try {
              const placed = await placeFileAsSmartObjectLayer({
                target,
                file: files[index],
                bounds: {
                  left: placementBounds.left,
                  top: placementBounds.top,
                  width: targetWidth,
                  height: targetHeight,
                },
                fitMode: isVectorLayer ? "contain" : "exact",
                allowBoundsFallback: isVectorLayer,
              });
              imported = placed.layer;
              placedViaEvent = true;
            } catch (placeErr) {
              if (isVectorLayer) {
                throw placeErr;
              }
              console.warn(
                `[layer-stack] placeEvent unavailable for composite layer ${index}, falling back to app.open:`,
                placeErr,
              );
            }
          }
          if (!placedViaEvent && isVectorLayer) {
            throw new Error(
              "Photoshop placeEvent is required to place SVG vector layers without rasterization",
            );
          }

          if (placedViaEvent && imported) {
            imported.name =
              layerSpec.name?.slice(0, 200) || `图层 ${index + 1}`;
            imported.blendMode = resolvePhotoshopBlendMode(layerSpec.blendMode);
            imported.opacity =
              layerSpec.opacity !== undefined
                ? Math.max(0, Math.min(100, layerSpec.opacity))
                : 100;
            imported.visible = layerSpec.visible ?? true;

            await imported.move(group, constants.ElementPlacement.PLACEINSIDE);
            if (previousLayer) {
              await imported.move(
                previousLayer,
                constants.ElementPlacement.PLACEBEFORE,
              );
            }

            if (layerSpec.maskData) {
              await applyMaskToImportedLayer(
                target.id,
                target.width,
                target.height,
                imported.id,
                layerSpec.maskData,
                {
                  left: placementBounds.left,
                  top: placementBounds.top,
                  width: targetWidth,
                  height: targetHeight,
                },
              );
            }

            previousLayer = imported;
            continue;
          }

          const image = await app.open(files[index]);
          try {
            if (image.width !== targetWidth || image.height !== targetHeight) {
              await image.resizeImage(targetWidth, targetHeight);
            }
            const original = image.layers[0];
            if (!original) throw new Error(`图层 ${index} 没有可导入的像素`);
            const originalBounds = original.bounds;
            imported = await original.duplicate(target);
            if (!imported) throw new Error(`图层 ${index} 导入失败`);

            app.activeDocument = target;
            imported.name =
              layerSpec.name?.slice(0, 200) || `图层 ${index + 1}`;
            imported.blendMode = resolvePhotoshopBlendMode(layerSpec.blendMode);
            imported.opacity =
              layerSpec.opacity !== undefined
                ? Math.max(0, Math.min(100, layerSpec.opacity))
                : 100;
            imported.visible = layerSpec.visible ?? true;

            await imported.move(group, constants.ElementPlacement.PLACEINSIDE);
            if (previousLayer) {
              await imported.move(
                previousLayer,
                constants.ElementPlacement.PLACEBEFORE,
              );
            }

            const importedBounds = imported.bounds;
            if (
              hasNonEmptyBounds(originalBounds) &&
              hasNonEmptyBounds(importedBounds)
            ) {
              const dx =
                placementBounds.left +
                originalBounds.left -
                importedBounds.left;
              const dy =
                placementBounds.top +
                originalBounds.top -
                importedBounds.top;
              if (dx !== 0 || dy !== 0) {
                await imported.translate(dx, dy);
              }
            }

            if (layerSpec.maskData) {
              await applyMaskToImportedLayer(
                target.id,
                target.width,
                target.height,
                imported.id,
                layerSpec.maskData,
                {
                  left: placementBounds.left,
                  top: placementBounds.top,
                  width: targetWidth,
                  height: targetHeight,
                },
              );
            }

            previousLayer = imported;
          } finally {
            try {
              await image.closeWithoutSaving();
            } catch {
              // Preserve original error if temporary image already closed.
            }
          }
        }

        checkCancelled();
        await history.resumeHistory(suspension, true);
        historyClosed = true;
        return group.id;
      } catch (error) {
        if (!historyClosed) {
          try {
            await history.resumeHistory(suspension, false);
          } catch {
            // Preserve the original error if history rollback fails.
          }
          historyClosed = true;
        }
        throw error;
      } finally {
        if (previous && app.documents.find((doc) => doc.id === previous.id)) {
          app.activeDocument = previous;
        }
      }
    });
  } finally {
    for (const file of files) await removeImageTempFile(file);
  }
}
