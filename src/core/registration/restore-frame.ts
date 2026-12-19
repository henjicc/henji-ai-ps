import type { RegistrationFrame } from "./types";

export interface TrimmedPixelFrame {
  frame: RegistrationFrame;
  sourceBounds: { left: number; top: number; right: number; bottom: number };
  level: number;
}

export interface RegistrationFrameBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** Restore pixels trimmed by Photoshop's Imaging API into a fixed
 * document-space frame. sourceBounds are cache-level-relative. */
export function restoreTrimmedFrame(
  read: TrimmedPixelFrame,
  requested: RegistrationFrameBounds,
  width: number,
  height: number,
): RegistrationFrame {
  const levelScale = 2 ** Math.max(0, read.level || 0);
  const actual = {
    left: read.sourceBounds.left * levelScale,
    top: read.sourceBounds.top * levelScale,
    right: read.sourceBounds.right * levelScale,
    bottom: read.sourceBounds.bottom * levelScale,
  };
  const destinationLeft =
    ((actual.left - requested.left) / requested.width) * width;
  const destinationTop =
    ((actual.top - requested.top) / requested.height) * height;
  const destinationWidth =
    ((actual.right - actual.left) / requested.width) * width;
  const destinationHeight =
    ((actual.bottom - actual.top) / requested.height) * height;
  const components = read.frame.components;
  const data = new Uint8Array(width * height * components);
  const validMask = new Uint8Array(width * height);

  const left = Math.max(0, Math.floor(destinationLeft));
  const top = Math.max(0, Math.floor(destinationTop));
  const right = Math.min(width, Math.ceil(destinationLeft + destinationWidth));
  const bottom = Math.min(
    height,
    Math.ceil(destinationTop + destinationHeight),
  );
  if (
    destinationWidth <= 0 ||
    destinationHeight <= 0 ||
    read.frame.width <= 0 ||
    read.frame.height <= 0
  ) {
    return { width, height, data, components, validMask };
  }
  for (let y = top; y < bottom; y++) {
    const sourceY = Math.max(
      0,
      Math.min(
        read.frame.height - 1,
        Math.floor(
          ((y + 0.5 - destinationTop) / destinationHeight) * read.frame.height,
        ),
      ),
    );
    for (let x = left; x < right; x++) {
      const sourceX = Math.max(
        0,
        Math.min(
          read.frame.width - 1,
          Math.floor(
            ((x + 0.5 - destinationLeft) / destinationWidth) * read.frame.width,
          ),
        ),
      );
      const sourceOffset = (sourceY * read.frame.width + sourceX) * components;
      const destinationOffset = (y * width + x) * components;
      for (let component = 0; component < components; component++) {
        data[destinationOffset + component] =
          read.frame.data[sourceOffset + component];
      }
      // Exclude transparent/semi-transparent pixels from alignment and photometric fitting.
      const isOpaque =
        components === 4
          ? read.frame.data[sourceOffset + 3] >= 250
          : components === 2
            ? read.frame.data[sourceOffset + 1] >= 250
            : true;
      validMask[y * width + x] = isOpaque ? 255 : 0;
    }
  }
  return { width, height, data, components, validMask };
}
