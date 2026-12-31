import { describe, expect, it } from "vitest";

import {
  HENJI_BRIDGE_HEADERS,
  HENJI_BRIDGE_SCHEMA_VERSION,
  type ComfyApiPrompt,
} from "../../core/types/comfyui";
import contract from "./__fixtures__/bridge-contract-v1.json";
import {
  analyzeComfyApiPrompt,
  assessPsCompatibility,
  isUiWorkflowJson,
  type GraphAnalyzerOverrides,
} from "./graph-analyzer";

describe("ComfyUI graph analyzer", () => {
  it("detects and rejects ComfyUI UI workflow JSON format", () => {
    const uiWorkflow = {
      last_node_id: 5,
      last_link_id: 3,
      nodes: [{ id: 1, type: "KSampler" }],
      links: [[1, 1, 0, 2, 0, "LATENT"]],
    };
    expect(isUiWorkflowJson(uiWorkflow)).toBe(true);
    expect(() =>
      analyzeComfyApiPrompt(uiWorkflow as unknown as ComfyApiPrompt),
    ).toThrow(/API format/i);
  });

  it("analyzes a vanilla Flux text-to-image workflow with PrimitiveString, RandomNoise, LoRA, and debug PreviewImage exclusion", () => {
    const prompt: ComfyApiPrompt = {
      "1": {
        class_type: "UNETLoader",
        inputs: { unet_name: "flux1-dev.safetensors", weight_dtype: "fp8_e4m3fn" },
      },
      "2": {
        class_type: "LoraLoaderModelOnly",
        inputs: {
          model: ["1", 0],
          lora_name: "film_grain.safetensors",
          strength_model: 0.75,
        },
      },
      "3": {
        class_type: "DualCLIPLoader",
        inputs: {
          clip_name1: "t5xxl_fp8.safetensors",
          clip_name2: "clip_l.safetensors",
          type: "flux",
        },
      },
      "4": {
        class_type: "PrimitiveStringMultiline",
        inputs: { value: "a sunlit mountain cabin" },
        _meta: { title: "Prompt" },
      },
      "5": {
        class_type: "CLIPTextEncode",
        inputs: { text: ["4", 0], clip: ["3", 0] },
      },
      "6": {
        class_type: "FluxGuidance",
        inputs: { conditioning: ["5", 0], guidance: ["15", 0] },
      },
      "7": {
        class_type: "BasicGuider",
        inputs: { model: ["2", 0], conditioning: ["6", 0] },
      },
      "8": {
        class_type: "EmptySD3LatentImage",
        inputs: { width: 1024, height: 1024, batch_size: 1 },
      },
      "9": {
        class_type: "RandomNoise",
        inputs: { noise_seed: 123456 },
      },
      "10": {
        class_type: "SamplerCustomAdvanced",
        inputs: {
          noise: ["9", 0],
          guider: ["7", 0],
          sampler: ["11", 0],
          sigmas: ["12", 0],
          latent_image: ["8", 0],
        },
      },
      "11": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
      "12": {
        class_type: "BasicScheduler",
        inputs: { model: ["2", 0], scheduler: "simple", steps: 20, denoise: 1.0 },
      },
      "13": { class_type: "VAELoader", inputs: { vae_name: "ae.safetensors" } },
      "14": {
        class_type: "VAEDecode",
        inputs: { samples: ["10", 0], vae: ["13", 0] },
      },
      "15": {
        class_type: "PrimitiveFloat",
        inputs: { value: 3.5 },
        _meta: { title: "Guidance" },
      },
      "16": {
        class_type: "PreviewImage",
        inputs: { images: ["14", 0] },
        _meta: { title: "Debug Preview" },
      },
      "17": {
        class_type: "SaveImage",
        inputs: { images: ["14", 0], filename_prefix: "flux_out" },
      },
    };

    const pkg = analyzeComfyApiPrompt(prompt, { name: "Flux Dev T2I" });
    expect(pkg.category).toBe("generate");
    expect(pkg.bindingSource).toBe("auto");
    expect(pkg.binding.inputs.prompt).toEqual({
      nodeId: "4",
      field: "value",
      kind: "text",
    });
    expect(pkg.binding.inputs.size).toEqual({
      widthTarget: { nodeId: "8", field: "width" },
      heightTarget: { nodeId: "8", field: "height" },
      multipleOf: 16,
    });
    expect(pkg.binding.inputs.seeds).toEqual([
      { nodeId: "9", field: "noise_seed", mode: "randomize" },
    ]);
    // Debug PreviewImage (16) shares upstream VAEDecode (14) with SaveImage (17), so excluded!
    expect(pkg.binding.outputs).toEqual([
      { nodeId: "17", role: "generated_layer", postProcess: "auto" },
    ]);
    expect(pkg.binding.cropStitch?.enabled).toBe(false);

    // Curated params: denoise (advanced in generate), lora_name, strength_model, and PrimitiveFloat Guidance (not prompt!)
    const paramIds = pkg.binding.params.map((p) => p.id);
    expect(paramIds).toContain("node_12_denoise");
    expect(paramIds).toContain("node_2_lora_name");
    expect(paramIds).toContain("node_2_strength_model");
    expect(paramIds).toContain("node_15_value");
    expect(paramIds).not.toContain("node_4_value");
    expect(pkg.binding.params.find((p) => p.id === "node_12_denoise")?.placement).toBe(
      "advanced",
    );

    // Requirements extraction
    expect(pkg.requirements.nodeClasses).toContain("FluxGuidance");
    expect(pkg.requirements.modelRefs).toEqual([
      { classType: "DualCLIPLoader", field: "clip_name1", value: "t5xxl_fp8.safetensors" },
      { classType: "DualCLIPLoader", field: "clip_name2", value: "clip_l.safetensors" },
      { classType: "LoraLoaderModelOnly", field: "lora_name", value: "film_grain.safetensors" },
      { classType: "UNETLoader", field: "unet_name", value: "flux1-dev.safetensors" },
      { classType: "VAELoader", field: "vae_name", value: "ae.safetensors" },
    ]);
  });

  it("analyzes a vanilla SDXL Inpaint workflow with source image, alpha mask, positive/negative prompts, and primary denoise", () => {
    const prompt: ComfyApiPrompt = {
      "1": {
        class_type: "CheckpointLoaderSimple",
        inputs: { ckpt_name: "sd_xl_base_1.0.safetensors" },
      },
      "2": {
        class_type: "CLIPTextEncode",
        inputs: { text: "a red fox", clip: ["1", 1] },
      },
      "3": {
        class_type: "CLIPTextEncode",
        inputs: { text: "blurry, artifacts", clip: ["1", 1] },
      },
      "4": {
        class_type: "LoadImage",
        inputs: { image: "canvas.png" },
      },
      "5": {
        class_type: "GrowMask",
        inputs: { mask: ["4", 1], expand: 8, tapered_corners: true },
      },
      "6": {
        class_type: "VAEEncodeForInpaint",
        inputs: {
          pixels: ["4", 0],
          vae: ["1", 2],
          mask: ["5", 0],
          grow_mask_by: 6,
        },
      },
      "7": {
        class_type: "KSampler",
        inputs: {
          model: ["1", 0],
          positive: ["2", 0],
          negative: ["3", 0],
          latent_image: ["6", 0],
          seed: 42,
          steps: 25,
          cfg: 7.0,
          sampler_name: "dpmpp_2m",
          scheduler: "karras",
          denoise: 0.8,
        },
      },
      "8": {
        class_type: "VAEDecode",
        inputs: { samples: ["7", 0], vae: ["1", 2] },
      },
      "9": {
        class_type: "SaveImage",
        inputs: { images: ["8", 0], filename_prefix: "inpaint" },
      },
    };

    const pkg = analyzeComfyApiPrompt(prompt, { name: "SDXL Inpaint" });
    expect(pkg.category).toBe("edit");
    expect(pkg.binding.inputs.prompt).toEqual({
      nodeId: "2",
      field: "text",
      kind: "text",
    });
    expect(pkg.binding.inputs.negativePrompt).toEqual({
      nodeId: "3",
      field: "text",
    });
    expect(pkg.binding.inputs.sourceImage).toEqual({
      nodeId: "4",
      field: "image",
      kind: "load_image",
    });
    expect(pkg.binding.inputs.mask).toEqual({
      nodeId: "4",
      field: "image",
      kind: "load_image_alpha",
    });
    expect(pkg.binding.inputs.seeds).toEqual([
      { nodeId: "7", field: "seed", mode: "randomize" },
    ]);
    expect(pkg.binding.outputs).toEqual([
      { nodeId: "9", role: "edit_result", postProcess: "auto" },
    ]);
    expect(pkg.binding.cropStitch?.enabled).toBe(true);

    const denoise = pkg.binding.params.find((p) => p.field === "denoise");
    expect(denoise).toMatchObject({
      nodeId: "7",
      placement: "primary",
      type: "slider",
      defaultValue: 0.8,
      min: 0,
      max: 1,
      step: 0.05,
    });
  });

  it("prioritizes HenjiccSuperLoader, HenjiccResolutionBoard, and HenjiccOutput contract nodes", () => {
    const prompt: ComfyApiPrompt = {
      "1": {
        class_type: "HenjiccSuperLoader",
        inputs: {
          prompt: "",
          source_image: "",
          mask_image: "",
          reference_images: "[]",
          width: 1024,
          height: 1024,
          max_reference_images: 4,
        },
      },
      "2": {
        class_type: "HenjiccResolutionBoard",
        inputs: {
          width: 1024,
          height: 1024,
          multiple_of: 16,
          min_side: 512,
          max_side: 2048,
        },
      },
      "3": {
        class_type: "TextEncodeQwenImageEditPlus",
        inputs: {
          prompt: ["1", 2],
          image1: ["1", 0],
        },
      },
      "4": {
        class_type: "KSampler",
        inputs: {
          positive: ["3", 0],
          seed: 99,
          denoise: 0.95,
        },
      },
      "5": {
        class_type: "HenjiccOutput",
        inputs: {
          images: ["4", 0],
          output_mode: "edit_result",
          layer_name: "Qwen Edit Result",
          blend_mode: "softLight",
          opacity: 85,
          post_process: "align_and_blend",
        },
      },
    };

    const pkg = analyzeComfyApiPrompt(prompt, { name: "Qwen Edit Contract" });
    expect(pkg.bindingSource).toBe("contract_nodes");
    expect(pkg.category).toBe("edit");
    expect(pkg.binding.inputs.prompt).toEqual({
      nodeId: "1",
      field: "prompt",
      kind: "super_loader",
    });
    expect(pkg.binding.inputs.sourceImage).toEqual({
      nodeId: "1",
      field: "source_image",
      kind: "super_loader",
    });
    expect(pkg.binding.inputs.mask).toEqual({
      nodeId: "1",
      field: "mask_image",
      kind: "super_loader",
    });
    expect(pkg.binding.inputs.referenceImages).toEqual([
      {
        nodeId: "1",
        field: "reference_images",
        kind: "super_loader",
        maxCount: 4,
      },
    ]);
    expect(pkg.binding.inputs.size).toMatchObject({
      superLoaderNodeId: "1",
      resolutionBoardNodeId: "2",
      multipleOf: 16,
      minSide: 512,
      maxSide: 2048,
    });
    expect(pkg.binding.outputs).toEqual([
      {
        nodeId: "5",
        role: "edit_result",
        layerName: "Qwen Edit Result",
        blendMode: "softLight",
        opacity: 85,
        postProcess: "align_and_blend",
      },
    ]);
  });

  it("analyzes an upscale-only graph with pixel_exact post-processing and no prompt", () => {
    const prompt: ComfyApiPrompt = {
      "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
      "2": {
        class_type: "UpscaleModelLoader",
        inputs: { model_name: "4x-UltraSharp.pth" },
      },
      "3": {
        class_type: "ImageUpscaleWithModel",
        inputs: { upscale_model: ["2", 0], image: ["1", 0] },
      },
      "4": {
        class_type: "SaveImage",
        inputs: { images: ["3", 0], filename_prefix: "upscaled" },
      },
    };

    const pkg = analyzeComfyApiPrompt(prompt, { name: "4x UltraSharp" });
    expect(pkg.category).toBe("upscale");
    expect(pkg.binding.inputs.prompt).toBeUndefined();
    expect(pkg.binding.inputs.sourceImage).toEqual({
      nodeId: "1",
      field: "image",
      kind: "load_image",
    });
    expect(pkg.binding.outputs).toEqual([
      { nodeId: "4", role: "generated_layer", postProcess: "pixel_exact" },
    ]);
    expect(pkg.binding.cropStitch?.enabled).toBe(false);
  });

  it("analyzes an RMBG background-removal & mask workflow", () => {
    const prompt: ComfyApiPrompt = {
      "1": { class_type: "LoadImage", inputs: { image: "portrait.png" } },
      "2": {
        class_type: "RMBG",
        inputs: { image: ["1", 0], model: "RMBG-2.0" },
      },
      "3": {
        class_type: "SaveImage",
        inputs: { images: ["2", 0], filename_prefix: "cutout" },
      },
      "4": {
        class_type: "MaskPreview",
        inputs: { mask: ["2", 1] },
      },
    };

    const pkg = analyzeComfyApiPrompt(prompt, { name: "RMBG Cutout" });
    expect(pkg.binding.inputs.sourceImage).toEqual({
      nodeId: "1",
      field: "image",
      kind: "load_image",
    });
    expect(pkg.binding.outputs).toEqual([
      { nodeId: "3", role: "rgba_cutout", postProcess: "pixel_exact" },
      { nodeId: "4", role: "ps_mask", postProcess: "pixel_exact" },
    ]);
  });

  it("extracts multi-layer HenjiccLayerInput nodes and supports user overrides", () => {
    const prompt: ComfyApiPrompt = {
      "1": {
        class_type: "HenjiccLayerInput",
        inputs: { image: "", role_name: "Foreground", required: true },
      },
      "2": {
        class_type: "HenjiccLayerInput",
        inputs: { image: "", role_name: "Background", required: false },
      },
      "3": {
        class_type: "LoadImage",
        inputs: { image: "style.png" },
      },
      "4": {
        class_type: "IPAdapterApply",
        inputs: { image: ["3", 0] },
      },
      "5": {
        class_type: "KSampler",
        inputs: {
          seed: 7,
          steps: 20,
          cfg: 6.5,
          denoise: 0.65,
        },
      },
      "6": {
        class_type: "SaveImage",
        inputs: { images: ["5", 0], filename_prefix: "comp" },
      },
    };

    const pkg = analyzeComfyApiPrompt(prompt, {
      name: "Multi Layer Relight",
      overrides: {
        showNodes: [{ nodeId: "5", field: "cfg", label: "CFG Scale", placement: "primary" }],
        hideNodes: [{ nodeId: "5", field: "denoise" }],
        outputRoles: {
          "6": { role: "layer_stack", layerName: "Relit Composite", blendMode: "screen", opacity: 90 },
        },
      },
      objectInfo: {
        KSampler: {
          input: {
            required: {
              cfg: ["FLOAT", { min: 1, max: 20, step: 0.5 }],
            },
          },
        },
      },
    });

    expect(pkg.bindingSource).toBe("custom");
    expect(pkg.binding.inputs.layers).toEqual([
      { id: "foreground", nodeId: "1", field: "image", label: "Foreground", required: true },
      { id: "background", nodeId: "2", field: "image", label: "Background", required: false },
    ]);
    expect(pkg.binding.inputs.referenceImages).toEqual([
      { nodeId: "3", field: "image", kind: "load_image", maxCount: 1 },
    ]);
    expect(pkg.binding.params.find((p) => p.field === "denoise")).toBeUndefined();
    expect(pkg.binding.params.find((p) => p.field === "cfg")).toMatchObject({
      nodeId: "5",
      label: "CFG Scale",
      placement: "primary",
      type: "slider",
      defaultValue: 6.5,
      min: 1,
      max: 20,
      step: 0.5,
    });
    expect(pkg.binding.outputs).toEqual([
      {
        nodeId: "6",
        role: "layer_stack",
        layerName: "Relit Composite",
        blendMode: "screen",
        opacity: 90,
      },
    ]);
  });

  it("blocks video, audio, 3D, and no-output workflows via assessPsCompatibility", () => {
    const videoPrompt: ComfyApiPrompt = {
      "1": {
        class_type: "HenjiccSuperLoader",
        inputs: {
          media:
            '{"version":1,"profile":"minimax_reference","items":[],"prompt":[]}',
        },
      },
      "2": { class_type: "PreviewImage", inputs: { images: ["1", 5] } },
      "3": { class_type: "HenjiccH3VideoOutput", inputs: { images: ["1", 5] } },
      "4": { class_type: "SaveVideo", inputs: { video: ["3", 0] } },
    };
    expect(assessPsCompatibility(videoPrompt)).toMatchObject({
      compatible: false,
      mediaKind: "video",
      reason: "video_output",
    });

    const audioPrompt: ComfyApiPrompt = {
      "1": { class_type: "HenjiccAudioMix", inputs: {} },
      "2": { class_type: "SaveAudio", inputs: { audio: ["1", 0] } },
    };
    expect(assessPsCompatibility(audioPrompt)).toMatchObject({
      compatible: false,
      mediaKind: "audio",
      reason: "audio_output",
    });

    const customVideo = assessPsCompatibility(
      { "1": { class_type: "CustomMp4Sink", inputs: { clip: ["0", 0] } } },
      {
        objectInfo: {
          CustomMp4Sink: {
            output_node: true,
            input: { required: { clip: ["VIDEO"] } },
          },
        },
      },
    );
    expect(customVideo).toMatchObject({
      compatible: false,
      mediaKind: "video",
      reason: "video_output",
    });

    expect(
      assessPsCompatibility({
        "1": {
          class_type: "CheckpointLoaderSimple",
          inputs: { ckpt_name: "a.safetensors" },
        },
      }),
    ).toMatchObject({
      compatible: false,
      reason: "no_image_output",
    });

    expect(
      assessPsCompatibility({
        "1": { class_type: "LoadImage", inputs: { image: "a.png" } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      }),
    ).toMatchObject({
      compatible: true,
      mediaKind: "image",
      reason: null,
    });
  });

  it("analyzes 2026 model graphs (Ideogram 4.6, MOSS Edit, Qwen 2.1, LoadLoraModel, ModelPatchLoader) and dual-mode SuperLoader switches", () => {
    const ideoPrompt: ComfyApiPrompt = {
      "1": { class_type: "LoadImage", inputs: { image: "src.png" } },
      "2": { class_type: "LoadImage", inputs: { image: "ref.png" } },
      "3": {
        class_type: "Ideogram46MagicPrompt",
        inputs: {
          prompt: "Warm bookstore background",
          seed: 42,
          "images.image1": ["1", 0],
          "images.image2": ["2", 0],
        },
      },
      "4": {
        class_type: "ComfySwitchNode",
        inputs: { switch: true, on_true: ["3", 0], on_false: "fallback" },
      },
      "5": {
        class_type: "CLIPTextEncode",
        inputs: { text: ["4", 0], clip: ["10", 0] },
      },
      "6": {
        class_type: "ReferenceMultiLatent",
        inputs: {
          positive: ["5", 0],
          "images.image0": ["1", 0],
          "images.image1": ["2", 0],
        },
      },
      "7": {
        class_type: "EmptyFlux2LatentImage",
        inputs: { width: 1024, height: 1024, batch_size: 1 },
      },
      "8": {
        class_type: "Ideogram4Scheduler",
        inputs: { width: 1024, height: 1024 },
      },
      "9": {
        class_type: "SamplerCustomAdvanced",
        inputs: { guider: ["11", 0], sigmas: ["8", 0], latent_image: ["7", 0] },
      },
      "10": {
        class_type: "CLIPLoader",
        inputs: { clip_name: "qwen3vl_8b.safetensors", type: "ideogram4" },
      },
      "11": { class_type: "BasicGuider", inputs: { conditioning: ["6", 0] } },
      "12": {
        class_type: "Ideogram46Snapback",
        inputs: { image: ["9", 0], reference: ["1", 0], mask: ["1", 1] },
      },
      "13": {
        class_type: "SaveImage",
        inputs: { images: ["12", 0], filename_prefix: "ideo" },
      },
    };
    const ideoPkg = analyzeComfyApiPrompt(ideoPrompt, {
      name: "Ideogram 4.6 Edit",
    });
    expect(ideoPkg.category).toBe("edit");
    expect(ideoPkg.binding.inputs.prompt).toEqual({
      nodeId: "3",
      field: "prompt",
      kind: "text",
    });
    expect(ideoPkg.binding.inputs.sourceImage).toEqual({
      nodeId: "1",
      field: "image",
      kind: "load_image",
    });
    expect(ideoPkg.binding.inputs.mask).toEqual({
      nodeId: "1",
      field: "image",
      kind: "load_image_alpha",
    });
    expect(ideoPkg.binding.inputs.referenceImages).toEqual([
      { nodeId: "2", field: "image", kind: "load_image", maxCount: 1 },
    ]);
    expect(ideoPkg.binding.inputs.size?.multipleOf).toBe(32);

    const dualPrompt: ComfyApiPrompt = {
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
      "3": {
        class_type: "EmptyFlux2LatentImage",
        inputs: { width: 1024, height: 1024 },
      },
      "4": {
        class_type: "EmptyFlux2LatentImage",
        inputs: { width: 1024, height: 1024 },
      },
      "5": {
        class_type: "TextEncodeQwenImage21",
        inputs: {
          prompt: ["1", 1],
          negative_prompt: "blurry",
          "images.image_1": ["1", 5],
          "images.image_2": ["2b", 0],
        },
      },
      "6": {
        class_type: "KSampler",
        inputs: {
          positive: ["5", 0],
          negative: ["5", 1],
          latent_image: ["2", 0],
          seed: 1,
          denoise: 1,
        },
      },
      "7": {
        class_type: "HenjiccOutput",
        inputs: { images: ["6", 0], output_mode: "edit_result" },
      },
    };
    const dualPkg = analyzeComfyApiPrompt(dualPrompt, {
      name: "Dual Mode Edit + T2I",
    });
    expect(dualPkg.category).toBe("edit");
    expect(dualPkg.supportedModes).toEqual(["edit", "generate"]);
    expect(dualPkg.binding.inputs.size?.multipleOf).toBe(32);
    expect(dualPkg.binding.inputs.negativePrompt).toEqual({
      nodeId: "5",
      field: "negative_prompt",
    });

    const mossPrompt: ComfyApiPrompt = {
      "1": { class_type: "LoadImage", inputs: { image: "a.png" } },
      "2": {
        class_type: "TextEncodeMOSSImageEdit",
        inputs: { prompt: "worst quality", "images.image_0": ["1", 0] },
      },
      "3": {
        class_type: "TextEncodeMOSSImageEdit",
        inputs: { prompt: "change coat to black", "images.image_0": ["1", 0] },
      },
      "4": {
        class_type: "LoadLoraModel",
        inputs: { "loras.0.lora_name": "moss_edit.safetensors" },
      },
      "5": {
        class_type: "ModelPatchLoader",
        inputs: { name: "anima-lllite-depth-1.safetensors" },
      },
      "6": {
        class_type: "KSampler",
        inputs: {
          model: ["4", 0],
          positive: ["3", 0],
          negative: ["2", 0],
          seed: 7,
          denoise: 1,
        },
      },
      "7": { class_type: "SaveImage", inputs: { images: ["6", 0] } },
    };
    const mossPkg = analyzeComfyApiPrompt(mossPrompt, { name: "MOSS Edit" });
    expect(mossPkg.binding.inputs.prompt).toEqual({
      nodeId: "3",
      field: "prompt",
      kind: "text",
    });
    expect(mossPkg.binding.inputs.negativePrompt).toEqual({
      nodeId: "2",
      field: "prompt",
    });
    expect(mossPkg.requirements.modelRefs).toContainEqual({
      classType: "LoadLoraModel",
      field: "loras.0.lora_name",
      value: "moss_edit.safetensors",
    });
    expect(mossPkg.requirements.modelRefs).toContainEqual({
      classType: "ModelPatchLoader",
      field: "name",
      value: "anima-lllite-depth-1.safetensors",
    });
  });

  it("detects HenjiccOutput svg_vector and vanilla SaveSVGNode and disables default cropStitch", () => {
    const contractPrompt: ComfyApiPrompt = {
      "1": {
        class_type: "LoadImage",
        inputs: { image: "in.png" },
      },
      "2": {
        class_type: "HenjiccOutput",
        inputs: {
          svg: ["1", 0],
          output_mode: "svg_vector",
          layer_name: "Vector Out",
        },
      },
    };
    const contractPkg = analyzeComfyApiPrompt(contractPrompt, {
      name: "SVG Contract",
    });
    expect(contractPkg.binding.outputs).toEqual([
      expect.objectContaining({
        nodeId: "2",
        role: "svg_vector",
        layerName: "Vector Out",
      }),
    ]);
    expect(contractPkg.binding.cropStitch?.enabled).toBe(false);

    const vanillaPrompt: ComfyApiPrompt = {
      "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
      "2": {
        class_type: "SaveSVGNode",
        inputs: { svg: ["1", 0], filename_prefix: "svg/out" },
      },
    };
    const vanillaPkg = analyzeComfyApiPrompt(vanillaPrompt, {
      name: "Vanilla SaveSVG",
    });
    expect(vanillaPkg.binding.outputs).toEqual([
      expect.objectContaining({
        nodeId: "2",
        role: "svg_vector",
        postProcess: "pixel_exact",
      }),
    ]);
    expect(vanillaPkg.binding.cropStitch?.enabled).toBe(false);
  });

  it("filters auto-inferred batch/count parameters while preserving normal Primitive parameters", () => {
    const prompt: ComfyApiPrompt = {
      "1": {
        class_type: "EmptyLatentImage",
        inputs: { width: 1024, height: 1024, batch_size: ["10", 0] },
      },
      "2": {
        class_type: "CustomBatchNode",
        inputs: {
          batch_count: ["11", 0],
          num_images: ["12", 0],
          Image_Count: ["13", 0],
          guidance: ["14", 0],
        },
      },
      "3": {
        class_type: "SaveImage",
        inputs: { images: ["2", 0], filename_prefix: "out" },
      },
      "10": {
        class_type: "PrimitiveInt",
        inputs: { value: 2 },
        _meta: { title: "Batch Size" },
      },
      "11": {
        class_type: "PrimitiveInt",
        inputs: { value: 3 },
      },
      "12": {
        class_type: "PrimitiveNode",
        inputs: { value: 4 },
      },
      "13": {
        class_type: "INTConstant",
        inputs: { value: 2 },
      },
      "14": {
        class_type: "PrimitiveFloat",
        inputs: { value: 3.5 },
        _meta: { title: "Guidance" },
      },
    };

    const pkg = analyzeComfyApiPrompt(prompt, { name: "Batch Filter Test" });
    const paramIds = pkg.binding.params.map((p) => p.id);
    expect(paramIds).not.toContain("node_10_value");
    expect(paramIds).not.toContain("node_11_value");
    expect(paramIds).not.toContain("node_12_value");
    expect(paramIds).not.toContain("node_13_value");
    expect(paramIds).toContain("node_14_value");
  });

  it("detects layer_decomposition for EmptyQwenImageLayeredLatentImage and respects explicit outpaint category", () => {
    const layeredPrompt: ComfyApiPrompt = {
      "1": { class_type: "LoadImage", inputs: { image: "src.png" } },
      "2": {
        class_type: "TextEncodeQwenImageEdit",
        inputs: { image: ["1", 0], prompt: "" },
      },
      "3": {
        class_type: "EmptyQwenImageLayeredLatentImage",
        inputs: { width: 1024, height: 1024, layers: 4, batch_size: 1 },
      },
      "4": {
        class_type: "KSampler",
        inputs: {
          positive: ["2", 0],
          latent_image: ["3", 0],
          seed: 1,
          steps: 20,
          cfg: 4,
          denoise: 1,
        },
      },
      "5": { class_type: "SaveImage", inputs: { images: ["4", 0] } },
    };
    const layeredPkg = analyzeComfyApiPrompt(layeredPrompt, {
      name: "Qwen Layered Split",
    });
    expect(layeredPkg.category).toBe("layer_decomposition");
    expect(layeredPkg.binding.outputs[0]).toMatchObject({
      nodeId: "5",
      role: "layer_stack",
    });
    expect(layeredPkg.binding.cropStitch?.enabled ?? false).toBe(false);

    const outpaintPrompt: ComfyApiPrompt = {
      "1": { class_type: "LoadImage", inputs: { image: "src.png" } },
      "2": { class_type: "VAEEncodeForInpaint", inputs: { pixels: ["1", 0], mask: ["1", 1] } },
      "3": { class_type: "KSampler", inputs: { latent_image: ["2", 0], seed: 1, denoise: 1 } },
      "4": { class_type: "SaveImage", inputs: { images: ["3", 0] } },
    };
    const outpaintPkg = analyzeComfyApiPrompt(outpaintPrompt, {
      name: "Local Outpaint",
      overrides: { category: "outpaint" },
    });
    expect(outpaintPkg.category).toBe("outpaint");
    expect(outpaintPkg.binding.cropStitch?.enabled ?? false).toBe(false);
  });
});

// The same fixture is tested in ComfyUI-Henjicc against its own analyzer.
describe("shared bridge contract", () => {
  it("uses the shared protocol version, headers and output vocabulary", () => {
    expect(HENJI_BRIDGE_SCHEMA_VERSION).toBe(contract.protocolVersion);
    expect(Object.values(HENJI_BRIDGE_HEADERS)).toEqual(contract.headers);

    const bindOutput = (inputs: Record<string, unknown>) =>
      analyzeComfyApiPrompt({
        "1": { class_type: "LoadImage", inputs: { image: "a.png" } },
        "2": {
          class_type: "HenjiccOutput",
          inputs: { images: ["1", 0], ...inputs },
        },
      }).binding.outputs[0];
    for (const role of contract.outputRoles) {
      expect(bindOutput({ output_mode: role }).role).toBe(role);
    }
    for (const blendMode of contract.blendModes) {
      expect(
        bindOutput({ output_mode: "generated_layer", blend_mode: blendMode })
          .blendMode,
      ).toBe(blendMode);
    }
    for (const postProcess of contract.postProcessModes) {
      expect(
        bindOutput({ output_mode: "edit_result", post_process: postProcess })
          .postProcess,
      ).toBe(postProcess);
    }
  });

  it.each(contract.cases)("analyzes: $name", (entry) => {
    const prompt = entry.prompt as unknown as ComfyApiPrompt;
    const options: {
      objectInfo?: Record<string, unknown>;
      overrides?: GraphAnalyzerOverrides;
    } = {};
    if ("objectInfo" in entry && entry.objectInfo) {
      options.objectInfo = entry.objectInfo as Record<string, unknown>;
    }
    if ("overrides" in entry && entry.overrides) {
      options.overrides = entry.overrides as unknown as GraphAnalyzerOverrides;
    }
    expect(assessPsCompatibility(prompt, options)).toEqual(entry.compatibility);
    if (entry.expected) {
      expect(analyzeComfyApiPrompt(prompt, options)).toMatchObject(
        entry.expected,
      );
    }
  });
});
