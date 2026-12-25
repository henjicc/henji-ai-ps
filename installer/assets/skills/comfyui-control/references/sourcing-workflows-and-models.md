# 工作流获取、自定义节点安装与模型下载选型指南

当用户只提需求（例如“帮我用参考图生一段人物走路视频”或“帮我修这张图换衣服”）而没提供工作流或模型时，按本指南由 Agent 自主闭环解决。以下路径为高效启发式，遇到特殊环境可按实测灵活变通，仅安全/完整性红线不可逾越。

---

## 一、零门槛推荐与工作流获取全渠道

### 0. 模糊意图 / 新手请求一键推荐闭环（最快入口）

遇到宽泛需求或首次接手环境时，直接一条命令联合盘点：

```bash
python "<SKILL_DIR>/scripts/comfy_ctl.py" recommend --task "<任务词，如 文生图 / 修图 / 图生视频>" --url <URL>
```

- **一次扫描全来源**：自动聚合本机已验证配方（recipes）+ 本机已存工作流 + 用户自定义模板目录（`template_dirs`）+ 本机已装模型 + 官方 700+ 模板 + 可选精选实战目录（`curated`），按 **“零下载 / 最小下载量 + 有效显存匹配度”** 自动排序。
- **决策启发式**：优先直接复用本机就绪或零下载方案；若缺少合适权重，先用通俗语言给用户 **2 个清晰选项（如「轻量快速」vs「高清旗舰」）并标明下载体积与显存要求**，获确认后再下载大文件。

### 1. 工作流来源优先级梯队

| 优先级 | 来源渠道 | 获取方式 | 优势与实操要点 |
|---|---|---|---|
| **1. 成图 PNG 反扒** | 用户发来的 ComfyUI 原图 PNG | `extract-png <图.png> --out wf.json` | 优先提取 `prompt`（`format: "api"` 直接执行），缺失时自动回退提取 `workflow`（`format: "ui"` 再走 `ui-to-api`）；**务必检查 `ok` 与 `format`**。聊天软件重压缩会丢元数据。 |
| **2. 本机已有 & 自定义目录** | 已存工作流或用户本地工作流收藏夹 | `workflows --url <URL> --filter <词>` → `read-workflow "<名>" --to-api wf.api.json --auto-fix-paths`；登记本地收藏夹：`profile set --template-dir <目录>` | 已匹配本机环境，成功率最高；自动处理 `%2F` 编码与 `/userdata/` 兜底。用 `--template-dir` 可直接收纳用户从 LiblibAI / RunningHub / Civitai 下载的 JSON。 |
| **3. 官方 700+ 模板** | 运行中 ComfyUI `/templates/index.json`（及 `Comfy-Org/workflow_templates`） | `templates --url <URL> --local-only --filter "<词>"` → `fetch-template <name> --to-api wf.api.json --auto-fix-paths` | **最权威、覆盖最全**，自带 `properties.models` 依赖清单并自动核对本地子目录；无官方索引时降级 `/api/workflow_templates`；`--to-api` 自动展平 Subgraph。 |
| **4. 精选 2026 实战目录（`curated`，可选）** | 公开维护的 2026 调优图像工作流清单（见下） | `curated list` → `curated fetch <id> --out wf.api.json` | 收录 8 套实测调优的 2026 图像工作流及经核验的魔搭/HF-Mirror/HF 模型直链；优先走 jsDelivr CDN，按需回退国内源与 GitHub Raw。 |
| **5. 社区与魔搭检索** | 魔搭仓库、一线节点仓 `example_workflows/`、用户拖入的社区 JSON/PNG | `ms-files <owner>/<repo> --workflows-only`；或用户提供 JSON/PNG 后 `ui-to-api --auto-fix-paths` | **务实边界**：不脆弱爬取反爬站点里堆砌 20+ 插件的缝合巨图；优先魔搭仓库工作流、节点官方示例或用户拖入/本地 `template-dir` 的精简图。 |
| **6. 最小骨架自组装** | [multimodal-scenarios.md](./multimodal-scenarios.md) + `node <Class>` | 查 `models` 与 `node <Class>` 手写精简 API JSON | 仅用于简单 T2I/I2I/放大/抠图，尽量不超过 10 个核心节点。 |

### 2. 精选 2026 实战工作流目录（`curated`，可选）

