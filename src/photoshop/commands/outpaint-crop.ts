import { action, app, imaging } from "../host";
import { runInModal } from "../modal";
import { assertBatchPlaySucceeded } from "../batch-play/result";
import {
  editArtboardBoundsDescriptor,
  selectLayerByIdDescriptor,
} from "../batch-play/artboard";
import { queryArtboardContext } from "../queries/artboards";
import type { ArtboardBounds } from "../../core/types/artboard";
import {
  makeOutpaintRect,
  type OutpaintExpansion,
  type OutpaintRect,
  type PsCropBoundsDescriptor,
  type PsCropCoordInput,
  type PsUnitValue,
} from "../../core/outpaint";
import { resampleGrayscaleMask } from "../../tools/erase/geometry";

type PsDoc = NonNullable<typeof app.activeDocument>;

interface HistoryControl {
  suspendHistory(options: {
    documentID: number;
    name: string;
  }): Promise<number>;
  resumeHistory(suspensionID: number, commit: boolean): Promise<void>;
}

export interface OutpaintCanvasContext {
  documentId: number;
  documentName: string;
  width: number;
  height: number;
  resolution: number;
  isArtboard: boolean;
  activeArtboardId: number | null;
  activeArtboardName: string | null;
  activeArtboardRect: ArtboardBounds | null;
  workingWidth: number;
  workingHeight: number;
  historyCount: number;
}

/**
 * Raw payload forwarded from Photoshop's `crop` notification listener along with
 * the pre-crop document snapshot so `computeExpansionFromCropDescriptor` in
 * `src/core/outpaint` can compute exact pixel expansion with zero duplicated unit math.
 */
export interface OutpaintCropCommittedEvent {
  documentId: number;
  /** Raw `descriptor.to` compatible with `computeExpansionFromCropDescriptor`. */
  to: PsCropBoundsDescriptor | null;
  /** Raw `descriptor.angle` field from Photoshop's crop notification. */
  angle: number | PsUnitValue | null;
  /** Numeric angle value (degrees) extracted from `angle` when present. */
  angleDeg?: number;
  /** Full raw descriptor for diagnostics or custom callers. */
  rawDescriptor: Record<string, unknown> | null;
  prevWidth: number;
  prevHeight: number;
  resolution: number;
  isArtboard: boolean;
  activeArtboardId: number | null;
  activeArtboardRect: ArtboardBounds | null;
  nextWidth: number;
  nextHeight: number;
  deleteCroppedPixels?: boolean;
  /** Cumulative original image rect inside the latest canvas after 1 or more commits. */
  cumulativeOriginalRect?: OutpaintRect;
  /** 1-based count of crop commits captured during this session. */
  commitCount?: number;
}

export type OutpaintCropCommittedCallback = (
  event: OutpaintCropCommittedEvent,
) => void | Promise<void>;

export interface OutpaintCropSessionHandle {
  documentId: number;
  prevToolId: string | null;
  prevWidth: number;
  prevHeight: number;
  resolution: number;
  isArtboard: boolean;
  activeArtboardId: number | null;
  activeArtboardRect: ArtboardBounds | null;
  historyCount: number;
}

export interface StartOutpaintCropSessionOptions {
  documentId?: number;
}

export interface CancelOutpaintCropSessionOptions {
  /** Undo the committed crop step(s) captured during this session when true. */
  revertCropHistory?: boolean;
  /** Override previous tool ID if caller tracks it externally. */
  prevToolId?: string | null;
}

export interface ExpandCanvasForOutpaintOptions {
  documentId: number;
  expansion: OutpaintExpansion;
  isArtboard?: boolean;
  activeArtboardId?: number | null;
  activeArtboardRect?: ArtboardBounds | null;
  historyName?: string;
  /** Optional already-open modal context to avoid nested `executeAsModal`. */
  executionContext?: unknown;
}

export interface ExpandCanvasForOutpaintResult {
  documentId: number;
  isArtboard: boolean;
  artboardId: number | null;
  previousBounds: ArtboardBounds;
  expandedBounds: ArtboardBounds;
  /** Exact rect of the pre-expansion canvas/artboard inside post-expansion coordinates. */
  originalRectInExpanded: ArtboardBounds;
  expansion: OutpaintExpansion;
  expanded: boolean;
}

export interface OutpaintMaskBounds {
  left: number;
  top: number;
  width: number;
  height: number;
  right?: number;
  bottom?: number;
}

export interface WriteOutpaintInwardMaskOptions {
  documentId: number;
  layerId: number;
  maskData: Uint8Array;
  width: number;
  height: number;
  bounds?: OutpaintMaskBounds | null;
  executionContext?: unknown;
}

interface ActiveCropSession {
  documentId: number;
  prevToolId: string | null;
  /** Initial canvas dimensions when the crop session started. */
  prevWidth: number;
  prevHeight: number;
  /** Live canvas dimensions after the most recent committed crop. */
  currentWidth: number;
  currentHeight: number;
  /** Current canvas bounds expressed in the initial document's pixel coordinate frame. */
  cumulativeCropRect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  };
  /** Cumulative position of the original image inside the latest target canvas. */
  cumulativeOriginalRect: OutpaintRect;
  resolution: number;
  isArtboard: boolean;
  activeArtboardId: number | null;
  activeArtboardRect: ArtboardBounds | null;
  historyCount: number;
  activeHistoryState: unknown;
  cropCommitted: boolean;
  commitCount: number;
  listener: (event: string, descriptor?: Record<string, unknown>) => void;
}

