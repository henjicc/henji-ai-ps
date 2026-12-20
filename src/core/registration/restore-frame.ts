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

  const srcWidth = read.frame.width;
  const srcHeight = read.frame.height;
  const srcData = read.frame.data;
  const isDownscaling =
    srcWidth > destinationWidth + 1e-3 || srcHeight > destinationHeight + 1e-3;

  if (isDownscaling) {
    // Area-weighted box downsampling avoids nearest-neighbor aliasing when
    // fallback reads omit `targetSize` and return full-resolution frames.
    const invDstWidth = srcWidth / destinationWidth;
    const invDstHeight = srcHeight / destinationHeight;
    const alphaChannel =
      components === 4 ? 3 : components === 2 ? 1 : -1;

    for (let y = top; y < bottom; y++) {
      const v0 = (y - destinationTop) * invDstHeight;
      const v1 = (y + 1 - destinationTop) * invDstHeight;
      const cv0 = Math.max(0, v0);
      const cv1 = Math.min(srcHeight, v1);
      if (cv1 <= cv0) continue;
      const iyStart = Math.floor(cv0);
      const iyEnd = Math.min(srcHeight - 1, Math.ceil(cv1) - 1);
      const vSpan = v1 - v0;

      for (let x = left; x < right; x++) {
        const u0 = (x - destinationLeft) * invDstWidth;
        const u1 = (x + 1 - destinationLeft) * invDstWidth;
        const cu0 = Math.max(0, u0);
        const cu1 = Math.min(srcWidth, u1);
        if (cu1 <= cu0) continue;
        const ixStart = Math.floor(cu0);
        const ixEnd = Math.min(srcWidth - 1, Math.ceil(cu1) - 1);
        const cellArea = (u1 - u0) * vSpan;
        if (cellArea <= 0) continue;

        const destinationOffset = (y * width + x) * components;

        if (alphaChannel === 3) {
          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          let aSum = 0;
          for (let iy = iyStart; iy <= iyEnd; iy++) {
            const wy = Math.min(iy + 1, cv1) - Math.max(iy, cv0);
            const rowOffset = iy * srcWidth;
            for (let ix = ixStart; ix <= ixEnd; ix++) {
              const wx = Math.min(ix + 1, cu1) - Math.max(ix, cu0);
              const w = wx * wy;
              const srcOffset = (rowOffset + ix) * 4;
              const a = srcData[srcOffset + 3];
              const wa = w * a;
              aSum += wa;
              if (a > 0) {
                rSum += wa * srcData[srcOffset];
                gSum += wa * srcData[srcOffset + 1];
                bSum += wa * srcData[srcOffset + 2];
              }
            }
          }
          const effectiveAlpha = aSum / cellArea;
          if (aSum > 0) {
            const invAlpha = 1 / aSum;
            data[destinationOffset] = Math.max(
              0,
              Math.min(255, Math.round(rSum * invAlpha)),
            );
            data[destinationOffset + 1] = Math.max(
              0,
              Math.min(255, Math.round(gSum * invAlpha)),
            );
            data[destinationOffset + 2] = Math.max(
              0,
              Math.min(255, Math.round(bSum * invAlpha)),
            );
            data[destinationOffset + 3] = Math.max(
              0,
              Math.min(255, Math.round(effectiveAlpha)),
            );
          }
          validMask[y * width + x] = effectiveAlpha >= 250 ? 255 : 0;
        } else if (alphaChannel === 1) {
          let gSum = 0;
          let aSum = 0;
          for (let iy = iyStart; iy <= iyEnd; iy++) {
            const wy = Math.min(iy + 1, cv1) - Math.max(iy, cv0);
            const rowOffset = iy * srcWidth;
            for (let ix = ixStart; ix <= ixEnd; ix++) {
              const wx = Math.min(ix + 1, cu1) - Math.max(ix, cu0);
              const w = wx * wy;
              const srcOffset = (rowOffset + ix) * 2;
              const a = srcData[srcOffset + 1];
              const wa = w * a;
              aSum += wa;
              if (a > 0) {
                gSum += wa * srcData[srcOffset];
              }
            }
          }
          const effectiveAlpha = aSum / cellArea;
          if (aSum > 0) {
            data[destinationOffset] = Math.max(
              0,
              Math.min(255, Math.round(gSum / aSum)),
            );
            data[destinationOffset + 1] = Math.max(
              0,
              Math.min(255, Math.round(effectiveAlpha)),
            );
          }
          validMask[y * width + x] = effectiveAlpha >= 250 ? 255 : 0;
        } else if (components === 3) {
          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          let wSum = 0;
          for (let iy = iyStart; iy <= iyEnd; iy++) {
            const wy = Math.min(iy + 1, cv1) - Math.max(iy, cv0);
            const rowOffset = iy * srcWidth;
            for (let ix = ixStart; ix <= ixEnd; ix++) {
              const wx = Math.min(ix + 1, cu1) - Math.max(ix, cu0);
              const w = wx * wy;
              const srcOffset = (rowOffset + ix) * 3;
              wSum += w;
              rSum += w * srcData[srcOffset];
              gSum += w * srcData[srcOffset + 1];
              bSum += w * srcData[srcOffset + 2];
            }
          }
          if (wSum > 0) {
            const invW = 1 / wSum;
            data[destinationOffset] = Math.max(
              0,
              Math.min(255, Math.round(rSum * invW)),
            );
            data[destinationOffset + 1] = Math.max(
              0,
              Math.min(255, Math.round(gSum * invW)),
            );
            data[destinationOffset + 2] = Math.max(
              0,
              Math.min(255, Math.round(bSum * invW)),
            );
            validMask[y * width + x] = wSum / cellArea >= 0.5 ? 255 : 0;
          }
        } else {
          let wSum = 0;
          const sums = new Float64Array(components);
          for (let iy = iyStart; iy <= iyEnd; iy++) {
            const wy = Math.min(iy + 1, cv1) - Math.max(iy, cv0);
            const rowOffset = iy * srcWidth;
            for (let ix = ixStart; ix <= ixEnd; ix++) {
              const wx = Math.min(ix + 1, cu1) - Math.max(ix, cu0);
              const w = wx * wy;
              const srcOffset = (rowOffset + ix) * components;
              wSum += w;
              for (let c = 0; c < components; c++) {
                sums[c] += w * srcData[srcOffset + c];
              }
            }
          }
          if (wSum > 0) {
            const invW = 1 / wSum;
            for (let c = 0; c < components; c++) {
              data[destinationOffset + c] = Math.max(
                0,
                Math.min(255, Math.round(sums[c] * invW)),
              );
            }
            validMask[y * width + x] = wSum / cellArea >= 0.5 ? 255 : 0;
          }
        }
      }
    }
    return { width, height, data, components, validMask };
  }

  for (let y = top; y < bottom; y++) {
    const sourceY = Math.max(
      0,
      Math.min(
        srcHeight - 1,
        Math.floor(
          ((y + 0.5 - destinationTop) / destinationHeight) * srcHeight,
        ),
      ),
    );
    for (let x = left; x < right; x++) {
      const sourceX = Math.max(
        0,
        Math.min(
          srcWidth - 1,
          Math.floor(
            ((x + 0.5 - destinationLeft) / destinationWidth) * srcWidth,
          ),
        ),
      );
      const sourceOffset = (sourceY * srcWidth + sourceX) * components;
      const destinationOffset = (y * width + x) * components;
      for (let component = 0; component < components; component++) {
        data[destinationOffset + component] =
          srcData[sourceOffset + component];
      }
      // Exclude transparent/semi-transparent pixels from alignment and photometric fitting.
      const isOpaque =
        components === 4
          ? srcData[sourceOffset + 3] >= 250
          : components === 2
            ? srcData[sourceOffset + 1] >= 250
            : true;
      validMask[y * width + x] = isOpaque ? 255 : 0;
    }
  }
  return { width, height, data, components, validMask };
}
