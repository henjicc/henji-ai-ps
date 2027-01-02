import type { GenerationClientContinuePollingRequest } from "@henjicc/ai-sdk/generation/core";

export type GenerationEngine = "sdk" | "comfyui" | "runninghub";

/** Engine-owned polling parameters. Never contains credentials or a request to resubmit. */
export interface GenerationCheckpoint {
  /** Execution engine that owns this checkpoint; omitted defaults to "sdk" for v2 history compatibility. */
  engine?: GenerationEngine;
  sdkModelId: string;
  taskId: string;
  params: NonNullable<GenerationClientContinuePollingRequest["params"]> & Record<string, unknown>;
  /** Provider that accepted this task; prevents resuming against a different provider. */
  providerId?: string;
  /** One-way non-reversible hash of (providerId, credential/endpoint) used to verify same-target resume. */
  credentialFingerprint?: string;
}
