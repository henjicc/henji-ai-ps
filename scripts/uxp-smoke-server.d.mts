export interface UxpSmokeFixtureServer {
  baseUrl: string;
  nonce: string;
  snapshot(): {
    totalCalls: number;
    calls: Array<{ kind: string; method: string }>;
    kiePolls: number;
    uploads: number;
    abortedRequests: number;
    llmUtf8SplitFrames: number;
    unexpectedRequests: number;
  };
  getEvidence(): unknown;
  close(): Promise<void>;
}

export function createUxpSmokeFixtureServer(options?: {
  nonce?: string;
  port?: number;
  onEvidence?: (value: unknown) => Promise<void> | void;
}): Promise<UxpSmokeFixtureServer>;
