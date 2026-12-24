import type { RegistrationFrame } from "./types";

/** Per-channel standardization makes structural matching insensitive to
 * independent RGB gain/bias changes before channels are combined. */
export function normalizedLuminance(frame: RegistrationFrame): Float32Array {
  const count = frame.width * frame.height;
  const comp = frame.components;
  const data = frame.data;
  const mask = frame.validMask;
  const output = new Float32Array(count);

  if (comp >= 3) {
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let ss0 = 0;
    let ss1 = 0;
    let ss2 = 0;
    let validCount = 0;

    if (!mask) {
      validCount = count;
      if (comp === 3) {
        for (let off = 0, end = count * 3; off < end; off += 3) {
          const r = data[off];
          const g = data[off + 1];
          const b = data[off + 2];
          s0 += r;
          s1 += g;
          s2 += b;
          ss0 += r * r;
          ss1 += g * g;
          ss2 += b * b;
        }
      } else if (comp === 4) {
        for (let off = 0, end = count * 4; off < end; off += 4) {
          const r = data[off];
          const g = data[off + 1];
          const b = data[off + 2];
          s0 += r;
          s1 += g;
          s2 += b;
          ss0 += r * r;
          ss1 += g * g;
          ss2 += b * b;
        }
      } else {
        for (let pixel = 0; pixel < count; pixel++) {
          const off = pixel * comp;
          const r = data[off];
          const g = data[off + 1];
          const b = data[off + 2];
          s0 += r;
          s1 += g;
          s2 += b;
          ss0 += r * r;
          ss1 += g * g;
          ss2 += b * b;
        }
      }
    } else if (comp === 3) {
      for (let pixel = 0, off = 0; pixel < count; pixel++, off += 3) {
        if (!mask[pixel]) continue;
        const r = data[off];
        const g = data[off + 1];
        const b = data[off + 2];
        s0 += r;
        s1 += g;
        s2 += b;
        ss0 += r * r;
        ss1 += g * g;
        ss2 += b * b;
        validCount++;
      }
    } else if (comp === 4) {
      for (let pixel = 0, off = 0; pixel < count; pixel++, off += 4) {
        if (!mask[pixel]) continue;
        const r = data[off];
        const g = data[off + 1];
        const b = data[off + 2];
        s0 += r;
        s1 += g;
        s2 += b;
        ss0 += r * r;
        ss1 += g * g;
        ss2 += b * b;
        validCount++;
      }
    } else {
      for (let pixel = 0; pixel < count; pixel++) {
        if (!mask[pixel]) continue;
        const off = pixel * comp;
        const r = data[off];
        const g = data[off + 1];
        const b = data[off + 2];
        s0 += r;
        s1 += g;
        s2 += b;
        ss0 += r * r;
        ss1 += g * g;
        ss2 += b * b;
        validCount++;
      }
    }

    if (validCount < 64) {
      throw new Error("insufficient valid registration pixels");
    }

    const invCount = 1 / validCount;
    const mean0 = s0 * invCount;
    const mean1 = s1 * invCount;
    const mean2 = s2 * invCount;
    const var0 = ss0 * invCount - mean0 * mean0;
    const var1 = ss1 * invCount - mean1 * mean1;
    const var2 = ss2 * invCount - mean2 * mean2;
    const dev0 = Math.sqrt(var0 > 1 ? var0 : 1);
    const dev1 = Math.sqrt(var1 > 1 ? var1 : 1);
    const dev2 = Math.sqrt(var2 > 1 ? var2 : 1);

    // Pre-fold per-channel weights and mean offset into a single multiply-add.
    const wr = 0.299 / dev0;
    const wg = 0.587 / dev1;
    const wb = 0.114 / dev2;
    const bias = -(wr * mean0 + wg * mean1 + wb * mean2);

    if (!mask) {
      if (comp === 3) {
        for (let pixel = 0, off = 0; pixel < count; pixel++, off += 3) {
          const v =
            wr * data[off] + wg * data[off + 1] + wb * data[off + 2] + bias;
          output[pixel] = v < -3 ? -3 : v > 3 ? 3 : v;
        }
      } else if (comp === 4) {
        for (let pixel = 0, off = 0; pixel < count; pixel++, off += 4) {
          const v =
            wr * data[off] + wg * data[off + 1] + wb * data[off + 2] + bias;
          output[pixel] = v < -3 ? -3 : v > 3 ? 3 : v;
        }
      } else {
        for (let pixel = 0; pixel < count; pixel++) {
          const off = pixel * comp;
          const v =
            wr * data[off] + wg * data[off + 1] + wb * data[off + 2] + bias;
          output[pixel] = v < -3 ? -3 : v > 3 ? 3 : v;
        }
      }
    } else if (comp === 3) {
      for (let pixel = 0, off = 0; pixel < count; pixel++, off += 3) {
        if (!mask[pixel]) continue;
        const v =
          wr * data[off] + wg * data[off + 1] + wb * data[off + 2] + bias;
        output[pixel] = v < -3 ? -3 : v > 3 ? 3 : v;
      }
    } else if (comp === 4) {
      for (let pixel = 0, off = 0; pixel < count; pixel++, off += 4) {
        if (!mask[pixel]) continue;
        const v =
          wr * data[off] + wg * data[off + 1] + wb * data[off + 2] + bias;
        output[pixel] = v < -3 ? -3 : v > 3 ? 3 : v;
      }
    } else {
      for (let pixel = 0; pixel < count; pixel++) {
        if (!mask[pixel]) continue;
        const off = pixel * comp;
        const v =
          wr * data[off] + wg * data[off + 1] + wb * data[off + 2] + bias;
        output[pixel] = v < -3 ? -3 : v > 3 ? 3 : v;
      }
    }
    return output;
  }

  let s0 = 0;
  let ss0 = 0;
  let validCount = 0;
  for (let pixel = 0; pixel < count; pixel++) {
    if (mask && !mask[pixel]) continue;
    const value = data[pixel * comp];
    s0 += value;
    ss0 += value * value;
    validCount++;
  }
  if (validCount < 64) {
    throw new Error("insufficient valid registration pixels");
  }
  const invCount = 1 / validCount;
  const mean0 = s0 * invCount;
  const var0 = ss0 * invCount - mean0 * mean0;
  const invDev = 1 / Math.sqrt(var0 > 1 ? var0 : 1);
  const bias = -mean0 * invDev;
  for (let pixel = 0; pixel < count; pixel++) {
    if (mask && !mask[pixel]) continue;
    const v = data[pixel * comp] * invDev + bias;
    output[pixel] = v < -3 ? -3 : v > 3 ? 3 : v;
  }
  return output;
}
