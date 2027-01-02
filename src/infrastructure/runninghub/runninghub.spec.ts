import { beforeEach, describe, expect, it, vi } from "vitest";

const { localItems, secureItems } = vi.hoisted(() => ({
  localItems: new Map<string, string>(),
  secureItems: new Map<string, Uint8Array>(),
}));

vi.mock("../../globals", () => ({
  photoshop: {
    app: {},
    core: {},
    action: {},
  },
  uxp: {
    storage: {
      localStorage: {
        getItem: (key: string) => localItems.get(key) ?? null,
        setItem: (key: string, value: string) => localItems.set(key, value),
        removeItem: (key: string) => localItems.delete(key),
      },
      secureStorage: {
        getItem: vi.fn(async (key: string) => secureItems.get(key) ?? null),
        setItem: vi.fn(async (key: string, value: Uint8Array) => {
          secureItems.set(key, value);
        }),
        removeItem: vi.fn(async (key: string) => {
          secureItems.delete(key);
        }),
      },
    },
  },
}));

import { ModelManager } from "../../core/models/model-manager";
import { PROMPT_OPTIMIZATION_PROVIDER_IDS } from "../../core/prompt-optimization";
import { setLanguage } from "../../i18n";
import { getOutpaintSelectableModels } from "../../models/outpaint";
import { modelsRpcHandlers } from "../../webview-bridge/host/rpc/models";
import { resetCredentialStoreCacheForTests } from "../storage/credential-store";
import {
  getApiKey,
  getProviders,
  getRunningHubApiKey,
  getRunningHubSite,
  getUnifiedProviderApiKey,
  KEY_REUSABLE_LLM_PROVIDERS,
  saveRunningHubApiKey,
  setRunningHubSite,
} from "../storage";
import {
  addRunningHubEntriesFromInput,
  buildRunningHubSubmitPlan,
  compileRunningHubEntryToModel,
  configureRunningHubRuntimeForTests,
  createMemoryRunningHubFileStorage,
  fetchRunningHubBalance,
  mapRunningHubEntrySchema,
  mapRunningHubApiError,
  parseJsonPreservingLargeIds,
  parseRunningHubInput,
  parseRunningHubListOptions,
  resetRunningHubRuntimeForTests,
  RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID,
  RunningHubClient,
  RunningHubEntryRepository,
  RunningHubError,
  sanitizeRunningHubText,
  saveRunningHubKeyAndRefresh,
  saveRunningHubSiteAndRefresh,
  type RunningHubNodeInfo,
  type RunningHubStoredEntry,
} from "./index";

function jsonResponse(body: unknown, status = 200): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  } as unknown as Response;
}

// Official example from RunningHub /api/webapp/apiCallDemo documentation.
const DOC_FLUX_KONTEXT_NODE_INFO: RunningHubNodeInfo[] = [
  {
    nodeId: "39",
    nodeName: "LoadImage",
    fieldName: "image",
    fieldValue: "a293d89506f9c484f4ea5695f93024a80cd62ef98f4ee4543faba357536b37ec.jpg",
    fieldData:
      '[["bd7129b7707661dc1f37ec6a00af5605cca6d18ea51d0d37e26e3ff0d3bdb515.png", "example.png"], {"image_upload": true}]',
    fieldType: "IMAGE",
    description: "上传图像",
    descriptionEn: "Upload image",
  },
  {
    nodeId: "37",
    nodeName: "RH_ComfyFluxKontext",
    fieldName: "model",
    fieldValue: "flux-kontext-pro",
    fieldData:
      '[{"name":"flux-kontext-pro","index":"flux-kontext-pro","description":"flux-kontext-pro 模型（默认）"},{"name":"flux-kontext-max","index":"flux-kontext-max","description":"flux-kontext-maX 模型"},{"default":"flux-kontext-pro","description":"忽略"}]',
    fieldType: "LIST",
    description: "模型切换",
    descriptionEn: "Model switch",
  },
  {
    nodeId: "37",
    nodeName: "RH_ComfyFluxKontext",
    fieldName: "aspect_ratio",
    fieldValue: "match_input_image",
    fieldData:
      '[{"name":"match_input_image","index":"match_input_image","description":"匹配上传图像比例"},{"name":"1:1","index":"1:1","description":"1:1 正方形"},{"name":"16:9","index":"16:9","description":"16:9 横版宽屏"},{"default":"match_input_image","description":"忽略"}]',
    fieldType: "LIST",
    description: "输出比例",
    descriptionEn: "Output ratio",
  },
  {
    nodeId: "52",
    nodeName: "RH_Translator",
    fieldName: "prompt",
    fieldValue: "给这个女人的发型变成齐耳短发,",
    fieldData: '["STRING", {"default": "", "multiline": true}]',
    fieldType: "STRING",
    description: "图像编辑文本输入框",
    descriptionEn: "Image editing text input box",
  },
];

