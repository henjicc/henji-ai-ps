# 图片模型适配清单

本目录是痕迹AI 的图片模型适配唯一资料源。模型按“模型 → 供应商”组织，每份供应商文档记录请求协议、能力、参数、响应、价格、适配要点和原始来源。

| 项目 | 内容 |
|---|---|
| 最后更新 | 2026-08-26 |
| 模型数量 | 10 |
| 模型供应商文档数量 | 36 |
| 覆盖供应商 | 火山引擎、百炼、APIMart、KIE、Fal、魔搭、Grsai；[RunningHub](供应商/RunningHub.md)（按应用/工作流动态接入，不列入下方模型表） |

## 目录约定

```text
docs/model-adaptation/
├── README.md
├── 文档采集手册.md
├── 供应商/
│   ├── 快速适配供应商.md
│   └── <供应商名>.md
└── <模型名>/
    └── <模型名>_<供应商名>.md
```

- 只收录图片生成与图片编辑模型。
- 供应商名使用项目内统一显示名。
- 每份模型文档必须能独立支撑该供应商适配，并标明原始来源及是否需要登录。
- 根目录旧资料不再维护；新增或更新资料必须写入本目录。

## 通用适配规则

1. 随机种子 `seed` 与负面提示词默认不注册、不显示、不下发。
2. `output_format` 默认不显示且不请求，保持供应商默认值。
3. 价格以供应商定价页、模型实时 schema 或任务实际扣费为准；来源不一致时同时记录证据与取舍。
4. 同名参数在不同供应商下可能有不同字段名、默认值和取值集合，必须按供应商分别声明。
5. 图片输入的数量、格式、尺寸、体积和上传方式必须按单模型契约核对，不能仅依赖供应商公共协议。

## 图片模型清单

| 模型 | 火山引擎 | 百炼 | APIMart | KIE | Fal | 魔搭 | Grsai |
|---|---|---|---|---|---|---|---|
| [Seedream 5.0 Pro](Seedream-5.0-Pro/) | [官方](Seedream-5.0-Pro/Seedream-5.0-Pro_火山引擎.md) | — | [文档](Seedream-5.0-Pro/Seedream-5.0-Pro_APIMart.md) | [文档](Seedream-5.0-Pro/Seedream-5.0-Pro_KIE.md) | [文档](Seedream-5.0-Pro/Seedream-5.0-Pro_Fal.md) | — | — |
| [Seedream 5.0 Lite](Seedream-5.0-Lite/) | [官方](Seedream-5.0-Lite/Seedream-5.0-Lite_火山引擎.md) | — | [文档](Seedream-5.0-Lite/Seedream-5.0-Lite_APIMart.md) | [文档](Seedream-5.0-Lite/Seedream-5.0-Lite_KIE.md) | [文档](Seedream-5.0-Lite/Seedream-5.0-Lite_Fal.md) | — | — |
| [Qwen Image 3.0](Qwen-Image-3.0/) | — | [官方](Qwen-Image-3.0/Qwen-Image-3.0_百炼.md) | [文档](Qwen-Image-3.0/Qwen-Image-3.0_APIMart.md) | [文档](Qwen-Image-3.0/Qwen-Image-3.0_KIE.md) | [文档](Qwen-Image-3.0/Qwen-Image-3.0_Fal.md) | — | — |
| [Z-Image Turbo](Z-Image-Turbo/) | — | [官方](Z-Image-Turbo/Z-Image-Turbo_百炼.md) | [文档](Z-Image-Turbo/Z-Image-Turbo_APIMart.md) | [文档](Z-Image-Turbo/Z-Image-Turbo_KIE.md) | [文档](Z-Image-Turbo/Z-Image-Turbo_Fal.md) | [文档](Z-Image-Turbo/Z-Image-Turbo_魔搭.md) | — |
| [GPT-Image-2](GPT-Image-2/) | — | — | [文档](GPT-Image-2/GPT-Image-2_APIMart.md) | [文档](GPT-Image-2/GPT-Image-2_KIE.md) | [文档](GPT-Image-2/GPT-Image-2_Fal.md) | — | [文档](GPT-Image-2/GPT-Image-2_Grsai.md) |
| [Nano Banana 2](Nano-Banana-2/) | — | — | [文档](Nano-Banana-2/Nano-Banana-2_APIMart.md) | [文档](Nano-Banana-2/Nano-Banana-2_KIE.md) | [文档](Nano-Banana-2/Nano-Banana-2_Fal.md) | — | [文档](Nano-Banana-2/Nano-Banana-2_Grsai.md) |
| [Nano Banana 2 Lite](Nano-Banana-2-Lite/) | — | — | [文档](Nano-Banana-2-Lite/Nano-Banana-2-Lite_APIMart.md) | [文档](Nano-Banana-2-Lite/Nano-Banana-2-Lite_KIE.md) | — | — | [文档](Nano-Banana-2-Lite/Nano-Banana-2-Lite_Grsai.md) |
| [Nano Banana Pro](Nano-Banana-Pro/) | — | — | [文档](Nano-Banana-Pro/Nano-Banana-Pro_APIMart.md) | [文档](Nano-Banana-Pro/Nano-Banana-Pro_KIE.md) | [文档](Nano-Banana-Pro/Nano-Banana-Pro_Fal.md) | — | [文档](Nano-Banana-Pro/Nano-Banana-Pro_Grsai.md) |
| [Midjourney](Midjourney/) | — | — | [文档](Midjourney/Midjourney_APIMart.md) | — | — | — | — |
| [Grok Imagine 2.0](Grok-Imagine-2.0/) | — | — | [文档](Grok-Imagine-2.0/Grok-Imagine-2.0_APIMart.md) | [文档](Grok-Imagine-2.0/Grok-Imagine-2.0_KIE.md) | [文档](Grok-Imagine-2.0/Grok-Imagine-2.0_Fal.md) | — | — |

