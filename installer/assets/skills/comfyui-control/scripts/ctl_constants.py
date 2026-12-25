"""核心常量、正则、模型加载器映射、公共异常与轻量工具函数。"""

from __future__ import annotations

import datetime
import http.client
import re
import urllib.error
from typing import Any

SKILL_NAME = "comfyui-control"
SKILL_VERSION = "1.5.0"

DEFAULT_PROBE_PORTS = (8188, 8000, 8189)

# 本机档案防膨胀硬上限
MAX_PROFILE_ENDPOINTS = 6
MAX_PROFILE_QUIRKS = 10
MAX_PROFILE_RECIPES = 15
MAX_QUIRK_CHARS = 160
MAX_PROFILE_FILE_BYTES = 256 * 1024
MAX_PATH_CHARS = 512
MAX_EXTRA_MODEL_DIRS = 6
MAX_TEMPLATE_DIRS = 6
MAX_GIT_MIRROR_CHARS = 200
MAX_ENDPOINT_NOTE_CHARS = 160
MAX_RECIPE_ID_CHARS = 64
MAX_RECIPE_TASK_CHARS = 80
MAX_RECIPE_WORKFLOW_CHARS = 260
MAX_RECIPE_NOTES_CHARS = 160

PIP_MIRROR_CHOICES = ("auto", "tsinghua", "aliyun", "pypi")
PIP_MIRROR_URLS: dict[str, tuple[str, str]] = {
    "tsinghua": ("https://pypi.tuna.tsinghua.edu.cn/simple", "pypi.tuna.tsinghua.edu.cn"),
    "aliyun": ("https://mirrors.aliyun.com/pypi/simple/", "mirrors.aliyun.com"),
    "pypi": ("https://pypi.org/simple", "pypi.org"),
}

NODE_MAP_CACHE_TTL_SECONDS = 24 * 3600
MAX_NODE_MAP_BYTES = 32 * 1024 * 1024
EXTENSION_NODE_MAP_SOURCES: dict[str, str] = {
    "jsdelivr": "https://cdn.jsdelivr.net/gh/Comfy-Org/ComfyUI-Manager@main/extension-node-map.json",
    "gh-proxy": "https://gh-proxy.org/https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/extension-node-map.json",
    "github": "https://raw.githubusercontent.com/Comfy-Org/ComfyUI-Manager/main/extension-node-map.json",
}

CURATED_MANIFEST_CACHE_TTL_SECONDS = 24 * 3600
MAX_CURATED_MANIFEST_BYTES = 8 * 1024 * 1024
MAX_CURATED_TEMPLATE_BYTES = 8 * 1024 * 1024
CURATED_MANIFEST_URLS: tuple[str, ...] = (
    "https://cdn.jsdelivr.net/gh/henjicc/henji-ai-ps@main/installer/assets/workflows-manifest.json",
    "https://henjihenji.com/t/henji-ai-ps/workflows/workflows-manifest.json",
    "https://raw.githubusercontent.com/henjicc/henji-ai-ps/main/installer/assets/workflows-manifest.json",
)
CURATED_TEMPLATE_BASES: tuple[str, ...] = (
    "https://cdn.jsdelivr.net/gh/henjicc/henji-ai-ps@main/installer/assets/templates/",
    "https://henjihenji.com/t/henji-ai-ps/workflows/templates/",
    "https://raw.githubusercontent.com/henjicc/henji-ai-ps/main/installer/assets/templates/",
)

MAX_NODE_ZIP_BYTES = 128 * 1024 * 1024
MAX_ZIP_MEMBERS = 10000
MAX_ZIP_UNCOMPRESSED_BYTES = 512 * 1024 * 1024
KNOWN_NODE_PACK_ALIASES: dict[str, dict[str, Any]] = {
    "comfyui-henjicc": {
        "folder_name": "ComfyUI-Henjicc",
        "zip_urls": (
            "https://cnb.cool/henjicc/ComfyUI-Henjicc/-/releases/download/latest/ComfyUI-Henjicc.zip",
            "https://github.com/henjicc/ComfyUI-Henjicc/releases/latest/download/ComfyUI-Henjicc.zip",
            "https://henjihenji.com/t/henji-ai-ps/ComfyUI-Henjicc.zip",
        ),
        "git_urls": (
            "https://cnb.cool/henjicc/ComfyUI-Henjicc.git",
            "https://github.com/henjicc/ComfyUI-Henjicc",
        ),
    },
}

