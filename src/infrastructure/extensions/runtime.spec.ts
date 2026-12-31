import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../globals", () => ({
  os: { platform: () => "win32", arch: () => "x64" },
  photoshop: {
    app: { activeDocument: null, documents: [] },
    action: { batchPlay: vi.fn(async () => []) },
    core: { executeAsModal: vi.fn(async (cb: () => Promise<unknown>) => cb()) },
    imaging: {},
    constants: {},
  },
  uxp: {
    host: { version: "27.0.0" },
    versions: { uxp: "8.0.0" },
    shell: { openExternal: vi.fn() },
    storage: {
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      secureStorage: {
        getItem: vi.fn(async () => null),
        setItem: vi.fn(async () => undefined),
        removeItem: vi.fn(async () => undefined),
      },
      localFileSystem: {},
      formats: {},
    },
  },
}));

vi.mock("../../webview-bridge/host/snapshot", () => ({
  scheduleSnapshotBroadcast: vi.fn(),
}));
vi.mock("../../webview-bridge/host/connection", () => ({
  emitToast: vi.fn(),
}));

import { ModelManager } from "../../core/models/model-manager";
import { ToolManager } from "../../tools";
import {
  clearLoadedExtensions,
  executeExtensionImageGeneration,
  getExtensionProviderLabel,
  hydrateExtensions,
  isExtensionModelId,
  isExtensionProviderEnabled,
  type ExtensionDesktopBridge,
} from "./runtime";

describe("hjps extension runtime", () => {
  afterEach(() => {
    clearLoadedExtensions();
  });

  it("loads provider & tool extensions, executes generation and tools, and enforces scoped permissions", async () => {
    const fetchCalls: unknown[] = [];
    const bridge: ExtensionDesktopBridge = {
      async call(method: string, ...args: unknown[]) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-1",
            extensions: [
              {
                id: "custom-api",
                installDir: "/ext/custom-api",
                hasWebSession: false,
                config: { baseUrl: "https://api.example.com/v1" },
                manifest: {
                  schemaVersion: 1,
                  id: "custom-api",
                  name: "自定义接口",
                  version: "1.0.0",
                  entry: "connector.js",
                  permissions: { network: ["api.example.com"] },
                  contributes: {
                    provider: { id: "custom-api", name: "自定义接口" },
                    models: [
                      {
                        id: "demo-img",
                        name: "Demo Image",
                        capabilities: ["generate", "edit"],
                      },
                    ],
                  },
                },
                code: `
                  export async function generateImage(ctx, req) {
                    if (ctx.ps) throw new Error("unexpected ps access without permission");
                    const key = await ctx.secrets.get("apiKey");
                    const res = await ctx.http.fetchJson(ctx.config.baseUrl + "/images", {
                      method: "POST",
                      headers: { Authorization: "Bearer " + key },
                      body: { prompt: req.prompt }
                    });
                    return res.urls;
                  }
                `,
              },
              {
                id: "ps-helper",
                installDir: "/ext/ps-helper",
                hasWebSession: false,
                config: {},
                manifest: {
                  schemaVersion: 1,
                  id: "ps-helper",
                  name: "PS 辅助工具",
                  version: "1.0.0",
                  entry: "connector.js",
                  permissions: { photoshop: ["read"] },
                  contributes: {
                    tools: [
                      {
                        id: "echo-tool",
                        name: "测试工具",
                        description: "演示工具",
                        parameters: [
                          { id: "prefix", type: "textfield", default: "Layer" },
                        ],
                      },
                    ],
                  },
                },
                code: `
                  module.exports = {
                    async runTool(ctx, toolId, params) {
                      return { success: true, message: toolId + ":" + params.prefix + ":" + Boolean(ctx.ps) };
                    }
                  };
                `,
              },
            ],
          } as never;
        }
        if (method === "DesktopHost.ExtGetSecret") {
          expect(args).toEqual(["custom-api", "apiKey"]);
          return "sk-test-token" as never;
        }
        if (method === "DesktopHost.ExtFetch") {
          fetchCalls.push(args[0]);
          return {
            status: 200,
            statusText: "200 OK",
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({ urls: ["https://cdn.example.com/out.png"] }),
            isBinary: false,
          } as never;
        }
        return null as never;
      },
    };

    const count = await hydrateExtensions(bridge);
    expect(count).toBe(2);
    expect(isExtensionProviderEnabled("ext:custom-api")).toBe(true);
    expect(getExtensionProviderLabel("ext:custom-api")).toBe("自定义接口");

    const modelId = "ext:custom-api:demo-img";
    expect(isExtensionModelId(modelId)).toBe(true);
    const model = ModelManager.getModel(modelId);
    expect(model?.name).toBe("Demo Image");

    const payload = model!.createPayload({
      prompt: "draw a cat",
      width: 1024,
      height: 1024,
      isEditMode: false,
    });
    const urls = await executeExtensionImageGeneration(modelId, payload, {});
    expect(urls).toEqual(["https://cdn.example.com/out.png"]);
    expect(fetchCalls).toHaveLength(1);

    const tool = ToolManager.getTool("ext:ps-helper:echo-tool");
    expect(tool?.name).toBe("测试工具");
    const toolRes = await tool!.execute({ prefix: "Hero" });
    expect(toolRes).toEqual({ success: true, message: "echo-tool:Hero:true" });

    clearLoadedExtensions();
    expect(ModelManager.getModel(modelId)).toBeUndefined();
    expect(ToolManager.getTool("ext:ps-helper:echo-tool")).toBeUndefined();
    expect(vi.isMockFunction(bridge.call)).toBe(false);
  });
});
