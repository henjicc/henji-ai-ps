# 全模态实战场景指南（图像 · 编辑 · 视频 · 参考生视频 · 音频/3D）

> **最快入口**：不确定该用哪套工作流/模型时，先运行 `comfy_ctl.py recommend --task "<任务>" --url <URL>` 一次联合盘点本机配方、工作流、已装模型、官方模板与可选精选目录；明确目标时也可直接用 `models --url <URL>` + `templates --url <URL> --local-only --filter "<关键词>"`（`fetch-template <名> --to-api wf.api.json --auto-fix-paths`），最后才手写最小骨架。提示词规范见 [prompting-by-workflow.md](./prompting-by-workflow.md)。

---

## 一、全任务场景路由总表（用户说需求 → Agent 秒选方案）

| 用户需求场景 | 推荐官方模板搜索词（`templates --local-only --filter`） | 主流推荐模型家族 | 关键工程要点 |
|---|---|---|---|
| **通用写实/创意文生图（T2I）** | `z_image`、`flux`、`qwen`、`krea`、`moss`、`sdxl` | Z-Image Turbo / Qwen-Image 2.1 / Flux.2 / Krea 2 Turbo / MOSS / SDXL | `CFG=1` 蒸馏模型配 `ConditioningZeroOut`；宽高对齐 16/32/64 倍数 |
| **中文排版 / 海报 / UI 设计** | `qwen`、`ideogram`、`z_image`、`ming` | Qwen-Image 2.1 / Ideogram 4.6 / Z-Image / Ming 0.2 Design | 优先原生文字/排版强项模型；启用内置扩写节点时提示词收缩为 1–3 句 |
| **二次元 / 插画动漫** | `anima`、`illustrious`、`sdxl`、`pony` | Anima 1.2 Turbo / Illustrious / NoobAI / Pony | SDXL 系控在 ~1MP；Anima 1.2 Turbo 拆分加载按模板用 `EmptyLatentImage` + 可选 `ModelPatchLoader`（LLLite） |
| **自然语言指令修图 / 换装 / 换背景** | `edit`、`kontext`、`qwen`、`flux`、`moss` | Qwen-Image Edit / Flux.2 Edit / MOSS Edit / MiniMax H3 / Ming 0.2 | 用专属 Edit 节点 / Edit LoRA / `ReferenceLatent` 接原图，避免老式高 `denoise` 暴力重绘 |
| **多图参考融合 / 主体一致性生图** | `reference`、`minimax`、`kontext`、`flux` | MiniMax H3 Image（最多 16 图）/ Flux.2 / Qwen-Edit | 按参考图序号逐一定责；MiniMax H3 标配 `VAEDecodeTiled` 支持 2K–4K |
| **局部重绘（Inpaint）与物体消除** | `inpaint`、`fill`、`outpaint` | Flux Fill / SDXL Inpaint / Qwen-Edit + Mask | 传原图与灰度遮罩（白=重绘、黑=保留），用 `InpaintModelConditioning` 或 `SetLatentNoiseMask`；大图局部优先裁切重绘再羽化贴回 |
| **扩图（Outpaint）** | `outpaint`、`pad` | Flux Fill / Qwen-Edit / 任意原生 Edit 模型 | 用 `ImagePadForOutpaint`（带羽化 `feathering`）扩展画布与反向遮罩 |
| **抠图去背景 / 透明素材** | `rembg`、`rmbg`、`transparent`、`ming` | Ming 0.2 Design（原生 RGBA）/ BiRefNet / RMBG-2.0 / Inspyrenet | 输出带 Alpha 通道 PNG；Ming RGBA 需加且仅加 1 条官方透明前缀；抠图先 `search-nodes rmbg` / `birefnet` |
| **超分放大与细节精修（Upscale）** | `upscale`、`detailer` | 4x-UltraSharp / RealESRGAN / SeedVR2 + 低 `denoise` 精绘 | 纯放大用 `UpscaleModelLoader` + `ImageUpscaleWithModel`；加细节用低 `denoise (0.2~0.38)` + `VAEDecodeTiled` |
| **文生视频（T2V）** | `wan t2v`、`ltx`、`hunyuan` | **Wan 2.1 / Wan 2.2**、**LTX-2 / LTX-Video**、HunyuanVideo | 帧数严格对齐 `4n+1`（Wan/Hunyuan）或 `8n+1`（LTX）；高步数模型建议挂 LightX2V/CausVid 4–8 步加速 LoRA |
| **图生视频（I2V）** | `wan i2v`、`ltx i2v`、`image to video` | **Wan 2.2 I2V (5B/14B)**、**Wan 2.1 I2V**、**LTX-2 I2V** | `--upload` 传首帧图；Wan 2.1 I2V 常需 `CLIPVisionLoader`；宽高协调对齐 16/32 倍数 |
| **首尾帧生视频（FLF2V / 运镜过渡）** | `first_last`、`flf2v`、`wan` | **Wan 2.1/2.2 (`WanFirstLastFrameToVideo`)**、LTX 首尾帧 | 同时 `--upload` 首尾帧（`run --upload` 固定 `overwrite=False` 防同名互覆） |
| **参考生视频 / 主体一致视频（R2V）** | `vace`、`reference`、`phantom`、`ref2v` | **Wan VACE (`WanVaceToVideo`)**、Phantom、MiniMax H3 Ref2V | 多参考图锚定角色/服饰/道具一致性，核对节点参考槽位 |
| **音频驱动说话 / 对口型视频** | `talk`、`audio`、`lip`、`wan` | **InfiniteTalk / MultiTalk**、Sonic、LTX-2 音画同步 | 上传人像图与音频（WAV/MP3），核对音频编码器（如 wav2vec2）与专用节点 |
| **视频风格化 / 换人 / 动作迁移（V2V）** | `vace`、`video to video`、`controlnet` | Wan VACE + 深度/姿态控制、VHS 拆帧 + ControlNet | 依赖 `VHS_LoadVideo` / `LoadVideo` 与 `VHS_VideoCombine` / `SaveVideo`（保留原音轨） |
| **精准构图控图（ControlNet / IP-Adapter）** | `controlnet`、`canny`、`depth`、`pose`、`ipadapter` | Canny / Depth / OpenPose / Union ControlNet / Redux | 预处理器 → `ControlNetApplyAdvanced`，`strength` 常规 `0.6~0.85` |
| **语音 / 音乐 / 3D 资产** | `--category Audio` / `--category 3D` | Stable Audio / ACE-Step / Hunyuan3D / TripoSG | 按分类筛选本地模板，几乎全部一键可用 |

