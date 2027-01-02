import { describe, expect, it, vi } from "vitest";

import { uxp } from "../../globals";

import {
  comfyModelOverrideKey,
  type ComfyCapabilities,
  type HenjiWorkflowPackage,
} from "../../core/types/comfyui";
import type { GenerationCheckpoint } from "../../core/types/generation-checkpoint";
import { extractTaskErrorPatch } from "../../core/types/task-diagnostic";
import { t } from "../../i18n";
import { ComfyClientError, ComfyUiClient, type ComfyFetch } from "./client";
import {
  buildEffectivePackageForPreflight,
  classifyMissingComfyNodes,
  collectOutputsFromHistory,
  ComfyUiGenerationBridge,
  compileRuntimePrompt,
  extractHeavyModelWeights,
  formatPreflightBlockMessage,
  shouldFreeVramOnWorkflowSwitch,
} from "./comfyui-bridge";
import { analyzeComfyApiPrompt } from "./graph-analyzer";
import { computeComfyEndpointFingerprint } from "./hash";
import { encodePng } from "./png-encoder";
import {
  configureComfyUiRuntimeForTests,
  resetComfyUiRuntimeForTests,
  resolveComfyPreCaptureContext,
  runComfyWorkflowPreflight,
  saveComfyWorkflowModelOverrides,
  syncRemoteComfyWorkflowsIfChanged,
} from "./runtime";
import {
  ComfyWorkflowRepository,
  createMemoryWorkflowFileStorage,
} from "./workflow-repository";
import { compileWorkflowToModel } from "./workflow-to-model";

