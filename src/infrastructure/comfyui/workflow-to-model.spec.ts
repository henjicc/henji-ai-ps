import { describe, expect, it } from "vitest";

import {
  initModelUiControlValues,
  normalizeModelUiControlValues,
} from "../../core/models/model-ui-controls";
import { analyzeComfyApiPrompt } from "./graph-analyzer";
import {
  COMFY_LAYER_CONTROL_PREFIX,
  compileWorkflowToModel,
  extractComfyWorkflowId,
  isComfyModelId,
  isCreateTabComfyWorkflow,
} from "./workflow-to-model";

describe("compileWorkflowToModel", () => {
  it("compiles a workflow with dynamicEnum LoRA, layers, and edit params into a valid Model", () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": {
          class_type: "CheckpointLoaderSimple",
          inputs: { ckpt_name: "sdxl.safetensors" },
        },
        "2": {
          class_type: "LoraLoader",
          inputs: {
            model: ["1", 0],
            clip: ["1", 1],
            lora_name: "custom_offline_lora.safetensors",
            strength_model: 0.6,
            strength_clip: 0.6,
          },
        },
        "3": {
          class_type: "CLIPTextEncode",
          inputs: { text: "studio lighting", clip: ["2", 1] },
        },
        "4": {
          class_type: "CLIPTextEncode",
          inputs: { text: "bad hands", clip: ["2", 1] },
        },
        "5": {
          class_type: "LoadImage",
          inputs: { image: "src.png" },
        },
        "6": {
          class_type: "HenjiccLayerInput",
          inputs: { image: "", role_name: "Lighting Map", required: true },
        },
        "7": {
          class_type: "VAEEncode",
          inputs: { pixels: ["5", 0], vae: ["1", 2] },
        },
        "8": {
          class_type: "KSampler",
          inputs: {
            model: ["2", 0],
            positive: ["3", 0],
            negative: ["4", 0],
            latent_image: ["7", 0],
            seed: 100,
            denoise: 0.7,
          },
        },
        "9": {
          class_type: "VAEDecode",
          inputs: { samples: ["8", 0], vae: ["1", 2] },
        },
        "10": {
          class_type: "SaveImage",
          inputs: { images: ["9", 0] },
        },
      },
      { id: "relight_v1", name: "Relight Studio" },
    );

    // 1. Offline (no objectInfo): preserves current default option!
    const offlineModel = compileWorkflowToModel(pkg);
    expect(offlineModel.id).toBe("comfyui:relight_v1");
    expect(isComfyModelId(offlineModel.id)).toBe(true);
    expect(extractComfyWorkflowId(offlineModel.id)).toBe("relight_v1");
    expect(offlineModel.provider).toBe("ComfyUI");
    expect(offlineModel.providerId).toBe("comfyui");
    expect(offlineModel.capabilities.edit).toBe(true);
    expect(offlineModel.capabilities.promptOptional).toBe(false);
    expect(offlineModel.capabilities.negative_prompt).toBe(true);

    const layerCtrl = offlineModel.uiControls?.find((c) => c.type === "layer");
    expect(layerCtrl).toMatchObject({
      id: `${COMFY_LAYER_CONTROL_PREFIX}lighting_map`,
      label: "Lighting Map",
      placement: "primary",
      layerRequired: true,
    });

    const initialized = initModelUiControlValues(offlineModel, {
      isEditMode: true,
      hasImageInputs: true,
    });
    expect(initialized["node_2_lora_name"]).toBe("custom_offline_lora.safetensors");

    // 2. Online (with objectInfo): populates server list AND keeps default if absent on server!
    const onlineModel = compileWorkflowToModel(pkg, {
      LoraLoader: {
        input: {
          required: {
            lora_name: [["server_a.safetensors", "server_b.safetensors"]],
          },
        },
      },
    });
    const loraCtrl = onlineModel.uiControls?.find(
      (c) => c.id === "node_2_lora_name",
    );
    const optValues = (loraCtrl?.options as Array<{ value: string }>).map(
      (o) => o.value,
    );
    expect(optValues).toEqual([
      "server_a.safetensors",
      "server_b.safetensors",
      "custom_offline_lora.safetensors",
    ]);

    const payload = onlineModel.createPayload({
      prompt: "dramatic rim light",
      negativePrompt: "flat",
      width: 1024,
      height: 768,
      isEditMode: true,
      selectionImage: "data:image/png;base64,AA==",
      node_8_denoise: 0.45,
      node_2_lora_name: "server_a.safetensors",
      __layer__lighting_map: "layer:42",
    });

    expect(payload._comfyWorkflowId).toBe("relight_v1");
    expect(payload._comfyParams).toMatchObject({
      node_8_denoise: 0.45,
      node_2_lora_name: "server_a.safetensors",
      node_2_strength_model: 0.6,
    });
    expect(payload._comfyLayerBindings).toEqual({
      lighting_map: "layer:42",
    });
    expect(payload.prompt).toBe("dramatic rim light");
    expect(payload.negativePrompt).toBe("flat");
  });

  it("sets promptOptional=true for workflows without a prompt binding (e.g. upscale)", () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
        "2": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x.pth" } },
        "3": {
          class_type: "ImageUpscaleWithModel",
          inputs: { upscale_model: ["2", 0], image: ["1", 0] },
        },
        "4": { class_type: "SaveImage", inputs: { images: ["3", 0] } },
      },
      { id: "up4x", name: "4x Upscale" },
    );

    const model = compileWorkflowToModel(pkg);
    expect(model.capabilities.promptOptional).toBe(true);
    expect(model.capabilities.generate).toBe(false);
  });

  it("compiles a dual-mode workflow (supportedModes: ['edit', 'generate']) for both PS tabs and propagates _comfyIsEditMode", () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": {
          class_type: "HenjiccSuperLoader",
          inputs: {
            media: JSON.stringify({
              version: 1,
              profile: "general",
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
        "5": { class_type: "KSampler", inputs: { latent_image: ["2", 0], seed: 1, denoise: 1 } },
        "6": { class_type: "HenjiccOutput", inputs: { images: ["5", 0], output_mode: "edit_result" } },
      },
      { id: "wf_dual", name: "Ideogram All-in-One" },
    );

    expect(pkg.supportedModes).toEqual(["edit", "generate"]);
    const model = compileWorkflowToModel(pkg);
    expect(model.capabilities.edit).toBe(true);
    expect(model.capabilities.generate).toBe(true);
    expect(model.capabilities.ref_images).toBe(true);
    expect(model.capabilities.ref_images_generate).toBe(true);
    expect(model.capabilities.maxRefImagesGenerate).toBe(16);
    expect(model.capabilities.feather).toBe(true);

    const genPayload = model.createPayload({
      prompt: "cinematic portrait",
      width: 1024,
      height: 1536,
      isEditMode: false,
    });
    expect(genPayload._comfyIsEditMode).toBe(false);

    const editPayload = model.createPayload({
      prompt: "make it sunset",
      width: 1024,
      height: 1536,
      isEditMode: true,
    });
    expect(editPayload._comfyIsEditMode).toBe(true);
  });

  it("routes dedicated tool categories away from the Create tab while keeping edit/generate/tool workflows", () => {
    const basePkg = analyzeComfyApiPrompt(
      {
        "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      },
      { id: "wf_route", name: "Routing Test" },
    );

    expect(isCreateTabComfyWorkflow({ ...basePkg, category: "edit", supportedModes: undefined })).toBe(true);
    expect(isCreateTabComfyWorkflow({ ...basePkg, category: "generate", supportedModes: undefined })).toBe(true);
    expect(isCreateTabComfyWorkflow({ ...basePkg, category: "tool", supportedModes: undefined })).toBe(true);
    expect(isCreateTabComfyWorkflow({ ...basePkg, category: "upscale", supportedModes: undefined })).toBe(false);
    expect(isCreateTabComfyWorkflow({ ...basePkg, category: "erase", supportedModes: undefined })).toBe(false);
    expect(isCreateTabComfyWorkflow({ ...basePkg, category: "outpaint", supportedModes: undefined })).toBe(false);
    expect(isCreateTabComfyWorkflow({ ...basePkg, category: "layer_decomposition", supportedModes: undefined })).toBe(false);
    expect(isCreateTabComfyWorkflow({ ...basePkg, category: "outpaint", supportedModes: ["outpaint", "edit"] })).toBe(true);
  });

  it("compiles lora_stack with server-only options and preserves missing LoRA selections without silent replacement", () => {
    const pkg = analyzeComfyApiPrompt(
      {
        "1": { class_type: "UNETLoader", inputs: { unet_name: "base.safetensors" } },
        "2": {
          class_type: "LoadLoraModel",
          inputs: {
            model: ["1", 0],
            "loras.0.lora_name": "missing_stack.safetensors",
            "loras.0.strength": 0.75,
            "loras.0.enabled": true,
          },
        },
        "3": {
          class_type: "LoraLoaderModelOnly",
          inputs: {
            model: ["2", 0],
            lora_name: "missing_single.safetensors",
            strength_model: 0.5,
          },
        },
        "4": { class_type: "SaveImage", inputs: { images: ["3", 0] } },
      },
      { id: "wf_lora_opts", name: "LoRA Options" },
    );

    const model = compileWorkflowToModel(pkg, {
      LoraLoaderModelOnly: {
        input: {
          required: {
            lora_name: [["server_a.safetensors", "server_b.safetensors"]],
          },
        },
      },
    });

    const stackCtrl = model.uiControls?.find((c) => c.type === "lora_stack");
    expect(stackCtrl).toMatchObject({
      type: "lora_stack",
      maxItems: 20,
      min: -2,
      max: 2,
      step: 0.05,
    });
    // lora_stack options must only contain server LoRAs (never the raw JSON defaultValue).
    expect((stackCtrl?.options as Array<{ value: string }>).map((o) => o.value)).toEqual([
      "server_a.safetensors",
      "server_b.safetensors",
    ]);

    const singleCtrl = model.uiControls?.find((c) => c.id === "node_3_lora_name");
    expect(singleCtrl?.preserveUnknownValue).toBe(true);
    expect(
      (singleCtrl?.options as Array<{ value: string; missing?: boolean }>).find(
        (o) => o.value === "missing_single.safetensors",
      )?.missing,
    ).toBe(true);

    // Normalizing restored task values keeps JSON string for lora_stack and unknown filename for single LoRA.
    const restoredStack = JSON.stringify([
      { name: "restored_missing.safetensors", strength: 0.4, enabled: true },
    ]);
    const normalized = normalizeModelUiControlValues(
      model,
      {
        [stackCtrl!.id]: restoredStack,
        node_3_lora_name: "restored_single_missing.safetensors",
      },
      { isEditMode: false, hasImageInputs: false },
    );
    expect(normalized[stackCtrl!.id]).toBe(restoredStack);
    expect(normalized["node_3_lora_name"]).toBe("restored_single_missing.safetensors");
  });
});