---

## 二、主流图像模型参数速查表

> **3 大核心 Latent 节点准确边界（切勿凭印象乱换）**：
> - **`EmptyFlux2LatentImage`（32ch）**：Flux.2、Ideogram 4.6、MOSS Image（配合 `flux2-vae`）；
> - **`EmptySD3LatentImage`（16ch）**：Flux.1、SD3、Z-Image Turbo、Qwen-Image 1.x；
> - **`EmptyLatentImage`**：SD 1.5 / SDXL（4ch），**同时也是 Qwen Image 2.1 / Krea 2 / Anima 1.2 / Ming 0.2 官方模板所使用的 Latent 节点（配合各自专属 VAE 自动匹配维度）**。

| 模型家族 | 加载方式 | Latent 节点 | 步数 | CFG | 负向词处理 | 核心工程注意项 |
|---|---|---|---|---|---|---|
| **SD 1.5** | `CheckpointLoaderSimple` | `EmptyLatentImage`（4ch） | 20–30 | 6.5–8.0 | 正常生效 | 推荐 512–768，过高易双头重影 |
| **SDXL / Illustrious / Pony** | `CheckpointLoaderSimple` | `EmptyLatentImage`（4ch） | 20–30 | 5.0–7.5 | 正常生效 | 推荐总像素 ~1MP（`1024×1024`、`896×1152`） |
| **Flux.1 / Klein / Schnell** | `UNETLoader` + `DualCLIPLoader`/`CLIPLoader` + `VAELoader(ae)` | `EmptySD3LatentImage`（16ch） | Dev 20–28 / 加速 4–8 | **1.0**（Dev 配 `FluxGuidance` 3.5） | `ConditioningZeroOut` | 宽高对齐 16/32 倍数；Klein 无扩写需详写描述 |
| **Flux.2** | `UNETLoader` + `CLIPLoader` + `VAELoader(flux2-vae)` | **`EmptyFlux2LatentImage`**（32ch） | 依模板 | **1.0**（配 `FluxGuidance`） | `ConditioningZeroOut` | 必须配 32ch `flux2-vae`，绝不混用 `ae.safetensors` |
| **Qwen-Image 1.x / Edit** | `UNETLoader` + `CLIPLoader(type=qwen_image)` + `VAELoader` | `EmptySD3LatentImage`（16ch） | Turbo 8 / Base 20–28 | Turbo **1.0** / Base 3.5–4.0 | Turbo 置零 / Base 正常 | 编辑使用 `TextEncodeQwenImageEdit*` 专用节点 |
| **Qwen Image 2.1 Turbo** | `UNETLoader` + `CLIPLoader(qwen3vl_8b)` + `VAELoader(qwen_image_2.1_vae_bf16)` | **`EmptyLatentImage`**（配 2.1 专属 VAE） | 8（依模板） | **1.0** | `CFGGuider(cfg=1)` 下无效 | 与 Ideogram 4.6 共用 `qwen3vl_8b`；勿混用 1.x VAE |
| **Ideogram 4.6** | `UNETLoader` + `CLIPLoader(qwen3vl_8b)` + `VAELoader(flux2-vae)` | **`EmptyFlux2LatentImage`**（32ch） | **12**（`Ideogram4Scheduler`） | 依模板 | 依模板 | 内置 **`Ideogram46MagicPrompt`** + **`Ideogram46Snapback`**；启用扩写时提示词收缩为 1–3 句 |
| **Krea 2 Turbo** | `UNETLoader` + `CLIPLoader` + `VAELoader` | **`EmptyLatentImage`**（配专属 VAE） | **8**（`euler` / `simple`） | **1.0** | 无效（`CFG=1`） | 纯英文自然散文 ≤350 词 / 500 tokens，禁标签/JSON/权重括号 |
| **MOSS Image** | `UNETLoader` + `CLIPLoader` + `VAELoader(flux2-vae)` | **`EmptyFlux2LatentImage`**（32ch） | T2I **25**（`er_sde`） / Edit 依模板（`euler`） | T2I **2.5** / Edit **4.0** | **有效**（Edit 尤佳） | **Edit 需挂 Edit LoRA**；T2I（`er_sde`）与 Edit（`euler`）参数勿混用 |
| **Z-Image Turbo** | `UNETLoader` + `CLIPLoader(type=lumina2)` + `VAELoader` | `EmptySD3LatentImage`（16ch） | 8–9 | **1.0** | `ConditioningZeroOut` | 紧凑单段纯文本 ≤280 词 / 504 tokens，禁列表与模糊词 |
| **Anima 1.2 Turbo** | `UNETLoader` + `CLIPLoader(qwen_3_06b)` + `VAELoader`（可选 `ModelPatchLoader`） | **`EmptyLatentImage`**（配专属 VAE） | 6–12 | **1.0** | `ConditioningZeroOut` | 可选 `AnimaLLLiteApply` 补丁放 `model_patches/`；二次元 Danbooru 标签写法 |
| **Ming Image 0.2 Design** | `UNETLoader` + `CLIPLoader` + `VAELoader(ming_image_vae_bf16)` | **`EmptyLatentImage`**（配 Ming RGBA VAE） | **12**（`SamplerLCM`, `s_noise=1.02`） | 依模板 | 禁权重括号（`disable_weights=True`） | 原生 **RGBA 透明通道**输出；句首仅加 1 条官方精确透明前缀 |
| **MiniMax H3 Image** | `UNETLoader` + `CLIPLoader(qwen3vl_32b_minimax_h3)` + `VAELoader` | 依模板 | **6**（`SamplerLCM`） | **1.0** | 无负向 | 标配 **`VAEDecodeTiled`**，原生 2K–4K / 最多 **16 张参考图**逐一定责 |