- **公开清单源（按高并发 CDN 优先降级）**：
  1. **主源（jsDelivr CDN）**：`https://cdn.jsdelivr.net/gh/henjicc/henji-ai-ps@main/installer/assets/workflows-manifest.json`
  2. **国内自有回退**：`https://henjihenji.com/t/henji-ai-ps/workflows/workflows-manifest.json`
  3. **GitHub Raw 回退**：`https://raw.githubusercontent.com/henjicc/henji-ai-ps/main/installer/assets/workflows-manifest.json`
- **覆盖范围（8 套调优 2026 图像工作流）**：`Qwen Image 2.1 Turbo`、`Ideogram 4.6`、`MOSS Image`、`Z-Image Turbo`、`Krea 2 Turbo`、`Anima 1.2 Turbo`、`Ming Image 0.2 Design`、`MiniMax H3 Image`，均附已核验的魔搭 ModelScope / HF-Mirror / HuggingFace 权重链接。
- **极简依赖**：除 ComfyUI 核心外最多仅依赖 1 个轻量可选节点包 `ComfyUI-Henjicc`（若本机已有纯 `comfy-core` 官方模板可用，仍优先原生模板）。

---

## 二、自定义节点安装与国内加速操作手册

> **核心原则**：始终优先纯 `comfy-core` 官方模板或本机已有节点替代。确需安装第三方自定义节点时，**必须先经用户明确确认**再落盘执行第三方代码。

### 1. 标准 4 步安全安装闭环

```bash
# Step 1: 探测环境（Manager、根目录、ComfyUI 实际 Python、git/uv 与镜像配置；无在线服务可加 --offline --comfy-root "<目录>"）
python "<SKILL_DIR>/scripts/comfy_ctl.py" custom-nodes env --url <URL>
# 按需补充持久化环境（可选）：
python "<SKILL_DIR>/scripts/comfy_ctl.py" profile set --python-exe "<路径>" --pip-mirror tsinghua --git-mirror gh-proxy

# Step 2: 反查缺失类名归属仓库（jsDelivr CDN → gh-proxy → GitHub Raw → Comfy Registry，24h 本地缓存）
# 支持四级匹配：exact → 去前缀/版本后缀裸名 bare_name → pattern 正则 → substring 子串；无在线服务可加 --offline
python "<SKILL_DIR>/scripts/comfy_ctl.py" custom-nodes lookup <Class1> <Class2> --from-workflow ./wf.api.json

# Step 3: 先 --dry-run 预演并向用户确认，再正式安装（离线预演支持 --dry-run --offline 及 --comfy-root / --python）
python "<SKILL_DIR>/scripts/comfy_ctl.py" custom-nodes install <repo_or_zip_or_alias> --dry-run
python "<SKILL_DIR>/scripts/comfy_ctl.py" custom-nodes install <repo_or_zip_or_alias>

# Step 4: 队列空闲时重启并验证新节点已注册（离线核对拉起/重启策略可加 --dry-run --offline）
python "<SKILL_DIR>/scripts/comfy_ctl.py" restart --url <URL> --wait --verify-node <Class1>
```

- **`custom-nodes lookup` 四级匹配与离线工作流反查**：按 **`exact`（精确类名）→ `bare_name`（去除命名空间前缀与版本后缀的裸名，例如 `ImageScaleByAspectRatio` 可直接命中 `LayerUtility: ImageScaleByAspectRatio V2`）→ `pattern`（正则规则）→ `substring`（子串兜底）** 顺序检索映射表；无运行中 ComfyUI 服务时，可加 `--from-workflow ./wf.api.json --offline` 直接离线提取非核心候选节点反查，并配合 `custom-nodes install ... --dry-run --offline` 预览落盘目录与依赖保护结果。

### 2. 安全红线与国内加速机制

- **严禁调用 `/customnode/getlist`**：在 ComfyUI-Manager V3 装有上百插件时，该接口会同步对全部仓库执行 `git fetch` 并冻结主事件循环数分钟；查询已装插件一律走 `custom-nodes env`（内部调 `/customnode/installed`）。
- **国内自动加速**：克隆/拉取自动走 `gh-proxy` 等国内镜像回退；依赖安装优先清华 / 阿里云 PyPI 镜像（可通过 `profile set --pip-mirror / --git-mirror` 自定义）。
- **PyTorch / CUDA 核心包保护红线**：`custom-nodes install` 内置依赖过滤器，**硬拦截 `requirements.txt` 试图升级、降级或重装 `torch` / `torchvision` / `torchaudio` / `xformers` 等核心算子包**，防止冲毁本机 CUDA 环境。
- **高风险依赖与脚本护栏**：遇到需要本机 C++/CUDA 编译的 wheel 主动预警；**默认安全跳过第三方仓库的 `install.py`**，绝不静默执行未审计脚本。
- **安全重启护栏**：`restart` 会先检查队列空闲，优先通过 Manager `/manager/reboot` + `boot_id` 变更校验重启，或使用用户显式登记的 `profile set --relaunch-cmd "<启动命令>"`；**严禁盲目 `kill` 未知外部启动器或桌面托管进程**。

