# ComfyUI 实战高效经验与高频报错排障手册

本手册沉淀生产调用中的 **Agent 提效心法**、**高频报错自愈动作** 与 **8 大“不报错但结果不对”静默陷阱**。

---

## 一、AI Agent 高效操控 ComfyUI 的 8 条黄金心法

1. **先读本机档案，一次排查长期省事**：首次探测执行 `probe --save-profile`，后续先 `profile show`（留意 `corrupted` 标记）直拿已知 URL、模型目录与避坑备忘。档案存于 `~/.comfyui-control/machine-profile.json`（技能目录外），升级不丢且有硬上限防膨胀。
2. **一次探测、全程传 `--url`**：拿到地址后显式传 `--url <URL>`，跳过空端口探活，单次查询 <50ms。
3. **需求模糊先 `recommend`，目标明确先查 `models`**：用 `recommend --task "<任务>" --url <URL>` 一步看清本机零下载就绪方案与最小增量方案；明确模型时用 `models --kind all` 核实本机权重。
4. **看到 ComfyUI 原图 PNG 先 `extract-png`**：优先提取内嵌 API `prompt`，无有效 `prompt` 时自动回退提取 UI `workflow`；务必检查返回 `ok` 与 `format`（`"api"` 直接用，`"ui"` 再走 `ui-to-api`）。
5. **改模板优先于从零拼图**：现代模型常含 `ModelSamplingAuraFlow`、`CFGGuider`、`Ideogram46Snapback`、`TextEncode*Edit` 等隐性节点，手写极易漏配；优先复用已验证模板或精选目录（`curated`）。
6. **跨平台或异机复用模板必加 `--auto-fix-paths`**：内置 `exact_path` + 带架构护栏的 `variant_match` 两级安全匹配，省去路径分隔符与同家族量化变体报错（边界见 [api-and-compatibility.md](./api-and-compatibility.md)）。
7. **长任务用 `--async` + `wait`，绝不死等超时**：视频、4K 放大或冷加载大权重先 `--async` 拿 `prompt_id`，再分段 `wait` 回收；超时先查 `queue` 确认状态，绝不盲目重复 `run`。
8. **交付前必做视觉验收，非必要不擅自重跑**：先查 `saved_files` 非空与体积合理；图片直接看图检查，**视频用 `comfy_ctl.py ffmpeg extract-frames <视频> --out-dir ./qa --count 5 --max-width 960 --auto-install` 抽帧验收**。**产出可用即先交付并客观说明观感与瑕疵，仅提供改进重跑建议，未经用户明确要求绝不擅自二次生成（尤其是耗时的视频任务）**；仅遇报错中断、空文件/损坏、纯黑纯灰全花屏等硬性不可用故障时，才可针对根因自动修复重试 1 次。

---

## 二、高频报错精准排障速查表

### 1. 提交校验期报错（`validate` `valid: false` 或 `/prompt` 返回 HTTP 400 / 200 带 `node_errors`）

> **传参顺序提示**：`run` 的 `--set` 与 `--set-str` 严格按命令行出现顺序覆盖生效；纯文本提示词（尤其是可能含数字、括号或布尔字面量的文本）优先用 `--set-str`。

