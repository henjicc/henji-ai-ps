import type { ArtboardBounds } from "../../core/types/artboard";

export type ArtboardBackgroundKind = "white" | "black" | "transparent";

function backgroundTypeCode(kind: ArtboardBackgroundKind): number {
  if (kind === "black") return 2;
  if (kind === "transparent") return 3;
  return 1;
}

/** Read artboard metadata (`artboardEnabled`, `artboard`, `name`, `layerID`) for a layer. */
export function getLayerArtboardMetaDescriptor(
  layerId: number,
  documentId?: number,
) {
  const target: Record<string, unknown>[] = [{ _ref: "layer", _id: layerId }];
  if (documentId != null) {
    target.push({ _ref: "document", _id: documentId });
  }
  return {
    _obj: "get",
    _target: target,
    _options: { dialogOptions: "dontDisplay" },
  };
}

/** Select a specific layer (or artboard) by numeric ID. */
export function selectLayerByIdDescriptor(layerId: number) {
  return {
    _obj: "select",
    _target: [{ _ref: "layer", _id: layerId }],
    makeVisible: false,
    _options: { dialogOptions: "dontDisplay" },
  };
}

/** Select all top-level layers in the active document (used before wrapping into first artboard). */
export function selectAllLayersDescriptor() {
  return {
    _obj: "selectAllLayers",
    _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
    _options: { dialogOptions: "dontDisplay" },
  };
}

/** Unlock the locked Background layer into a standard Layer 0 so it can be wrapped into an artboard. */
export function unlockBackgroundLayerDescriptor() {
  return {
    _obj: "set",
    _target: [{ _ref: "layer", _property: "background" }],
    to: {
      _obj: "layer",
      opacity: { _unit: "percentUnit", _value: 100 },
      mode: { _enum: "blendMode", _value: "normal" },
    },
    _options: { dialogOptions: "dontDisplay" },
  };
}

/** Wrap currently selected layers into a new Artboard matching `bounds`. */
export function makeArtboardFromSelectedLayersDescriptor(
  name: string,
  bounds: ArtboardBounds,
) {
  return {
    _obj: "make",
    _target: [{ _ref: "artboardSection" }],
    from: {
      _ref: "layer",
      _enum: "ordinal",
      _value: "targetEnum",
    },
    using: {
      _obj: "artboardSection",
      name,
    },
    artboardRect: {
      _obj: "classFloatRect",
      top: bounds.top,
      left: bounds.left,
      bottom: bounds.bottom,
      right: bounds.right,
    },
    name,
    _options: { dialogOptions: "dontDisplay" },
  };
}

/** Create a brand-new empty Artboard at `bounds` with the chosen background type. */
export function makeNewArtboardDescriptor(
  name: string,
  bounds: ArtboardBounds,
  background: ArtboardBackgroundKind = "white",
) {
  return {
    _obj: "make",
    _target: [{ _ref: "artboardSection" }],
    using: {
      _obj: "artboardSection",
      name,
    },
    artboardRect: {
      _obj: "classFloatRect",
      top: bounds.top,
      left: bounds.left,
      bottom: bounds.bottom,
      right: bounds.right,
    },
    name,
    artboard: {
      _obj: "artboard",
      artboardRect: {
        _obj: "classFloatRect",
        top: bounds.top,
        left: bounds.left,
        bottom: bounds.bottom,
        right: bounds.right,
      },
      artboardBackgroundType: backgroundTypeCode(background),
    },
    _options: { dialogOptions: "dontDisplay" },
  };
}

/**
 * Update an existing Artboard's bounds and/or background type (must be selected first).
 *
 * Photoshop's `editArtboardEvent` updates all four edges (`top`/`left`/`bottom`/`right`,
 * including negative top/left outward expansion) when `changeSizes` is omitted.
 * Passing `changeSizes: 5` causes Photoshop to ignore width/height resizing and only
 * shift the artboard origin, breaking multi-artboard outpaint and artboard reuse.
 * `changeBackground: 1` is still required when changing `artboardBackgroundType`.
 */
export function editArtboardBoundsDescriptor(
  bounds: ArtboardBounds,
  background?: ArtboardBackgroundKind,
  _options?: { resize?: boolean },
) {
  const artboard: Record<string, unknown> = {
    _obj: "artboard",
    artboardRect: {
      _obj: "classFloatRect",
      top: bounds.top,
      left: bounds.left,
      bottom: bounds.bottom,
      right: bounds.right,
    },
  };
  const desc: { _obj: "editArtboardEvent"; [key: string]: unknown } = {
    _obj: "editArtboardEvent",
    _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
    artboard,
    _options: { dialogOptions: "dontDisplay" },
  };
  if (background) {
    artboard.artboardBackgroundType = backgroundTypeCode(background);
    desc.changeBackground = 1;
  }
  return desc;
}

/** Best-effort fit-on-screen command so newly added artboards are immediately visible. */
export function fitOnScreenDescriptor() {
  return {
    _obj: "select",
    _target: [{ _ref: "menuItemClass", _enum: "menuItemType", _value: "fitOnScreen" }],
    _options: { dialogOptions: "dontDisplay" },
  };
}
