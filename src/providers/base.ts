// Base provider contract. Concrete providers expose static request helpers
// (see ppio/kie/modelscope/grsai); this remains for parity/extension.

export interface ProviderConfigLike {
  endpoint?: string;
  [key: string]: unknown;
}

export class ApiProvider {
  config: ProviderConfigLike;

  constructor(config: ProviderConfigLike) {
    this.config = config;
  }

  async generate(_options: unknown): Promise<string[]> {
    throw new Error("Method 'generate' must be implemented");
  }

  async validateKey(apiKey: string): Promise<boolean> {
    return !!apiKey;
  }
}
