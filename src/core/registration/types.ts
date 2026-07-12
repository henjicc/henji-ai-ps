export interface RegistrationFrame {
  width: number;
  height: number;
  /** Chunky RGB/RGBA/gray 8-bit pixels. */
  data: Uint8Array;
  components: number;
  /** 255 for real pixels, 0 for padding restored after Photoshop trimming. */
  validMask?: Uint8Array;
}

export interface SimilarityTransform {
  /** x' = a*x - b*y + tx; y' = b*x + a*y + ty */
  a: number;
  b: number;
  tx: number;
  ty: number;
}

export interface RegistrationOptions {
  maxKeypoints: number;
  gridColumns: number;
  gridRows: number;
  ratioThreshold: number;
  ransacIterations: number;
  inlierThreshold: number;
  minInliers: number;
  minCoverage: number;
  maxScaleChange: number;
  maxRotationDegrees: number;
  /** Minimum geometrically consistent features for the local-anchor fallback. */
  minLocalAnchorInliers: number;
}

export interface RegistrationDiagnostics {
  referenceKeypoints: number;
  movingKeypoints: number;
  matches: number;
  inliers: number;
  inlierRatio: number;
  coverage: number;
  medianError: number;
  structuralScore: number;
  changedFraction: number;
  scale: number;
  rotationDegrees: number;
  translationX: number;
  translationY: number;
  elapsedMs: number;
  refinementScoreBefore?: number;
  refinementScoreAfter?: number;
  refinementIterations?: number;
  refinementAccepted?: boolean;
  colorGains?: [number, number, number];
  colorBiases?: [number, number, number];
  brightnessGain?: number;
  brightnessBias?: number;
  saturationScale?: number;
  colorRmse?: number;
  photometricOutlierFraction?: number;
  acceptanceMode?: "global" | "local-anchors";
  anchorCells?: number;
  anchorSpread?: number;
  anchorStructuralScore?: number;
  captureAttempts?: number;
  captureStable?: boolean;
  captureDifference?: number;
  reason?: string;
}

export interface RegistrationResult {
  success: boolean;
  model: "identity" | "translation" | "similarity";
  transform: SimilarityTransform;
  confidence: number;
  diagnostics: RegistrationDiagnostics;
}
