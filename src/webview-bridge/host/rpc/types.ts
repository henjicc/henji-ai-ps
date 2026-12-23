/** Untrusted WebView input: every handler must narrow the fields it reads. */
export type RpcArgs = Record<string, unknown>;

export type RpcHandlers = Record<string, (args: RpcArgs) => Promise<unknown>>;