---

## 三、视频与参考生视频专属工程规则（防踩雷必看）

1. **帧数对齐公式（写错会报维度错或少帧）**：
   - **Wan 2.1 / Wan 2.2 / HunyuanVideo**：`length = 4 * n + 1`（常用：`33` 帧 ≈2s、`49` 帧 ≈3s、`81` 帧 ≈5s @ 16fps，或 `121` 帧 @ 24fps）。
   - **LTX-Video / LTX-2**：`length = 8 * n + 1`（常用：`65`、`97`、`121` 帧），且宽高必须对齐 **32 倍数**。
2. **控制耗时与防擅自重跑（关键）**：首次探索或用户未指定规格时，优先用合理低负担档位（如 `480p / 49~65 帧`）稳妥出片；**生成完成后先交付成品并抽帧验收汇报，非必要绝不擅自重新生成**——哪怕存在轻微瑕疵或可更进一步，也只向用户提出具体优化与重跑建议，等用户明确说要重新生成或升级高清长片时再跑；仅在报错、空文件/损坏、纯黑纯灰全花屏等硬故障时才自动修复重试。
3. **显存防护三件套**：切换图像到视频前加 `--free-before`；解码优先 `VAEDecodeTiled`（`temporal_size: 64, temporal_overlap: 8`）；**务必用 `--async` + `wait --timeout 1800`**，超时先查 `queue` 或续等，绝不重复 `run`。
4. **视频输出节点与自动下载**：新模板常用 `CreateVideo` + `SaveVideo`，社区常用 `VHS_VideoCombine`（`video/h264-mp4`）；`wait` 递归扫描节点 `outputs`（含嵌套 `ui` 桶与 `images`/`gifs`/`videos`/`audio`/`svgs`/自定义列表）自动下载；`--no-save` 仅改写 `SaveImage`，不影响视频输出节点。
5. **长视频分段无缝续写（尾帧接力 I2V / FLF2V）**：
   - 拆成每段 **3–5 秒（49–81 帧）** 接力；
   - **无损抽尾帧**：`ffmpeg extract-frames <上段.mp4> --out-dir ./relay --timestamps <末帧秒数> --format png`（用无损 `--format png` 且**不加 `--max-width`**）；
   - 送入下段 I2V/FLF2V 首帧（续写提示词纪律见 [prompting-by-workflow.md](./prompting-by-workflow.md)）；
   - 拼接时裁去后续各段第 0 帧防停顿；连续超 3–4 段时每 2–3 段结合原始参考图（R2V / VACE）防色漂。
