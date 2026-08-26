const DEFAULT_PROBE_TIMEOUT_MS = 3500;

export interface ProviderNodeConfig {
  id: string;
  defaultBaseUrl: string;
  baseUrls: readonly string[];
  probePath: string;
}

export interface ProviderNodeSelection {
  baseUrl: string;
  latencyMs: number | null;
  usedFallback: boolean;
}

export type ProviderNodeProbe = (
  baseUrl: string,
  probePath: string,
) => Promise<number | null>;

type ProviderNodeConfigs = Readonly<Record<string, ProviderNodeConfig>>;

export const PROVIDER_NODE_CONFIGS = {
  apimart: {
    id: "apimart",
    defaultBaseUrl: "https://api.apimart.ai",
    baseUrls: [
      "https://api.apimart.ai",
      "https://api.apib.ai",
      "https://api.aiuxu.com",
      "https://api.aishuch.com",
    ],
    probePath: "/v1/models",
  },
  grsai: {
    id: "grsai",
    defaultBaseUrl: "https://grsai.dakka.com.cn",
    baseUrls: ["https://grsai.dakka.com.cn", "https://grsaiapi.com"],
    probePath: "/v1/api/result?id=__henji_node_probe__",
  },
} as const satisfies ProviderNodeConfigs;

export type OptimizedProviderId = keyof typeof PROVIDER_NODE_CONFIGS;

export function createTimedHttpProbe(
  fetcher: typeof fetch = globalThis.fetch,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): ProviderNodeProbe {
  return async (baseUrl, probePath) => {
    const startedAt = Date.now();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const request = fetcher(`${baseUrl}${probePath}`, { method: "HEAD" }).then(
      () => Date.now() - startedAt,
      () => null,
    );
    const timeout = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => resolve(null), timeoutMs);
    });

    try {
      return await Promise.race([request, timeout]);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  };
}

export async function selectFastestProviderNode(
  config: ProviderNodeConfig,
  probe: ProviderNodeProbe,
): Promise<ProviderNodeSelection> {
  const results = await Promise.all(
    config.baseUrls.map(async (baseUrl, index) => {
      try {
        const latencyMs = await probe(baseUrl, config.probePath);
        return latencyMs === null ? null : { baseUrl, latencyMs, index };
      } catch {
        return null;
      }
    }),
  );
  const reachable = results.filter(
    (result): result is NonNullable<typeof result> => result !== null,
  );

  if (reachable.length === 0) {
    return {
      baseUrl: config.defaultBaseUrl,
      latencyMs: null,
      usedFallback: true,
    };
  }

  reachable.sort(
    (left, right) =>
      left.latencyMs - right.latencyMs || left.index - right.index,
  );
  return {
    baseUrl: reachable[0].baseUrl,
    latencyMs: reachable[0].latencyMs,
    usedFallback: false,
  };
}

export class ProviderNodeRegistry {
  private readonly detections = new Map<
    string,
    Promise<ProviderNodeSelection>
  >();

  constructor(
    private readonly configs: ProviderNodeConfigs,
    private readonly probe: ProviderNodeProbe,
  ) {}

  initialize(): Promise<void> {
    return Promise.all(
      Object.keys(this.configs).map((id) => this.detect(id)),
    ).then(() => undefined);
  }

  async resolve(providerId: string): Promise<string> {
    return (await this.detect(providerId)).baseUrl;
  }

  getCandidates(providerId: string): readonly string[] {
    return this.getConfig(providerId).baseUrls;
  }

  private detect(providerId: string): Promise<ProviderNodeSelection> {
    const existing = this.detections.get(providerId);
    if (existing) return existing;

    const config = this.getConfig(providerId);
    const detection = selectFastestProviderNode(config, this.probe).then(
      (selection) => {
        if (selection.usedFallback) {
          console.warn(
            `[Network] ${providerId} nodes unavailable; using default ${selection.baseUrl}`,
          );
        } else {
          console.log(
            `[Network] ${providerId} selected ${selection.baseUrl} (${selection.latencyMs}ms)`,
          );
        }
        return selection;
      },
    );
    this.detections.set(providerId, detection);
    return detection;
  }

  private getConfig(providerId: string): ProviderNodeConfig {
    const config = this.configs[providerId];
    if (!config) throw new Error(`Unknown optimized provider: ${providerId}`);
    return config;
  }
}

const providerNodeRegistry = new ProviderNodeRegistry(
  PROVIDER_NODE_CONFIGS,
  createTimedHttpProbe(),
);

export function initializeProviderNodes(): Promise<void> {
  return providerNodeRegistry.initialize();
}

export function resolveProviderBaseUrl(
  providerId: OptimizedProviderId,
): Promise<string> {
  return providerNodeRegistry.resolve(providerId);
}

export function getProviderNodeCandidates(
  providerId: OptimizedProviderId,
): readonly string[] {
  return providerNodeRegistry.getCandidates(providerId);
}
