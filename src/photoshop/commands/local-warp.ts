import {
  sampleLocalDeformation,
  surfaceGridToBezierControls,
  type BezierControlOffset,
  type LocalDeformationResult,
} from "../../core/registration";
import type { SelectionBounds } from "../queries/selection";
import { action, app, core } from "../host";

interface UnitValue {
  _unit?: string;
  _value?: number;
}

interface WarpPointDescriptor {
  horizontal?: number | UnitValue;
  vertical?: number | UnitValue;
}

interface WarpDescriptor {
  _obj?: string;
  bounds?: Record<string, number | UnitValue>;
  uOrder?: number;
  vOrder?: number;
  customEnvelopeWarp?: {
    meshPoints?: WarpPointDescriptor[];
  };
  [key: string]: unknown;
}

interface SmartObjectMetrics {
  warp: WarpDescriptor;
  /** Document-space quad [x0,y0, x1,y1, x2,y2, x3,y3] (TL, TR, BR, BL) if available. */
  transformQuad:
    | [number, number, number, number, number, number, number, number]
    | null;
}

function numeric(value: number | UnitValue | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  return typeof value?._value === "number" && Number.isFinite(value._value)
    ? value._value
    : null;
}

function descriptorError(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const descriptor = result as { _obj?: string; message?: string };
  return descriptor._obj?.toLowerCase() === "error"
    ? descriptor.message || "Photoshop rejected the local warp"
    : null;
}

function parseQuad(
  raw: unknown,
): [number, number, number, number, number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length < 8) return null;
  const nums: number[] = [];
  for (let i = 0; i < 8; i++) {
    const v = numeric(raw[i] as number | UnitValue | undefined);
    if (v === null) return null;
    nums.push(v);
  }
  return nums as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
}

function meshBounds(warp: WarpDescriptor): {
  left: number;
  top: number;
  right: number;
  bottom: number;
} | null {
  const bounds = warp.bounds;
  if (!bounds) return null;
  const left = numeric(bounds.left ?? bounds.Left);
  const top = numeric(bounds.top ?? bounds["Top "]);
  const right = numeric(bounds.right ?? bounds.Rght);
  const bottom = numeric(bounds.bottom ?? bounds.Btom);
  if (left == null || top == null || right == null || bottom == null)
    return null;
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

function baseMeshPoints(
  warp: WarpDescriptor,
  bounds: { left: number; top: number; right: number; bottom: number },
): Array<{ x: number; y: number }> {
  const existing = warp.customEnvelopeWarp?.meshPoints;
  if (existing?.length === 16) {
    const parsed = existing.map((point) => ({
      x: numeric(point.horizontal),
      y: numeric(point.vertical),
    }));
    if (parsed.every((point) => point.x != null && point.y != null)) {
      return parsed.map((point) => ({ x: point.x!, y: point.y! }));
    }
  }
  const output: Array<{ x: number; y: number }> = [];
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      output.push({
        x: bounds.left + ((bounds.right - bounds.left) * column) / 3,
        y: bounds.top + ((bounds.bottom - bounds.top) * row) / 3,
      });
    }
  }
  return output;
}

async function readSmartObjectMetrics(
  layerId: number,
): Promise<SmartObjectMetrics> {
  const results = await action.batchPlay(
    [
      {
        _obj: "get",
        _target: [
          { _property: "smartObjectMore" },
          { _ref: "layer", _id: layerId },
        ],
        _isCommand: true,
      },
    ],
    { synchronousExecution: true },
  );
  const error = descriptorError(results[0]);
  if (error) throw new Error(error);
  const response = results[0] as unknown as {
    smartObjectMore?: { warp?: WarpDescriptor; transform?: unknown };
  };
  const warp = response.smartObjectMore?.warp;
  if (!warp) throw new Error("smart object warp descriptor is unavailable");
  return {
    warp,
    transformQuad: parseQuad(response.smartObjectMore?.transform),
  };
}

/** Map a 4x4 selection-space local deformation into exact Smart Object
 * Bicubic Bezier control-point offsets (accounting for both cubic Bernstein
 * control-point inversion AND any cover-scaling overhang between Smart Object
 * bounds and selectionBounds). */