### 3. 可选增强桥接节点 `ComfyUI-Henjicc` 多渠道安装（CNB 高并发优先）

完全可选（未安装时所有核心控制自动走原生 ComfyUI API 无感降级）；安装后可增强显存精准遥测、运行时路径只读探测、服务端原子取消与精选工作流支持：

| 优先级 | 渠道 | 地址 / 标识 | 适用场景 |
|---|---|---|---|
| **1（主选）** | **CNB 高并发直链 ZIP / Git** | ZIP：`https://cnb.cool/henjicc/ComfyUI-Henjicc/-/releases/download/latest/ComfyUI-Henjicc.zip`<br>Git：`https://cnb.cool/henjicc/ComfyUI-Henjicc.git` | 国内高并发免代理首选（ZIP 免 Git 直装） |
| **2（次选）** | **Comfy Registry / GitHub Release** | Registry ID：`comfyui-henjicc`<br>ZIP：`https://github.com/henjicc/ComfyUI-Henjicc/releases/latest/download/ComfyUI-Henjicc.zip` | Manager / Registry 直装或海外稳定直连 |
| **3（兜底）** | **国内自有回退 ZIP** | `https://henjihenji.com/t/henji-ai-ps/ComfyUI-Henjicc.zip` | 仅当 CNB 与 GitHub 均不可达时启用 |

---

## 三、按网络环境择源下载模型与 2026 高频仓库

中国内地直连 HuggingFace 往往超时或限速，按 **「魔搭 ModelScope → HF-Mirror → 官方源」** 三级降级；海外或稳定直连可直接走 HuggingFace。

| 顺位 | 平台 | 适用情况 | 检索与直链方式 |
|---|---|---|---|
| **第 1 顺位（国内首选）** | **魔搭社区 ModelScope（`modelscope.cn`）** | 国内 CDN 直连高速免代理；主流原厂与 `Comfy-Org/*` 覆盖广 | `ms-search "<词>"` → `ms-files <owner>/<repo> --filter <词>`（找工作流加 `--workflows-only`；自动在 `master`/`main` 间降级） |
| **第 2 顺位（国内备选）** | **HF-Mirror（`hf-mirror.com`）** | 魔搭未收录的冷门 LoRA、GGUF、首发权重或模板自带 HF 链接 | 把 `https://huggingface.co/...` 换为 `https://hf-mirror.com/...`（`fetch-template` 自动附带 `hf_mirror_url`） |
| **第 3 顺位（海外 / 兜底）** | **HuggingFace / Civitai / GitHub Releases** | 海外直连或具备稳定代理 | 直链下载；注意 gated 仓库与需登录资源会返回 HTTP 401/403 或登录 HTML 页 |

- **2026 高频魔搭仓库速查**：
  - **2026 图像主力**：`Comfy-Org/Qwen-Image-2.1`、`ideogram-ai/Ideogram-4.6-dev-Comfy`、`Comfy-Org/Qwen3-VL`、`Comfy-Org/MOSS-Image`、`Comfy-Org/Krea-2`、`circlestone-labs/Anima`、`Comfy-Org/Anima-LLLite`、`Comfy-Org/MiniMax-H3-Image`、`Comfy-Org/Ming-Image`；
  - **通用与视频主力**：`Comfy-Org/z_image_turbo`、`Comfy-Org/Wan_2.2_ComfyUI_Repackaged`、`Comfy-Org/Qwen-Image_ComfyUI`、`Comfy-Org/LTX-2`、`Wan-AI/*`、`black-forest-labs/*`、`Lightricks/*`；量化搜 `<模型名> fp8 / gguf / kijai / city96`。

---

## 四、模型目录映射、跨架构防误配与 Comfy Desktop 2.0

