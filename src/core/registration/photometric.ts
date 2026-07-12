import type { RegistrationFrame, SimilarityTransform } from "./types";

interface ColorSample {
  reference: [number, number, number];
  moving: [number, number, number];
  weight: number;
}

export interface PhotometricModel {
  /** Apply reference ~= gain * moving + bias for comparison only. */
  gains: [number, number, number];
  biases: [number, number, number];
  brightnessGain: number;
  brightnessBias: number;
  saturationScale: number;
  rmse: number;
  outlierFraction: number;
  samples: number;
}

function pixelRgb(
  frame: RegistrationFrame,
  x: number,
  y: number,
): [number, number, number] | null {
  if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) return null;
  const pixel = y * frame.width + x;
  if (frame.validMask && !frame.validMask[pixel]) return null;
  const offset = pixel * frame.components;
  if (frame.components >= 3) {
    return [frame.data[offset], frame.data[offset + 1], frame.data[offset + 2]];
  }
  const value = frame.data[offset];
  return [value, value, value];
}

function bilinearRgb(
  frame: RegistrationFrame,
  x: number,
  y: number,
): [number, number, number] | null {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const p00 = pixelRgb(frame, x0, y0);
  const p10 = pixelRgb(frame, x0 + 1, y0);
  const p01 = pixelRgb(frame, x0, y0 + 1);
  const p11 = pixelRgb(frame, x0 + 1, y0 + 1);
  if (!p00 || !p10 || !p01 || !p11) return null;
  const fx = x - x0;
  const fy = y - y0;
  return [0, 1, 2].map((channel) => {
    const top = p00[channel] * (1 - fx) + p10[channel] * fx;
    const bottom = p01[channel] * (1 - fx) + p11[channel] * fx;
    return top * (1 - fy) + bottom * fy;
  }) as [number, number, number];
}

function solveChannel(
  samples: ColorSample[],
  channel: number,
): { gain: number; bias: number } {
  let sw = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const sample of samples) {
    const weight = sample.weight;
    const x = sample.moving[channel];
    const y = sample.reference[channel];
    sw += weight;
    sx += weight * x;
    sy += weight * y;
    sxx += weight * x * x;
    sxy += weight * x * y;
  }
  const denominator = sw * sxx - sx * sx;
  if (sw <= 0 || Math.abs(denominator) < 1e-6) return { gain: 1, bias: 0 };
  const gain = (sw * sxy - sx * sy) / denominator;
  const bias = (sy - gain * sx) / sw;
  return {
    gain: Math.max(0.25, Math.min(4, gain)),
    bias: Math.max(-255, Math.min(255, bias)),
  };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function saturation(rgb: [number, number, number]): number {
  const max = Math.max(...rgb);
  const min = Math.min(...rgb);
  return max <= 1 ? 0 : (max - min) / max;
}

export function fitPhotometricModel(
  reference: RegistrationFrame,
  moving: RegistrationFrame,
  transform: SimilarityTransform,
): PhotometricModel | null {
  const determinant = transform.a * transform.a + transform.b * transform.b;
  if (determinant < 1e-8) return null;
  const samples: ColorSample[] = [];
  for (let y = 2; y < reference.height - 2; y += 4) {
    for (let x = 2; x < reference.width - 2; x += 4) {
      const referenceColor = pixelRgb(reference, x, y);
      if (!referenceColor) continue;
      const dx = x - transform.tx;
      const dy = y - transform.ty;
      const movingX = (transform.a * dx + transform.b * dy) / determinant;
      const movingY = (-transform.b * dx + transform.a * dy) / determinant;
      const movingColor = bilinearRgb(moving, movingX, movingY);
      if (!movingColor) continue;
      samples.push({
        reference: referenceColor,
        moving: movingColor,
        weight: 1,
      });
    }
  }
  if (samples.length < 100) return null;

  let fits = [0, 1, 2].map((channel) => solveChannel(samples, channel));
  let residuals: number[] = [];
  for (let iteration = 0; iteration < 4; iteration++) {
    residuals = samples.map((sample) => {
      let squared = 0;
      for (let channel = 0; channel < 3; channel++) {
        const predicted =
          fits[channel].gain * sample.moving[channel] + fits[channel].bias;
        const error = sample.reference[channel] - predicted;
        squared += error * error;
      }
      return Math.sqrt(squared / 3);
    });
    const huberDelta = Math.max(4, median(residuals) * 1.5);
    samples.forEach((sample, index) => {
      const residual = residuals[index];
      sample.weight = residual <= huberDelta ? 1 : huberDelta / residual;
    });
    fits = [0, 1, 2].map((channel) => solveChannel(samples, channel));
  }

  residuals = samples.map((sample) => {
    let squared = 0;
    for (let channel = 0; channel < 3; channel++) {
      const predicted =
        fits[channel].gain * sample.moving[channel] + fits[channel].bias;
      const error = sample.reference[channel] - predicted;
      squared += error * error;
    }
    return Math.sqrt(squared / 3);
  });

  let reliableSquaredError = 0;
  let reliableWeight = 0;
  let referenceSaturation = 0;
  let movingSaturation = 0;
  let saturationWeight = 0;
  let outliers = 0;
  samples.forEach((sample, index) => {
    const weight = sample.weight;
    if (weight >= 0.75) {
      reliableSquaredError += weight * residuals[index] * residuals[index];
      reliableWeight += weight;
      referenceSaturation += weight * saturation(sample.reference);
      movingSaturation += weight * saturation(sample.moving);
      saturationWeight += weight;
    }
    if (weight < 0.5) outliers++;
  });
  const gains = fits.map((fit) => fit.gain) as [number, number, number];
  const biases = fits.map((fit) => fit.bias) as [number, number, number];
  const luminanceWeights = [0.299, 0.587, 0.114];
  const brightnessGain = gains.reduce(
    (sum, value, index) => sum + value * luminanceWeights[index],
    0,
  );
  const brightnessBias = biases.reduce(
    (sum, value, index) => sum + value * luminanceWeights[index],
    0,
  );
  const meanReferenceSaturation =
    referenceSaturation / Math.max(1, saturationWeight);
  const meanMovingSaturation = movingSaturation / Math.max(1, saturationWeight);
  return {
    gains,
    biases,
    brightnessGain,
    brightnessBias,
    saturationScale:
      meanMovingSaturation > 1e-4
        ? Math.max(
            0.25,
            Math.min(4, meanReferenceSaturation / meanMovingSaturation),
          )
        : 1,
    rmse: Math.sqrt(reliableSquaredError / Math.max(1, reliableWeight)),
    outlierFraction: outliers / samples.length,
    samples: samples.length,
  };
}