let activeCropSession: ActiveCropSession | null = null;

function findDocument(documentId?: number): PsDoc | null {
  return documentId != null
    ? (app.documents.find((candidate) => candidate.id === documentId) ?? null)
    : (app.activeDocument ?? null);
}

function restoreActiveDocument(
  previous: PsDoc | null | undefined,
  currentId: number,
): void {
  if (
    previous &&
    previous.id !== currentId &&
    app.documents.find((candidate) => candidate.id === previous.id)
  ) {
    app.activeDocument = previous;
  }
}

function readDocumentResolution(doc: PsDoc): number {
  try {
    const raw = (doc as unknown as { resolution?: unknown }).resolution;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return raw;
    }
  } catch {
    // Fallback to standard 72 PPI when host omits resolution.
  }
  return 72;
}

function readDocumentHistoryCount(doc: PsDoc): number {
  try {
    const states = (doc as unknown as { historyStates?: ArrayLike<unknown> })
      .historyStates;
    if (states && typeof states.length === "number" && states.length >= 0) {
      return states.length;
    }
  } catch {
    // Ignore when historyStates is unavailable in tests or restricted states.
  }
  return 0;
}

function readActiveHistoryState(doc: PsDoc): unknown {
  try {
    return (
      (doc as unknown as { activeHistoryState?: unknown }).activeHistoryState ??
      null
    );
  } catch {
    return null;
  }
}