PROTECTED_CORE_PACKAGES = {
    "torch",
    "torchvision",
    "torchaudio",
    "xformers",
    "triton",
    "bitsandbytes",
    "flash-attn",
    "sageattention",
    "onnxruntime-gpu",
}

HIGH_RISK_COMPILED_PACKAGES = {
    "insightface",
    "dlib",
    "flash-attn",
    "sageattention",
    "nunchaku",
    "apex",
    "causal-conv1d",
    "mamba-ssm",
    "llama-cpp-python",
    "deepspeed",
    "triton",
}

_ML_CONFIG_JSON_NOISE = {
    "config.json",
    "model_index.json",
    "tokenizer.json",
    "tokenizer_config.json",
    "scheduler_config.json",
    "special_tokens_map.json",
    "preprocessor_config.json",
    "generation_config.json",
    "vocab.json",
    "merges.json",
    "added_tokens.json",
    "quantize_config.json",
    "configuration.json",
}

MODEL_LOADER_MAP: dict[str, list[tuple[str, str]]] = {
    "checkpoint": [("CheckpointLoaderSimple", "ckpt_name")],
    "unet": [("UNETLoader", "unet_name")],
    "clip": [
        ("CLIPLoader", "clip_name"),
        ("DualCLIPLoader", "clip_name1"),
        ("QuadrupleCLIPLoader", "clip_name1"),
    ],
    "vae": [("VAELoader", "vae_name")],
    "lora": [("LoraLoader", "lora_name"), ("LoraLoaderModelOnly", "lora_name")],
    "controlnet": [("ControlNetLoader", "control_net_name")],
    "upscaler": [("UpscaleModelLoader", "model_name")],
    "clip_vision": [("CLIPVisionLoader", "clip_name")],
    "audio_encoder": [("AudioEncoderLoader", "audio_encoder_name")],
}

MODEL_FOLDER_LOADER_FALLBACK: dict[str, list[tuple[str, str]]] = {
    "checkpoints": MODEL_LOADER_MAP["checkpoint"],
    "diffusion_models": MODEL_LOADER_MAP["unet"],
    "unet": MODEL_LOADER_MAP["unet"],
    "text_encoders": MODEL_LOADER_MAP["clip"],
    "clip": MODEL_LOADER_MAP["clip"],
    "vae": MODEL_LOADER_MAP["vae"],
    "loras": MODEL_LOADER_MAP["lora"],
    "controlnet": MODEL_LOADER_MAP["controlnet"],
    "upscale_models": MODEL_LOADER_MAP["upscaler"],
    "clip_vision": MODEL_LOADER_MAP["clip_vision"],
    "audio_encoders": MODEL_LOADER_MAP["audio_encoder"],
    "model_patches": [("ModelPatchLoader", "name")],
}

KIND_TO_MODEL_FOLDERS: dict[str, tuple[str, ...]] = {
    "checkpoint": ("checkpoints",),
    "unet": ("diffusion_models", "unet"),
    "clip": ("text_encoders", "clip"),
    "vae": ("vae",),
    "lora": ("loras",),
    "controlnet": ("controlnet",),
    "upscaler": ("upscale_models",),
    "clip_vision": ("clip_vision",),
    "audio_encoder": ("audio_encoders",),
    "model_patches": ("model_patches",),
}

MODEL_FOLDER_TO_KIND: dict[str, str] = {
    "checkpoints": "checkpoint",
    "diffusion_models": "unet",
    "unet": "unet",
    "text_encoders": "clip",
    "clip": "clip",
    "vae": "vae",
    "loras": "lora",
    "controlnet": "controlnet",
    "upscale_models": "upscaler",
    "clip_vision": "clip_vision",
    "audio_encoders": "audio_encoder",
    "model_patches": "model_patches",
}