| 报错特征 | 真实根因 | Agent 自动修复动作 |
|---|---|---|
| `invalid_combos` / `Value not in list` | 模型未下载、拼错、分隔符不符或量化变体名不同 | 1) 加 `--auto-fix-paths` 重试；2) 仍未命中时看 `similar_options` 或调 `models` 换本机已装模型，或按需下载。 |
| `missing_class_type` 或 `nodes/links` 错误 | 误把网页导出的 **UI Workflow JSON** 当 API JSON 提交 | 先 `ui-to-api <ui.json> --out wf.api.json --auto-fix-paths` 转换后再执行。 |
| `missing_nodes` / `Class type not found` | ComfyUI 版本过旧、痕迹节点包过旧，或第三方自定义节点未安装/已改名 | **先判断来源**：看工作流节点的 `cnr_id`（UI JSON 在 `properties`，API JSON 可能在 `_meta`）。`comfy-core` 表示 ComfyUI 自带，应更新 ComfyUI 而不是找第三方仓库（例：`Ideogram46Snapback` 需 v0.48.0 及以上）；`comfyui-henjicc` 或 `Henjicc*` 则更新痕迹节点包。其余按第三方处理：1) 先 `search-nodes <核心词>` 优先用内置或已装等价节点替代；2) 确需第三方节点时，**先获用户明确授权**，再走安全 4 步：`custom-nodes env` → `custom-nodes lookup <Class...> [--from-workflow wf.api.json]` → `custom-nodes install <目标> --dry-run`（确认后安装，自动保护 PyTorch/CUDA 并跳过不可信 `install.py`）→ `restart --url <URL> --wait --verify-node <Class>`（详见 [sourcing-workflows-and-models.md](./sourcing-workflows-and-models.md)）。 |
| `missing_required` / `invalid_values` / `Failed to convert` | 必填字段缺失、标量类型错（如字符串传给 `INT`）或数值越界 | 查 `node <ClassName>` 核对字段与类型范围：数字/布尔用 `--set`，纯文本用 `--set-str`。 |
| `broken_links`（含 `output_slot_out_of_range`）或 `type_mismatches` | 连线指向不存在节点、输出槽位越界、或上下游端口类型不兼容 | 用 `node <源类>` 与 `node <目标类>` 核实输出槽位索引与类型，修正连线数组 `[源ID, 槽位]`。 |
| `Invalid image file`（`LoadImage` 找不到文件） | 传了本机绝对路径，未先上传到 ComfyUI `input/` | 改用 `run --upload <节点ID>.image=<本地文件>`（自动上传并对齐分隔符）或独立 `upload`。 |

### 2. 加载与运行期报错（`run`/`wait` 返回退出码 `2`，完整堆栈在 `stdout`）

| 报错特征 | 真实根因 | Agent 自动修复动作 |
|---|---|---|
| `CUDA out of memory` / `torch.OutOfMemoryError` / `MPS backend out of memory` | ① ComfyUI 上一轮缓存未卸；② 外部程序占显存；③ 分辨率/`batch_size`/VAE 解码峰值超限；④ 误把共享系统内存当独立显存 | 先看 `probe` 的 `hardware_budget.occupancy_diagnosis` 与 `vram_comfyui_held_gib` / `vram_other_apps_gib`：① 自身缓存高则 `free` 或 `--free-before`；② 外部进程占高则提醒关闭或按有效显存降档；③ 解码爆显存换 `VAEDecodeTiled`，仍不够则降分或拆 `batch_size=1`。 |
| `HeaderTooLarge` / `InvalidHeader`（`.safetensors` 加载崩溃） | 断线半截文件、404/登录页 HTML 假文件，或误用 `/blob/` 链接下到的 **Git LFS 指针文本** | 一律走 `comfy_ctl.py download`（自动校验总长度、拦截 HTML 与 Git LFS 指针，重下加 `--overwrite`）；国内优先魔搭，次选 HF-Mirror。 |
| `Given groups=1, weight of size [..., 16/32, ...], expected input[..., 4/16, ...]` | **Latent 通道数或 VAE 架构错配** | 对照 3 大 Latent 边界：`EmptyFlux2LatentImage`（Flux.2 / Ideogram 4.6 / MOSS 32ch）、`EmptySD3LatentImage`（Flux.1 / SD3 / Z-Image 16ch）、`EmptyLatentImage`（SD1.5 / SDXL 及 Qwen 2.1 / Krea 2 / Anima 1.2 / Ming 0.2 专属模板配合对应 VAE）。 |
| `mat1 and mat2 shapes cannot be multiplied` / CLIP `KeyError` | `CLIPLoader.type` 选错，或跨架构同名权重误配（如 `qwen_3_4b` 与 `qwen3vl_4b`/`qwen3vl_8b` 混用） | 调 `node CLIPLoader` 查精确 `type` 枚举，并核对 [sourcing-workflows-and-models.md](./sourcing-workflows-and-models.md) 跨架构防误配表。 |
| `Expected all tensors to be on the same device` | 自定义节点强制放 CPU/GPU，或半卸载状态异常 | 先 `free` 清空缓存重跑；若复现，核查 `CLIPLoader.device` 是否应为 `"default"`。 |
| `not implemented for 'Float8_e4m3fn'` / GGUF 加载报错 | 用普通 `UNETLoader` 读 GGUF，或 **Apple Silicon (MPS) / 老架构显卡（Turing/Pascal）** 不支持 CUDA FP8 算子 | GGUF 换 `UnetLoaderGGUF`；MPS 或老卡避开 FP8 改用 BF16/FP16/GGUF，支持 FP8 的新卡试切 `weight_dtype`（`"default"` / `"fp8_e4m3fn"` / `"fp8_e4m3fn_fast"`）。 |
| `Input size must be divisible by 8 / 16 / 32 / 64` | 宽高未对齐模型 VAE/Patch 倍数 | 将宽高向下对齐到 `32` 或 `64` 倍数（对齐 64 基本通吃）。 |

