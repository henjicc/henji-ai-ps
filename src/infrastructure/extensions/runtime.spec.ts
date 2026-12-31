import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
}));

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
        getItem: (k: string) => hoisted.localItems.get(k) ?? null,
        setItem: (k: string, v: string) => hoisted.localItems.set(k, v),
        removeItem: (k: string) => hoisted.localItems.delete(k),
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
import {
  collectModelOptions,
  getVisibleModelUiControls,
} from "../../core/models/model-ui-controls";
import {
  getUpscaleModels,
  normalizeUpscaleParams,
  visibleUpscaleParams,
} from "../ai-sdk/upscale-models";
import { getEraseModels } from "../../models/erase";
import { getOutpaintSelectableModels } from "../../models/outpaint";
import { setDefaultModel, setEraseModelId, saveToolParams } from "../storage";
import { ToolManager } from "../../tools";
import {
  clearLoadedExtensions,
  executeExtensionImageGeneration,
  getExtensionProviderLabel,
  hydrateExtensions,
  isExtensionModelId,
  isExtensionProviderEnabled,
  parseExtensionModelId,
  type ExtensionDesktopBridge,
} from "./runtime";
import type { ExtInvokeRequest } from "./types";

describe("hjps extension runtime (isolated host bridge)", () => {
  afterEach(() => {
    clearLoadedExtensions();
    hoisted.localItems.clear();
  });

  it("registers merged models & tools, forwards execution via ExtInvoke, and preserves confirm results", async () => {
    const invokeCalls: ExtInvokeRequest[] = [];
    const bridge: ExtensionDesktopBridge = {
      async call(method: string, ...args: unknown[]) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-1",
            extensions: [
              {
                id: "custom-api",
                hasWebSession: false,
                manifest: {
                  schemaVersion: 1,
                  id: "custom-api",
                  name: "自定义接口",
                  version: "1.0.0",
                  contributes: {
                    provider: {
                      id: "custom-api",
                      name: "自定义接口",
                      dynamicModels: true,
                    },
                    models: [
                      {
                        id: "demo-img",
                        name: "Static Demo",
                        capabilities: ["generate"],
                      },
                    ],
                  },
                },
                // Merged static + dynamic models provided by Go host (dynamic wins on id).
                models: [
                  {
                    id: "demo-img",
                    name: "Dynamic Demo",
                    capabilities: ["generate", "edit"],
                  },
                  {
                    id: "dyn/extra:v2",
                    name: "Dynamic Extra",
                    kind: "image",
                    capabilities: ["generate"],
                  },
                ],
              },
              {
                id: "ps-helper",
                hasWebSession: false,
                manifest: {
                  schemaVersion: 1,
                  id: "ps-helper",
                  name: "PS 辅助工具",
                  version: "1.0.0",
                  permissions: { photoshop: ["read", "write"] },
                  contributes: {
                    tools: [
                      {
                        id: "clean-empty",
                        name: "清理空图层",
                        description: "删除所有空图层",
                        parameters: [
                          { id: "recursive", type: "checkbox", default: true },
                        ],
                      },
                    ],
                    commands: [
                      {
                        id: "rename-cmd",
                        name: "批量改名",
                      },
                    ],
                  },
                },
              },
            ],
          } as never;
        }
        if (method === "DesktopHost.ExtInvoke") {
          const req = args[0] as ExtInvokeRequest;
          invokeCalls.push(req);
          if (req.extId === "custom-api" && req.fnName === "generateImage") {
            return ["https://cdn.example.com/out.png"] as never;
          }
          if (req.extId === "ps-helper" && req.fnName === "runTool") {
            const [, params] = (req.argsJson ?? []) as [
              string,
              Record<string, unknown>,
            ];
            if (!params?._confirmed) {
              return {
                success: true,
                confirm: {
                  message: "将删除 3 个空图层",
                  label: "确认删除",
                },
              } as never;
            }
            return { success: true, message: "已删除 3 个空图层" } as never;
          }
          if (req.extId === "ps-helper" && req.fnName === "runCommand") {
            return { success: true, message: "已重命名" } as never;
          }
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
    expect(model?.name).toBe("Dynamic Demo");
    expect(ModelManager.getModel("ext:custom-api:dyn/extra:v2")?.name).toBe(
      "Dynamic Extra",
    );

    const payload = model!.createPayload({
      prompt: "draw a cat",
      width: 1024,
      height: 1024,
      isEditMode: false,
    });
    const urls = await executeExtensionImageGeneration(modelId, payload, {
      requestId: "req-gen-1",
    });
    expect(urls).toEqual(["https://cdn.example.com/out.png"]);
    expect(invokeCalls[0]).toMatchObject({
      extId: "custom-api",
      fnName: "generateImage",
      callId: "req-gen-1",
    });
    expect((invokeCalls[0].argsJson?.[0] as Record<string, unknown>).prompt).toBe(
      "draw a cat",
    );

    // Tool confirm round-trip preserves `confirm: { message, label }` verbatim.
    const tool = ToolManager.getTool("ext:ps-helper:clean-empty");
    expect(tool?.name).toBe("清理空图层");
    const firstRes = await tool!.execute({ recursive: true });
    expect(firstRes).toEqual({
      success: true,
      confirm: { message: "将删除 3 个空图层", label: "确认删除" },
    });

    const confirmedRes = await tool!.execute({
      recursive: true,
      _confirmed: true,
    });
    expect(confirmedRes).toEqual({ success: true, message: "已删除 3 个空图层" });

    // Command forwards `runCommand`.
    const cmd = ToolManager.getTool("ext:ps-helper:rename-cmd");
    expect(await cmd!.execute({})).toEqual({ success: true, message: "已重命名" });
    expect(invokeCalls.at(-1)?.fnName).toBe("runCommand");

    clearLoadedExtensions();
    expect(ModelManager.getModel(modelId)).toBeUndefined();
    expect(ToolManager.getTool("ext:ps-helper:clean-empty")).toBeUndefined();
  });

  it("forwards cancellation to DesktopHost.ExtCancel and rejects with Cancelled", async () => {
    const cancelledCallIds: string[] = [];
    let invokeStarted = false;
    let resolvePendingInvoke!: (val: unknown) => void;

    const bridge: ExtensionDesktopBridge = {
      async call(method: string, ...args: unknown[]) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-cancel-1",
            extensions: [
              {
                id: "slow-ext",
                manifest: {
                  schemaVersion: 1,
                  id: "slow-ext",
                  name: "Slow Ext",
                  version: "1.0.0",
                  contributes: {
                    provider: { id: "slow-ext", name: "Slow Ext" },
                    models: [{ id: "slow-img", name: "Slow Image" }],
                  },
                },
              },
            ],
          } as never;
        }
        if (method === "DesktopHost.ExtInvoke") {
          invokeStarted = true;
          return (await new Promise<unknown>((resolve) => {
            resolvePendingInvoke = resolve;
          })) as never;
        }
        if (method === "DesktopHost.ExtCancel") {
          cancelledCallIds.push(String(args[0]));
          return true as never;
        }
        return null as never;
      },
    };

    await hydrateExtensions(bridge);
    const model = ModelManager.getModel("ext:slow-ext:slow-img")!;
    const payload = model.createPayload({
      prompt: "slow",
      width: 512,
      height: 512,
      isEditMode: false,
    });

    let cancelled = false;
    const promise = executeExtensionImageGeneration(
      "ext:slow-ext:slow-img",
      payload,
      {
        requestId: "cancel-call-42",
        isCancelled: () => cancelled,
      },
    );

    expect(invokeStarted).toBe(true);
    cancelled = true;

    await expect(promise).rejects.toThrow("Cancelled");
    expect(cancelledCallIds).toEqual(["cancel-call-42"]);

    // Late resolution after cancel must not crash or throw unhandled rejection.
    resolvePendingInvoke(["https://late.example/ignored.png"]);
  });

  it("isolates upscale/outpaint/erase models from Create tab, supports '/' and ':' in modelId, and cleans up on hide/disable", async () => {
    const bridge: ExtensionDesktopBridge = {
      async call(method: string) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-tools-1",
            extensions: [
              {
                id: "suite-ext",
                hasWebSession: false,
                manifest: {
                  schemaVersion: 1,
                  id: "suite-ext",
                  name: "工具套装",
                  version: "1.0.0",
                  contributes: {
                    provider: { id: "suite-ext", name: "工具套装" },
                    models: [
                      {
                        id: "org/gen-edit:v1",
                        name: "Ext Gen/Edit",
                        kind: "image",
                        capabilities: ["generate", "edit"],
                      },
                      {
                        id: "org/upscaler:2x",
                        name: "Ext Upscaler",
                        kind: "upscale",
                      },
                      {
                        id: "org/outpaint:v2",
                        name: "Ext Outpaint",
                        kind: "outpaint",
                      },
                      {
                        id: "org/eraser:v1",
                        name: "Ext Eraser",
                        kind: "erase",
                      },
                    ],
                  },
                },
              },
            ],
          } as never;
        }
        return null as never;
      },
    };

    const imgId = "ext:suite-ext:org/gen-edit:v1";
    const upId = "ext:suite-ext:org/upscaler:2x";
    const outId = "ext:suite-ext:org/outpaint:v2";
    const eraseId = "ext:suite-ext:org/eraser:v1";

    expect(parseExtensionModelId(upId)).toEqual({
      extId: "suite-ext",
      modelId: "org/upscaler:2x",
      providerId: "ext:suite-ext",
    });

    await hydrateExtensions(bridge);

    const createIds = ModelManager.getAllModels().map((m) => m.id);
    expect(createIds).toContain(imgId);
    expect(createIds).not.toContain(upId);
    expect(createIds).not.toContain(outId);
    expect(createIds).not.toContain(eraseId);

    setDefaultModel(upId);
    expect(ModelManager.getDefaultModel()?.id).not.toBe(upId);

    expect(getUpscaleModels().map((m) => m.id)).toContain(upId);
    expect(getUpscaleModels().map((m) => m.id)).not.toContain(outId);
    expect(getUpscaleModels().map((m) => m.id)).not.toContain(eraseId);

    const outpaintIds = getOutpaintSelectableModels().map((m) => m.id);
    expect(outpaintIds).toContain(outId);
    expect(outpaintIds).toContain(imgId);
    expect(outpaintIds).not.toContain(upId);
    expect(outpaintIds).not.toContain(eraseId);

    expect(getEraseModels().map((m) => m.id)).toContain(eraseId);
    expect(getEraseModels().map((m) => m.id)).not.toContain(upId);

    expect(ModelManager.toggleModelVisibility(upId)).toBe(true);
    expect(ModelManager.toggleModelVisibility(outId)).toBe(true);
    expect(ModelManager.toggleModelVisibility(eraseId)).toBe(true);
    expect(getUpscaleModels().map((m) => m.id)).not.toContain(upId);
    expect(getOutpaintSelectableModels().map((m) => m.id)).not.toContain(outId);
    expect(getEraseModels().map((m) => m.id)).not.toContain(eraseId);

    expect(ModelManager.toggleModelVisibility(upId)).toBe(true);
    expect(ModelManager.toggleModelVisibility(outId)).toBe(true);
    expect(ModelManager.toggleModelVisibility(eraseId)).toBe(true);
    expect(getUpscaleModels().map((m) => m.id)).toContain(upId);

    saveToolParams("image-upscale", { modelId: upId });
    saveToolParams("outpaint", { modelId: outId });
    setEraseModelId(eraseId);

    const disabledBridge: ExtensionDesktopBridge = {
      async call(method: string) {
        if (method === "DesktopHost.ExtListLoaded") {
          return { revision: "rev-tools-2", extensions: [] } as never;
        }
        return null as never;
      },
    };
    await hydrateExtensions(disabledBridge);

    expect(getUpscaleModels().map((m) => m.id)).not.toContain(upId);
    expect(getOutpaintSelectableModels().map((m) => m.id)).not.toContain(outId);
    expect(getOutpaintSelectableModels().map((m) => m.id)).not.toContain(imgId);
    expect(getEraseModels().map((m) => m.id)).not.toContain(eraseId);
  });

  it("enforces defaultHidden across image, upscale, outpaint, and erase models and ignores non-boolean values", async () => {
    const bridge: ExtensionDesktopBridge = {
      async call(method: string) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-dh-1",
            extensions: [
              {
                id: "dh-ext",
                hasWebSession: false,
                manifest: {
                  schemaVersion: 1,
                  id: "dh-ext",
                  name: "DH Suite",
                  version: "1.0.0",
                  contributes: {
                    provider: { id: "dh-ext", name: "DH Suite" },
                    models: [],
                  },
                },
                models: [
                  {
                    id: "img-new",
                    name: "Img New",
                    kind: "image",
                    defaultHidden: "true" as unknown as boolean,
                  },
                  {
                    id: "img-old",
                    name: "Img Old",
                    kind: "image",
                    defaultHidden: true,
                  },
                  {
                    id: "up-old",
                    name: "Up Old",
                    kind: "upscale",
                    defaultHidden: true,
                  },
                  {
                    id: "out-old",
                    name: "Out Old",
                    kind: "outpaint",
                    defaultHidden: true,
                  },
                  {
                    id: "erase-old",
                    name: "Erase Old",
                    kind: "erase",
                    defaultHidden: true,
                  },
                ],
              },
            ],
          } as never;
        }
        return null as never;
      },
    };

    const imgNew = "ext:dh-ext:img-new";
    const imgOld = "ext:dh-ext:img-old";
    const upOld = "ext:dh-ext:up-old";
    const outOld = "ext:dh-ext:out-old";
    const eraseOld = "ext:dh-ext:erase-old";

    await hydrateExtensions(bridge);

    // Non-boolean defaultHidden ("true") is ignored -> visible.
    expect(ModelManager.isModelDefaultHidden(imgNew)).toBe(false);
    expect(ModelManager.isModelHidden(imgNew)).toBe(false);

    // All four kinds with defaultHidden: true start hidden.
    expect(ModelManager.isModelDefaultHidden(imgOld)).toBe(true);
    expect(ModelManager.isModelDefaultHidden(upOld)).toBe(true);
    expect(ModelManager.isModelDefaultHidden(outOld)).toBe(true);
    expect(ModelManager.isModelDefaultHidden(eraseOld)).toBe(true);

    expect(ModelManager.getVisibleModels().map((m) => m.id)).toContain(imgNew);
    expect(ModelManager.getVisibleModels().map((m) => m.id)).not.toContain(
      imgOld,
    );
    expect(getUpscaleModels().map((m) => m.id)).not.toContain(upOld);
    expect(getOutpaintSelectableModels().map((m) => m.id)).not.toContain(
      outOld,
    );
    expect(getEraseModels().map((m) => m.id)).not.toContain(eraseOld);

    // Enabling each via ModelManager writes shown_extension_models and exposes them in their respective lists.
    expect(ModelManager.toggleModelVisibility(imgOld)).toBe(true);
    expect(ModelManager.toggleModelVisibility(upOld)).toBe(true);
    expect(ModelManager.toggleModelVisibility(outOld)).toBe(true);
    expect(ModelManager.toggleModelVisibility(eraseOld)).toBe(true);

    expect(ModelManager.getVisibleModels().map((m) => m.id)).toContain(imgOld);
    expect(getUpscaleModels().map((m) => m.id)).toContain(upOld);
    expect(getOutpaintSelectableModels().map((m) => m.id)).toContain(outOld);
    expect(getEraseModels().map((m) => m.id)).toContain(eraseOld);

    // Toggling off hides them again.
    expect(ModelManager.toggleModelVisibility(upOld)).toBe(true);
    expect(ModelManager.toggleModelVisibility(outOld)).toBe(true);
    expect(ModelManager.toggleModelVisibility(eraseOld)).toBe(true);
    expect(getUpscaleModels().map((m) => m.id)).not.toContain(upOld);
    expect(getOutpaintSelectableModels().map((m) => m.id)).not.toContain(
      outOld,
    );
    expect(getEraseModels().map((m) => m.id)).not.toContain(eraseOld);
  });

  it("propagates valid tool param visibleWhen from manifest and strips invalid rules without breaking the tool", async () => {
    const bridge: ExtensionDesktopBridge = {
      async call(method: string) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-vw-1",
            extensions: [
              {
                id: "henji.ps-layer-tools",
                hasWebSession: false,
                manifest: {
                  schemaVersion: 1,
                  id: "henji.ps-layer-tools",
                  name: "图层工具",
                  version: "2.1.0",
                  permissions: { photoshop: ["read", "batchPlay"] },
                  contributes: {
                    tools: [
                      {
                        id: "batch-rename",
                        name: "批量重命名",
                        parameters: [
                          { id: "mode", type: "select", default: "affix" },
                          {
                            id: "findText",
                            type: "textfield",
                            default: "",
                            visibleWhen: { mode: "replace" },
                          },
                          {
                            id: "sharedOpt",
                            type: "textfield",
                            default: "",
                            visibleWhen: { mode: ["affix", "number"] },
                          },
                          {
                            id: "badExpr",
                            type: "textfield",
                            default: "",
                            visibleWhen: "mode === 'replace'" as unknown as Record<string, string>,
                          },
                          {
                            id: "badRef",
                            type: "textfield",
                            default: "",
                            visibleWhen: { missingId: "x" },
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
          } as never;
        }
        return null as never;
      },
    };

    await hydrateExtensions(bridge);
    const tool = ToolManager.getTool("ext:henji.ps-layer-tools:batch-rename");
    expect(tool).toBeDefined();
    const byId = new Map(tool!.parameters.map((p) => [p.id, p]));
    expect(byId.get("findText")?.visibleWhen).toEqual({ mode: "replace" });
    expect(byId.get("sharedOpt")?.visibleWhen).toEqual({
      mode: ["affix", "number"],
    });
    expect(byId.get("badExpr")?.visibleWhen).toBeUndefined();
    expect(byId.get("badRef")?.visibleWhen).toBeUndefined();
  });

  it("sanitizes model controls, rejects built-in/prototype/duplicate/invalid keys, and applies tool visibleWhen semantics", async () => {
    const manyValid = Array.from({ length: 26 }, (_, i) => ({
      id: `extra_${i}`,
      type: "toggle",
      default: i === 0,
    }));

    const rawControls = [
      // Reserved GenerateOptions built-ins must be dropped.
      { id: "prompt", type: "textfield", default: "bad" },
      { id: "width", type: "number", default: 100 },
      { id: "height", type: "number", default: 100 },
      { id: "resolution", type: "picker", options: ["1K"] },
      { id: "quality", type: "picker", options: ["hd"] },
      { id: "referenceImages", type: "textfield" },
      { id: "selectionImage", type: "textfield" },
      { id: "isEditMode", type: "toggle", default: true },
      { id: "resolvedAspectRatio", type: "textfield" },
      // Prototype-pollution keys must be dropped.
      JSON.parse('{"id":"__proto__","type":"textfield","default":"x"}'),
      { id: "prototype", type: "textfield", default: "x" },
      { id: "constructor", type: "textfield", default: "x" },
      { id: "toString", type: "textfield", default: "x" },
      // Invalid items must be dropped.
      null,
      { id: "", type: "toggle" },
      { id: "bad\nid", type: "toggle" },
      { id: "a".repeat(65), type: "toggle" },
      { id: "badType", type: "layer", default: "" },
      { id: "emptyPicker", type: "picker", options: [] },
      { id: "badRange", type: "number", min: 10, max: 5, default: 7 },
      { id: "flatSlider", type: "slider", min: 5, max: 5, default: 5 },
      // Valid controls exercising defaults, clamping, option shapes, placement, and visibleWhen.
      {
        id: "style",
        label: "风格",
        type: "segments",
        default: "nonexistent",
        options: [
          "photo",
          { value: "anime", label: "动漫" },
          { value: "photo", label: "重复项应去重" },
        ],
      },
      // Duplicate id must be ignored (first wins).
      {
        id: "style",
        label: "重复风格",
        type: "textfield",
        default: "override",
      },
      {
        id: "strength",
        label: "强度",
        type: "slider",
        placement: "advanced",
        min: 0,
        max: 10,
        step: 0.5,
        default: 99,
        visibleWhen: { style: "anime" },
      },
      {
        id: "seed",
        type: "number",
        placement: "advanced",
        min: 1,
        max: 100,
        step: -2,
        default: -5,
        visibleWhen: { style: ["anime", "photo"], enhance: true },
      },
      {
        id: "enhance",
        label: "增强",
        type: "toggle",
        default: "true" as unknown as boolean,
      },
      {
        id: "note",
        label: "备注",
        type: "textfield",
        default: "ok\n" + "z".repeat(600),
        // Self-reference and reference to dropped reserved key must fail open (strip visibleWhen).
        visibleWhen: { prompt: "x" },
      },
      {
        id: "selfRef",
        type: "picker",
        options: ["a", "b"],
        default: "b",
        visibleWhen: { selfRef: "a" },
      },
    ];

    const bridge: ExtensionDesktopBridge = {
      async call(method: string) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-ctrl-sanitize",
            extensions: [
              {
                id: "ctrl-ext",
                manifest: {
                  schemaVersion: 1,
                  id: "ctrl-ext",
                  name: "Ctrl Ext",
                  version: "1.0.0",
                  contributes: {
                    provider: { id: "ctrl-ext", name: "Ctrl Ext" },
                    models: [],
                  },
                },
                models: [
                  {
                    id: "main",
                    name: "Main",
                    kind: "image",
                    controls: rawControls,
                  },
                  {
                    id: "capped",
                    name: "Capped",
                    kind: "image",
                    controls: manyValid,
                  },
                ],
              },
            ],
          } as never;
        }
        return null as never;
      },
    };

    await hydrateExtensions(bridge);

    const model = ModelManager.getModel("ext:ctrl-ext:main")!;
    const controls = model.uiControls ?? [];
    expect(controls.map((c) => c.id)).toEqual([
      "style",
      "strength",
      "seed",
      "enhance",
      "note",
      "selfRef",
    ]);

    const byId = new Map(controls.map((c) => [c.id, c]));
    expect(byId.get("style")).toMatchObject({
      label: "风格",
      type: "segments",
      placement: "primary",
      defaultValue: "photo",
      options: [
        { value: "photo", label: "photo" },
        { value: "anime", label: "动漫" },
      ],
    });
    expect(byId.get("strength")).toMatchObject({
      placement: "advanced",
      min: 0,
      max: 10,
      step: 0.5,
      defaultValue: 10,
    });
    expect(byId.get("seed")).toMatchObject({
      label: "seed",
      placement: "advanced",
      min: 1,
      max: 100,
      defaultValue: 1,
    });
    expect(byId.get("seed")?.step).toBeUndefined();
    expect(byId.get("enhance")?.defaultValue).toBe(false);
    expect(String(byId.get("note")?.defaultValue)).toHaveLength(500);
    expect(String(byId.get("note")?.defaultValue)).not.toContain("\n");
    expect(byId.get("note")?.visibleWhen).toBeUndefined();
    expect(byId.get("selfRef")?.visibleWhen).toBeUndefined();

    // visibleWhen evaluation follows tool.ts rules (AND across keys, OR across arrays, default fallback).
    const ctx = { isEditMode: false, hasImageInputs: false };
    expect(
      getVisibleModelUiControls(
        model,
        "advanced",
        { style: "photo", enhance: false, strength: 8, seed: 42 },
        ctx,
      ).map((c) => c.id),
    ).toEqual([]);
    expect(
      getVisibleModelUiControls(
        model,
        "advanced",
        { style: "anime", enhance: true, strength: 8, seed: 42 },
        ctx,
      ).map((c) => c.id),
    ).toEqual(["strength", "seed"]);

    // Max 24 controls per model enforced.
    const capped = ModelManager.getModel("ext:ctrl-ext:capped")!;
    expect(capped.uiControls).toHaveLength(24);
  });

  it("never truncates or rewrites option values, drops overlong/control-char values, and allows up to 200 options", async () => {
    const val256 = "v".repeat(256);
    const val257 = "x".repeat(257);
    const str200 = "s".repeat(200);
    const longLabel = "L".repeat(100);
    const manyOptions = Array.from({ length: 205 }, (_, i) => `opt_${i}`);

    const bridge: ExtensionDesktopBridge = {
      async call(method: string) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-ctrl-opt-values",
            extensions: [
              {
                id: "opt-ext",
                manifest: {
                  schemaVersion: 1,
                  id: "opt-ext",
                  name: "Opt Ext",
                  version: "1.0.0",
                  contributes: {
                    provider: { id: "opt-ext", name: "Opt Ext" },
                    models: [],
                  },
                },
                models: [
                  {
                    id: "opt-model",
                    name: "Opt Model",
                    kind: "image",
                    controls: [
                      {
                        id: "preset",
                        type: "picker",
                        default: val256,
                        options: [
                          val257,
                          { value: val257, label: "too long obj" },
                          "bad\nval",
                          { value: "bad\tval", label: "bad tab" },
                          str200,
                          { value: val256, label: longLabel },
                          { value: " raw ", label: "With Spaces" },
                        ],
                      },
                      {
                        id: "strictDefault",
                        type: "picker",
                        // Must NOT trim default to match "raw" or truncate to match val256.
                        default: " raw",
                        options: [
                          { value: "first", label: "First" },
                          { value: " raw ", label: "Exact Spaces" },
                        ],
                      },
                      {
                        id: "droppedDefault",
                        type: "picker",
                        default: val257,
                        options: [
                          val257,
                          { value: "fallback", label: "Fallback" },
                        ],
                      },
                      {
                        id: "bigList",
                        type: "picker",
                        default: "opt_199",
                        options: manyOptions,
                      },
                    ],
                  },
                ],
              },
            ],
          } as never;
        }
        return null as never;
      },
    };

    await hydrateExtensions(bridge);

    const model = ModelManager.getModel("ext:opt-ext:opt-model")!;
    const byId = new Map((model.uiControls ?? []).map((c) => [c.id, c]));

    const preset = byId.get("preset")!;
    expect(preset.options).toEqual([
      { value: str200, label: str200.slice(0, 64) },
      { value: val256, label: longLabel.slice(0, 64) },
      { value: " raw ", label: "With Spaces" },
    ]);
    expect(preset.defaultValue).toBe(val256);

    expect(byId.get("strictDefault")?.defaultValue).toBe("first");
    expect(byId.get("droppedDefault")?.defaultValue).toBe("fallback");

    const bigList = byId.get("bigList")!;
    expect(bigList.options).toHaveLength(200);
    expect(bigList.defaultValue).toBe("opt_199");
  });

  it("forwards control values (including hidden controls) to generateImage params across supported kinds and omits erase", async () => {
    const invokeCalls: ExtInvokeRequest[] = [];
    const sharedControls = [
      {
        id: "mode",
        label: "模式",
        type: "picker",
        default: "fast",
        options: [
          { value: "fast", label: "快速" },
          { value: "pro", label: "精细" },
        ],
      },
      {
        id: "detail",
        label: "细节度",
        type: "slider",
        placement: "advanced",
        min: 1,
        max: 10,
        step: 1,
        default: 4,
        visibleWhen: { mode: "pro" },
      },
    ];

    const bridge: ExtensionDesktopBridge = {
      async call(method: string, ...args: unknown[]) {
        if (method === "DesktopHost.ExtListLoaded") {
          return {
            revision: "rev-ctrl-kinds",
            extensions: [
              {
                id: "k-ext",
                manifest: {
                  schemaVersion: 1,
                  id: "k-ext",
                  name: "Kinds Ext",
                  version: "1.0.0",
                  contributes: {
                    provider: { id: "k-ext", name: "Kinds Ext" },
                    models: [],
                  },
                },
                models: [
                  {
                    id: "img-m",
                    name: "Img",
                    kind: "image",
                    controls: sharedControls,
                  },
                  {
                    id: "out-m",
                    name: "Out",
                    kind: "outpaint",
                    controls: sharedControls,
                  },
                  {
                    id: "up-m",
                    name: "Up",
                    kind: "upscale",
                    controls: sharedControls,
                  },
                  {
                    id: "er-m",
                    name: "Er",
                    kind: "erase",
                    controls: sharedControls,
                  },
                ],
              },
            ],
          } as never;
        }
        if (method === "DesktopHost.ExtInvoke") {
          invokeCalls.push(args[0] as ExtInvokeRequest);
          return ["https://cdn.example.com/ok.png"] as never;
        }
        return null as never;
      },
    };

    await hydrateExtensions(bridge);

    // 1. image: hidden control (`detail`, hidden when mode === "fast") still passes its current value.
    const imgModel = ModelManager.getModel("ext:k-ext:img-m")!;
    const collectedImg = collectModelOptions(
      imgModel,
      { modelParams: { mode: "fast", detail: 9 } },
      false,
      false,
    );
    const imgPayload = imgModel.createPayload({
      prompt: "draw",
      width: 1024,
      height: 1024,
      isEditMode: false,
      ...collectedImg,
    });
    await executeExtensionImageGeneration(imgModel.id, imgPayload, {
      requestId: "req-img",
    });
    const imgReq = invokeCalls.at(-1)?.argsJson?.[0] as {
      params: Record<string, unknown>;
    };
    expect(imgReq.params.mode).toBe("fast");
    expect(imgReq.params.detail).toBe(9);

    // 2. outpaint: uses the same editModel.uiControls & collectModelOptions pipeline.
    const outEntry = getOutpaintSelectableModels().find(
      (m) => m.id === "ext:k-ext:out-m",
    );
    expect(outEntry?.editModel?.uiControls).toHaveLength(2);
    const outCollected = collectModelOptions(
      outEntry!.editModel!,
      { modelParams: { mode: "fast", detail: 7 } },
      true,
      true,
    );
    const outPayload = outEntry!.editModel!.createPayload({
      prompt: "expand",
      width: 1024,
      height: 1024,
      isEditMode: true,
      ...outCollected,
    });
    await executeExtensionImageGeneration(outEntry!.id, outPayload, {
      requestId: "req-out",
    });
    const outReq = invokeCalls.at(-1)?.argsJson?.[0] as {
      params: Record<string, unknown>;
    };
    expect(outReq.params.mode).toBe("fast");
    expect(outReq.params.detail).toBe(7);

    // 3. upscale: maps controls to UpscaleParamDescriptor with visibleWhen & preserves hidden value on normalize.
    const upModel = getUpscaleModels().find((m) => m.id === "ext:k-ext:up-m");
    expect(upModel?.params.map((p) => p.id)).toEqual(["mode", "detail"]);
    expect(
      visibleUpscaleParams(upModel!.id, { mode: "fast", detail: 8 }).map(
        (p) => p.id,
      ),
    ).toEqual(["mode"]);
    expect(
      visibleUpscaleParams(upModel!.id, { mode: "pro", detail: 8 }).map(
        (p) => p.id,
      ),
    ).toEqual(["mode", "detail"]);
    expect(
      normalizeUpscaleParams(upModel!.id, { mode: "fast", detail: 8 }),
    ).toEqual({ mode: "fast", detail: 8 });

    // 4. erase: unsupported kind does not expose controls.
    const erModel = getEraseModels().find((m) => m.id === "ext:k-ext:er-m");
    expect(erModel).toBeDefined();
    expect(erModel?.options).toBeUndefined();
  });
});