function computeSmartObjectBezierOffsets(
  deformation: LocalDeformationResult,
  frame: { width: number; height: number },
  meshBox: { left: number; top: number; right: number; bottom: number },
  transformQuad: SmartObjectMetrics["transformQuad"],
  selectionBounds?: SelectionBounds,
): { offsets: BezierControlOffset[]; scaleX: number; scaleY: number } {
  const meshW = meshBox.right - meshBox.left;
  const meshH = meshBox.bottom - meshBox.top;

  // When document-space transformQuad and selectionBounds are known, compute
  // exact mesh-units-per-frame-pixel scaling and exact surface sampling at each
  // of the 16 Smart Object lattice coordinates (uObj, vObj) in {0, 1/3, 2/3, 1},
  // then invert the 4x4 Bernstein matrix to get exact Bezier control points!
  if (transformQuad && selectionBounds && selectionBounds.width > 0 && selectionBounds.height > 0) {
    const xs = [transformQuad[0], transformQuad[2], transformQuad[4], transformQuad[6]];
    const ys = [transformQuad[1], transformQuad[3], transformQuad[5], transformQuad[7]];
    const docLeft = Math.min(...xs);
    const docRight = Math.max(...xs);
    const docTop = Math.min(...ys);
    const docBottom = Math.max(...ys);
    const docW = docRight - docLeft;
    const docH = docBottom - docTop;

    if (docW > 1 && docH > 1) {
      // 1 frame px -> (selectionBounds.width / frame.width) doc px -> *(meshW / docW) mesh units.
      const scaleX = (selectionBounds.width / frame.width) * (meshW / docW);
      const scaleY = (selectionBounds.height / frame.height) * (meshH / docH);

      const surfaceOffsets: BezierControlOffset[] = new Array(16);
      for (let row = 0; row < 4; row++) {
        const vObj = row / 3;
        const docY = docTop + vObj * docH;
        const vSel = Math.max(
          0,
          Math.min(1, (docY - selectionBounds.top) / selectionBounds.height),
        );
        for (let col = 0; col < 4; col++) {
          const uObj = col / 3;
          const docX = docLeft + uObj * docW;
          const uSel = Math.max(
            0,
            Math.min(1, (docX - selectionBounds.left) / selectionBounds.width),
          );
          const disp = sampleLocalDeformation(deformation, uSel, vSel);
          surfaceOffsets[row * 4 + col] = {
            dx: disp.dx * scaleX,
            dy: disp.dy * scaleY,
          };
        }
      }
      return {
        offsets: surfaceGridToBezierControls(surfaceOffsets),
        scaleX,
        scaleY,
      };
    }
  }

  // Fallback when transformQuad/selectionBounds are absent: direct 1:1 Bezier control points.
  const scaleX = meshW / frame.width;
  const scaleY = meshH / frame.height;
  if (deformation.bezierControls?.length === 16) {
    return {
      offsets: deformation.bezierControls.map((ctrl) => ({
        dx: ctrl.dx * scaleX,
        dy: ctrl.dy * scaleY,
      })),
      scaleX,
      scaleY,
    };
  }
  const surfaceOffsets: BezierControlOffset[] = Array.from(
    { length: 16 },
    (_, idx) => {
      const disp = sampleLocalDeformation(
        deformation,
        (idx % 4) / 3,
        Math.floor(idx / 4) / 3,
      );
      return { dx: disp.dx * scaleX, dy: disp.dy * scaleY };
    },
  );
  return {
    offsets: surfaceGridToBezierControls(surfaceOffsets),
    scaleX,
    scaleY,
  };
}

/** Apply a smooth 4x4 Bicubic Bezier envelope warp to the placed Smart Object.
 * Photoshop stores this in the Smart Object transform rather than rasterizing pixels. */