6. **FFmpeg 探测、便携安装与抽帧验收**：
   - 先 `ffmpeg check`，缺失时执行 `ffmpeg ensure`（按 OS/架构走清华 → 阿里云 → 官方 PyPI 下载 `imageio-ffmpeg` wheel，SHA256 校验后提取静态 `ffmpeg` 至 `~/.comfyui-control/bin/`，不改 `PATH`；海外加 `--mirror pypi`）。
   - `ffmpeg info <视频>` 解析时长、分辨率、帧率、音轨与旋转元数据 `rotation`（`extract-frames` 自动按显示方向纠偏）；`--count` / `--fps` / `--timestamps` 三者互斥；抽末帧遇容器偏差内置 `-sseof -1` 兜底。
   - 视觉验收抽 5 帧：`comfy_ctl.py ffmpeg extract-frames <视频> --out-dir ./qa --count 5 --max-width 960 --auto-install`；无损首尾帧：`--timestamps 0,4.8 --format png`。

---

## 四、最小可执行骨架（仅在无官方/精选/本地模板时使用）

### 骨架 A：一体式 Checkpoint（SD 1.5 / SDXL / Illustrious / Pony）

```json
{
  "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "<精确文件名>" } },
  "2": { "class_type": "CLIPTextEncode", "inputs": { "text": "<正向提示词>", "clip": ["1", 1] } },
  "3": { "class_type": "CLIPTextEncode", "inputs": { "text": "<负向提示词>", "clip": ["1", 1] } },
  "4": { "class_type": "EmptyLatentImage", "inputs": { "width": 1024, "height": 1024, "batch_size": 1 } },
  "5": {
    "class_type": "KSampler",
    "inputs": {
      "model": ["1", 0], "positive": ["2", 0], "negative": ["3", 0], "latent_image": ["4", 0],
      "seed": 42, "steps": 24, "cfg": 6.5, "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0
    }
  },
  "6": { "class_type": "VAEDecode", "inputs": { "samples": ["5", 0], "vae": ["1", 2] } },
  "7": { "class_type": "PreviewImage", "inputs": { "images": ["6", 0] } }
}
```