describe("RunningHub core: site/key isolation, 19-digit IDs, mapping & errors", () => {
  beforeEach(() => {
    localItems.clear();
    secureItems.clear();
    resetCredentialStoreCacheForTests();
    resetRunningHubRuntimeForTests();
    setLanguage("zh");
  });

  it("isolates cn and intl keys, uses shared runninghub_site pref, and excludes runninghub from LLM & outpaint", async () => {
    expect(getProviders().some((p) => p.id === "runninghub")).toBe(true);
    expect(KEY_REUSABLE_LLM_PROVIDERS.has("runninghub" as never)).toBe(false);
    expect(
      (PROMPT_OPTIMIZATION_PROVIDER_IDS as readonly string[]).includes(
        "runninghub",
      ),
    ).toBe(false);

    expect(getRunningHubSite()).toBe("cn");
    await saveRunningHubApiKey("cn", "rh-cn-secret-1111");
    await saveRunningHubApiKey("intl", "rh-intl-secret-2222");

    expect(await getApiKey("runninghub")).toBe("rh-cn-secret-1111");
    expect(await getApiKey("runninghub-intl")).toBe("rh-intl-secret-2222");
    expect(await getRunningHubApiKey("cn")).toBe("rh-cn-secret-1111");
    expect(await getRunningHubApiKey("intl")).toBe("rh-intl-secret-2222");
    expect(await getUnifiedProviderApiKey("runninghub")).toBe(
      "rh-cn-secret-1111",
    );

    setRunningHubSite("intl");
    expect(localItems.get("runninghub_site")).toBe("intl");
    expect(await getUnifiedProviderApiKey("runninghub")).toBe(
      "rh-intl-secret-2222",
    );

    // Clearing intl key leaves cn key intact.
    await saveRunningHubApiKey("intl", "");
    expect(await getRunningHubApiKey("intl")).toBe("");
    expect(await getRunningHubApiKey("cn")).toBe("rh-cn-secret-1111");

    // Verify requests target the right domain for each site and entries are shared.
    const seenUrls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      seenUrls.push(url);
      return jsonResponse({
        code: 0,
        msg: "success",
        data: {
          remainCoins: "1234",
          currentTaskCounts: "2",
          remainMoney: null,
          currency: null,
          remainPoint: 56.5,
        },
      });
    });
    const repo = new RunningHubEntryRepository({
      storage: createMemoryRunningHubFileStorage(),
    });
    configureRunningHubRuntimeForTests({
      client: new RunningHubClient({ fetchImpl }),
      repository: repo,
    });

    await saveRunningHubSiteAndRefresh("cn");
    const cnBalance = await fetchRunningHubBalance();
    expect(cnBalance).toEqual({
      site: "cn",
      points: "56.5",
      coins: "1234",
      runningTasks: 2,
    });
    expect("money" in cnBalance).toBe(false);
    expect("currency" in cnBalance).toBe(false);

    await saveRunningHubKeyAndRefresh("intl", "rh-intl-secret-9999");
    await saveRunningHubSiteAndRefresh("intl");
    const intlBalance = await fetchRunningHubBalance();
    expect(intlBalance.site).toBe("intl");
    expect(seenUrls[0]).toBe("https://www.runninghub.cn/uc/openapi/accountStatus");
    expect(seenUrls[1]).toBe("https://www.runninghub.ai/uc/openapi/accountStatus");

    // RunningHub models never appear in outpaint even when enabled in ModelManager.
    const entry: RunningHubStoredEntry = {
      key: "app:1938625710351437826",
      kind: "app",
      id: "1938625710351437826",
      name: "Flux Kontext",
      enabled: true,
      appNodeInfoList: DOC_FLUX_KONTEXT_NODE_INFO,
    };
    ModelManager.setDynamicModels("runninghub", [
      compileRunningHubEntryToModel(entry),
    ]);
    expect(ModelManager.getModel("runninghub:app:1938625710351437826")).toBeDefined();
    const outpaintModels = getOutpaintSelectableModels({
      enabledProviderIds: new Set(["runninghub"]),
    });
    expect(
      outpaintModels.some((m) => m.providerId === "runninghub"),
    ).toBe(false);
  });

  it("preserves exact 19-digit Snowflake IDs in URL parsing, JSON parsing, and unknown-ID fallback", async () => {
    // 2009191190196789249 loses precision if converted to JS Number (becomes 2009191190196789200).
    const exactIdA = "2009191190196789249";
    const exactIdB = "1904136902449209346";
    expect(String(Number(exactIdA))).not.toBe(exactIdA);

    const parsed = parseRunningHubInput(
      [
        `https://www.runninghub.cn/zh/ai-detail/${exactIdA}?from=share&utm=1`,
        `https://www.runninghub.ai/en-US/workflow/${exactIdB}?tab=api`,
        "1907035719658053634",
      ].join("\n"),
    );
    expect(parsed.invalidTokens).toEqual([]);
    expect(parsed.items).toEqual([
      {
        raw: `https://www.runninghub.cn/zh/ai-detail/${exactIdA}?from=share&utm=1`,
        kind: "app",
        id: exactIdA,
      },
      {
        raw: `https://www.runninghub.ai/en-US/workflow/${exactIdB}?tab=api`,
        kind: "workflow",
        id: exactIdB,
      },
      {
        raw: "1907035719658053634",
        kind: "unknown",
        id: "1907035719658053634",
      },
    ]);

    // Raw JSON with bare 19-digit integer stays exact string; string contents stay untouched.
    const rawJson = `{"code":0,"data":{"taskId":${exactIdA},"note":"keep 2009191190196789249 in string","small":42}}`;
    const decoded = parseJsonPreservingLargeIds(rawJson) as {
      data: { taskId: string; note: string; small: number };
    };
    expect(decoded.data.taskId).toBe(exactIdA);
    expect(decoded.data.note).toBe("keep 2009191190196789249 in string");
    expect(decoded.data.small).toBe(42);

    // Pure 19-digit ID tries app first, falls back to workflow only on explicit 901.
    await saveRunningHubApiKey("cn", "rh-cn-test-key");
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("/api/webapp/apiCallDemo")) {
        return jsonResponse({ code: 901, msg: "WEBAPP_NOT_EXISTS", data: null });
      }
      if (url.includes("/api/openapi/getJsonApiFormat")) {
        return jsonResponse({
          code: 0,
          msg: "SUCCESS",
          data: {
            prompt: JSON.stringify({
              "3": {
                class_type: "KSampler",
                inputs: {
                  steps: 20,
                  cfg: 8,
                  denoise: 1,
                  seed: 123,
                  sampler_name: "dpmpp_2m",
                  scheduler: "karras",
                  positive: ["6", 0],
                  negative: ["7", 0],
                  latent_image: ["5", 0],
                  model: ["4", 0],
                },
              },
              "4": {
                class_type: "CheckpointLoaderSimple",
                inputs: { ckpt_name: "sdxl.safetensors" },
              },
              "5": {
                class_type: "EmptyLatentImage",
                inputs: { width: 512, height: 512, batch_size: 1 },
              },
              "6": {
                class_type: "CLIPTextEncode",
                inputs: { text: "a panda", clip: ["4", 1] },
              },
              "7": {
                class_type: "CLIPTextEncode",
                inputs: { text: "", clip: ["4", 1] },
              },
              "9": {
                class_type: "SaveImage",
                inputs: { filename_prefix: "ComfyUI", images: ["3", 0] },
              },
            }),
          },
        });
      }
      return jsonResponse({ code: 500, msg: "unexpected" });
    });

    const repo = new RunningHubEntryRepository({
      storage: createMemoryRunningHubFileStorage(),
    });
    configureRunningHubRuntimeForTests({
      client: new RunningHubClient({ fetchImpl }),
      repository: repo,
    });

    const state = await addRunningHubEntriesFromInput(exactIdA);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("/api/webapp/apiCallDemo");
    expect(calls[1]).toContain("/api/openapi/getJsonApiFormat");
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]).toMatchObject({
      key: `workflow:${exactIdA}`,
      kind: "workflow",
      id: exactIdA,
      enabled: true,
    });
  });

  it("maps official Flux Kontext app example, tolerates AUDIO/VIDEO/unknown, validates images & defaults, and preserves workflow links", () => {
    const extendedNodeInfo: RunningHubNodeInfo[] = [
      ...DOC_FLUX_KONTEXT_NODE_INFO,
      {
        nodeId: "40",
        nodeName: "LoadImage",
        fieldName: "image",
        fieldValue: "default_ref.png",
        fieldType: "IMAGE",
        description: "参考图",
      },
      {
        nodeId: "60",
        fieldName: "preset",
        fieldValue: "fast",
        fieldData: '[["fast", "quality"], {}]',
        fieldType: "LIST",
        description: "速度档位",
      },
      {
        nodeId: "61",
        fieldName: "steps",
        fieldValue: "20",
        fieldData: '["INT", {"default": 20, "min": 1, "max": 50, "step": 1}]',
        fieldType: "INT",
        description: "步数",
      },
      {
        nodeId: "62",
        fieldName: "upscale",
        fieldValue: "true",
        fieldType: "BOOLEAN",
        description: "高清放大",
      },
      {
        nodeId: "63",
        fieldName: "style_note",
        fieldValue: "cinematic",
        fieldType: "STRING",
        description: "风格备注",
      },
      {
        nodeId: "70",
        fieldName: "audio",
        fieldValue: "bgm.mp3",
        fieldType: "AUDIO",
        description: "音频",
      },
      {
        nodeId: "71",
        fieldName: "video",
        fieldValue: "clip.mp4",
        fieldType: "VIDEO",
        description: "视频",
      },
      {
        nodeId: "72",
        fieldName: "custom_blob",
        fieldValue: "raw_default",
        fieldType: "CUSTOM_UNKNOWN",
      },
    ];

    const entry: RunningHubStoredEntry = {
      key: "app:1877265245566922800",
      kind: "app",
      id: "1877265245566922800",
      name: "Flux Kontext单图模式",
      enabled: true,
      appNodeInfoList: extendedNodeInfo,
    };

    const schema = mapRunningHubEntrySchema(entry);
    expect(schema.imageSlots.map((s) => `${s.nodeId}:${s.fieldName}`)).toEqual([
      "39:image",
      "40:image",
    ]);
    expect(schema.primaryPrompt).toEqual({
      nodeId: "52",
      fieldName: "prompt",
      defaultValue: "给这个女人的发型变成齐耳短发,",
    });

    const modelCtrl = schema.controls.find((c) => c.label === "模型切换");
    expect(modelCtrl?.type).toBe("picker");
    // Entry with `default` is ignored.
    expect(
      (modelCtrl?.options as Array<{ value: string }>).map((o) => o.value),
    ).toEqual(["flux-kontext-pro", "flux-kontext-max"]);

    const presetOpts = parseRunningHubListOptions('[["fast", "quality"], {}]');
    expect(presetOpts.map((o) => o.value)).toEqual(["fast", "quality"]);

    const stepsCtrl = schema.controls.find((c) => c.label === "步数");
    expect(stepsCtrl).toMatchObject({
      type: "number",
      defaultValue: 20,
      min: 1,
      max: 50,
      step: 1,
    });
    const toggleCtrl = schema.controls.find((c) => c.label === "高清放大");
    expect(toggleCtrl).toMatchObject({ type: "toggle", defaultValue: true });
    const noteCtrl = schema.controls.find((c) => c.label === "风格备注");
    expect(noteCtrl).toMatchObject({
      type: "textfield",
      defaultValue: "cinematic",
    });
    // AUDIO, VIDEO, unknown types do not break mapping or create controls.
    expect(schema.preservedFields).toHaveLength(3);

    const compiled = compileRunningHubEntryToModel(entry);
    expect(compiled.id).toBe("runninghub:app:1877265245566922800");
    expect(compiled.capabilities.edit).toBe(true);
    expect(compiled.capabilities.ref_images).toBe(true);
    expect(compiled.capabilities.maxRefImages).toBe(1);
    expect(compiled.capabilities.maxRefImagesGenerate).toBe(2);

    // Zero images when app has IMAGE inputs throws before submit.
    const emptyImgPayload = compiled.createPayload({
      prompt: "",
      width: 512,
      height: 512,
      isEditMode: false,
      selectionImage: null,
      referenceImages: [],
    });
    expect(() => buildRunningHubSubmitPlan(entry, emptyImgPayload)).toThrow(
      RunningHubError,
    );

    // Providing 1 image for 2 IMAGE slots uploads 1st and keeps default for 2nd; blank prompt keeps default.
    const oneImgPayload = compiled.createPayload({
      prompt: "   ",
      width: 512,
      height: 512,
      isEditMode: true,
      selectionImage: "data:image/png;base64,iVBORw0KGgo=",
      referenceImages: [],
      [modelCtrl!.id]: "flux-kontext-max",
    });
    const plan = buildRunningHubSubmitPlan(entry, oneImgPayload);
    expect(plan.imagesToUpload).toHaveLength(1);
    const nodeInfoList = plan.buildNodeInfoList(
      new Map([[0, "openapi/uploaded_1.png"]]),
    );
    expect(
      nodeInfoList.find((n) => n.nodeId === "39" && n.fieldName === "image")
        ?.fieldValue,
    ).toBe("openapi/uploaded_1.png");
    expect(
      nodeInfoList.find((n) => n.nodeId === "40" && n.fieldName === "image")
        ?.fieldValue,
    ).toBe("default_ref.png");
    expect(
      nodeInfoList.find((n) => n.nodeId === "52" && n.fieldName === "prompt")
        ?.fieldValue,
    ).toBe("给这个女人的发型变成齐耳短发,");
    expect(
      nodeInfoList.find((n) => n.nodeId === "37" && n.fieldName === "model")
        ?.fieldValue,
    ).toBe("flux-kontext-max");
    expect(
      nodeInfoList.find((n) => n.nodeId === "70" && n.fieldName === "audio")
        ?.fieldValue,
    ).toBe("bgm.mp3");

    // Workflow mapping reuses graph-analyzer and never alters array-valued link fields.
    const wfEntry: RunningHubStoredEntry = {
      key: "workflow:1904136902449209346",
      kind: "workflow",
      id: "1904136902449209346",
      name: "SDXL Basic",
      enabled: true,
      workflowPrompt: {
        "3": {
          class_type: "KSampler",
          inputs: {
            steps: 20,
            cfg: 8,
            denoise: 1,
            seed: 669816362794144,
            sampler_name: "dpmpp_2m",
            scheduler: "karras",
            positive: ["6", 0],
            negative: ["7", 0],
            latent_image: ["5", 0],
            model: ["4", 0],
          },
        },
        "4": {
          class_type: "CheckpointLoaderSimple",
          inputs: { ckpt_name: "model.safetensors" },
        },
        "5": {
          class_type: "EmptyLatentImage",
          inputs: { width: 512, height: 512, batch_size: 1 },
        },
        "6": {
          class_type: "CLIPTextEncode",
          inputs: { text: "default panda", clip: ["4", 1] },
        },
        "7": {
          class_type: "CLIPTextEncode",
          inputs: { text: "", clip: ["4", 1] },
        },
        "9": {
          class_type: "SaveImage",
          inputs: { filename_prefix: "ComfyUI", images: ["3", 0] },
        },
      },
    };
    const wfSchema = mapRunningHubEntrySchema(wfEntry);
    expect(wfSchema.primaryPrompt).toEqual({
      nodeId: "6",
      fieldName: "text",
      defaultValue: "default panda",
    });
    expect(
      wfSchema.controlBindings.some(
        (b) =>
          b.fieldName === "positive" ||
          b.fieldName === "clip" ||
          b.fieldName === "model",
      ),
    ).toBe(false);
    const wfModel = compileRunningHubEntryToModel(wfEntry);
    const wfStepsCtrl = wfModel.uiControls?.find((c) => c.id.includes("steps"));
    expect(wfStepsCtrl).toBeDefined();
    const wfPayload = wfModel.createPayload({
      prompt: "new prompt",
      width: 512,
      height: 512,
      isEditMode: false,
      [wfStepsCtrl!.id]: 30,
    });
    const wfNodes = buildRunningHubSubmitPlan(
      wfEntry,
      wfPayload,
    ).buildNodeInfoList(new Map());
    expect(wfNodes).toContainEqual({
      nodeId: "6",
      fieldName: "text",
      fieldValue: "new prompt",
    });
    expect(wfNodes).toContainEqual({
      nodeId: "3",
      fieldName: "steps",
      fieldValue: "30",
    });
  });

  it("maps required error codes in zh/en, handles upload message & query errorCode=806, and redacts API keys", async () => {
    const secret = "rh_super_secret_token_987654321";

    for (const code of ["802", "806", "811", "1002", "332"]) {
      const err = mapRunningHubApiError({ apiCode: code, secretKey: secret });
      expect(err.kind).toBe("invalid_key");
      expect(err.message).toContain("国内站/国际站");
    }
    expect(
      mapRunningHubApiError({
        apiCode: 301,
        rawMessage: "user not exist",
      }).kind,
    ).toBe("invalid_key");
    expect(mapRunningHubApiError({ apiCode: 801 }).kind).toBe("free_user");
    expect(mapRunningHubApiError({ apiCode: 416 }).kind).toBe(
      "insufficient_balance",
    );
    expect(mapRunningHubApiError({ apiCode: 812 }).kind).toBe(
      "insufficient_balance",
    );
    expect(mapRunningHubApiError({ apiCode: 421 }).retryableSubmit).toBe(true);
    expect(mapRunningHubApiError({ apiCode: 415 }).retryableSubmit).toBe(true);
    expect(mapRunningHubApiError({ apiCode: 1520 }).retryableSubmit).toBe(false);
    expect(mapRunningHubApiError({ apiCode: 810 }).kind).toBe(
      "workflow_not_ready",
    );
    expect(mapRunningHubApiError({ apiCode: 901 }).kind).toBe("app_not_found");
    expect(mapRunningHubApiError({ apiCode: 380 }).kind).toBe(
      "workflow_not_found",
    );
    expect(mapRunningHubApiError({ apiCode: 803 }).kind).toBe(
      "params_mismatch",
    );
    expect(mapRunningHubApiError({ apiCode: 433 }).kind).toBe(
      "params_mismatch",
    );
    expect(mapRunningHubApiError({ apiCode: 1501 }).kind).toBe(
      "content_moderation",
    );
    expect(mapRunningHubApiError({ apiCode: 1505 }).kind).toBe(
      "real_people_prohibited",
    );

    const unknownErr = mapRunningHubApiError({
      apiCode: 9999,
      rawMessage: `failed with Bearer ${secret} and apiKey=${secret}`,
      secretKey: secret,
    });
    expect(unknownErr.message).toContain("9999");
    expect(unknownErr.message).not.toContain(secret);
    expect(
      sanitizeRunningHubText(
        `https://www.runninghub.cn/api/webapp/apiCallDemo?apiKey=${secret}&webappId=123`,
        secret,
      ),
    ).not.toContain(secret);

    setLanguage("en");
    const enErr = mapRunningHubApiError({ apiCode: 802 });
    expect(enErr.message).toContain("CN/Intl");

    // Upload uses `message` field, query HTTP 200 can return errorCode=806.
    const client = new RunningHubClient({
      fetchImpl: vi.fn(async (url: string) => {
        if (url.includes("/openapi/v2/media/upload/binary")) {
          return jsonResponse({
            code: 401,
            message: `ApiKey verification failed: ${secret}`,
            data: null,
          });
        }
        return jsonResponse({
          taskId: "2009194900306137089",
          status: "",
          errorCode: "806",
          errorMessage: "APIKEY_USER_NOT_FOUND",
          results: null,
        });
      }),
    });

    await expect(
      client.uploadBinaryImage("cn", secret, {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mimeType: "image/png",
      }),
    ).rejects.toMatchObject({ kind: "invalid_key" });

    await expect(
      client.queryTaskV2("cn", secret, "2009194900306137089"),
    ).rejects.toMatchObject({ kind: "invalid_key", apiCode: "806" });
  });

  it("uses description first for LIST labels, adds advanced instanceType control + 435 error, and maps unique workflow empty-latent size safely", async () => {
    // 1. LIST options prefer description, fallback to name, always submit index.
    const ratioOpts = parseRunningHubListOptions(
      JSON.stringify([
        {
          name: "match_input_image",
          index: "match_input_image",
          description: "匹配上传图像比例",
        },
        {
          name: "1:1",
          index: "idx_square",
          description: "1:1 正方形，适配社交媒体图文 （Instagram/小红书）",
        },
        { name: "custom_only", index: "idx_custom" },
        { default: "match_input_image", description: "忽略" },
      ]),
    );
    expect(ratioOpts).toEqual([
      { value: "match_input_image", label: "匹配上传图像比例" },
      {
        value: "idx_square",
        label: "1:1 正方形，适配社交媒体图文 （Instagram/小红书）",
        tooltip: "1:1 正方形，适配社交媒体图文 （Instagram/小红书）",
      },
      { value: "idx_custom", label: "custom_only" },
    ]);

    // 2. 435 error maps to localized instance_not_found message.
    const err435 = mapRunningHubApiError({ apiCode: 435 });
    expect(err435.kind).toBe("instance_not_found");
    expect(err435.message).toContain("运行机器");

    // 3. App with its own width/height keeps them as independent controls and disables built-in aspect ratio.
    const appWithSize: RunningHubStoredEntry = {
      key: "app:1877265245566922801",
      kind: "app",
      id: "1877265245566922801",
      name: "App With Size",
      enabled: true,
      appNodeInfoList: [
        {
          nodeId: "10",
          fieldName: "width",
          fieldValue: "768",
          fieldType: "INT",
          description: "宽度",
        },
        {
          nodeId: "10",
          fieldName: "height",
          fieldValue: "1024",
          fieldType: "INT",
          description: "高度",
        },
      ],
    };
    const appModel = compileRunningHubEntryToModel(appWithSize);
    expect(appModel.capabilities.aspect_ratio).toBe(false);
    expect(appModel.supportedRatios).toEqual([]);
    expect(appModel.uiControls?.some((c) => c.label === "宽度")).toBe(true);
    expect(appModel.uiControls?.some((c) => c.label === "高度")).toBe(true);
    const instCtrl = appModel.uiControls?.find(
      (c) => c.id === RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID,
    );
    expect(instCtrl).toMatchObject({
      placement: "advanced",
      defaultValue: "default",
    });
    expect(
      (instCtrl?.options as Array<{ value: string }>).map((o) => o.value),
    ).toEqual(["default", "plus", "ultra"]);

    // 4. Workflow with uniquely identifiable numeric EmptyLatentImage enables built-in ratio and scales by original pixel area (8-aligned).
    const wfMappable: RunningHubStoredEntry = {
      key: "workflow:1904136902449209347",
      kind: "workflow",
      id: "1904136902449209347",
      name: "SDXL 1024",
      enabled: true,
      workflowPrompt: {
        "5": {
          class_type: "EmptyLatentImage",
          inputs: { width: 1024, height: 1024, batch_size: 1 },
        },
        "6": {
          class_type: "CLIPTextEncode",
          inputs: { text: "a cat" },
        },
      },
    };
    const wfMappableModel = compileRunningHubEntryToModel(wfMappable);
    expect(wfMappableModel.capabilities.aspect_ratio).toBe(true);
    expect(
      wfMappableModel.uiControls?.some(
        (c) => c.id === RUNNINGHUB_INSTANCE_TYPE_CONTROL_ID,
      ),
    ).toBe(true);

    // 4a. Detached + original ratio preserves workflow default (no width/height override).
    const detachedDefaultNodes = buildRunningHubSubmitPlan(
      wfMappable,
      wfMappableModel.createPayload({
        prompt: "",
        width: 4000,
        height: 3000,
        isEditMode: false,
      }),
    ).buildNodeInfoList(new Map());
    expect(
      detachedDefaultNodes.some(
        (n) => n.fieldName === "width" || n.fieldName === "height",
      ),
    ).toBe(false);

    // 4b. Attached large canvas (4000x3000) + original ratio scales by 1024*1024 pixel area & 8-aligns (never sends 4000x3000).
    const attachedLargeNodes = buildRunningHubSubmitPlan(
      wfMappable,
      wfMappableModel.createPayload({
        prompt: "",
        width: 4000,
        height: 3000,
        isEditMode: true,
      }),
    ).buildNodeInfoList(new Map());
    expect(attachedLargeNodes).toContainEqual({
      nodeId: "5",
      fieldName: "width",
      fieldValue: "1184",
    });
    expect(attachedLargeNodes).toContainEqual({
      nodeId: "5",
      fieldName: "height",
      fieldValue: "888",
    });

    // 4c. Explicit ratio 16:9 scales by 1024*1024 pixel area & 8-aligns.
    const ratio169Nodes = buildRunningHubSubmitPlan(
      wfMappable,
      wfMappableModel.createPayload({
        prompt: "",
        width: 4000,
        height: 3000,
        isEditMode: false,
        resolvedAspectRatio: "16:9",
      }),
    ).buildNodeInfoList(new Map());
    expect(ratio169Nodes).toContainEqual({
      nodeId: "5",
      fieldName: "width",
      fieldValue: "1368",
    });
    expect(ratio169Nodes).toContainEqual({
      nodeId: "5",
      fieldName: "height",
      fieldValue: "768",
    });

    // 5. Workflow with linked empty-latent width or multiple empty-latent nodes disables built-in aspect ratio.
    const wfLinked: RunningHubStoredEntry = {
      key: "workflow:1904136902449209348",
      kind: "workflow",
      id: "1904136902449209348",
      name: "Linked Latent",
      enabled: true,
      workflowPrompt: {
        "5": {
          class_type: "EmptyLatentImage",
          inputs: { width: ["10", 0], height: 1024, batch_size: 1 },
        },
      },
    };
    const wfMultiLatent: RunningHubStoredEntry = {
      key: "workflow:1904136902449209349",
      kind: "workflow",
      id: "1904136902449209349",
      name: "Two Latents",
      enabled: true,
      workflowPrompt: {
        "5": {
          class_type: "EmptyLatentImage",
          inputs: { width: 1024, height: 1024, batch_size: 1 },
        },
        "6": {
          class_type: "EmptySD3LatentImage",
          inputs: { width: 1024, height: 1024, batch_size: 1 },
        },
      },
    };
    expect(compileRunningHubEntryToModel(wfLinked).capabilities.aspect_ratio).toBe(false);
    expect(compileRunningHubEntryToModel(wfMultiLatent).capabilities.aspect_ratio).toBe(false);

    // 6. models.resolveUiState returns empty supportedRatios in both modes for non-ratio models,
    //    and non-empty presets for workflows with mappable empty-latent nodes.
    ModelManager.setDynamicModels("runninghub", [appModel, wfMappableModel]);
    const appUiGen = (await modelsRpcHandlers["models.resolveUiState"]({
      modelId: appModel.id,
      isEditMode: false,
      hasImageInputs: false,
      controls: {},
    })) as { supportedRatios: string[] };
    const appUiEdit = (await modelsRpcHandlers["models.resolveUiState"]({
      modelId: appModel.id,
      isEditMode: true,
      hasImageInputs: true,
      controls: {},
    })) as { supportedRatios: string[] };
    expect(appUiGen.supportedRatios).toEqual([]);
    expect(appUiEdit.supportedRatios).toEqual([]);

    const wfUiEdit = (await modelsRpcHandlers["models.resolveUiState"]({
      modelId: wfMappableModel.id,
      isEditMode: true,
      hasImageInputs: true,
      controls: {},
    })) as { supportedRatios: string[] };
    expect(wfUiEdit.supportedRatios.length).toBeGreaterThan(0);
  });
});