const VANILLA_CAPS: ComfyCapabilities = {
  bridgeAvailable: false,
  protocolVersion: 0,
  rawBlobTransfer: false,
  workflowSync: false,
  preflight: false,
  rawOutputTransfer: false,
  jobsApi: false,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ComfyUiGenerationBridge", () => {
  it("compiles runtime prompt without mutating original, applies pathRemaps, injects media/params/size/seeds, and rewrites SaveImage to PreviewImage", () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": {
          class_type: "CheckpointLoaderSimple",
          inputs: { ckpt_name: "win\\sdxl.safetensors" },
        },
        "2": { class_type: "CLIPTextEncode", inputs: { text: "old", clip: ["1", 1] } },
        "3": { class_type: "LoadImage", inputs: { image: "old.png" } },
        "4": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
        "4b": { class_type: "VAEEncode", inputs: { pixels: ["3", 0], vae: ["1", 2] } },
        "5": {
          class_type: "KSampler",
          inputs: {
            model: ["1", 0],
            positive: ["2", 0],
            latent_image: ["4b", 0],
            seed: 1,
            denoise: 0.8,
          },
        },
        "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
        "7": {
          class_type: "SaveImage",
          inputs: { images: ["6", 0], filename_prefix: "pollute" },
        },
      },
      { id: "wf_compile", name: "Compile Test" },
    );

    const model = compileWorkflowToModel(pkg);
    const payload = model.createPayload({
      prompt: "new prompt",
      width: 1021,
      height: 765,
      isEditMode: true,
      node_5_denoise: 0.45,
    });

    const runtime = compileRuntimePrompt({
      workflow: pkg,
      payload,
      uploadedSourcePath: "uploaded/canvas.png",
      preflight: {
        ok: true,
        missingNodes: [],
        missingModels: [],
        pathRemaps: { "win\\sdxl.safetensors": "win/sdxl.safetensors" },
      },
      avoidOutputPollution: true,
      seedGenerator: () => 987654,
    });

    // Original package prompt untouched!
    expect(pkg.prompt["2"].inputs.text).toBe("old");
    expect(pkg.prompt["7"].class_type).toBe("SaveImage");

    // Runtime copy transformed accurately
    expect(runtime["1"].inputs.ckpt_name).toBe("win/sdxl.safetensors");
    expect(runtime["2"].inputs.text).toBe("new prompt");
    expect(runtime["3"].inputs.image).toBe("uploaded/canvas.png");
    expect(runtime["4"].inputs.width).toBe(1024); // snapped to multipleOf=8
    expect(runtime["4"].inputs.height).toBe(768);
    expect(runtime["5"].inputs.seed).toBe(987654);
    expect(runtime["5"].inputs.denoise).toBe(0.45);
    expect(runtime["7"].class_type).toBe("PreviewImage");
    expect(runtime["7"].inputs.filename_prefix).toBeUndefined();
  });

  it("executes end-to-end: uploads media, submits prompt, commits minimal checkpoint via onPending, downloads auth-protected outputs", async () => {
    const outPng = encodePng(new Uint8Array([12, 34, 56, 255]), 1, 1, 4);
    const pkg = analyzeComfyApiPrompt(
      {
        "1": { class_type: "CLIPTextEncode", inputs: { text: "base" } },
        "2": { class_type: "LoadImage", inputs: { image: "canvas.png" } },
        "3": { class_type: "VAEEncode", inputs: { pixels: ["2", 0] } },
        "4": {
          class_type: "KSampler",
          inputs: { positive: ["1", 0], latent_image: ["3", 0], seed: 1, denoise: 0.7 },
        },
        "5": {
          class_type: "HenjiccOutput",
          inputs: {
            images: ["4", 0],
            output_mode: "edit_result",
            layer_name: "Edited Layer",
            blend_mode: "normal",
            opacity: 100,
            post_process: "align_and_blend",
          },
        },
      },
      { id: "qwen_edit", name: "Qwen Edit" },
    );

    const authHeadersSeen: string[] = [];
    const fetchMock = vi.fn<ComfyFetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("Authorization");
      if (auth) authHeadersSeen.push(`${new URL(String(url)).pathname}:${auth}`);
      const pathname = new URL(String(url)).pathname;

      if (pathname === "/upload/image") {
        return jsonResponse({ name: "in_01.png", subfolder: "", type: "input" });
      }
      if (pathname === "/prompt") {
        return jsonResponse({ prompt_id: "prompt-abc", number: 1 });
      }
      if (pathname === "/history/prompt-abc") {
        return jsonResponse({
          "prompt-abc": {
            status: { completed: true, status_str: "success" },
            outputs: {
              "5": {
                henjicc_outputs: [
                  {
                    filename: "res_01.png",
                    subfolder: "henjicc",
                    type: "temp",
                    output_mode: "edit_result",
                    layer_name: "Edited Layer",
                    blend_mode: "normal",
                    opacity: 100,
                    post_process: "align_and_blend",
                    width: 1,
                    height: 1,
                  },
                ],
              },
            },
          },
        });
      }
      if (pathname === "/view") {
        const copy = new Uint8Array(outPng.byteLength);
        copy.set(outPng);
        return new Response(copy.buffer, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new ComfyUiClient({
      fetchImpl: fetchMock,
      WebSocketImpl: undefined,
      pollIntervalMs: 10,
    });
    const bridge = new ComfyUiGenerationBridge({ client });

    let capturedCheckpoint: GenerationCheckpoint | undefined;
    const livePhases: Array<string | undefined> = [];

    const result = await bridge.execute({
      workflow: pkg,
      payload: {
        prompt: "secret user prompt",
        width: 512,
        height: 512,
        _comfyWorkflowId: "qwen_edit",
        _comfyParams: { node_4_denoise: 0.6 },
      },
      sourceMedia: {
        kind: "raw",
        pixels: new Uint8Array([255, 255, 255, 255]),
        width: 1,
        height: 1,
        channels: 4,
      },
      requestId: "req-1",
      config: { baseUrl: "http://127.0.0.1:8188", token: "my-secret-token" },
      capabilities: VANILLA_CAPS,
      onPending: async (cp) => {
        capturedCheckpoint = cp;
      },
      onLiveUpdate: (state) => {
        livePhases.push(state.phase);
      },
    });

    expect(capturedCheckpoint).toBeDefined();
    expect(capturedCheckpoint?.engine).toBe("comfyui");
    expect(capturedCheckpoint?.sdkModelId).toBe("comfyui:qwen_edit");
    expect(capturedCheckpoint?.taskId).toBe("prompt-abc");
    expect(capturedCheckpoint?.providerId).toBe("comfyui");
    expect(capturedCheckpoint?.credentialFingerprint).toBe(
      computeComfyEndpointFingerprint("http://127.0.0.1:8188", "my-secret-token"),
    );
    // Checkpoint MUST NOT contain raw prompt, token, or base64 media!
    const serializedCp = JSON.stringify(capturedCheckpoint);
    expect(serializedCp).not.toContain("my-secret-token");
    expect(serializedCp).not.toContain("secret user prompt");
    expect(serializedCp).not.toContain("data:image");

    expect(result.promptId).toBe("prompt-abc");
    expect(result.resultUrls).toHaveLength(1);
    expect(result.resultUrls[0].startsWith("data:image/png;base64,")).toBe(true);
    expect(result.outputs[0]).toEqual({
      nodeId: "5",
      resultIndex: 0,
      role: "edit_result",
      layerName: "Edited Layer",
      blendMode: "normal",
      opacity: 100,
      postProcess: "align_and_blend",
      width: 1,
      height: 1,
      remoteFile: { filename: "res_01.png", subfolder: "henjicc", type: "temp" },
    });
    expect(authHeadersSeen).toContain("/view:Bearer my-secret-token");
    expect(livePhases).toContain("uploading");
    expect(livePhases).toContain("downloading");
  });

  it("lets fixed-task workflows run on their built-in prompt but still requires one elsewhere", () => {
    const build = (outputMode: string, text: string) =>
      analyzeComfyApiPrompt(
        {
          "1": { class_type: "CLIPLoader", inputs: { clip_name: "c.safetensors" } },
          "2": { class_type: "CLIPTextEncode", inputs: { text, clip: ["1", 0] } },
          "3": { class_type: "UNETLoader", inputs: { unet_name: "u.safetensors" } },
          "4": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
          "5": {
            class_type: "KSampler",
            inputs: { model: ["3", 0], positive: ["2", 0], latent_image: ["4", 0], seed: 1 },
          },
          "6": { class_type: "VAELoader", inputs: { vae_name: "v.safetensors" } },
          "7": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["6", 0] } },
          "8": {
            class_type: "HenjiccOutput",
            inputs: { images: ["7", 0], output_mode: outputMode },
          },
        },
        { name: "Fixed task" },
      );
    const optional = (outputMode: string, text: string) =>
      compileWorkflowToModel(build(outputMode, text)).capabilities.promptOptional;

    expect(optional("rgba_cutout", "remove the background")).toBe(true);
    expect(optional("rgba_cutout", "")).toBe(false);
    expect(optional("generated_layer", "sample portrait")).toBe(false);

    const promptText = (prompt: string) =>
      compileRuntimePrompt({
        workflow: build("rgba_cutout", "remove the background"),
        payload: { prompt },
      })["2"].inputs.text;
    expect(promptText("")).toBe("remove the background");
    expect(promptText("keep the cat")).toBe("keep the cat");
  });

  it("embeds the mask into alpha when a separate LoadImage only supplies its MASK output", async () => {
    const workflow = analyzeComfyApiPrompt(
      {
        "1": { class_type: "LoadImage", inputs: { image: "m.png" } },
        "2": {
          class_type: "HenjiccOutput",
          inputs: { mask: ["1", 1], output_mode: "ps_mask" },
        },
      },
      { name: "Separate mask" },
    );
    expect(workflow.binding.inputs.mask?.kind).toBe("load_image_alpha");

    const client = new ComfyUiClient();
    const upload = vi
      .spyOn(client, "uploadMedia")
      .mockRejectedValue(new Error("stop after upload"));
    await expect(
      new ComfyUiGenerationBridge({ client }).execute({
        workflow,
        payload: { prompt: "" },
        requestId: "separate-mask",
        config: { baseUrl: "http://127.0.0.1:8188" },
        capabilities: VANILLA_CAPS,
        maskMedia: {
          kind: "raw",
          pixels: new Uint8Array([255, 0]),
          width: 2,
          height: 1,
          channels: 1,
        },
      }),
    ).rejects.toThrow("stop after upload");
    expect(upload.mock.calls[0][1]).toMatchObject({
      channels: 4,
      pixels: new Uint8Array([0, 0, 0, 0, 0, 0, 0, 255]),
    });
  });

  it("resumes from checkpoint without resubmitting /prompt and rejects mismatched endpoint/token fingerprints", async () => {
    const outPng = encodePng(new Uint8Array([99, 88, 77, 255]), 1, 1, 4);
    let promptPostCalls = 0;

    const fetchMock = vi.fn<ComfyFetch>(async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/prompt" && init?.method === "POST") {
        promptPostCalls += 1;
        return jsonResponse({ prompt_id: "should-never-happen" });
      }
      if (pathname === "/history/prompt-resume-1") {
        return jsonResponse({
          "prompt-resume-1": {
            status: { completed: true, status_str: "success" },
            outputs: {
              "9": {
                images: [{ filename: "done.png", subfolder: "", type: "output" }],
              },
            },
          },
        });
      }
      if (pathname === "/view") {
        const copy = new Uint8Array(outPng.byteLength);
        copy.set(outPng);
        return new Response(copy.buffer, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new ComfyUiClient({ fetchImpl: fetchMock, pollIntervalMs: 10 });
    const bridge = new ComfyUiGenerationBridge({ client });

    const checkpoint: GenerationCheckpoint = {
      engine: "comfyui",
      sdkModelId: "comfyui:wf_1",
      taskId: "prompt-resume-1",
      params: {
        baseUrl: "http://127.0.0.1:8188",
        clientId: "cli-1",
        workflowId: "wf_1",
        outputs: [{ nodeId: "9", role: "generated_layer" }],
      },
      providerId: "comfyui",
      credentialFingerprint: computeComfyEndpointFingerprint(
        "http://127.0.0.1:8188",
        "good-token",
      ),
    };

    // Wrong token -> rejected before any network call
    await expect(
      bridge.resume({
        checkpoint,
        config: { baseUrl: "http://127.0.0.1:8188", token: "wrong-token" },
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Matching token -> resumes directly from history without calling /prompt
    const resumed = await bridge.resume({
      checkpoint,
      config: { baseUrl: "http://127.0.0.1:8188", token: "good-token" },
    });
    expect(promptPostCalls).toBe(0);
    expect(resumed.promptId).toBe("prompt-resume-1");
    expect(resumed.resultUrls).toHaveLength(1);
    expect(resumed.outputs[0].role).toBe("generated_layer");
  });

  it("collectOutputsFromHistory prefers henjicc_outputs and falls back to vanilla binding outputs", () => {
    const structured = collectOutputsFromHistory(
      {
        outputs: {
          "5": {
            images: [{ filename: "plain.png", subfolder: "", type: "temp" }],
            henjicc_outputs: [
              {
                filename: "meta.png",
                subfolder: "sub",
                type: "temp",
                role: "rgba_cutout",
                layer_name: "Cutout",
              },
            ],
          },
        },
      },
      [{ nodeId: "5", role: "generated_layer" }],
    );
    expect(structured).toHaveLength(1);
    expect(structured[0].remoteFile.filename).toBe("meta.png");
    expect(structured[0].role).toBe("rgba_cutout");
    expect(structured[0].layerName).toBe("Cutout");
  });

  it("resumes a still-running prompt found in /queue by watching execution until history completes", async () => {
    const outPng = encodePng(new Uint8Array([1, 2, 3, 255]), 1, 1, 4);
    let historyCalls = 0;

    const fetchMock = vi.fn<ComfyFetch>(async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/history/prompt-running-2") {
        historyCalls += 1;
        if (historyCalls < 2) return jsonResponse({});
        return jsonResponse({
          "prompt-running-2": {
            status: { completed: true, status_str: "success" },
            outputs: {
              "9": {
                images: [{ filename: "later.png", subfolder: "", type: "output" }],
              },
            },
          },
        });
      }
      if (pathname === "/queue") {
        return jsonResponse({
          queue_running: [[1, "prompt-running-2"]],
          queue_pending: [],
        });
      }
      if (pathname === "/view") {
        const copy = new Uint8Array(outPng.byteLength);
        copy.set(outPng);
        return new Response(copy.buffer, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new ComfyUiClient({
      fetchImpl: fetchMock,
      WebSocketImpl: undefined,
      pollIntervalMs: 15,
    });
    const bridge = new ComfyUiGenerationBridge({ client });

    const checkpoint: GenerationCheckpoint = {
      engine: "comfyui",
      sdkModelId: "comfyui:wf_2",
      taskId: "prompt-running-2",
      params: {
        baseUrl: "http://127.0.0.1:8188",
        clientId: "cli-2",
        workflowId: "wf_2",
        outputs: [{ nodeId: "9", role: "edit_result" }],
      },
      providerId: "comfyui",
      credentialFingerprint: computeComfyEndpointFingerprint(
        "http://127.0.0.1:8188",
      ),
    };

    const result = await bridge.resume({
      checkpoint,
      config: { baseUrl: "http://127.0.0.1:8188" },
    });
    expect(result.promptId).toBe("prompt-running-2");
    expect(result.outputs[0].role).toBe("edit_result");
    expect(historyCalls).toBeGreaterThanOrEqual(2);
  });

  it("analyzes and compiles real ComfyUI-Henjicc V3 SuperLoader (media JSON), ResolutionBoard, and DynamicCombo HenjiccOutput", () => {
    const prompt = {
      "1": {
        class_type: "HenjiccSuperLoader",
        inputs: {
          media: JSON.stringify({
            version: 1,
            profile: "qwen",
            items: [],
            prompt: [],
            _output_names: ["media", "prompt", "primary_image", "primary_mask"],
          }),
        },
      },
      "2": {
        class_type: "HenjiccResolutionBoard",
        inputs: {
          mode: "reference",
          profile: "qwen21",
          width: 1024,
          height: 1024,
          alignment: "32",
        },
      },
      "3": {
        class_type: "HenjiccOutput",
        inputs: {
          images: ["1", 2],
          mask: ["1", 3],
          layer_name: "Subject Cutout",
          output_mode: "rgba_cutout",
          "output_mode.blend_mode": "softLight",
          "output_mode.opacity": 85,
          "output_mode.save_to_disk": false,
        },
      },
    };

    const pkg = analyzeComfyApiPrompt(prompt, { name: "V3 Contract E2E" });
    expect(pkg.bindingSource).toBe("contract_nodes");
    expect(pkg.binding.inputs.sourceImage).toEqual({
      nodeId: "1",
      field: "media",
      kind: "super_loader",
    });
    expect(pkg.binding.inputs.size?.multipleOf).toBe(32);
    expect(pkg.binding.outputs).toEqual([
      {
        nodeId: "3",
        role: "rgba_cutout",
        layerName: "Subject Cutout",
        blendMode: "softLight",
        opacity: 85,
      },
    ]);

    const compiled = compileRuntimePrompt({
      workflow: pkg,
      payload: {
        prompt: "studio portrait <image1>",
        width: 1030,
        height: 770,
      },
      uploadedSourcePath: "henjicc/ps_cache/aaa.png",
      uploadedReferencePaths: ["henjicc/ps_cache/bbb.png"],
      uploadedMaskPath: "henjicc/ps_cache/mmm.png",
    });

    const parsedMedia = JSON.parse(String(compiled["1"].inputs.media)) as Record<string, unknown>;
    expect(parsedMedia.version).toBe(1);
    expect(parsedMedia.profile).toBe("qwen");
    expect(parsedMedia._output_names).toEqual(["media", "prompt", "primary_image", "primary_mask"]);
    expect(parsedMedia.items).toEqual([
      { id: "ps_source", path: "henjicc/ps_cache/aaa.png", soundtrack: false },
      { id: "ps_ref_1", path: "henjicc/ps_cache/bbb.png", soundtrack: false },
    ]);
    expect(parsedMedia.prompt).toEqual(["studio portrait <image1>"]);
    expect(parsedMedia.mask_path).toBe("henjicc/ps_cache/mmm.png");
    expect(parsedMedia.preset).toEqual({ name: "PS", width: 1024, height: 768 });

    expect(compiled["2"].inputs.width).toBe(1024);
    expect(compiled["2"].inputs.height).toBe(768);
    expect(compiled["2"].inputs.mode).toBe("custom");
  });

  it("compiles dual-mode SuperLoader prompt in Generate mode with task_mode='generate' and empty items when no source/refs uploaded", () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": {
          class_type: "HenjiccSuperLoader",
          inputs: {
            media: JSON.stringify({
              version: 1,
              profile: "general",
              ref_format: "picture_1",
              items: [],
              prompt: [],
            }),
          },
        },
        "2": {
          class_type: "ComfySwitchNode",
          inputs: { switch: ["1", 2], on_true: ["3", 0], on_false: ["4", 0] },
        },
        "2b": {
          class_type: "HenjiccQwenReferenceList",
          inputs: { media: ["1", 0], reference_megapixels: 1.0, alignment: "32" },
        },
        "3": { class_type: "EmptyFlux2LatentImage", inputs: { width: 1024, height: 1024 } },
        "4": { class_type: "EmptyFlux2LatentImage", inputs: { width: 1024, height: 1024 } },
        "5": { class_type: "HenjiccOutput", inputs: { images: ["2", 0], output_mode: "edit_result" } },
      },
      { id: "wf_dual_t2i", name: "Dual T2I" },
    );

    const model = compileWorkflowToModel(pkg);
    const payload = model.createPayload({
      prompt: "editorial film portrait",
      width: 1024,
      height: 1536,
      isEditMode: false,
    });
    const compiled = compileRuntimePrompt({
      workflow: pkg,
      payload,
      uploadedSourcePath: undefined,
      uploadedMaskPath: undefined,
    });

    const parsedMedia = JSON.parse(String(compiled["1"].inputs.media)) as Record<string, unknown>;
    expect(parsedMedia.items).toEqual([]);
    expect(parsedMedia.mask_path).toBeUndefined();
    expect(parsedMedia.task_mode).toBe("generate");
    expect(parsedMedia.ref_format).toBe("picture_1");
    expect(parsedMedia.prompt).toEqual(["editorial film portrait"]);
  });

  it("blocks execution before /prompt on preflight failure and applies persisted modelOverrides", async () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": {
          class_type: "UNETLoader",
          inputs: { unet_name: "krea2_turbo_int8_convrot.safetensors" },
        },
        "2": {
          class_type: "HenjiccOutput",
          inputs: { images: ["1", 0], output_mode: "generated_layer" },
        },
      },
      { id: "wf_krea", name: "Krea2" },
    );

    let promptSubmitted = 0;
    const client = new ComfyUiClient({
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/henjicc/ps/preflight")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            requirements?: { modelRefs?: Array<{ value: string }> };
          };
          const requested = body.requirements?.modelRefs?.[0]?.value ?? "";
          if (requested === "krea2_turbo_fp8_e4m3fn.safetensors") {
            return new Response(
              JSON.stringify({
                ok: true,
                missingNodes: [],
                missingModels: [],
                pathRemaps: {},
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: false,
              missingNodes: [],
              missingModels: [
                {
                  classType: "UNETLoader",
                  field: "unet_name",
                  requested,
                  normalizedMatch: null,
                  availableOptions: ["krea2_turbo_fp8_e4m3fn.safetensors"],
                },
              ],
              pathRemaps: {},
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.endsWith("/prompt")) {
          promptSubmitted += 1;
          return new Response(JSON.stringify({ prompt_id: "p1" }), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const bridge = new ComfyUiGenerationBridge({ client });
    const bridgeCaps: ComfyCapabilities = { ...VANILLA_CAPS, preflight: true };

    await expect(
      bridge.execute({
        workflow: pkg,
        payload: { prompt: "test" },
        requestId: "req-block-1",
        config: { baseUrl: "http://127.0.0.1:8188" },
        capabilities: bridgeCaps,
        runPreflight: true,
      }),
    ).rejects.toMatchObject({
      name: "ComfyClientError",
      code: "preflight_failed",
    } satisfies Partial<ComfyClientError>);
    expect(promptSubmitted).toBe(0);

    const overrideKey = comfyModelOverrideKey(
      "UNETLoader",
      "unet_name",
      "krea2_turbo_int8_convrot.safetensors",
    );
    const compiled = compileRuntimePrompt({
      workflow: pkg,
      payload: { prompt: "test" },
      modelOverrides: {
        [overrideKey]: "krea2_turbo_fp8_e4m3fn.safetensors",
      },
    });
    expect(compiled["1"].inputs.unet_name).toBe("krea2_turbo_fp8_e4m3fn.safetensors");
  });

  it("incrementally syncs only changed workflow revisions and persists runtime model overrides", async () => {
    const pkgV1 = analyzeComfyApiPrompt(
      {
        "1": {
          class_type: "UNETLoader",
          inputs: { unet_name: "krea2_turbo_int8_convrot.safetensors" },
        },
        "2": {
          class_type: "HenjiccOutput",
          inputs: { images: ["1", 0], output_mode: "generated_layer" },
        },
      },
      { id: "wf_auto", name: "Auto Flow" },
    );
    const pkgV2: HenjiWorkflowPackage = {
      ...pkgV1,
      revision: 2,
      contentHash: "rev2_hash",
      name: "Auto Flow v2",
    };

    let currentRemote = pkgV1;
    let getWorkflowCalls = 0;

    const repo = new ComfyWorkflowRepository({
      storage: createMemoryWorkflowFileStorage(),
    });
    const client = new ComfyUiClient({
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/henjicc/ps/workflows")) {
          return new Response(
            JSON.stringify({
              workflows: [
                {
                  id: currentRemote.id,
                  name: currentRemote.name,
                  revision: currentRemote.revision,
                  updatedAt: currentRemote.updatedAt,
                  contentHash: currentRemote.contentHash,
                  category: currentRemote.category,
                  bindingSource: currentRemote.bindingSource,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.endsWith(`/henjicc/ps/workflows/${currentRemote.id}`)) {
          getWorkflowCalls += 1;
          return new Response(JSON.stringify(currentRemote), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.endsWith("/henjicc/ps/capabilities")) {
          return new Response(
            JSON.stringify({
              bridgeAvailable: true,
              protocolVersion: 1,
              rawBlobTransfer: true,
              workflowSync: true,
              preflight: true,
              rawOutputTransfer: true,
              jobsApi: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.endsWith("/henjicc/ps/preflight")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            requirements?: { modelRefs?: Array<{ value: string }> };
          };
          const ok =
            body.requirements?.modelRefs?.[0]?.value ===
            "krea2_turbo_fp8_e4m3fn.safetensors";
          return new Response(
            JSON.stringify({
              ok,
              missingNodes: [],
              missingModels: [],
              pathRemaps: {},
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const prevStorage = uxp.storage;
    const memStore = new Map<string, string>();
    uxp.storage = {
      localStorage: {
        getItem: (k: string) => memStore.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStore.set(k, v);
        },
        removeItem: (k: string) => {
          memStore.delete(k);
        },
      },
    } as unknown as typeof uxp.storage;

    try {
      configureComfyUiRuntimeForTests({ client, repository: repo });
      const first = await syncRemoteComfyWorkflowsIfChanged(
        { baseUrl: "http://127.0.0.1:8188" },
        { force: true },
      );
      expect(first.changed).toBe(true);
      expect(getWorkflowCalls).toBe(1);

      const second = await syncRemoteComfyWorkflowsIfChanged(
        { baseUrl: "http://127.0.0.1:8188" },
        { force: true },
      );
      expect(second.changed).toBe(false);
      expect(getWorkflowCalls).toBe(1);

      const key = comfyModelOverrideKey(
        "UNETLoader",
        "unet_name",
        "krea2_turbo_int8_convrot.safetensors",
      );
      await saveComfyWorkflowModelOverrides("wf_auto", {
        [key]: "krea2_turbo_fp8_e4m3fn.safetensors",
      });
      currentRemote = pkgV2;
      const third = await syncRemoteComfyWorkflowsIfChanged(
        { baseUrl: "http://127.0.0.1:8188" },
        { force: true },
      );
      expect(third.changed).toBe(true);
      expect(getWorkflowCalls).toBe(2);
      expect(third.records[0].pkg.name).toBe("Auto Flow v2");
      expect(third.records[0].modelOverrides).toEqual({
        [key]: "krea2_turbo_fp8_e4m3fn.safetensors",
      });

      const pf = await runComfyWorkflowPreflight("wf_auto", {
        baseUrl: "http://127.0.0.1:8188",
      });
      expect(pf.ok).toBe(true);
    } finally {
      resetComfyUiRuntimeForTests();
      uxp.storage = prevStorage;
    }
  });

  it("auto-frees VRAM before disjoint workflow switches while preserving shared heavy models and busy queues", async () => {
    const qwen21 = analyzeComfyApiPrompt(
      {
        "1": { class_type: "UNETLoader", inputs: { unet_name: "qwen_2.1_int8.safetensors" } },
        "2": { class_type: "CLIPLoader", inputs: { clip_name: "sub/qwen3vl_8b_int8.safetensors" } },
        "3": { class_type: "VAELoader", inputs: { vae_name: "qwen_image_vae.safetensors" } },
        "4": { class_type: "HenjiccOutput", inputs: { images: ["1", 0], output_mode: "generated_layer" } },
      },
      { id: "wf_qwen21", name: "Qwen 2.1" },
    );
    const ideogram = analyzeComfyApiPrompt(
      {
        "1": { class_type: "UNETLoader", inputs: { unet_name: "ideogram_4.6_int8.safetensors" } },
        "2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_8b_int8.safetensors" } },
        "3": { class_type: "HenjiccOutput", inputs: { images: ["1", 0], output_mode: "generated_layer" } },
      },
      { id: "wf_ideogram", name: "Ideogram 4.6" },
    );
    const anima = analyzeComfyApiPrompt(
      {
        "1": { class_type: "UNETLoader", inputs: { unet_name: "anima_turbo.safetensors" } },
        "2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen_3_06b.safetensors" } },
        "3": { class_type: "VAELoader", inputs: { vae_name: "qwen_image_vae.safetensors" } },
        "4": { class_type: "HenjiccOutput", inputs: { images: ["1", 0], output_mode: "generated_layer" } },
      },
      { id: "wf_anima", name: "Anima 1.2" },
    );

    const qSig = { workflowId: qwen21.id, heavyModels: extractHeavyModelWeights(qwen21.prompt) };
    const iSig = { workflowId: ideogram.id, heavyModels: extractHeavyModelWeights(ideogram.prompt) };
    const aSig = { workflowId: anima.id, heavyModels: extractHeavyModelWeights(anima.prompt) };

    // Shared 8B CLIP across different subdirs keeps VRAM hot; tiny shared VAE does not block unload
    expect(shouldFreeVramOnWorkflowSwitch(qSig, iSig)).toBe(false);
    expect(shouldFreeVramOnWorkflowSwitch(qSig, aSig)).toBe(true);
    expect(shouldFreeVramOnWorkflowSwitch(undefined, qSig)).toBe(false);

    const tinyPng = encodePng(new Uint8Array([255, 0, 0, 255]), 1, 1, 4);
    const callOrder: string[] = [];
    let queueRunning: unknown[][] = [];
    let runSeq = 0;

    const client = new ComfyUiClient({
      pollIntervalMs: 1,
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/queue")) {
          return new Response(
            JSON.stringify({ queue_running: queueRunning, queue_pending: [] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.endsWith("/free") && init?.method === "POST") {
          callOrder.push(`free:${String(init.body)}`);
          return new Response("", { status: 200 });
        }
        if (u.endsWith("/prompt") && init?.method === "POST") {
          runSeq += 1;
          callOrder.push(`prompt:${runSeq}`);
          return new Response(JSON.stringify({ prompt_id: `p_${runSeq}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/history/")) {
          const pid = u.split("/history/")[1];
          return new Response(
            JSON.stringify({
              [pid]: {
                status: { completed: true, status_str: "success" },
                outputs: {
                  "4": { images: [{ filename: "out.png", subfolder: "", type: "output" }] },
                  "3": { images: [{ filename: "out.png", subfolder: "", type: "output" }] },
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/view")) {
          return new Response(tinyPng.slice().buffer, {
            status: 200,
            headers: { "Content-Type": "image/png" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const bridge = new ComfyUiGenerationBridge({ client, freeSettleMs: 0 });
    const cfg = { baseUrl: "http://127.0.0.1:8188" };

    // 1. First run (Qwen 2.1): no /free
    await bridge.execute({ workflow: qwen21, payload: { prompt: "a" }, requestId: "r1", config: cfg, capabilities: VANILLA_CAPS });
    // 2. Switch to Ideogram 4.6 (shares qwen3vl_8b): no /free
    await bridge.execute({ workflow: ideogram, payload: { prompt: "b" }, requestId: "r2", config: cfg, capabilities: VANILLA_CAPS });
    // 3. Switch to Anima 1.2 (disjoint heavy models, server idle): calls /free BEFORE /prompt
    await bridge.execute({ workflow: anima, payload: { prompt: "c" }, requestId: "r3", config: cfg, capabilities: VANILLA_CAPS });
    // 4. Switch back to Qwen 2.1 while server queue is busy: skips /free safely
    queueRunning = [[0, "other_job"]];
    await bridge.execute({ workflow: qwen21, payload: { prompt: "d" }, requestId: "r4", config: cfg, capabilities: VANILLA_CAPS });

    expect(callOrder).toEqual([
      "prompt:1",
      "prompt:2",
      'free:{"unload_models":true,"free_memory":true}',
      "prompt:3",
      "prompt:4",
    ]);
  });

  it("skips onPending and awaits server cancel when cancelled during /prompt or watchExecution, and propagates cancellation in resolveComfyPreCaptureContext", async () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": { class_type: "CLIPTextEncode", inputs: { text: "base" } },
        "2": { class_type: "HenjiccOutput", inputs: { images: ["1", 0], output_mode: "generated_layer" } },
      },
      { id: "wf_cancel_test", name: "Cancel Flow" },
    );

    // 1. Cancelled in-flight during POST /prompt: skips onPending and awaits cancelPrompt before rejecting
    let cancelledInSubmit = false;
    let cancelCompleted = false;
    const onPendingSpy = vi.fn(async () => undefined);
    const submitClient = new ComfyUiClient({
      fetchImpl: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/prompt") {
          cancelledInSubmit = true;
          return jsonResponse({ prompt_id: "prompt-inflight-cancel", number: 1 });
        }
        if (pathname === "/henjicc/ps/jobs/prompt-inflight-cancel/cancel") {
          await new Promise((r) => setTimeout(r, 20));
          cancelCompleted = true;
          return jsonResponse({ cancelled: true });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    const bridge = new ComfyUiGenerationBridge({ client: submitClient, freeSettleMs: 0 });
    await expect(
      bridge.execute({
        workflow: pkg,
        payload: { prompt: "test" },
        requestId: "req-cancel-inflight",
        config: { baseUrl: "http://127.0.0.1:8188" },
        capabilities: { ...VANILLA_CAPS, bridgeAvailable: true, jobCancel: true },
        isCancelled: () => cancelledInSubmit,
        onPending: onPendingSpy,
      }),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(onPendingSpy).not.toHaveBeenCalled();
    expect(cancelCompleted).toBe(true);

    // 2. resolveComfyPreCaptureContext propagates ComfyClientError("cancelled") instead of swallowing it
    let preCaptureCancelled = false;
    const preCaptureClient = new ComfyUiClient({
      fetchImpl: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/henjicc/ps/capabilities") {
          preCaptureCancelled = true;
          throw new ComfyClientError("cancelled", "ComfyUI request cancelled");
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    try {
      configureComfyUiRuntimeForTests({ client: preCaptureClient });
      await expect(
        resolveComfyPreCaptureContext(
          pkg,
          { baseUrl: "http://127.0.0.1:8188" },
          { isCancelled: () => preCaptureCancelled },
        ),
      ).rejects.toMatchObject({ code: "cancelled" });
    } finally {
      resetComfyUiRuntimeForTests();
    }
  });

  it("writes back comfy_group lora_stack (add/delete/reorder/clear/clamp/bad JSON/linked) and HenjiccPSOption integer sliders", () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": { class_type: "UNETLoader", inputs: { unet_name: "base.safetensors" } },
        "2": {
          class_type: "LoadLoraModel",
          inputs: {
            model: ["1", 0],
            "loras.0.lora_name": "a.safetensors",
            "loras.0.strength": 0.6,
            "loras.0.enabled": true,
            "loras.1.lora_name": "b.safetensors",
            "loras.1.strength": 0.4,
            "loras.1.enabled": true,
          },
        },
        "3": {
          class_type: "HenjiccPSOption",
          inputs: {
            label: "Steps",
            placement: "advanced",
            control: "slider",
            "control.value": 20,
            "control.min": 10,
            "control.max": 50,
            "control.step": 2,
            "control.integer": true,
          },
        },
        "4": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
      },
      { id: "wf_comfy_group", name: "Comfy Group LoRA" },
    );

    // 1. Reorder + delete + clamp strength + integer slider rounding
    const reordered = compileRuntimePrompt({
      workflow: pkg,
      payload: {
        _comfyParams: {
          node_2_loras: JSON.stringify([
            { name: "c.safetensors", strength: 5.5, enabled: true },
          ]),
          node_3_control_value: 24.7,
        },
      },
    });
    expect(reordered["2"].inputs["loras.0.lora_name"]).toBe("c.safetensors");
    expect(reordered["2"].inputs["loras.0.strength"]).toBe(2);
    expect(reordered["2"].inputs["loras.0.enabled"]).toBe(true);
    expect(reordered["2"].inputs["loras.1.lora_name"]).toBeUndefined();
    expect(reordered["2"].inputs["loras.1.strength"]).toBeUndefined();
    expect(reordered["2"].inputs["loras.1.enabled"]).toBeUndefined();
    expect(reordered["3"].inputs["control.value"]).toBe(25);

    // 2. Clear all rows -> keeps 1 disabled row with fallback name
    const cleared = compileRuntimePrompt({
      workflow: pkg,
      payload: {
        _comfyParams: {
          node_2_loras: "[]",
        },
      },
    });
    expect(cleared["2"].inputs["loras.0.lora_name"]).toBe("a.safetensors");
    expect(cleared["2"].inputs["loras.0.enabled"]).toBe(false);
    expect(cleared["2"].inputs["loras.1.lora_name"]).toBeUndefined();

    // 3. Invalid JSON -> falls back cleanly to workflow default rows
    const badJson = compileRuntimePrompt({
      workflow: pkg,
      payload: {
        _comfyParams: {
          node_2_loras: "{not valid json",
        },
      },
    });
    expect(badJson["2"].inputs["loras.0.lora_name"]).toBe("a.safetensors");
    expect(badJson["2"].inputs["loras.1.lora_name"]).toBe("b.safetensors");
  });

  it("writes back rgthree lora_stack (1-indexed, preserves strengthTwo only on unmodified rows, clears old rows, falls back on bad JSON)", () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl.safetensors" } },
        "2": {
          class_type: "Power Lora Loader (rgthree)",
          inputs: {
            model: ["1", 0],
            clip: ["1", 1],
            lora_1: { on: true, lora: "char\\hero.safetensors", strength: 0.8, strengthTwo: 0.65 },
            lora_2: { on: false, lora: "style\\ink.safetensors", strength: 0.5, strengthTwo: 0.3 },
          },
        },
        "3": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
      },
      { id: "wf_rgthree", name: "rgthree LoRA" },
    );

    // Reorder: move ink first (unmodified strength -> preserves strengthTwo), edit hero strength (drops stale strengthTwo), add new row
    const updated = compileRuntimePrompt({
      workflow: pkg,
      payload: {
        _comfyParams: {
          node_2_loras: JSON.stringify([
            { name: "style\\ink.safetensors", strength: 0.5, enabled: true },
            { name: "char\\hero.safetensors", strength: 1.2, enabled: true },
            { name: "fx\\glow.safetensors", strength: 0.4, enabled: true },
          ]),
        },
      },
    });
    expect(updated["2"].inputs["lora_1"]).toEqual({
      on: true,
      lora: "style\\ink.safetensors",
      strength: 0.5,
      strengthTwo: 0.3,
    });
    expect(updated["2"].inputs["lora_2"]).toEqual({
      on: true,
      lora: "char\\hero.safetensors",
      strength: 1.2,
    });
    expect(updated["2"].inputs["lora_3"]).toEqual({
      on: true,
      lora: "fx\\glow.safetensors",
      strength: 0.4,
    });

    // Clear all rows -> removes all lora_N keys
    const cleared = compileRuntimePrompt({
      workflow: pkg,
      payload: { _comfyParams: { node_2_loras: "[]" } },
    });
    expect(cleared["2"].inputs["lora_1"]).toBeUndefined();
    expect(cleared["2"].inputs["lora_2"]).toBeUndefined();

    // Invalid JSON -> falls back to workflow default and keeps original strengthTwo
    const badJson = compileRuntimePrompt({
      workflow: pkg,
      payload: { _comfyParams: { node_2_loras: "not-json" } },
    });
    expect(badJson["2"].inputs["lora_1"]).toEqual({
      on: true,
      lora: "char\\hero.safetensors",
      strength: 0.8,
      strengthTwo: 0.65,
    });
  });

  it("evaluates preflight against user's current LoRA selections (both lora_stack and single LoRA)", async () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": { class_type: "UNETLoader", inputs: { unet_name: "base.safetensors" } },
        "2": {
          class_type: "LoadLoraModel",
          inputs: {
            model: ["1", 0],
            "loras.0.lora_name": "missing_stack.safetensors",
            "loras.0.strength": 0.8,
            "loras.0.enabled": true,
          },
        },
        "3": {
          class_type: "LoraLoaderModelOnly",
          inputs: {
            model: ["2", 0],
            lora_name: "missing_single.safetensors",
            strength_model: 0.6,
          },
        },
        "4": { class_type: "SaveImage", inputs: { images: ["3", 0] } },
      },
      { id: "wf_preflight_lora", name: "Preflight LoRA" },
    );

    // 1. Default missing LoRAs appear in effective requirements
    expect(
      buildEffectivePackageForPreflight(pkg).effectivePkg.requirements.modelRefs.map(
        (r) => r.value,
      ),
    ).toEqual([
      "missing_stack.safetensors",
      "missing_single.safetensors",
      "base.safetensors",
    ]);

    // 2. Switching single LoRA to existing + disabling missing stack row removes both missing refs
    const effective = buildEffectivePackageForPreflight(pkg, {
      userParams: {
        node_2_loras: JSON.stringify([
          { name: "missing_stack.safetensors", strength: 0.8, enabled: false },
        ]),
        node_3_lora_name: "existing.safetensors",
      },
    }).effectivePkg;
    expect(effective.requirements.modelRefs.map((r) => r.value)).toEqual([
      "existing.safetensors",
      "base.safetensors",
    ]);

    // 3. End-to-end runComfyWorkflowPreflight passes when user switches both to existing files
    const storage = createMemoryWorkflowFileStorage();
    const repo = new ComfyWorkflowRepository({ storage });
    await repo.upsert(pkg, { source: "synced" });

    const client = new ComfyUiClient({
      fetchImpl: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/henjicc/ps/capabilities") {
          return new Response("Not Found", { status: 404 });
        }
        if (pathname === "/system_stats") {
          return jsonResponse({ system: { comfyui_version: "0.3.0" } });
        }
        if (pathname.startsWith("/object_info")) {
          return jsonResponse({
            UNETLoader: { input: { required: { unet_name: [["base.safetensors"]] } } },
            LoadLoraModel: { input: { required: {} } },
            LoraLoaderModelOnly: {
              input: { required: { lora_name: [["existing.safetensors"]] } },
            },
            SaveImage: { input: { required: {} } },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const prevStorage = uxp.storage;
    const memStore = new Map<string, string>();
    uxp.storage = {
      localStorage: {
        getItem: (k: string) => memStore.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStore.set(k, v);
        },
        removeItem: (k: string) => {
          memStore.delete(k);
        },
      },
    } as unknown as typeof uxp.storage;

    try {
      configureComfyUiRuntimeForTests({ client, repository: repo });

      // Without user changes: blocked on both missing LoRAs
      const blocked = await runComfyWorkflowPreflight("wf_preflight_lora", {
        baseUrl: "http://127.0.0.1:8188",
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.missingModels.map((m) => m.requested).sort()).toEqual([
        "missing_single.safetensors",
        "missing_stack.safetensors",
      ]);

      // With user switching stack to existing + disabling single via strength=0: passes!
      const passed = await runComfyWorkflowPreflight(
        "wf_preflight_lora",
        { baseUrl: "http://127.0.0.1:8188" },
        {
          userParams: {
            node_2_loras: JSON.stringify([
              { name: "existing.safetensors", strength: 0.7, enabled: true },
              { name: "still_missing.safetensors", strength: 0.5, enabled: false },
            ]),
            node_3_lora_name: "missing_single.safetensors",
            node_3_strength_model: 0,
          },
        },
      );
      expect(passed.ok).toBe(true);
      expect(passed.missingModels).toEqual([]);
    } finally {
      resetComfyUiRuntimeForTests();
      uxp.storage = prevStorage;
    }
  });

  it("classifies missing nodes across _meta.cnr_id, uiWorkflow subgraphs, official templates, and no-uiWorkflow graphs", () => {
    // 1. API prompt _meta.cnr_id takes precedence (including overriding henji_ fallback for user-added 3rd-party nodes)
    const fromMeta = classifyMissingComfyNodes(
      ["Ideogram46Snapback", "CustomHenjiccBridge", "RgthreeLoraLoader"],
      {
        id: "henji_ideogram46_dual",
        prompt: {
          "1": {
            class_type: "Ideogram46Snapback",
            inputs: {},
            _meta: { cnr_id: "comfy-core", ver: "0.49.0" },
          },
          "2": {
            class_type: "CustomHenjiccBridge",
            inputs: {},
            _meta: { cnr_id: "comfyui-henjicc", ver: "0.3.0" },
          },
          "3": {
            class_type: "RgthreeLoraLoader",
            inputs: {},
            _meta: { cnr_id: "rgthree-comfy", ver: "1.0.0" },
          },
        },
        uiWorkflow: null,
      },
    );
    expect(fromMeta).toEqual({
      core: ["Ideogram46Snapback"],
      henjicc: ["CustomHenjiccBridge"],
      thirdParty: ["RgthreeLoraLoader"],
    });

    // 2. uiWorkflow nodes + definitions.subgraphs properties.cnr_id
    const fromUi = classifyMissingComfyNodes(
      ["TopCoreNode", "SubgraphCoreNode", "SubgraphCustomNode"],
      {
        id: "wf_user_subgraph",
        prompt: {
          "1": { class_type: "TopCoreNode", inputs: {} },
          "2": { class_type: "SubgraphCoreNode", inputs: {} },
          "3": { class_type: "SubgraphCustomNode", inputs: {} },
        },
        uiWorkflow: {
          nodes: [
            { id: 1, type: "TopCoreNode", properties: { cnr_id: "comfy-core" } },
          ],
          definitions: {
            subgraphs: [
              {
                id: "sg-1",
                nodes: [
                  { id: 10, type: "SubgraphCoreNode", properties: { cnr_id: "comfy-core" } },
                  { id: 11, type: "SubgraphCustomNode", properties: { cnr_id: "comfyui-impact-pack" } },
                ],
              },
            ],
          },
        },
      },
    );
    expect(fromUi).toEqual({
      core: ["TopCoreNode", "SubgraphCoreNode"],
      henjicc: [],
      thirdParty: ["SubgraphCustomNode"],
    });

    // 3. Official henji_ template without cnr_id or uiWorkflow: non-Henjicc => core, Henjicc* => henjicc
    const fromOfficial = classifyMissingComfyNodes(
      ["Ideogram46Snapback", "HenjiccSuperLoader"],
      {
        id: "henji_ideogram46_dual",
        prompt: {
          "1": { class_type: "Ideogram46Snapback", inputs: {} },
          "2": { class_type: "HenjiccSuperLoader", inputs: {} },
        },
        uiWorkflow: null,
      },
    );
    expect(fromOfficial).toEqual({
      core: ["Ideogram46Snapback"],
      henjicc: ["HenjiccSuperLoader"],
      thirdParty: [],
    });

    // 4. User workflow without uiWorkflow or cnr_id: Henjicc* => henjicc, others => thirdParty
    const fromUserNoUi = classifyMissingComfyNodes(
      ["HenjiccPSOutput", "ThirdPartyMagicNode"],
      {
        id: "wf_custom_no_ui",
        prompt: {
          "1": { class_type: "HenjiccPSOutput", inputs: {} },
          "2": { class_type: "ThirdPartyMagicNode", inputs: {} },
        },
      },
    );
    expect(fromUserNoUi).toEqual({
      core: [],
      henjicc: ["HenjiccPSOutput"],
      thirdParty: ["ThirdPartyMagicNode"],
    });
  });

  it("enriches missing node sources on both online preflight and /object_info fallback and formats fixes", async () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": {
          class_type: "Ideogram46Snapback",
          inputs: {},
          _meta: { cnr_id: "comfy-core", ver: "0.49.0" },
        },
        "2": { class_type: "HenjiccSuperLoader", inputs: {} },
        "3": { class_type: "CustomMysteryNode", inputs: {} },
        "4": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      },
      { id: "wf_mix_missing", name: "Mixed Missing" },
    );

    const storage = createMemoryWorkflowFileStorage();
    const repo = new ComfyWorkflowRepository({ storage });
    await repo.upsert(pkg, { source: "synced" });

    const prevStorage = uxp.storage;
    const memStore = new Map<string, string>();
    uxp.storage = {
      localStorage: {
        getItem: (k: string) => memStore.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStore.set(k, v);
        },
        removeItem: (k: string) => {
          memStore.delete(k);
        },
      },
    } as unknown as typeof uxp.storage;

    try {
      // Online preflight path
      const onlineClient = new ComfyUiClient({
        fetchImpl: async (url) => {
          const pathname = new URL(String(url)).pathname;
          if (pathname === "/henjicc/ps/capabilities") {
            return jsonResponse({
              bridgeAvailable: true,
              protocolVersion: 1,
              preflight: true,
              comfyuiVersion: "0.47.0",
            });
          }
          if (pathname === "/henjicc/ps/preflight") {
            return jsonResponse({
              ok: false,
              missingNodes: ["Ideogram46Snapback", "HenjiccSuperLoader", "CustomMysteryNode"],
              missingModels: [],
              pathRemaps: {},
            });
          }
          return new Response("Not Found", { status: 404 });
        },
      });
      configureComfyUiRuntimeForTests({ client: onlineClient, repository: repo });

      const onlineRes = await runComfyWorkflowPreflight("wf_mix_missing", {
        baseUrl: "http://127.0.0.1:8188",
      });
      expect(onlineRes.comfyuiVersion).toBe("0.47.0");
      expect(onlineRes.missingNodesBySource).toEqual({
        core: ["Ideogram46Snapback"],
        henjicc: ["HenjiccSuperLoader"],
        thirdParty: ["CustomMysteryNode"],
      });

      const msgWithVer = formatPreflightBlockMessage(onlineRes);
      expect(msgWithVer).toContain("Ideogram46Snapback");
      expect(msgWithVer).toContain("v0.47.0");
      expect(msgWithVer).toContain("ComfyUI");

      const msgWithoutVer = formatPreflightBlockMessage({
        ...onlineRes,
        comfyuiVersion: undefined,
      });
      expect(msgWithoutVer).not.toContain("v0.47.0");
      expect(msgWithoutVer).toContain("Ideogram46Snapback");

      // Vanilla /object_info fallback path
      resetComfyUiRuntimeForTests();
      const vanillaClient = new ComfyUiClient({
        fetchImpl: async (url) => {
          const pathname = new URL(String(url)).pathname;
          if (pathname === "/henjicc/ps/capabilities") {
            return new Response("Not Found", { status: 404 });
          }
          if (pathname === "/system_stats") {
            return jsonResponse({ system: { comfyui_version: "0.46.2" } });
          }
          if (pathname.startsWith("/object_info")) {
            return jsonResponse({ SaveImage: { input: { required: {} } } });
          }
          return new Response("Not Found", { status: 404 });
        },
      });
      configureComfyUiRuntimeForTests({ client: vanillaClient, repository: repo });

      const fallbackRes = await runComfyWorkflowPreflight("wf_mix_missing", {
        baseUrl: "http://127.0.0.1:8188",
      });
      expect(fallbackRes.comfyuiVersion).toBe("0.46.2");
      expect(fallbackRes.missingNodesBySource).toEqual({
        core: ["Ideogram46Snapback"],
        henjicc: ["HenjiccSuperLoader"],
        thirdParty: ["CustomMysteryNode"],
      });
    } finally {
      resetComfyUiRuntimeForTests();
      uxp.storage = prevStorage;
    }
  });

  it("supports explicit minIntervalMs without forcing full package downloads, coalesces in-flight, prunes deleted workflows, and preserves cache on offline errors", async () => {
    const repo = new ComfyWorkflowRepository({
      storage: createMemoryWorkflowFileStorage(),
    });
    const makePkg = (id: string, name: string, rev: number): HenjiWorkflowPackage => ({
      ...analyzeComfyApiPrompt(
        {
          "1": { class_type: "CLIPTextEncode", inputs: { text: name } },
          "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
        },
        { id, name },
      ),
      revision: rev,
    });

    const wfA = makePkg("wf_a", "Flow A", 1);
    const wfB = makePkg("wf_b", "Flow B", 1);
    let remotePackages = [wfA];
    let listCalls = 0;
    let getCalls = 0;
    let failOffline = false;
    let releaseFirstList: (() => void) | null = null;
    let holdNextList = false;

    const client = new ComfyUiClient({
      fetchImpl: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/henjicc/ps/workflows") {
          listCalls += 1;
          if (holdNextList) {
            holdNextList = false;
            await new Promise<void>((resolve) => {
              releaseFirstList = resolve;
            });
          }
          if (failOffline) {
            return new Response("Offline", { status: 503 });
          }
          return jsonResponse({
            workflows: remotePackages.map((pkg) => ({
              id: pkg.id,
              name: pkg.name,
              category: pkg.category,
              revision: pkg.revision,
              contentHash: pkg.contentHash,
            })),
          });
        }
        if (pathname.startsWith("/henjicc/ps/workflows/")) {
          const id = decodeURIComponent(pathname.slice("/henjicc/ps/workflows/".length));
          const hit = remotePackages.find((p) => p.id === id);
          if (hit) {
            getCalls += 1;
            return jsonResponse(hit);
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const prevStorage = uxp.storage;
    const memStore = new Map<string, string>();
    uxp.storage = {
      localStorage: {
        getItem: (k: string) => memStore.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStore.set(k, v);
        },
        removeItem: (k: string) => {
          memStore.delete(k);
        },
      },
    } as unknown as typeof uxp.storage;

    let nowMs = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    try {
      configureComfyUiRuntimeForTests({ client, repository: repo });

      // 1. Concurrent non-force calls (startup + dropdown open) coalesce onto one in-flight request.
      holdNextList = true;
      const p1 = syncRemoteComfyWorkflowsIfChanged({ baseUrl: "http://127.0.0.1:8188" });
      const p2 = syncRemoteComfyWorkflowsIfChanged(
        { baseUrl: "http://127.0.0.1:8188" },
        { minIntervalMs: 2_000 },
      );
      await Promise.resolve();
      expect(releaseFirstList).not.toBeNull();
      releaseFirstList!();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(listCalls).toBe(1);
      expect(getCalls).toBe(1);
      expect(r1.changed).toBe(true);
      expect(r2.records.map((r) => r.pkg.id)).toEqual(["wf_a"]);

      // 2. Default 15s cooldown blocks a background call 3s later.
      nowMs += 3_000;
      const throttled = await syncRemoteComfyWorkflowsIfChanged({
        baseUrl: "http://127.0.0.1:8188",
      });
      expect(throttled.changed).toBe(false);
      expect(listCalls).toBe(1);

      // 3. Explicit minIntervalMs=2000 (dropdown open) is NOT blocked 3s after startup,
      //    and does NOT re-fetch unchanged workflow packages when fingerprints match.
      const unchangedCheck = await syncRemoteComfyWorkflowsIfChanged(
        { baseUrl: "http://127.0.0.1:8188" },
        { minIntervalMs: 2_000 },
      );
      expect(listCalls).toBe(2);
      expect(getCalls).toBe(1);
      expect(unchangedCheck.changed).toBe(false);

      // 4. Adding wf_b and deleting wf_a after 2.5s fetches only wf_b and prunes wf_a.
      nowMs += 2_500;
      remotePackages = [wfB];
      const deltaRes = await syncRemoteComfyWorkflowsIfChanged(
        { baseUrl: "http://127.0.0.1:8188" },
        { minIntervalMs: 2_000 },
      );
      expect(listCalls).toBe(3);
      expect(getCalls).toBe(2);
      expect(deltaRes.changed).toBe(true);
      expect(deltaRes.records.map((r) => r.pkg.id)).toEqual(["wf_b"]);

      // 5. Connection failure rejects cleanly without clearing cached workflows.
      nowMs += 3_000;
      failOffline = true;
      await expect(
        syncRemoteComfyWorkflowsIfChanged(
          { baseUrl: "http://127.0.0.1:8188" },
          { minIntervalMs: 2_000 },
        ),
      ).rejects.toThrow();
      expect((await repo.list()).map((r) => r.pkg.id)).toEqual(["wf_b"]);
    } finally {
      nowSpy.mockRestore();
      resetComfyUiRuntimeForTests();
      uxp.storage = prevStorage;
    }
  });

  it("localizes resume unreachable and restarted-task-lost errors while preserving raw diagnostic cause and never cancelling on server", async () => {
    const cancelCalls: string[] = [];
    const rawNetMsg =
      'Get "http://127.0.0.1:8188/history/prompt-offline": dial tcp 127.0.0.1:8188: connectex: connection refused';

    const checkpoint: GenerationCheckpoint = {
      engine: "comfyui",
      sdkModelId: "comfyui:wf_resume",
      taskId: "prompt-offline",
      params: {
        baseUrl: "http://127.0.0.1:8188",
        clientId: "cli-resume",
        workflowId: "wf_resume",
        outputs: [{ nodeId: "9", role: "generated_layer" }],
      },
      providerId: "comfyui",
      credentialFingerprint: computeComfyEndpointFingerprint(
        "http://127.0.0.1:8188",
      ),
    };

    // 1. Server unreachable during resume -> localized message, raw error preserved in cause & diagnostics.
    const offlineClient = new ComfyUiClient({
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.includes("cancel") || path === "/interrupt") {
          cancelCalls.push(path);
        }
        throw new Error(rawNetMsg);
      },
      WebSocketImpl: undefined,
    });
    const offlineBridge = new ComfyUiGenerationBridge({ client: offlineClient });

    let offlineErr: unknown;
    try {
      await offlineBridge.resume({
        checkpoint,
        config: { baseUrl: "http://127.0.0.1:8188" },
      });
    } catch (err) {
      offlineErr = err;
    }
    expect(offlineErr).toBeInstanceOf(ComfyClientError);
    expect(offlineErr).toMatchObject({
      code: "unreachable",
      message: t("comfy_error_disconnected"),
    });
    expect(offlineErr instanceof Error ? offlineErr.message : "").not.toContain(
      "dial tcp",
    );
    const offlineDiag = extractTaskErrorPatch(offlineErr);
    expect(offlineDiag.errorCode).toBe("unreachable");
    expect(offlineDiag.errorDetail).toContain("connection refused");

    // 2. Server restarted and task missing from /queue and /history -> localized task_lost error.
    const restartedClient = new ComfyUiClient({
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.includes("cancel") || path === "/interrupt") {
          cancelCalls.push(path);
        }
        if (path === "/queue") {
          return jsonResponse({ queue_running: [], queue_pending: [] });
        }
        return jsonResponse({});
      },
      WebSocketImpl: undefined,
    });
    const restartedBridge = new ComfyUiGenerationBridge({
      client: restartedClient,
    });

    let lostErr: unknown;
    try {
      await restartedBridge.resume({
        checkpoint,
        config: { baseUrl: "http://127.0.0.1:8188" },
      });
    } catch (err) {
      lostErr = err;
    }
    expect(lostErr).toBeInstanceOf(ComfyClientError);
    expect(lostErr).toMatchObject({
      code: "task_lost",
      message: t("comfy_error_task_lost"),
    });
    const lostDiag = extractTaskErrorPatch(lostErr);
    expect(lostDiag.errorCode).toBe("task_lost");
    expect(lostDiag.errorDetail).toContain("prompt-offline");
    expect(cancelCalls).toEqual([]);
  });
});