OFFLINE_CORE_NODE_SCHEMAS: dict[str, dict[str, Any]] = {
    "CheckpointLoaderSimple": {
        "widgets": ["ckpt_name"],
        "required": ["ckpt_name"],
        "input_types": {"ckpt_name": "COMBO"},
        "outputs": ["MODEL", "CLIP", "VAE"],
        "output_node": False,
        "model_fields": {"ckpt_name": "checkpoints"},
    },
    "UNETLoader": {
        "widgets": ["unet_name", "weight_dtype"],
        "required": ["unet_name", "weight_dtype"],
        "input_types": {"unet_name": "COMBO", "weight_dtype": "COMBO"},
        "outputs": ["MODEL"],
        "output_node": False,
        "model_fields": {"unet_name": "diffusion_models"},
    },
    "UnetLoaderGGUF": {
        "widgets": ["unet_name"],
        "required": ["unet_name"],
        "input_types": {"unet_name": "COMBO"},
        "outputs": ["MODEL"],
        "output_node": False,
        "model_fields": {"unet_name": "unet"},
    },
    "CLIPLoader": {
        "widgets": ["clip_name", "type", "device"],
        "required": ["clip_name", "type"],
        "input_types": {"clip_name": "COMBO", "type": "COMBO", "device": "COMBO"},
        "outputs": ["CLIP"],
        "output_node": False,
        "model_fields": {"clip_name": "text_encoders"},
    },
    "DualCLIPLoader": {
        "widgets": ["clip_name1", "clip_name2", "type", "device"],
        "required": ["clip_name1", "clip_name2", "type"],
        "input_types": {
            "clip_name1": "COMBO",
            "clip_name2": "COMBO",
            "type": "COMBO",
            "device": "COMBO",
        },
        "outputs": ["CLIP"],
        "output_node": False,
        "model_fields": {"clip_name1": "text_encoders", "clip_name2": "text_encoders"},
    },
    "QuadrupleCLIPLoader": {
        "widgets": ["clip_name1", "clip_name2", "clip_name3", "clip_name4"],
        "required": ["clip_name1", "clip_name2", "clip_name3", "clip_name4"],
        "input_types": {
            "clip_name1": "COMBO",
            "clip_name2": "COMBO",
            "clip_name3": "COMBO",
            "clip_name4": "COMBO",
        },
        "outputs": ["CLIP"],
        "output_node": False,
        "model_fields": {
            "clip_name1": "text_encoders",
            "clip_name2": "text_encoders",
            "clip_name3": "text_encoders",
            "clip_name4": "text_encoders",
        },
    },
    "VAELoader": {
        "widgets": ["vae_name"],
        "required": ["vae_name"],
        "input_types": {"vae_name": "COMBO"},
        "outputs": ["VAE"],
        "output_node": False,
        "model_fields": {"vae_name": "vae"},
    },
    "LoraLoader": {
        "widgets": ["lora_name", "strength_model", "strength_clip"],
        "required": ["model", "clip", "lora_name", "strength_model", "strength_clip"],
        "input_types": {
            "model": "MODEL",
            "clip": "CLIP",
            "lora_name": "COMBO",
            "strength_model": "FLOAT",
            "strength_clip": "FLOAT",
        },
        "outputs": ["MODEL", "CLIP"],
        "output_node": False,
        "model_fields": {"lora_name": "loras"},
    },
    "LoraLoaderModelOnly": {
        "widgets": ["lora_name", "strength_model"],
        "required": ["model", "lora_name", "strength_model"],
        "input_types": {
            "model": "MODEL",
            "lora_name": "COMBO",
            "strength_model": "FLOAT",
        },
        "outputs": ["MODEL"],
        "output_node": False,
        "model_fields": {"lora_name": "loras"},
    },
    "ControlNetLoader": {
        "widgets": ["control_net_name"],
        "required": ["control_net_name"],
        "input_types": {"control_net_name": "COMBO"},
        "outputs": ["CONTROL_NET"],
        "output_node": False,
        "model_fields": {"control_net_name": "controlnet"},
    },
    "UpscaleModelLoader": {
        "widgets": ["model_name"],
        "required": ["model_name"],
        "input_types": {"model_name": "COMBO"},
        "outputs": ["UPSCALE_MODEL"],
        "output_node": False,
        "model_fields": {"model_name": "upscale_models"},
    },
    "CLIPVisionLoader": {
        "widgets": ["clip_name"],
        "required": ["clip_name"],
        "input_types": {"clip_name": "COMBO"},
        "outputs": ["CLIP_VISION"],
        "output_node": False,
        "model_fields": {"clip_name": "clip_vision"},
    },
    "AudioEncoderLoader": {
        "widgets": ["audio_encoder_name"],
        "required": ["audio_encoder_name"],
        "input_types": {"audio_encoder_name": "COMBO"},
        "outputs": ["AUDIO_ENCODER"],
        "output_node": False,
        "model_fields": {"audio_encoder_name": "audio_encoders"},
    },
    "StyleModelLoader": {
        "widgets": ["style_model_name"],
        "required": ["style_model_name"],
        "input_types": {"style_model_name": "COMBO"},
        "outputs": ["STYLE_MODEL"],
        "output_node": False,
        "model_fields": {"style_model_name": "style_models"},
    },
    "ModelPatchLoader": {
        "widgets": ["name"],
        "required": ["name"],
        "input_types": {"name": "COMBO"},
        "outputs": ["MODEL_PATCH"],
        "output_node": False,
        "model_fields": {"name": "model_patches"},
    },
    "CLIPTextEncode": {
        "widgets": ["text"],
        "required": ["text", "clip"],
        "input_types": {"text": "STRING", "clip": "CLIP"},
        "outputs": ["CONDITIONING"],
        "output_node": False,
        "model_fields": {},
    },
    "ConditioningZeroOut": {
        "widgets": [],
        "required": ["conditioning"],
        "input_types": {"conditioning": "CONDITIONING"},
        "outputs": ["CONDITIONING"],
        "output_node": False,
        "model_fields": {},
    },
    "ControlNetApplyAdvanced": {
        "widgets": ["strength", "start_percent", "end_percent"],
        "required": [
            "positive",
            "negative",
            "control_net",
            "image",
            "strength",
            "start_percent",
            "end_percent",
        ],
        "input_types": {
            "positive": "CONDITIONING",
            "negative": "CONDITIONING",
            "control_net": "CONTROL_NET",
            "image": "IMAGE",
            "strength": "FLOAT",
            "start_percent": "FLOAT",
            "end_percent": "FLOAT",
            "vae": "VAE",
        },
        "outputs": ["CONDITIONING", "CONDITIONING"],
        "output_node": False,
        "model_fields": {},
    },
    "FluxGuidance": {
        "widgets": ["guidance"],
        "required": ["conditioning", "guidance"],
        "input_types": {"conditioning": "CONDITIONING", "guidance": "FLOAT"},
        "outputs": ["CONDITIONING"],
        "output_node": False,
        "model_fields": {},
    },
    "EmptyLatentImage": {
        "widgets": ["width", "height", "batch_size"],
        "required": ["width", "height", "batch_size"],
        "input_types": {"width": "INT", "height": "INT", "batch_size": "INT"},
        "outputs": ["LATENT"],
        "output_node": False,
        "model_fields": {},
    },
    "EmptySD3LatentImage": {
        "widgets": ["width", "height", "batch_size"],
        "required": ["width", "height", "batch_size"],
        "input_types": {"width": "INT", "height": "INT", "batch_size": "INT"},
        "outputs": ["LATENT"],
        "output_node": False,
        "model_fields": {},
    },
    "EmptyFlux2LatentImage": {
        "widgets": ["width", "height", "batch_size"],
        "required": ["width", "height", "batch_size"],
        "input_types": {"width": "INT", "height": "INT", "batch_size": "INT"},
        "outputs": ["LATENT"],
        "output_node": False,
        "model_fields": {},
    },
    "KSampler": {
        "widgets": ["seed", "steps", "cfg", "sampler_name", "scheduler", "denoise"],
        "required": [
            "model",
            "seed",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "positive",
            "negative",
            "latent_image",
            "denoise",
        ],
        "input_types": {
            "model": "MODEL",
            "seed": "INT",
            "steps": "INT",
            "cfg": "FLOAT",
            "sampler_name": "COMBO",
            "scheduler": "COMBO",
            "positive": "CONDITIONING",
            "negative": "CONDITIONING",
            "latent_image": "LATENT",
            "denoise": "FLOAT",
        },
        "outputs": ["LATENT"],
        "output_node": False,
        "model_fields": {},
    },
    "KSamplerAdvanced": {
        "widgets": [
            "add_noise",
            "noise_seed",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "start_at_step",
            "end_at_step",
            "return_with_leftover_noise",
        ],
        "required": [
            "model",
            "add_noise",
            "noise_seed",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "positive",
            "negative",
            "latent_image",
            "start_at_step",
            "end_at_step",
            "return_with_leftover_noise",
        ],
        "input_types": {
            "model": "MODEL",
            "add_noise": "COMBO",
            "noise_seed": "INT",
            "steps": "INT",
            "cfg": "FLOAT",
            "sampler_name": "COMBO",
            "scheduler": "COMBO",
            "positive": "CONDITIONING",
            "negative": "CONDITIONING",
            "latent_image": "LATENT",
            "start_at_step": "INT",
            "end_at_step": "INT",
            "return_with_leftover_noise": "COMBO",
        },
        "outputs": ["LATENT"],
        "output_node": False,
        "model_fields": {},
    },
    "SamplerCustomAdvanced": {
        "widgets": [],
        "required": ["noise", "guider", "sampler", "sigmas", "latent_image"],
        "input_types": {
            "noise": "NOISE",
            "guider": "GUIDER",
            "sampler": "SAMPLER",
            "sigmas": "SIGMAS",
            "latent_image": "LATENT",
        },
        "outputs": ["LATENT", "LATENT"],
        "output_node": False,
        "model_fields": {},
    },
    "CFGGuider": {
        "widgets": ["cfg"],
        "required": ["model", "positive", "negative", "cfg"],
        "input_types": {
            "model": "MODEL",
            "positive": "CONDITIONING",
            "negative": "CONDITIONING",
            "cfg": "FLOAT",
        },
        "outputs": ["GUIDER"],
        "output_node": False,
        "model_fields": {},
    },
    "BasicGuider": {
        "widgets": [],
        "required": ["model", "conditioning"],
        "input_types": {"model": "MODEL", "conditioning": "CONDITIONING"},
        "outputs": ["GUIDER"],
        "output_node": False,
        "model_fields": {},
    },
    "BasicScheduler": {
        "widgets": ["scheduler", "steps", "denoise"],
        "required": ["model", "scheduler", "steps", "denoise"],
        "input_types": {
            "model": "MODEL",
            "scheduler": "COMBO",
            "steps": "INT",
            "denoise": "FLOAT",
        },
        "outputs": ["SIGMAS"],
        "output_node": False,
        "model_fields": {},
    },
    "KSamplerSelect": {
        "widgets": ["sampler_name"],
        "required": ["sampler_name"],
        "input_types": {"sampler_name": "COMBO"},
        "outputs": ["SAMPLER"],
        "output_node": False,
        "model_fields": {},
    },
    "RandomNoise": {
        "widgets": ["noise_seed"],
        "required": ["noise_seed"],
        "input_types": {"noise_seed": "INT"},
        "outputs": ["NOISE"],
        "output_node": False,
        "model_fields": {},
    },
    "ModelSamplingAuraFlow": {
        "widgets": ["shift"],
        "required": ["model", "shift"],
        "input_types": {"model": "MODEL", "shift": "FLOAT"},
        "outputs": ["MODEL"],
        "output_node": False,
        "model_fields": {},
    },
    "ModelSamplingSD3": {
        "widgets": ["shift"],
        "required": ["model", "shift"],
        "input_types": {"model": "MODEL", "shift": "FLOAT"},
        "outputs": ["MODEL"],
        "output_node": False,
        "model_fields": {},
    },
    "ModelSamplingFlux": {
        "widgets": ["max_shift", "base_shift", "width", "height"],
        "required": ["model", "max_shift", "base_shift", "width", "height"],
        "input_types": {
            "model": "MODEL",
            "max_shift": "FLOAT",
            "base_shift": "FLOAT",
            "width": "INT",
            "height": "INT",
        },
        "outputs": ["MODEL"],
        "output_node": False,
        "model_fields": {},
    },
    "VAEDecode": {
        "widgets": [],
        "required": ["samples", "vae"],
        "input_types": {"samples": "LATENT", "vae": "VAE"},
        "outputs": ["IMAGE"],
        "output_node": False,
        "model_fields": {},
    },
    "VAEDecodeTiled": {
        "widgets": ["tile_size", "overlap", "temporal_size", "temporal_overlap"],
        "required": ["samples", "vae", "tile_size"],
        "input_types": {
            "samples": "LATENT",
            "vae": "VAE",
            "tile_size": "INT",
            "overlap": "INT",
            "temporal_size": "INT",
            "temporal_overlap": "INT",
        },
        "outputs": ["IMAGE"],
        "output_node": False,
        "model_fields": {},
    },
    "VAEEncode": {
        "widgets": [],
        "required": ["pixels", "vae"],
        "input_types": {"pixels": "IMAGE", "vae": "VAE"},
        "outputs": ["LATENT"],
        "output_node": False,
        "model_fields": {},
    },
    "LoadImage": {
        "widgets": ["image"],
        "required": ["image"],
        "input_types": {"image": "COMBO"},
        "outputs": ["IMAGE", "MASK"],
        "output_node": False,
        "model_fields": {},
    },
    "LoadImageMask": {
        "widgets": ["image", "channel"],
        "required": ["image", "channel"],
        "input_types": {"image": "COMBO", "channel": "COMBO"},
        "outputs": ["MASK"],
        "output_node": False,
        "model_fields": {},
    },
    "ImageScale": {
        "widgets": ["upscale_method", "width", "height", "crop"],
        "required": ["image", "upscale_method", "width", "height", "crop"],
        "input_types": {
            "image": "IMAGE",
            "upscale_method": "COMBO",
            "width": "INT",
            "height": "INT",
            "crop": "COMBO",
        },
        "outputs": ["IMAGE"],
        "output_node": False,
        "model_fields": {},
    },
    "ImageScaleBy": {
        "widgets": ["upscale_method", "scale_by"],
        "required": ["image", "upscale_method", "scale_by"],
        "input_types": {
            "image": "IMAGE",
            "upscale_method": "COMBO",
            "scale_by": "FLOAT",
        },
        "outputs": ["IMAGE"],
        "output_node": False,
        "model_fields": {},
    },
    "ImageUpscaleWithModel": {
        "widgets": [],
        "required": ["upscale_model", "image"],
        "input_types": {"upscale_model": "UPSCALE_MODEL", "image": "IMAGE"},
        "outputs": ["IMAGE"],
        "output_node": False,
        "model_fields": {},
    },
    "ImagePadForOutpaint": {
        "widgets": ["left", "top", "right", "bottom", "feathering"],
        "required": ["image", "left", "top", "right", "bottom", "feathering"],
        "input_types": {
            "image": "IMAGE",
            "left": "INT",
            "top": "INT",
            "right": "INT",
            "bottom": "INT",
            "feathering": "INT",
        },
        "outputs": ["IMAGE", "MASK"],
        "output_node": False,
        "model_fields": {},
    },
    "SaveImage": {
        "widgets": ["filename_prefix"],
        "required": ["images", "filename_prefix"],
        "input_types": {"images": "IMAGE", "filename_prefix": "STRING"},
        "outputs": [],
        "output_node": True,
        "model_fields": {},
    },
    "PreviewImage": {
        "widgets": [],
        "required": ["images"],
        "input_types": {"images": "IMAGE"},
        "outputs": [],
        "output_node": True,
        "model_fields": {},
    },
    "CreateVideo": {
        "widgets": ["fps"],
        "required": ["images", "fps"],
        "input_types": {"images": "IMAGE", "fps": "FLOAT", "audio": "AUDIO"},
        "outputs": ["VIDEO"],
        "output_node": False,
        "model_fields": {},
    },
    "SaveVideo": {
        "widgets": ["filename_prefix", "format", "codec"],
        "required": ["video", "filename_prefix", "format", "codec"],
        "input_types": {
            "video": "VIDEO",
            "filename_prefix": "STRING",
            "format": "COMBO",
            "codec": "COMBO",
        },
        "outputs": [],
        "output_node": True,
        "model_fields": {},
    },
    "VHS_LoadVideo": {
        "widgets": [
            "video",
            "force_rate",
            "custom_width",
            "custom_height",
            "frame_load_cap",
            "skip_first_frames",
            "select_every_nth",
            "format",
        ],
        "required": [
            "video",
            "force_rate",
            "custom_width",
            "custom_height",
            "frame_load_cap",
            "skip_first_frames",
            "select_every_nth",
        ],
        "input_types": {
            "video": "COMBO",
            "force_rate": "FLOAT",
            "custom_width": "INT",
            "custom_height": "INT",
            "frame_load_cap": "INT",
            "skip_first_frames": "INT",
            "select_every_nth": "INT",
            "format": "COMBO",
            "meta_batch": "VHS_BatchManager",
            "vae": "VAE",
        },
        "outputs": ["IMAGE", "INT", "AUDIO", "VHS_VIDEOINFO"],
        "output_node": False,
        "model_fields": {},
    },
    "VHS_VideoCombine": {
        "widgets": [
            "frame_rate",
            "loop_count",
            "filename_prefix",
            "format",
            "pingpong",
            "save_output",
        ],
        "required": [
            "images",
            "frame_rate",
            "loop_count",
            "filename_prefix",
            "format",
            "pingpong",
            "save_output",
        ],
        "input_types": {
            "images": "IMAGE",
            "frame_rate": "FLOAT",
            "loop_count": "INT",
            "filename_prefix": "STRING",
            "format": "COMBO",
            "pingpong": "BOOLEAN",
            "save_output": "BOOLEAN",
            "audio": "AUDIO",
            "meta_batch": "VHS_BatchManager",
            "vae": "VAE",
        },
        "outputs": ["VHS_FILENAMES"],
        "output_node": True,
        "model_fields": {},
    },
    "PrimitiveInt": {
        "widgets": ["value"],
        "required": ["value"],
        "input_types": {"value": "INT"},
        "outputs": ["INT"],
        "output_node": False,
        "model_fields": {},
    },
    "PrimitiveFloat": {
        "widgets": ["value"],
        "required": ["value"],
        "input_types": {"value": "FLOAT"},
        "outputs": ["FLOAT"],
        "output_node": False,
        "model_fields": {},
    },
    "PrimitiveString": {
        "widgets": ["value"],
        "required": ["value"],
        "input_types": {"value": "STRING"},
        "outputs": ["STRING"],
        "output_node": False,
        "model_fields": {},
    },
    "PrimitiveBoolean": {
        "widgets": ["value"],
        "required": ["value"],
        "input_types": {"value": "BOOLEAN"},
        "outputs": ["BOOLEAN"],
        "output_node": False,
        "model_fields": {},
    },
}

