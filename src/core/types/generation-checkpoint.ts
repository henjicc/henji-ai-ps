import type { GenerationClientContinuePollingRequest } from "@henjicc/ai-sdk/generation/core";

/** SDK-owned polling parameters. Never contains credentials or a request to resubmit. */
export interface GenerationCheckpoint {
  sdkModelId: string;
  taskId: string;
  params: NonNullable<GenerationClientContinuePollingRequest["params"]>;
  /** Provider that accepted this task; prevents resuming against a different provider. */
  providerId?: string;
  /** One-way non-reversible hash of (providerId, apiKey) used to verify same-account resume. */
  credentialFingerprint?: string;
}
