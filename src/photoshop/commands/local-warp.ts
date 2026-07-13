import {
  sampleLocalDeformation,
  type LocalDeformationResult,
} from "../../core/registration";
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

function numeric(value: number | UnitValue | undefined): number | null {
  if (typeof value === "number") return value;
  return typeof value?._value === "number" ? value._value : null;
}

function descriptorError(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const descriptor = result as { _obj?: string; message?: string };
  return descriptor._obj?.toLowerCase() === "error"
    ? descriptor.message || "Photoshop rejected the local warp"
    : null;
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

async function readWarpDescriptor(layerId: number): Promise<WarpDescriptor> {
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
    smartObjectMore?: { warp?: WarpDescriptor };
  };
  const warp = response.smartObjectMore?.warp;
  if (!warp) throw new Error("smart object warp descriptor is unavailable");
  return warp;
}

/** Apply a smooth 4x4 envelope warp to the placed Smart Object. Photoshop
 * stores this in the Smart Object transform rather than rasterizing pixels. */
export async function applySmartObjectLocalWarp(
  layerId: number,
  deformation: LocalDeformationResult,
  frame: { width: number; height: number },
  targetDocumentId?: number,
): Promise<void> {
  const doc = targetDocumentId
    ? app.documents.find((candidate) => candidate.id === targetDocumentId)
    : app.activeDocument;
  if (!doc) throw new Error("Target document is not open");

  await core.executeAsModal(
    async () => {
      if (app.activeDocument?.id !== doc.id) app.activeDocument = doc;
      const warp = await readWarpDescriptor(layerId);
      const bounds = meshBounds(warp);
      if (!bounds) throw new Error("smart object warp bounds are unavailable");
      const basePoints = baseMeshPoints(warp, bounds);
      const scaleX = (bounds.right - bounds.left) / frame.width;
      const scaleY = (bounds.bottom - bounds.top) / frame.height;
      console.log(
        "[Registration] Smart object warp mapping",
        JSON.stringify({
          layerId,
          frame: `${frame.width}x${frame.height}`,
          mesh: `${Number((bounds.right - bounds.left).toFixed(2))}x${Number((bounds.bottom - bounds.top).toFixed(2))}`,
          meshFromExistingDescriptor:
            warp.customEnvelopeWarp?.meshPoints?.length === 16,
          scaleX: Number(scaleX.toFixed(4)),
          scaleY: Number(scaleY.toFixed(4)),
          maxMeshDisplacement: Number(
            Math.max(
              deformation.maxDisplacement * Math.abs(scaleX),
              deformation.maxDisplacement * Math.abs(scaleY),
            ).toFixed(3),
          ),
        }),
      );
      const meshPoints = basePoints.map((point, index) => {
        const column = index % 4;
        const row = Math.floor(index / 4);
        const displacement = sampleLocalDeformation(
          deformation,
          column / 3,
          row / 3,
        );
        return {
          _obj: "floatUnit",
          horizontal: {
            _unit: "pixelsUnit",
            _value: point.x + displacement.dx * scaleX,
          },
          vertical: {
            _unit: "pixelsUnit",
            _value: point.y + displacement.dy * scaleY,
          },
        };
      });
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
    },
    { commandName: "Apply Experimental Local Alignment" },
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
    },
    { commandName: "Reset Experimental Local Alignment" },
  );
}