SEED_FIELD_NAMES = ("seed", "noise_seed")

NON_EXECUTABLE_UI_TYPES = {
    "Note",
    "MarkdownNote",
    "Reroute",
    "Reroute (rgthree)",
    "PrimitiveNode",
    "SetNode",
    "GetNode",
    "easy setNode",
    "easy getNode",
    "Fast Groups Bypasser (rgthree)",
    "Fast Groups Muter (rgthree)",
}

WIDGET_PRIMITIVE_TYPES = {
    "INT",
    "FLOAT",
    "STRING",
    "BOOLEAN",
    "COMBO",
    "COMFY_DYNAMICCOMBO_V3",
    "COMFY_DYNAMICGROUP_V3",
}

RICH_WIDGET_TYPES = {
    "COLOR",
    "COLORS",
    "BOUNDING_BOX",
    "BOUNDING_BOXES",
    "CURVE",
    "LOAD_3D",
    "VIDEO_EDIT",
    "COMPOSITOR",
    "PYCODE",
}

DISPLAY_ONLY_SOCKETLESS_TYPES = {
    "IMAGECOMPARE",
    "RESOLUTION_PREVIEW",
    "CAMERA_INFO_STATE",
}

CONTROL_AFTER_GENERATE_VALUES = {"fixed", "increment", "decrement", "randomize"}