> **下载前必查**：先核对 `extra_model_paths.yaml` 或本机档案中的共享模型目录，落盘到对应子目录，切勿重复下载占满磁盘。

### 1. 标准子目录映射

| 权重类型 | 标准目标子目录（`models/<目录>/`） | 常见对应加载节点 |
|---|---|---|
| 一体式大模型（SD1.5 / SDXL / Pony / Illustrious） | `checkpoints/` | `CheckpointLoaderSimple` |
| 拆分式主扩散权重（Flux / Qwen / Z-Image / Ideogram / MOSS / Krea / Anima / Ming / MiniMax / Wan / LTX） | `diffusion_models/`（旧版兼容 `unet/`） | `UNETLoader` / `UnetLoaderGGUF` |
| 文本编码器（T5 / UMT5 / Qwen2.5-VL / Qwen3 / Qwen3-VL / Qwen3.5 / CLIP） | `text_encoders/`（旧版兼容 `clip/`） | `CLIPLoader` / `DualCLIPLoader` |
| VAE（图像 VAE / RGBA VAE / 视频 3D VAE） | `vae/` | `VAELoader` |
| LoRA / 加速 LoRA / Edit LoRA | `loras/` | `LoraLoader` / `LoraLoaderModelOnly` |
| 模型补丁（LLLite 等轻量架构补丁） | **`model_patches/`** | **`ModelPatchLoader`**（如 `AnimaLLLiteApply`） |
| 视觉编码器（I2V / IP-Adapter / Redux） | `clip_vision/` | `CLIPVisionLoader` |
| 音频编码器（对口型 / 语音驱动如 wav2vec2） | `audio_encoders/` | `AudioEncoderLoader` |
| ControlNet 控制模型 | `controlnet/` | `ControlNetLoader` |
| 超分放大模型（4x-UltraSharp / RealESRGAN / Remacri） | `upscale_models/` | `UpscaleModelLoader` |
| 视频 Latent 放大器（LTX-2 spatial/temporal upscaler） | `latent_upscale_models/` | `LatentUpscaleModelLoader` |
| 风格参考（Flux Redux 等） | `style_models/` | `StyleModelLoader` |

### 2. 2026 跨架构同名权重“毒药”防误配表（严禁凭文件名相似硬凑！）

| 类别 | 极易混淆的同名权重 | 准确归属与互换边界 |
|---|---|---|
| **Qwen3 系列编码器** | `qwen3vl_8b` vs `qwen3vl_4b` vs `qwen_3_4b` vs `qwen_3_06b` vs `qwen3.5_9b` vs `qwen3vl_32b_minimax_h3` | **`qwen3vl_8b` 由 Qwen Image 2.1 与 Ideogram 4.6 共用（可省一份磁盘）**；`qwen3vl_4b` 含视觉塔，**不可与纯文本 `qwen_3_4b`（Z-Image/Krea）互换**；`qwen_3_06b` 专供轻量架构（如 Anima 1.2）；`qwen3.5_9b` 与 `qwen3vl_32b_minimax_h3` 均为专属维度/架构，严禁跨家族代用 |
| **Flux 系列 VAE** | `flux2-vae` vs `flux2-vae_small` vs `ae.safetensors` | `ae.safetensors` 为 **Flux.1（16ch）** 专用；`flux2-vae` 为 **Flux.2 / Ideogram 4.6 / MOSS（32ch）** 专用；`flux2-vae_small` 为对应轻量变体，**16ch 与 32ch 绝不可混用** |
| **Qwen / Ming VAE** | `qwen_image_vae` vs `qwen_image_2.1_vae_bf16` vs `ming_image_vae_bf16` | `qwen_image_vae` 属 Qwen-Image 1.x / Z-Image；`qwen_image_2.1_vae_bf16` 属 Qwen Image 2.1；**`ming_image_vae_bf16` 含 4 通道 RGBA 透明解码能力，不可用普通 3 通道 VAE 替代** |

### 3. 多部署环境与 ComfyUI Desktop 2.0 路径红线