> **Windows WDDM / UMA 统一内存显存双计陷阱**：Windows WDDM 下 `torch.cuda.mem_get_info` 会把部分共享系统内存（Shared GPU Memory）计入可用显存，而 Apple Silicon / GB10 等 UMA 设备的 VRAM 与 RAM 共用同一物理内存池。**切忌在此基础上再叠加 RAM Offload 预算**，否则极易高估真实容量并触发严重换页卡顿或崩溃；若目标机装有可选增强节点 `ComfyUI-Henjicc`，其 `/henjicc/ps/telemetry` 会通过 **NVML + DXGI + PDH** 精确区分 **独立显存（Dedicated VRAM）与共享显存（Shared VRAM）**。

### 3. 连接、队列、Manager 与取消异常

| 报错特征 | 真实根因 | Agent 自动修复动作 |
|---|---|---|
| `Connection refused` / `WinError 10061` / `HTTP 502` / 端点超时 | ComfyUI 未启动、反代或网关后端异常、端口非 8188、局域网未加 `--listen 0.0.0.0`，或 Docker/SSH 转发未通 | 按下方「未启动 / HTTP 502 / 离线降级」3 步处理；局域网核对 `--listen 0.0.0.0` 与防火墙；容器/SSH 隧道核对端口映射（`probe` 会标记 `proxy_or_container_port_forward`）。 |
| **ComfyUI 整个服务卡死数分钟、所有 API 无响应** | 误调了 ComfyUI-Manager 的 **`/customnode/getlist`**（在 Manager V3 装有 100+ 自定义节点时会对全部仓库同步跑 `git fetch`，锁死主事件循环） | **严禁调用 `/customnode/getlist`**！查询已装自定义节点一律使用 `GET /customnode/installed` 或 `comfy_ctl.py custom-nodes env --url <URL>`。 |
| `HTTP 401` / `HTTP 403` | 服务端挂了反代鉴权或 Bearer Token 保护 | 让用户配置 `COMFYUI_TOKEN` 或 `COMFYUI_API_KEY` 环境变量，**严禁将明文凭据写入代码、档案或日志**。 |
| `status: "success"` 但 `saved_files: []` | 末端无有效输出节点（`wait` 已递归扫描 `outputs` 与嵌套 `ui` 桶，仍为空说明服务端未产出文件） | 用 `node <Class>` 核对末端节点确为 `output_node: true`（如 `PreviewImage`/`SaveImage`/`SaveVideo`）。 |
| 任务卡死或取消后 GPU 仍满载 | `pending -> running` TOCTOU 竞态，或提交途中异常断连留僵尸任务 | 统一用 `comfy_ctl.py cancel <prompt_id>`（优先走 `ComfyUI-Henjicc` 服务端锁原子取消，否则降级 Jobs API + `/queue` 删除/TOCTOU 复核/定向 `/interrupt`），取消后用 `queue` 核实 `running_count == 0`。 |

#### ComfyUI 未启动 / HTTP 502 / 端点超时标准应对与离线降级

1. **离线定位本机安装与模型目录**：先运行 `probe --discover-local` 或 `custom-nodes env --offline`（可选传 `--comfy-root "<目录>"`），自动扫描本机 Portable / Desktop 2.0 / Conda / venv 安装根目录、Python 路径、`models/` 与 `extra_model_paths.yaml`。
2. **需实际运行推理时（生图/生视频）**：先向用户说明当前服务未运行或端点不可达，并给出对应的本机启动提示；仅在已配置 `relaunch_cmd` 或获用户确认后再拉起服务，切勿盲杀外部启动器托管进程。
3. **仅需格式转换、模型盘点、静态预检、缺失节点反查或 `--dry-run` 预演时**：直接调用 CLI 的 `--offline` 降级能力（`ui-to-api --offline`、`models --offline --models-dir "<目录>"`、`validate --offline --auto-fix-paths --write-fixed`、`node <Class> --offline`、`custom-nodes lookup ... --from-workflow --offline`、`custom-nodes install ... --dry-run --offline`、`restart --dry-run --offline`）；离线模式严格复用相同的 `--auto-fix-paths` 模型匹配护栏（绝不修改非模型字段），输出清晰 CLI 依据，并在报告中如实标注 `mode: "offline_*"`、`online_verified: false` 与待线上 `/object_info` 复核项（详见 [api-and-compatibility.md](./api-and-compatibility.md)）。

