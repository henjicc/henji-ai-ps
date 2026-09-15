import type { GenerationClientContinuePollingRequest } from "@henjicc/ai-sdk/generation/core";

/** SDK-owned polling parameters. Never contains credentials or a request to resubmit. */
export interface GenerationCheckpoint {
  sdkModelId: string;
  taskId: string;
  params: NonNullable<GenerationClientContinuePollingRequest["params"]>;
}