| 部署形态 | 典型目录结构 | 实操注意与红线 |
|---|---|---|
| **ComfyUI Desktop 2.0** | 默认端口 **`8188`**；实例常在 `<DataRoot>/ComfyUI-Installs/<name>/ComfyUI` 或 `adoptedBaseDir` 接管目录；共享模型库位于 **`ComfyUI-Shared/models`** | **硬红线 1**：绝不要编辑会被启动器自动覆写的 `instance-model-paths/*.yaml` 或 `shared_model_paths.yaml`——自定义路径必须写进 **`<CoreDir>/extra_model_paths.yaml`**。<br>**硬红线 2**：**严禁把 `--input-directory` / `--output-directory`（`ComfyUI-Shared/input`、`output`）误判为 ComfyUI 根目录**。 |
| **Windows 便携包** | `<便携包根目录>/ComfyUI/models/` 与同级 `extra_model_paths.yaml` | 目录内含 `python_embeded/`，勿用外部 Python 混装依赖 |
| **源码 / venv / Conda** | `<ComfyUI 源码目录>/models/` 与同级 `extra_model_paths.yaml` | 检查 `extra_model_paths.yaml` 是否已挂外部共享盘 |
| **Docker 容器部署** | 容器内常见 `/basedir/models` 或 `/app/ComfyUI/models`（宿主机挂载卷） | 下载必须写到宿主机挂载卷路径，勿写入容器可写层 |
| **远程机器 / SSH 转发** | 模型位于远端服务器磁盘（本机不可直写） | `probe` 标记 `proxy_or_container_port_forward` 后不混报本机盘，需远端下载或由用户同步 |

---

## 五、按有效显存选模型精度与多卡 / 统一内存注意项

> **先看真实可用容量**：基于 `probe` 的 **`device.vram_effective_available_gib`** 与 **`hardware_budget`** 判断——不要把 `device.vram_comfyui_held_gib`（ComfyUI 自身缓存）误判为显存不足；同时结合 RAM Offload 与 `VAEDecodeTiled` 综合评估。

| 有效可用显存 | 图像模型推荐精度 | 视频模型推荐档位 |
|---|---|---|
| **6 – 8 GB** | SDXL / Anima / GGUF Q4–Q6 / INT4 / 4B 轻模型 | Wan 2.1/2.2 **1.3B 或 5B（FP8/GGUF Q4）**、LTX 轻量化版，低分 + 49 帧 + Tiled VAE |
| **12 – 16 GB** | **FP8 / INT8**（Qwen-Image / Flux.2 / Z-Image / Krea / MOSS / Ideogram / Ming） | Wan 2.1/2.2 **5B 或 14B FP8/GGUF Q4–Q6** + 加速 LoRA（4–8 步） + Block Swap / Offload |
| **24 GB+** | **FP8 / INT8 / BF16** 全速畅跑，支持 1.5K–2K（MiniMax H3 可至 4K Tiled） | Wan 2.1/2.2 **14B FP8/BF16**、VACE、LTX-2、HunyuanVideo 高质出片 |
| **统一内存（32–64 GB+）** | MPS 优先 BF16/FP16；CUDA 统一内存可用 FP8/BF16 | 留足系统余量，务必开启 `VAEDecodeTiled` |

- **多卡 GPU**：单 ComfyUI 进程默认仅用一张主卡（由 `--cuda-device` 指定），**绝不把多卡 VRAM 相加**。
- **统一内存（Apple Silicon / GB10 / Orin）与 Windows WDDM**：VRAM 与 RAM 共用物理内存池（或 WDDM 共享内存被计入 VRAM），**严禁把 VRAM 和 RAM 相加当作双倍容量**；MPS 避开 CUDA FP8 优先 BF16/FP16。

---

## 六、下载与验收闭环

1. **安全下载**：使用 `comfy_ctl.py download "<URL>" --dest "<目标路径>"`（数 GB 大权重未获授权前先告知体积与路径）：
   - 下载前自动做**磁盘空间预检**（留足 1 GiB 余量，覆写模式计入旧 `.part` 可回收空间）；
   - `.part` 断点续传，严格校验 `Content-Range`、实收字节数与总长度；
   - 自动拦截 **HTML/XML/JSON 错误页** 与 **Git LFS 指针文本**，对 HTTP 401/403 明确提示受限仓库或需登录鉴权；
   - 已存在默认跳过（`already_exists`），重下坏文件加 `--overwrite`。
2. **超大文件提速**：单文件 > 5 GB 且本机有 `aria2c` 时可多线程下载，仍须先落 `.part` 校验后再重命名。
3. **动态刷新确认**：下载完成后运行 `comfy_ctl.py models --url <URL> --kind <类别>` 确认 ComfyUI 已识别（动态扫盘，无需重启）。