function findMatchingHistoryState(doc: PsDoc, target: unknown): unknown | null {
  if (target == null) return null;
  try {
    const states = (doc as unknown as { historyStates?: ArrayLike<unknown> })
      .historyStates;
    if (!states || typeof states.length !== "number") return null;
    for (let i = 0; i < states.length; i += 1) {
      if (states[i] === target) return states[i];
    }
    // Companion ps-shim rebuilds proxy wrapper objects (`{ index }`) on every state sync,
    // so fall back to matching stable `id` or `index` when strict reference identity differs.
    if (typeof target === "object") {
      const targetRec = target as { id?: unknown; index?: unknown };
      if (typeof targetRec.id === "number") {
        for (let i = 0; i < states.length; i += 1) {
          const item = states[i] as { id?: unknown } | null;
          if (item && item.id === targetRec.id) return states[i];
        }
      }
      if (
        typeof targetRec.index === "number" &&
        targetRec.index >= 0 &&
        targetRec.index < states.length
      ) {
        const candidate = states[targetRec.index] as { index?: unknown } | null;
        if (candidate && candidate.index === targetRec.index) {
          return states[targetRec.index];
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function getOptionalHistoryControl(
  executionContext: unknown,
): HistoryControl | null {
  const hc = (
    executionContext as { hostControl?: Partial<HistoryControl> } | undefined
  )?.hostControl;
  if (
    !hc ||
    typeof hc.suspendHistory !== "function" ||
    typeof hc.resumeHistory !== "function"
  ) {
    return null;
  }
  return hc as HistoryControl;
}

function normalizeExpansion(expansion: OutpaintExpansion): OutpaintExpansion {
  const clean = (v: number) =>
    Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0;
  return {
    top: clean(expansion.top),
    right: clean(expansion.right),
    bottom: clean(expansion.bottom),
    left: clean(expansion.left),
  };
}

function isPsCropBoundsDescriptor(
  value: unknown,
): value is PsCropBoundsDescriptor {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    r.top !== undefined &&
    r.left !== undefined &&
    r.bottom !== undefined &&
    r.right !== undefined
  );
}

function extractAngleDeg(
  raw: number | PsUnitValue | null,
): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (raw && typeof raw === "object") {
    const num = raw._value ?? raw.value;
    if (typeof num === "number" && Number.isFinite(num)) {
      return num;
    }
  }
  return undefined;
}

function parseCropCoordInputToPx(
  input: PsCropCoordInput,
  docResolutionDpi: number,
): number | null {
  if (typeof input === "number") {
    return Number.isFinite(input) ? input : null;
  }
  if (!input || typeof input !== "object") return null;
  const value = input._value ?? input.value;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const unit = input._unit ?? input.unit;
  if (unit === undefined || unit === "pixelsUnit") return value;
  if (unit === "distanceUnit") return value * (docResolutionDpi / 72);
  return null;
}

function computeCumulativeOriginalRect(
  initialW: number,
  initialH: number,
  cumRect: { left: number; top: number; right: number; bottom: number },
): OutpaintRect {
  const cL = Math.round(cumRect.left);
  const cT = Math.round(cumRect.top);
  const cR = Math.round(cumRect.right);
  const cB = Math.round(cumRect.bottom);
  const keptL = Math.max(0, cL);
  const keptT = Math.max(0, cT);
  const keptR = Math.min(initialW, cR);
  const keptB = Math.min(initialH, cB);
  if (keptR <= keptL || keptB <= keptT) {
    return makeOutpaintRect(0, 0, 0, 0);
  }
  return makeOutpaintRect(
    keptL - cL,
    keptT - cT,
    keptR - cL,
    keptB - cT,
  );
}

function detachCropListener(session: ActiveCropSession): void {
  try {
    action.removeNotificationListener?.(
      ["crop"],
      session.listener as unknown as Parameters<
        typeof action.removeNotificationListener
      >[1],
    );
  } catch (err) {
    console.warn("[Outpaint] Failed to detach crop notification listener:", err);
  }
}

/**
 * Pure builder for the non-destructive Photoshop `crop` batchPlay descriptor
 * that expands a flat document outward without deleting pixels (`delete: false`,
 * `pixelsUnit`), preserving locked Background layers and 8/16-bit depth.
 */
export function buildNonDestructiveOutpaintCropDescriptor(
  origWidth: number,
  origHeight: number,
  expansion: OutpaintExpansion,
) {
  const safeW = Math.max(1, Math.round(origWidth));
  const safeH = Math.max(1, Math.round(origHeight));
  const clean = normalizeExpansion(expansion);
  return {
    _obj: "crop",
    to: {
      _obj: "rectangle",
      top: { _unit: "pixelsUnit", _value: -clean.top },
      left: { _unit: "pixelsUnit", _value: -clean.left },
      bottom: { _unit: "pixelsUnit", _value: safeH + clean.bottom },
      right: { _unit: "pixelsUnit", _value: safeW + clean.right },
    },
    angle: { _unit: "angleUnit", _value: 0 },
    delete: false,
    _isCommand: true,
    _options: { dialogOptions: "dontDisplay" },
  };
}

/**
 * Query active (or target) document dimensions, DPI resolution, and Artboard
 * status/rect for real-time Outpaint panel previews and multi-artboard routing.
 */
export async function queryOutpaintCanvasContext(
  documentId?: number,
): Promise<OutpaintCanvasContext | null> {
  const doc = findDocument(documentId);
  if (!doc) return null;

  const width = Math.max(1, Math.round(Number(doc.width) || 1));
  const height = Math.max(1, Math.round(Number(doc.height) || 1));
  const resolution = readDocumentResolution(doc);
  const historyCount = readDocumentHistoryCount(doc);

  const artboardCtx = await queryArtboardContext(doc.id).catch(() => ({
    isArtboardDocument: false,
    artboards: [],
    activeArtboard: null,
  }));
  const activeArtboard =
    artboardCtx.isArtboardDocument && artboardCtx.activeArtboard
      ? artboardCtx.activeArtboard
      : null;

  return {
    documentId: doc.id,
    documentName: typeof doc.title === "string" ? doc.title : "",
    width,
    height,
    resolution,
    isArtboard: artboardCtx.isArtboardDocument,
    activeArtboardId: activeArtboard ? activeArtboard.id : null,
    activeArtboardName: activeArtboard ? activeArtboard.name : null,
    activeArtboardRect: activeArtboard ? { ...activeArtboard.bounds } : null,
    workingWidth: activeArtboard ? activeArtboard.bounds.width : width,
    workingHeight: activeArtboard ? activeArtboard.bounds.height : height,
    historyCount,
  };
}

/** Restore the previously active Photoshop tool captured before a crop session. */
export async function restorePreviousTool(
  prevToolId: string | null,
): Promise<void> {
  if (!prevToolId) return;
  await runInModal("Restore Previous Tool", async () => {
    try {
      await action.batchPlay(
        [{ _obj: "select", _target: [{ _ref: prevToolId }], _isCommand: true }],
        { synchronousExecution: true },
      );
    } catch (error) {
      console.warn(
        `[Outpaint] Failed to restore previous tool '${prevToolId}':`,
        error,
      );
    }
  });
}

/**
 * Snapshot the current tool and target document baseline, switch Photoshop to
 * `cropTool`, and attach a scoped `["crop"]` notification listener that forwards
 * raw `descriptor.to` / `descriptor.angle` and pre-crop metrics to `onCropCommitted`.
 */
export async function startOutpaintCropSession(
  onCropCommitted: OutpaintCropCommittedCallback,
  options: StartOutpaintCropSessionOptions = {},
): Promise<OutpaintCropSessionHandle> {
  if (activeCropSession) {
    detachCropListener(activeCropSession);
    activeCropSession = null;
  }

  const canvasCtx = await queryOutpaintCanvasContext(options.documentId);
  if (!canvasCtx) {
    throw new Error("No active document");
  }

  let prevToolId: string | null = null;
  let activeHistoryState: unknown = null;
  let historyCount = canvasCtx.historyCount;

  await runInModal("Start Outpaint Crop Session", async () => {
    const doc = findDocument(canvasCtx.documentId);
    if (!doc) {
      throw new Error("Target document is not open");
    }
    if (app.activeDocument?.id !== doc.id) {
      app.activeDocument = doc;
    }

    prevToolId = app.currentTool?.id || null;
    historyCount = readDocumentHistoryCount(doc);
    activeHistoryState = readActiveHistoryState(doc);

    const results = await action.batchPlay(
      [{ _obj: "select", _target: [{ _ref: "cropTool" }], _isCommand: true }],
      { synchronousExecution: true },
    );
    if (Array.isArray(results) && results.length > 0) {
      assertBatchPlaySucceeded(results, {
        fallbackMessage: "Failed to activate Photoshop crop tool",
      });
    }
  });

  const session: ActiveCropSession = {
    documentId: canvasCtx.documentId,
    prevToolId,
    prevWidth: canvasCtx.width,
    prevHeight: canvasCtx.height,
    currentWidth: canvasCtx.width,
    currentHeight: canvasCtx.height,
    cumulativeCropRect: {
      left: 0,
      top: 0,
      right: canvasCtx.width,
      bottom: canvasCtx.height,
    },
    cumulativeOriginalRect: makeOutpaintRect(
      0,
      0,
      canvasCtx.width,
      canvasCtx.height,
    ),
    resolution: canvasCtx.resolution,
    isArtboard: canvasCtx.isArtboard,
    activeArtboardId: canvasCtx.activeArtboardId,
    activeArtboardRect: canvasCtx.activeArtboardRect,
    historyCount,
    activeHistoryState,
    cropCommitted: false,
    commitCount: 0,
    listener: (event: string, descriptor?: Record<string, unknown>) => {
      if (event !== "crop" || activeCropSession !== session) return;
      const liveDoc = app.activeDocument;
      if (liveDoc && liveDoc.id !== session.documentId) return;

      session.cropCommitted = true;
      session.commitCount += 1;

      const rawTo =
        descriptor && isPsCropBoundsDescriptor(descriptor.to)
          ? descriptor.to
          : null;
      const rawAngle =
        descriptor &&
        (typeof descriptor.angle === "number" ||
          (typeof descriptor.angle === "object" && descriptor.angle !== null))
          ? (descriptor.angle as number | PsUnitValue)
          : null;
      const angleDeg = extractAngleDeg(rawAngle);
      const isRotated =
        angleDeg !== undefined && Math.abs(angleDeg) > 0.01;

      let effectiveTo: PsCropBoundsDescriptor | null = rawTo;
      let nextWidth = Math.max(
        1,
        Math.round(Number(liveDoc?.width) || session.currentWidth),
      );
      let nextHeight = Math.max(
        1,
        Math.round(Number(liveDoc?.height) || session.currentHeight),
      );

      if (!isRotated && rawTo) {
        const stepLeft = parseCropCoordInputToPx(rawTo.left, session.resolution);
        const stepTop = parseCropCoordInputToPx(rawTo.top, session.resolution);
        const stepRight = parseCropCoordInputToPx(
          rawTo.right,
          session.resolution,
        );
        const stepBottom = parseCropCoordInputToPx(
          rawTo.bottom,
          session.resolution,
        );
        if (
          stepLeft !== null &&
          stepTop !== null &&
          stepRight !== null &&
          stepBottom !== null &&
          stepRight > stepLeft &&
          stepBottom > stepTop
        ) {
          const nextCum = {
            left: session.cumulativeCropRect.left + stepLeft,
            top: session.cumulativeCropRect.top + stepTop,
            right: session.cumulativeCropRect.left + stepRight,
            bottom: session.cumulativeCropRect.top + stepBottom,
          };
          session.cumulativeCropRect = nextCum;
          session.currentWidth = Math.max(
            1,
            Math.round(nextCum.right - nextCum.left),
          );
          session.currentHeight = Math.max(
            1,
            Math.round(nextCum.bottom - nextCum.top),
          );
          session.cumulativeOriginalRect = computeCumulativeOriginalRect(
            session.prevWidth,
            session.prevHeight,
            nextCum,
          );
          nextWidth = Math.max(
            1,
            Math.round(Number(liveDoc?.width) || session.currentWidth),
          );
          nextHeight = Math.max(
            1,
            Math.round(Number(liveDoc?.height) || session.currentHeight),
          );
          // On the first commit, rawTo is already expressed in initial document space.
          // On subsequent commits, emit cumulative pixelsUnit bounds relative to initial
          // dimensions so downstream planners compute exact total expansion & originalRect.
          if (session.commitCount > 1) {
            effectiveTo = {
              top: { _unit: "pixelsUnit", _value: Math.round(nextCum.top) },
              left: { _unit: "pixelsUnit", _value: Math.round(nextCum.left) },
              bottom: {
                _unit: "pixelsUnit",
                _value: Math.round(nextCum.bottom),
              },
              right: { _unit: "pixelsUnit", _value: Math.round(nextCum.right) },
            };
          }
        }
      } else if (!isRotated && !rawTo) {
        const dw = nextWidth - session.currentWidth;
        const dh = nextHeight - session.currentHeight;
        const addLeft = Math.floor(dw / 2);
        const addRight = dw - addLeft;
        const addTop = Math.floor(dh / 2);
        const addBottom = dh - addTop;
        const nextCum = {
          left: session.cumulativeCropRect.left - addLeft,
          top: session.cumulativeCropRect.top - addTop,
          right: session.cumulativeCropRect.right + addRight,
          bottom: session.cumulativeCropRect.bottom + addBottom,
        };
        session.cumulativeCropRect = nextCum;
        session.currentWidth = nextWidth;
        session.currentHeight = nextHeight;
        session.cumulativeOriginalRect = computeCumulativeOriginalRect(
          session.prevWidth,
          session.prevHeight,
          nextCum,
        );
      }

      const payload: OutpaintCropCommittedEvent = {
        documentId: session.documentId,
        to: effectiveTo,
        angle: rawAngle,
        ...(angleDeg !== undefined ? { angleDeg } : {}),
        rawDescriptor: descriptor ?? null,
        prevWidth: session.prevWidth,
        prevHeight: session.prevHeight,
        resolution: session.resolution,
        isArtboard: session.isArtboard,
        activeArtboardId: session.activeArtboardId,
        activeArtboardRect: session.activeArtboardRect,
        nextWidth,
        nextHeight,
        cumulativeOriginalRect: { ...session.cumulativeOriginalRect },
        commitCount: session.commitCount,
        ...(typeof descriptor?.delete === "boolean"
          ? { deleteCroppedPixels: descriptor.delete }
          : {}),
      };

      try {
        void Promise.resolve(onCropCommitted(payload)).catch((err) => {
          console.warn("[Outpaint] onCropCommitted callback rejected:", err);
        });
      } catch (err) {
        console.warn("[Outpaint] onCropCommitted callback threw:", err);
      }
    },
  };

  try {
    await action.addNotificationListener?.(
      ["crop"],
      session.listener as unknown as Parameters<
        typeof action.addNotificationListener
      >[1],
    );
    activeCropSession = session;
  } catch (err) {
    await restorePreviousTool(prevToolId).catch(() => undefined);
    throw err;
  }

  return {
    documentId: session.documentId,
    prevToolId: session.prevToolId,
    prevWidth: session.prevWidth,
    prevHeight: session.prevHeight,
    resolution: session.resolution,
    isArtboard: session.isArtboard,
    activeArtboardId: session.activeArtboardId,
    activeArtboardRect: session.activeArtboardRect,
    historyCount: session.historyCount,
  };
}

/**
 * End the active crop session cleanly (detaches listener and optionally restores
 * the user's previous tool) without reverting any committed crop history.
 */
export async function finishOutpaintCropSession(options?: {
  restoreTool?: boolean;
}): Promise<void> {
  const session = activeCropSession;
  activeCropSession = null;
  if (!session) return;
  detachCropListener(session);
  if (options?.restoreTool !== false && session.prevToolId) {
    await restorePreviousTool(session.prevToolId);
  }
}

/**
 * Cancel the active crop session: detach the `crop` notification listener,
 * optionally undo the committed crop step(s) strictly on the session document,
 * and restore the user's previously active tool.
 */
export async function cancelOutpaintCropSession(
  options: CancelOutpaintCropSessionOptions = {},
): Promise<{ revertedHistory: boolean }> {
  const session = activeCropSession;
  activeCropSession = null;
  if (session) {
    detachCropListener(session);
  }

  const toolToRestore = options.prevToolId ?? session?.prevToolId ?? null;
  const shouldRevert = Boolean(
    options.revertCropHistory && session && session.cropCommitted,
  );
  let revertedHistory = false;

  if (shouldRevert && session) {
    await runInModal("Cancel Outpaint Crop Session", async () => {
      const targetDoc = findDocument(session.documentId);
      const previousActive = app.activeDocument;
      if (targetDoc) {
        if (app.activeDocument?.id !== targetDoc.id) {
          app.activeDocument = targetDoc;
        }
        try {
          const matchedHistory =
            session.activeHistoryState != null
              ? findMatchingHistoryState(targetDoc, session.activeHistoryState)
              : null;
          if (matchedHistory != null) {
            (
              targetDoc as unknown as { activeHistoryState: unknown }
            ).activeHistoryState = matchedHistory;
            revertedHistory = true;
          } else {
            const currentHistoryCount = readDocumentHistoryCount(targetDoc);
            const stepsToUndo =
              currentHistoryCount > session.historyCount
                ? Math.min(
                    Math.max(1, session.commitCount),
                    currentHistoryCount - session.historyCount,
                  )
                : currentHistoryCount === 0 && session.historyCount === 0
                  ? Math.max(1, session.commitCount)
                  : 0;
            for (let step = 0; step < stepsToUndo; step += 1) {
              const undoRes = await action.batchPlay(
                [
                  {
                    _obj: "select",
                    _target: [
                      {
                        _ref: "historyState",
                        _enum: "ordinal",
                        _value: "previous",
                      },
                    ],
                    _isCommand: true,
                  },
                ],
                { synchronousExecution: true },
              );
              if (Array.isArray(undoRes) && undoRes.length > 0) {
                assertBatchPlaySucceeded(undoRes, {
                  fallbackMessage: "Failed to revert outpaint crop history",
                });
              }
            }
            revertedHistory = stepsToUndo > 0;
          }
        } finally {
          restoreActiveDocument(previousActive, targetDoc.id);
        }
      }

      if (toolToRestore) {
        try {
          await action.batchPlay(
            [
              {
                _obj: "select",
                _target: [{ _ref: toolToRestore }],
                _isCommand: true,
              },
            ],
            { synchronousExecution: true },
          );
        } catch (err) {
          console.warn(
            `[Outpaint] Failed to restore previous tool '${toolToRestore}':`,
            err,
          );
        }
      }
    });
    return { revertedHistory };
  }

  if (toolToRestore) {
    await restorePreviousTool(toolToRestore);
  }
  return { revertedHistory: false };
}

/**
 * Expand either a standard flat document canvas (via non-destructive `crop`
 * with `delete: false` and `pixelsUnit`) or an Artboard document's active
 * artboard (via `editArtboardBoundsDescriptor`) inside a single atomic
 * `suspendHistory` transaction.
 */
export async function expandCanvasForOutpaint(
  options: ExpandCanvasForOutpaintOptions,
): Promise<ExpandCanvasForOutpaintResult> {
  const expansion = normalizeExpansion(options.expansion);
  const hasExpansion =
    expansion.top > 0 ||
    expansion.right > 0 ||
    expansion.bottom > 0 ||
    expansion.left > 0;

  const runBody = async (
    executionContext: unknown,
  ): Promise<ExpandCanvasForOutpaintResult> => {
    const doc = findDocument(options.documentId);
    if (!doc) {
      throw new Error("Target document is not open");
    }

    const docW = Math.max(1, Math.round(Number(doc.width) || 1));
    const docH = Math.max(1, Math.round(Number(doc.height) || 1));

    const previousActive = app.activeDocument;
    const wasActiveDoc = previousActive?.id === doc.id;
    if (!wasActiveDoc) {
      app.activeDocument = doc;
    }

    const history = getOptionalHistoryControl(executionContext);
    let suspensionId: number | undefined;
    let committed = false;

    try {
      let isArtboard = Boolean(options.isArtboard);
      let artboardId = options.activeArtboardId ?? null;
      let artboardRect = options.activeArtboardRect ?? null;

      if (isArtboard && (artboardId == null || !artboardRect)) {
        const ctx = await queryArtboardContext(doc.id);
        isArtboard = ctx.isArtboardDocument;
        if (ctx.isArtboardDocument && ctx.activeArtboard) {
          artboardId = artboardId ?? ctx.activeArtboard.id;
          artboardRect = artboardRect ?? ctx.activeArtboard.bounds;
        }
      }

      if (!hasExpansion) {
        const currentBounds: ArtboardBounds =
          isArtboard && artboardRect
            ? { ...artboardRect }
            : {
                left: 0,
                top: 0,
                right: docW,
                bottom: docH,
                width: docW,
                height: docH,
              };
        committed = true;
        return {
          documentId: doc.id,
          isArtboard,
          artboardId,
          previousBounds: currentBounds,
          expandedBounds: currentBounds,
          originalRectInExpanded: currentBounds,
          expansion,
          expanded: false,
        };
      }

      if (history) {
        suspensionId = await history.suspendHistory({
          documentID: doc.id,
          name: (options.historyName || "Expand Canvas for Outpaint").slice(
            0,
            200,
          ),
        });
      }

      if (isArtboard) {
        if (artboardId == null || !artboardRect) {
          throw new Error("Active artboard not found for outpaint expansion");
        }
        const prevBounds: ArtboardBounds = {
          left: Math.round(artboardRect.left),
          top: Math.round(artboardRect.top),
          right: Math.round(artboardRect.right),
          bottom: Math.round(artboardRect.bottom),
          width: Math.max(1, Math.round(artboardRect.width)),
          height: Math.max(1, Math.round(artboardRect.height)),
        };
        const nextBounds: ArtboardBounds = {
          left: prevBounds.left - expansion.left,
          top: prevBounds.top - expansion.top,
          right: prevBounds.right + expansion.right,
          bottom: prevBounds.bottom + expansion.bottom,
          width: prevBounds.width + expansion.left + expansion.right,
          height: prevBounds.height + expansion.top + expansion.bottom,
        };

        const selectRes = await action.batchPlay(
          [selectLayerByIdDescriptor(artboardId)],
          { synchronousExecution: true },
        );
        assertBatchPlaySucceeded(selectRes, {
          expectedCount: 1,
          fallbackMessage: "Photoshop failed to select artboard for outpaint",
        });

        const editRes = await action.batchPlay(
          [
            editArtboardBoundsDescriptor(nextBounds, undefined, {
              resize: true,
            }),
          ],
          { synchronousExecution: true },
        );
        assertBatchPlaySucceeded(editRes, {
          expectedCount: 1,
          fallbackMessage: "Photoshop failed to expand artboard bounds",
        });

        // Expanding an artboard can cause Photoshop to pad the internal canvas lazily
        // until the first pixel/export read compacts the document origin back around
        // the union of artboards. Flush compaction now so `actualExpandedBounds` and
        // cached document dimensions match live capture coordinates.
        if (typeof imaging?.getPixels === "function") {
          try {
            const probe = await imaging.getPixels({
              documentID: doc.id,
              sourceBounds: { left: 0, top: 0, right: 1, bottom: 1 },
              componentSize: 8,
            });
            await probe?.imageData?.dispose?.();
            await action
              .batchPlay([selectLayerByIdDescriptor(artboardId)], {
                synchronousExecution: true,
              })
              .catch(() => {});
          } catch {
            // Best-effort compaction probe; post-edit query still reads latest bounds.
          }
        }

        // Re-query live artboard bounds because Photoshop shifts document coordinates
        // whenever an artboard expands into negative left/top coordinates.
        let actualExpandedBounds: ArtboardBounds = nextBounds;
        let verifiedRefreshedBounds: ArtboardBounds | null = null;
        try {
          const postCtx = await queryArtboardContext(doc.id);
          const refreshed =
            postCtx.artboards.find((ab) => ab.id === artboardId) ??
            postCtx.activeArtboard;
          if (refreshed?.bounds) {
            actualExpandedBounds = { ...refreshed.bounds };
            verifiedRefreshedBounds = refreshed.bounds;
          }
        } catch {
          // Fall back to computed nextBounds when post-edit metadata query fails.
        }
        if (
          verifiedRefreshedBounds &&
          (Math.abs(verifiedRefreshedBounds.width - nextBounds.width) > 2 ||
            Math.abs(verifiedRefreshedBounds.height - nextBounds.height) > 2)
        ) {
          throw new Error(
            `Photoshop failed to resize artboard to ${nextBounds.width}x${nextBounds.height} (actual ${verifiedRefreshedBounds.width}x${verifiedRefreshedBounds.height})`,
          );
        }
        const actualOriginalRectInExpanded: ArtboardBounds = {
          left: actualExpandedBounds.left + expansion.left,
          top: actualExpandedBounds.top + expansion.top,
          right: actualExpandedBounds.left + expansion.left + prevBounds.width,
          bottom: actualExpandedBounds.top + expansion.top + prevBounds.height,
          width: prevBounds.width,
          height: prevBounds.height,
        };

        if (history && suspensionId !== undefined) {
          await history.resumeHistory(suspensionId, true);
          suspensionId = undefined;
        }
        committed = true;
        return {
          documentId: doc.id,
          isArtboard: true,
          artboardId,
          previousBounds: prevBounds,
          expandedBounds: actualExpandedBounds,
          originalRectInExpanded: actualOriginalRectInExpanded,
          expansion,
          expanded: true,
        };
      }

      const prevBounds: ArtboardBounds = {
        left: 0,
        top: 0,
        right: docW,
        bottom: docH,
        width: docW,
        height: docH,
      };
      const nextW = docW + expansion.left + expansion.right;
      const nextH = docH + expansion.top + expansion.bottom;
      const expandedBounds: ArtboardBounds = {
        left: 0,
        top: 0,
        right: nextW,
        bottom: nextH,
        width: nextW,
        height: nextH,
      };
      const originalRectInExpanded: ArtboardBounds = {
        left: expansion.left,
        top: expansion.top,
        right: expansion.left + docW,
        bottom: expansion.top + docH,
        width: docW,
        height: docH,
      };

      const cropRes = await action.batchPlay(
        [buildNonDestructiveOutpaintCropDescriptor(docW, docH, expansion)],
        { synchronousExecution: true },
      );
      assertBatchPlaySucceeded(cropRes, {
        expectedCount: 1,
        fallbackMessage: "Photoshop failed to expand canvas for outpaint",
      });

      if (history && suspensionId !== undefined) {
        await history.resumeHistory(suspensionId, true);
        suspensionId = undefined;
      }
      committed = true;
      return {
        documentId: doc.id,
        isArtboard: false,
        artboardId: null,
        previousBounds: prevBounds,
        expandedBounds,
        originalRectInExpanded,
        expansion,
        expanded: true,
      };
    } finally {
      if (!committed && history && suspensionId !== undefined) {
        try {
          await history.resumeHistory(suspensionId, false);
        } catch {
          // Preserve original error on rollback failure.
        }
      }
      if (!wasActiveDoc) {
        restoreActiveDocument(previousActive, doc.id);
      }
    }
  };

  if (options.executionContext !== undefined) {
    return runBody(options.executionContext);
  }
  return runInModal("Expand Canvas for Outpaint", runBody);
}

function resampleAndCropGrayscaleMask(
  maskData: Uint8Array,
  srcW: number,
  srcH: number,
  rawW: number,
  rawH: number,
  cropLeft: number,
  cropTop: number,
  cropW: number,
  cropH: number,
): Uint8Array {
  if (cropLeft === 0 && cropTop === 0 && cropW === rawW && cropH === rawH) {
    return resampleGrayscaleMask(maskData, srcW, srcH, rawW, rawH);
  }
  const out = new Uint8Array(cropW * cropH);
  const maxSrcX = Math.max(0, srcW - 1);
  const maxSrcY = Math.max(0, srcH - 1);
  for (let y = 0; y < cropH; y += 1) {
    const sy = Math.max(
      0,
      Math.min(maxSrcY, ((y + cropTop + 0.5) / rawH) * srcH - 0.5),
    );
    const y0 = Math.floor(sy);
    const y1 = Math.min(maxSrcY, y0 + 1);
    const fy = sy - y0;
    const invFy = 1 - fy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const outRow = y * cropW;
    for (let x = 0; x < cropW; x += 1) {
      const sx = Math.max(
        0,
        Math.min(maxSrcX, ((x + cropLeft + 0.5) / rawW) * srcW - 0.5),
      );
      const x0 = Math.floor(sx);
      const x1 = Math.min(maxSrcX, x0 + 1);
      const fx = sx - x0;
      const invFx = 1 - fx;
      const topVal = maskData[row0 + x0] * invFx + maskData[row0 + x1] * fx;
      const botVal = maskData[row1 + x0] * invFx + maskData[row1 + x1] * fx;
      out[outRow + x] = Math.max(
        0,
        Math.min(255, Math.round(topVal * invFy + botVal * fy)),
      );
    }
  }
  return out;
}

/**
 * Write a single-channel 8-bit grayscale inward-feathered mask (`255` in the
 * expanded region, smooth inward ramp, `0` in the original core) onto `layerId`
 * inside an active Photoshop modal scope.
 *
 * Initializes the user mask with `hideAll` (`0` everywhere) before calling
 * `imaging.putLayerMask({ replace: false, targetBounds })`, so partial strip
 * `bounds` keep every pixel outside the strip strictly `0` (hidden).
 */
export async function writeOutpaintInwardMaskInModal(
  options: WriteOutpaintInwardMaskOptions,
): Promise<void> {
  const { documentId, layerId, maskData, width, height, bounds } = options;

  if (
    !Number.isInteger(width) ||
    width <= 0 ||
    !Number.isInteger(height) ||
    height <= 0
  ) {
    throw new Error("Invalid outpaint mask dimensions");
  }
  if (!(maskData instanceof Uint8Array) || maskData.length !== width * height) {
    throw new Error(
      `Outpaint mask buffer size mismatch: expected ${width * height}, got ${maskData?.length ?? 0}`,
    );
  }
  if (
    typeof imaging?.createImageDataFromBuffer !== "function" ||
    typeof imaging?.putLayerMask !== "function"
  ) {
    throw new Error("Photoshop Imaging API putLayerMask is unavailable");
  }

  const doc = findDocument(documentId);
  if (!doc) {
    throw new Error("Target document is not open");
  }

  const docW = Math.max(1, Math.round(Number(doc.width) || width));
  const docH = Math.max(1, Math.round(Number(doc.height) || height));

  const rawLeft = Math.round(bounds?.left ?? 0);
  const rawTop = Math.round(bounds?.top ?? 0);
  const rawWidth = Math.max(1, Math.round(bounds?.width ?? width));
  const rawHeight = Math.max(1, Math.round(bounds?.height ?? height));

  const targetLeft = Math.max(0, Math.min(docW, rawLeft));
  const targetTop = Math.max(0, Math.min(docH, rawTop));
  const targetRight = Math.max(targetLeft, Math.min(docW, rawLeft + rawWidth));
  const targetBottom = Math.max(targetTop, Math.min(docH, rawTop + rawHeight));
  const targetWidth = targetRight - targetLeft;
  const targetHeight = targetBottom - targetTop;

  const hasClampedPixels = targetWidth > 0 && targetHeight > 0;
  const pixels = hasClampedPixels
    ? resampleAndCropGrayscaleMask(
        maskData,
        width,
        height,
        rawWidth,
        rawHeight,
        targetLeft - rawLeft,
        targetTop - rawTop,
        targetWidth,
        targetHeight,
      )
    : null;
  const imageData = pixels
    ? await imaging.createImageDataFromBuffer(pixels, {
        width: targetWidth,
        height: targetHeight,
        components: 1,
        chunky: false,
        colorSpace: "Grayscale",
        colorProfile: "Gray Gamma 2.2",
      })
    : null;

  const previousActive = app.activeDocument;
  const wasActiveDoc = previousActive?.id === doc.id;

  try {
    if (!wasActiveDoc) {
      app.activeDocument = doc;
    }

    const selectRes = await action.batchPlay(
      [selectLayerByIdDescriptor(layerId)],
      { synchronousExecution: true },
    );
    assertBatchPlaySucceeded(selectRes, {
      expectedCount: 1,
      fallbackMessage:
        "Photoshop failed to select target layer for outpaint mask",
    });

    const layerDesc = await action.batchPlay(
      [
        {
          _obj: "get",
          _target: [
            { _ref: "layer", _id: layerId },
            { _ref: "document", _id: doc.id },
          ],
          _options: { dialogOptions: "dontDisplay" },
        },
      ],
      { synchronousExecution: true },
    );
    if (layerDesc?.[0]?.hasUserMask) {
      const delRes = await action.batchPlay(
        [
          {
            _obj: "delete",
            _target: [{ _ref: "channel", _enum: "channel", _value: "mask" }],
            apply: false,
            _isCommand: true,
          },
        ],
        { synchronousExecution: true },
      );
      assertBatchPlaySucceeded(delRes, {
        expectedCount: 1,
        fallbackMessage: "Photoshop failed to clear existing layer mask",
      });
    }

    // Create a fresh hideAll (0) user mask so areas outside a partial strip
    // `bounds` remain strictly 0 while `putLayerMask(replace: false)` writes
    // only the strip region.
    const makeRes = await action.batchPlay(
      [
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
    assertBatchPlaySucceeded(makeRes, {
      expectedCount: 1,
      fallbackMessage: "Photoshop failed to create outpaint layer mask",
    });

    if (imageData) {
      await imaging.putLayerMask({
        documentID: doc.id,
        layerID: layerId,
        kind: "user",
        imageData,
        replace: false,
        targetBounds: {
          left: targetLeft,
          top: targetTop,
          width: targetWidth,
          height: targetHeight,
        },
        commandName: "Write Outpaint Layer Mask",
      });
    }
  } finally {
    if (imageData) {
      await imageData.dispose();
    }
    if (!wasActiveDoc) {
      restoreActiveDocument(previousActive, doc.id);
    }
  }
}

/** Standalone modal wrapper around `writeOutpaintInwardMaskInModal`. */
export async function writeOutpaintLayerMask(
  options: Omit<WriteOutpaintInwardMaskOptions, "executionContext">,
): Promise<void> {
  await runInModal("Write Outpaint Layer Mask", (executionContext) =>
    writeOutpaintInwardMaskInModal({ ...options, executionContext }),
  );
}