Nano Banana 2 Lite 是独立模型，不是 Nano Banana 2 的分辨率或渠道选项；两者必须维护独立模型 ID、描述和适配文档。

## 平台模型 ID 速查

| 模型 | APIMart | KIE | Fal |
|---|---|---|---|
| Seedream 5.0 Pro | `seedream-5-0-pro` | `seedream/5-pro-text-to-image`、`seedream/5-pro-image-to-image`、`seedream/5-pro-layer-decomposition` | `bytedance/seedream/v5/pro/{text-to-image,edit}` |
| Seedream 5.0 Lite | `seedream-5-0-lite` | `seedream/5-lite-text-to-image`、`seedream/5-lite-image-to-image` | `bytedance/seedream/v5/lite/{text-to-image,edit}` |
| Qwen Image 3.0 | `qwen-image-3.0`、`qwen-image-3.0-pro` | `qwen3/{text-to-image,image-to-image}`、`qwen3-pro/text-to-image`、`qwen3/pro-image-to-image` | `alibaba/qwen-image-3/{text-to-image,edit}` |
| Z-Image Turbo | `z-image-turbo` | `z-image` | `fal-ai/z-image/turbo`、`fal-ai/z-image/turbo/image-to-image` |
| GPT-Image-2 | `gpt-image-2`、`gpt-image-2-ext`、`gpt-image-2-official` | `gpt-image-2-text-to-image`、`gpt-image-2-image-to-image` | `openai/gpt-image-2`、`openai/gpt-image-2/edit` |
| Nano Banana 2 | `gemini-3.1-flash-image-preview` | `nano-banana-2` | `fal-ai/nano-banana-2`、`fal-ai/nano-banana-2/edit` |
| Nano Banana 2 Lite | `gemini-3.1-flash-lite-image` | `nano-banana-2-lite` | — |
| Nano Banana Pro | `gemini-3-pro-image-preview` | `nano-banana-pro` | `fal-ai/nano-banana-pro`、`fal-ai/nano-banana-pro/edit` |
| Midjourney | `midjourney`、`midjourney-blend`、`midjourney-edit` | — | — |
| Grok Imagine 2.0 | `grok-imagine-2.0-ext`、`grok-imagine-image-2.0` | `grok-imagine-image-2-0/{text-to-image,image-edit,segment-map,segment-edit}` | `xai/grok-imagine-image/v2.0/{text-to-image,edit}` |

Grsai 将渠道编码进 `model` 字段，完整枚举以对应模型文档为准。

## 维护方式

- 动手前先读 [文档采集手册](文档采集手册.md) 和对应 [供应商基础文档](供应商/)。
- 新增模型时，先在本清单增加一行，再创建同名目录并为每个支持供应商添加一份文档。
- 更新模型时，同步更新模型文档头部日期和本文件日期。
- 每个参数、价格和状态结论都必须能追溯到模型文档末尾的原始链接索引。