---

## 三、最隐蔽的 8 个“不报错但结果不对”静默陷阱

| 静默现象 | 常见幕后原因 | 排查与解决 |
|---|---|---|
| **1. 改了参数/重跑但画面一模一样** | ① 命中节点缓存（同种子/同输入秒返）；② 模板用 `PrimitiveInt` 驱动种子却只改了采样器；③ 独立 `upload` 加了 `--no-overwrite` 或复用旧输入名 | 始终加 `--random-seed`（自动覆盖 `seed`/`noise_seed` 与连入种子端口的 `PrimitiveInt`）；注意 **`run --upload` 固定 `overwrite=False`**，而**独立 `upload` 默认 `overwrite=True`**。 |
| **2. 全黑图 / 全灰图 / 彩色雪花噪点** | ① `CFG=1` 模型开了高 CFG；② `fp16` VAE 溢出 NaN；③ 蒸馏步数/调度器配错或漏 `ModelSamplingAuraFlow` | 对照 [multimodal-scenarios.md](./multimodal-scenarios.md) 核对 `cfg`/`steps`/`scheduler` 与模板节点；黑图排查 VAE 匹配与 `bf16`/`fp32` 精度。 |
| **3. 视频人物僵硬 / 闪烁 / 帧数截断** | ① 帧数未按 `4n+1` / `8n+1` 对齐；② I2V/R2V 提示词写死静态外貌却缺动作运镜；③ 单段过长或首尾帧跨度过大 | 帧数对齐、Tiled VAE 与长视频分段接力见 [multimodal-scenarios.md](./multimodal-scenarios.md)；动态提示词见 [prompting-by-workflow.md](./prompting-by-workflow.md)。 |
| **4. 图生图几乎没变 / 完全面目全非** | `denoise` 设成 `0.0` 或 `1.0`，或对原生编辑模型错用降噪重绘 | 传统图生图常规 `denoise = 0.35 ~ 0.70`；原生编辑模型走专用 Edit 节点（如 `TextEncodeQwenImageEdit*` / Edit LoRA / `ReferenceLatent`）。 |
| **5. 画面双头、肢体错位、构图重复** | 直接在远超模型原生甜点区的超高分辨率一阶段出图 | 一阶段控制在模型甜点区，再接放大模型或二阶段低 `denoise` 精绘。 |
| **6. 提示词后半段好像完全被无视** | 超出编码器有效窗口（如 Krea 2 约 507 tokens / Z-Image 504 tokens）被静默截断，或在 `CFG=1`/LLM 编码器中错用 `(word:1.5)` 与否定句 | 核心信息前置、删权重括号、改正面描述（细则见 [prompting-by-workflow.md](./prompting-by-workflow.md)）。 |
| **7. 跑完后用户 `output/` 堆满测试废图** | 探索/批量调参时保留了 `SaveImage` 且未加 `--no-save` | 试错出图一律加 `--no-save`（仅改写 `SaveImage`，不影响 `SaveVideo`）；仅正式落盘时保留 `SaveImage`。 |
| **8. 内置扩写节点“双重改写”导致画面跑偏/幻觉乱入** | 工作流启用了 `Ideogram46MagicPrompt`、`TextGenerate*`、`MagicPrompt`、`PromptEnhance`、`WASH3PromptRewrite`、`DPMagicPrompt` 等内置扩写节点，却喂入长篇散文或伪造 JSON 触发二次改写截断与幻觉 | 检测到有效路径含内置扩写节点时，把提示词主动收缩为 **1–3 句简洁自然的 `structured_brief` 骨架**（保留版式、引号文字与参考图定责），严禁喂长文或伪 JSON（详见 [prompting-by-workflow.md](./prompting-by-workflow.md)）。 |