### 骨架 B：拆分式 UNET + CLIP + VAE（Flux.1 / SD3 / Z-Image 等 16ch；32ch Flux.2/MOSS 换 `EmptyFlux2LatentImage`，Qwen 2.1/Krea 2/Anima 1.2/Ming 0.2 按模板换 `EmptyLatentImage`）

> 务必先用 `comfy_ctl.py node CLIPLoader --url <URL>` 核对精确 `type`（如 `qwen_image`、`lumina2`、`flux`）。

```json
{
  "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "<精确 UNET>", "weight_dtype": "default" } },
  "2": { "class_type": "CLIPLoader", "inputs": { "clip_name": "<精确 CLIP>", "type": "<核对后的type>" } },
  "3": { "class_type": "VAELoader", "inputs": { "vae_name": "<精确 VAE>" } },
  "4": { "class_type": "CLIPTextEncode", "inputs": { "text": "<正向提示词>", "clip": ["2", 0] } },
  "5": { "class_type": "ConditioningZeroOut", "inputs": { "conditioning": ["4", 0] } },
  "6": { "class_type": "EmptySD3LatentImage", "inputs": { "width": 1024, "height": 1024, "batch_size": 1 } },
  "7": {
    "class_type": "KSampler",
    "inputs": {
      "model": ["1", 0], "positive": ["4", 0], "negative": ["5", 0], "latent_image": ["6", 0],
      "seed": 42, "steps": 8, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0
    }
  },
  "8": { "class_type": "VAEDecode", "inputs": { "samples": ["7", 0], "vae": ["3", 0] } },
  "9": { "class_type": "PreviewImage", "inputs": { "images": ["8", 0] } }
}
```

### 高频局部改造手法
1. **文生图 → 图生图**：替换空 Latent 为 `LoadImage` → `VAEEncode`（接 VAE），`KSampler.denoise` 调 `0.35~0.70`，`--upload` 传原图。
2. **加 LoRA / 模型补丁**：在加载器与采样器之间插 `LoraLoader`（纯扩散权重用 `LoraLoaderModelOnly`）或 `ModelPatchLoader`，改接输出 `[id, 0]`。
3. **加超分放大**：在 `VAEDecode` 后串 `UpscaleModelLoader` + `ImageUpscaleWithModel`，再接输出节点。
4. **防解码爆显存**：把 `VAEDecode` 换成 `VAEDecodeTiled`（`tile_size: 512, overlap: 64`，视频加 `temporal_size: 64, temporal_overlap: 8`）。
5. **批量抽卡**：`batch_size: 1` 循环或 `--async` 批量提交多组 `--random-seed`，再逐一 `wait` 回收对比。