export async function applySmartObjectLocalWarp(
  layerId: number,
  deformation: LocalDeformationResult,
  frame: { width: number; height: number },
  targetDocumentId?: number,
  selectionBounds?: SelectionBounds,
): Promise<void> {
  const doc = targetDocumentId
    ? app.documents.find((candidate) => candidate.id === targetDocumentId)
    : app.activeDocument;
  if (!doc) throw new Error("Target document is not open");

  await core.executeAsModal(
    async () => {
      const previous = app.activeDocument;
      try {
        if (app.activeDocument?.id !== doc.id) app.activeDocument = doc;
        const { warp, transformQuad } = await readSmartObjectMetrics(layerId);
      const bounds = meshBounds(warp);
      if (!bounds) throw new Error("smart object warp bounds are unavailable");
      const basePoints = baseMeshPoints(warp, bounds);
      const { offsets, scaleX, scaleY } = computeSmartObjectBezierOffsets(
        deformation,
        frame,
        bounds,
        transformQuad,
        selectionBounds,
      );
      console.log(
        "[Registration] Smart object warp mapping",
        JSON.stringify({
          layerId,
          frame: `${frame.width}x${frame.height}`,
          mesh: `${Number((bounds.right - bounds.left).toFixed(2))}x${Number((bounds.bottom - bounds.top).toFixed(2))}`,
          meshFromExistingDescriptor:
            warp.customEnvelopeWarp?.meshPoints?.length === 16,
          exactDocumentMapping: Boolean(transformQuad && selectionBounds),
          scaleX: Number(scaleX.toFixed(4)),
          scaleY: Number(scaleY.toFixed(4)),
          maxMeshDisplacement: Number(
            Math.max(
              0,
              ...offsets.map((o) => Math.hypot(o.dx, o.dy)),
            ).toFixed(3),
          ),
        }),
      );
      const meshPoints = basePoints.map((point, index) => ({
        _obj: "floatUnit",
        horizontal: {
          _unit: "pixelsUnit",
          _value: point.x + offsets[index].dx,
        },
        vertical: {
          _unit: "pixelsUnit",
          _value: point.y + offsets[index].dy,
        },
      }));
      const result = await action.batchPlay(
        [
          {
            _obj: "transform",
            _target: [{ _ref: "layer", _id: layerId }],
            freeTransformCenterState: {
              _enum: "quadCenterState",
              _value: "QCSAverage",
            },
            offset: {
              _obj: "offset",
              horizontal: { _unit: "distanceUnit", _value: 0 },
              vertical: { _unit: "distanceUnit", _value: 0 },
            },
            warp: {
              ...warp,
              _obj: "warp",
              warpStyle: { _enum: "warpStyle", _value: "warpCustom" },
              warpValue: 0,
              warpPerspective: 0,
              warpPerspectiveOther: 0,
              warpRotate: { _enum: "orientation", _value: "horizontal" },
              uOrder: 4,
              vOrder: 4,
              customEnvelopeWarp: {
                _obj: "customEnvelopeWarp",
                meshPoints,
              },
            },
            interfaceIconFrameDimmed: {
              _enum: "interpolationType",
              _value: "bicubicSmoother",
            },
            _isCommand: true,
          },
        ],
        { synchronousExecution: true },
      );
        const error = descriptorError(result[0]);
        if (error) throw new Error(error);
      } finally {
        if (
          previous &&
          previous.id !== doc.id &&
          app.documents.find((d) => d.id === previous.id)
        ) {
          app.activeDocument = previous;
        }
      }
    },
    { commandName: "Apply Local Alignment" },
  );
}

/** Reset all Smart Object geometry so a rejected warp can be restored by
 * replaying the normal fit + global registration transform. */
export async function resetSmartObjectTransform(
  layerId: number,
  targetDocumentId?: number,
): Promise<void> {
  const doc = targetDocumentId
    ? app.documents.find((candidate) => candidate.id === targetDocumentId)
    : app.activeDocument;
  if (!doc) throw new Error("Target document is not open");
  await core.executeAsModal(
    async () => {
      const previous = app.activeDocument;
      try {
        if (app.activeDocument?.id !== doc.id) app.activeDocument = doc;
        const result = await action.batchPlay(
          [
            {
              _obj: "placedLayerResetTransforms",
              _target: [{ _ref: "layer", _id: layerId }],
              _isCommand: true,
            },
          ],
          { synchronousExecution: true },
        );
        const error = descriptorError(result[0]);
        if (error) throw new Error(error);
      } finally {
        if (
          previous &&
          previous.id !== doc.id &&
          app.documents.find((d) => d.id === previous.id)
        ) {
          app.activeDocument = previous;
        }
      }
    },
    { commandName: "Reset Local Alignment" },
  );
}