MODEL_FILE_EXTS = (".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".onnx", ".sft")

MODEL_FIELD_HINTS = (
    "ckpt_name", "unet_name", "clip_name", "vae_name", "lora_name",
    "model_name", "control_net_name", "audio_encoder_name", "style_model_name",
    "upscale_model", "diffusion_model", "text_encoder",
)

# 仅表示打包/分发/非语义修饰的噪声词（绝不含 distill/causvid/turbo/fast/lightning 及孤立单字母）
QUANT_NOISE_TOKENS = {
    "safetensors", "ckpt", "pt", "pth", "bin", "gguf", "onnx", "sft",
    "mixed", "scaled", "convrot", "pruned", "ema", "emaonly",
    "comfyui", "comfy", "repackaged", "repack", "official", "converted",
    "resized", "avg", "kj",
}

# 复合正则优先剥离完整 GGUF / 精度 / rank-dim-alpha 标签，避免拆分后残留孤立字母 k/m/s
_GGUF_QUANT_RE = re.compile(
    r"(?<![a-z0-9])(?:iq[1-4](?:_(?:xxs|xs|s|m|nl))?|q[1-8](?:_(?:0|1|k(?:_(?:xs|s|m|l))?))?|tq[12]_0)(?![a-z0-9])"
)
_PRECISION_QUANT_RE = re.compile(
    r"(?<![a-z0-9])(?:fp8_?e4m3fn(?:uz)?|fp8_?e5m2(?:fnuz)?|fp8_?scaled|fp8_?mixed|fp8mixed|"
    r"fp8|fp16|fp32|bf16|f16|f32|fp4|nvfp4|mxfp4(?:_moe)?|nf4|int8|int4|w4a8|w6a8|w8a8|"
    r"e4m3fn(?:uz)?|e4m3|e5m2|awq|gptq|svdq)(?![a-z0-9])"
)
_RANK_DIM_ALPHA_RE = re.compile(
    r"(?<![a-z0-9])(?:avg_)?(?:rank|dim|alpha)(?:[_-]?\d+)?(?![a-z0-9])"
)
_ACCEL_HINT_RE = re.compile(
    r"(?<![a-z0-9])(?:turbo|lightning|lcm|hyper|fast|\d+steps?)(?![a-z0-9])"
)

# 拆分字母数字连写时必须保持完整的领域复合词
PROTECTED_COMPOUND_TOKENS = {
    "t2v", "i2v", "ti2v", "fl2v", "fl2va", "flf2v", "s2v", "v2v", "r2v", "ref2v", "ref2va",
    "t2i", "i2i", "h3", "t5", "umt5", "t5xxl", "umt5xxl", "sdxl", "lightx2v", "3d",
}

# 泛用单核心词：仅剩单个此类词时拒绝自动匹配（允许如 t5xxl / umt5xxl / ae 等专有单核心词）
GENERIC_MODEL_TOKENS = {
    "model", "vae", "clip", "lora", "unet", "ckpt", "checkpoint",
    "encoder", "decoder", "weights", "diffusion", "controlnet", "upscaler",
    "adapter", "projector", "text", "image", "video", "audio",
    "base", "dev", "pro", "lite", "mini", "small", "medium", "large", "xl",
}

# 硬区分词：目标与候选在这些模式词上存在不对称差异时严禁自动替换
HARD_MODE_DISCRIMINATORS = {
    "t2v", "i2v", "ti2v", "fl2v", "fl2va", "flf2v", "s2v", "v2v", "r2v", "ref2v", "ref2va",
    "t2i", "i2i", "edit", "inpaint", "outpaint", "fill", "redux", "kontext",
    "depth", "canny", "pose", "openpose", "lineart", "scribble", "tile",
    "high", "low", "base", "dev", "schnell", "vae", "clip", "lora",
}

SIZE_DISCRIMINATOR_RE = re.compile(r"^(?:a?(\d+(?:\.\d+)?)b)$")
STEP_DISCRIMINATOR_RE = re.compile(r"^(\d+)steps?$")
RES_P_DISCRIMINATOR_RE = re.compile(r"^(\d+p)$")
# 支持紧贴字母的版本号（如 wan2.1 / qwen2.5 / ltx2.3 / v1.0），同时避免误捕获 1.3b 参数量
VERSION_PAIR_RE = re.compile(r"(?:^|[^0-9.])v?(\d+\.\d+)(?![0-9.b])")

NETWORK_EXCEPTIONS = (urllib.error.URLError, TimeoutError, http.client.HTTPException, OSError)

USER_AGENT = f"Mozilla/5.0 (compatible; {SKILL_NAME}/{SKILL_VERSION})"


class ComfyError(RuntimeError):
    pass


def utc_now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def format_size(num_bytes: int | float | None) -> str | None:
    if num_bytes is None:
        return None
    val = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if val < 1024 or unit == "TB":
            return f"{val:.2f} {unit}" if unit != "B" else f"{int(val)} B"
        val /= 1024.0
    return None


def normalize_url(url: str) -> str:
    cleaned = (url or "").strip().rstrip("/")
    if not cleaned:
        raise ComfyError("服务地址 URL 不能为空。")
    m = re.match(r"^([a-zA-Z][a-zA-Z0-9+.-]*)://", cleaned)
    if m:
        scheme = m.group(1).lower()
        if scheme not in ("http", "https"):
            raise ComfyError(f"不支持的 URL 协议: {scheme}（仅支持 http/https）。")
        cleaned = scheme + cleaned[len(m.group(1)) :]
    else:
        cleaned = "http://" + cleaned
    return cleaned
