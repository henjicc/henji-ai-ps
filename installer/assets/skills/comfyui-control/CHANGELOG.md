# Changelog

## 1.6.0

- **新增“让工作流出现在 Photoshop”指引**：说明 `HenjiccLayerInput`、`HenjiccOutput`、`HenjiccPSOption` 的用法、LoRA 列表的识别条件与同步方式。
- **缺失节点先判断来源**：区分 ComfyUI 自带节点（版本过旧，应更新 ComfyUI）、痕迹节点与第三方节点，避免为自带节点去找第三方仓库。

## 1.5.0

### 新增与修复
- **全链路离线 / 端点不可达降级模式（`--offline`）与本机服务发现**：`models`、`ui-to-api`、`validate`、`node`、`custom-nodes env|lookup|install --dry-run`、`restart --dry-run` 在无运行中 ComfyUI 或遇 HTTP 502/超时时均可无损降级执行——支持自动或显式 `--offline` 扫描本机 `models/` 与 `extra_model_paths.yaml`（支持 `--models-dir`、`--comfy-root`、`--python`）、严格保持与在线模式一致的 `--auto-fix-paths` 两级模型边界保护（绝不修改非模型字段）、如实标注 `mode: "offline_*"` 与 `unverified_online_checks`，并新增 `probe --discover-local` 离线定位本机部署根目录与启动引导。
- **`custom-nodes lookup` 四级裸类名匹配修复**：在原有 `exact` 与 `pattern` 基础上新增去命名空间前缀与版本后缀的 `bare_name` 匹配及 `substring` 兜底，彻底解决裸类名（如 `ImageScaleByAspectRatio` 命中 `LayerUtility: ImageScaleByAspectRatio V2`）查不到的问题，并支持 `--from-workflow --offline` 离线扫描工作流候选缺失节点。

## 1.4.2

### 代码架构重构
- **CLI 模块化拆分（纯标准库、100% 行为无损兼容）**：将 12,136 行单文件 `scripts/comfy_ctl.py` 重构为职责清晰、严格无环（DAG）的纯标准库包 `scripts/ctl_*.py`（`constants`、`profile`、`http_client`、`schema_and_matching`、`workflow_convert`、`hardware_and_bridge`、`execution`、`sourcing`、`ffmpeg_tools`、`custom_nodes`、`cli`、`__init__`），保留 `scripts/comfy_ctl.py` 作为轻量入口并完整重导出公共符号；全部 26 个顶层命令、子命令、参数契约、退出码（`0/1/2`）与安全护栏保持 100% 一致。

## 1.4.1

### 体验与执行纪律优化
- **新增「非必要不擅自重新生成」护栏（重点保护视频与长耗时任务）**：在 `SKILL.md` 硬红线、`references/multimodal-scenarios.md` 与 `references/troubleshooting-and-experience.md` 中明确约定——生成完成后先交付成品并基于视觉/抽帧验收客观汇报；若存在轻微瑕疵或可进一步优化，只向用户给出重跑建议，未经用户明确要求绝不擅自耗费算力二次重跑；仅在报错、空文件/损坏、纯黑纯灰全花屏等硬性不可用故障时才允许针对明确根因自动修复重试 1 次。
- **补齐技能市场标准 Frontmatter 字段**：在 `SKILL.md` 中补充 `version`、`display_name`、`display_name_en`、`description_zh`、`description_en`，兼容主流 Agent 技能市场自动解析。

## 1.4.0

### 架构理念与核心能力升级
- **「安全硬红线 vs Agent 自主发挥区」分层设计**：在 `SKILL.md` 首屏确立清晰边界——仅在实测优先、凭据安全、PyTorch/CUDA 核保护、大文件/节点安装/重启授权确认与禁用阻塞接口上设硬红线；将 CLI、可选桥接节点与精选目录定位为加速器而非牢笼，充分释放 Agent 依用户熟练度灵活应变（小白零门槛推荐 / 熟手直达执行 / 复杂需求自主多步编排与破局）的智能自主性。
- **小白零门槛智能推荐与扩展模板检索**：
  - 新增 `recommend`：按任务类型（支持 `image`/`video` 等常见别名及 `--include-cloud`）联合盘点本机已验证配方、已存工作流、自建模板目录、已装模型、官方 700+ 模板与可选精选目录，按“零下载优先 + 有效显存匹配度”排序；
  - `profile set` 扩展 `--template-dir`（收纳本地收藏夹）、`--comfy-root`、`--python-exe`、`--pip-mirror`、`--git-mirror`、`--relaunch-cmd`；`ms-files` 新增 `--workflows-only` 直接检索魔搭仓库工作流 JSON。
- **自定义节点全链路排查、国内加速安全安装与受控重启**：
  - 新增 `custom-nodes env|lookup|install`：支持环境与 Manager 探测（严禁调用同步 `git fetch` 冻结服务的 `/customnode/getlist`）、缺失节点类名反查（支持 `--from-workflow`，jsDelivr CDN 优先 + 24h 本地缓存）及国内加速安全安装（支持仓库 URL、ZIP 免 Git 安装、Git 镜像、`--pip-mirror` 清华/阿里云源、`--proxy` 临时代理与 `--dry-run` 预演）；内置 PyTorch/CUDA 核保护、Zip-Slip 路径防护与默认跳过第三方 `install.py` 门禁；
  - 新增 `restart`：队列空闲默认保护（支持 `--dry-run`/`--force`），优先走 Manager `/manager/reboot` 并通过 `boot_id` 变更验活及 `--verify-node` 确认节点注册；无 Manager 且未配置 `--relaunch-cmd` 时绝不盲杀未知外部启动器托管进程。
- **可选 `ComfyUI-Henjicc` 桥接自动加速与 2026 精选工作流目录**：
  - 保持零强制依赖与原生 ComfyUI API 无感降级；检测到服务端安装 `ComfyUI-Henjicc` 时自动解锁精准 GPU 遥测、真实目录只读探测与服务端原子取消（`cancel` 原生降级两级 + TOCTOU）；`custom-nodes install comfyui-henjicc` 优先走 CNB 高并发 ZIP 免 Git 安装；
  - 新增可选 `curated list|fetch`（2026 调优实战图像工作流目录，附核验后的魔搭/HF-Mirror/HF 模型直链），按 jsDelivr CDN / 高并发源优先降级防源站带宽压力。
- **8 项生产级实战经验沉淀至参考手册**：补齐 Comfy Desktop 2.0 目录与重启适配、工作流内置扩写节点防“双重改写”护栏、2026 8 大新模型提示词与 Latent 通道纠偏、跨架构“毒药”权重防误配表、图级有效负向词判定、WDDM/UMA 统一内存显存双计规避等核心避坑规范。

## 1.3.0

### 全面审查与加固
- **CLI 安全与执行闭环加固**：
  - `POST /prompt` 检测到 HTTP 200 带 `node_errors` 自动撤单防僵尸任务；`run` / `wait` 服务端 `error` 或 `interrupted` 统一返回退出码 `2`（完整报告仍在 `stdout`）；
  - `wait` 精细区分 `success` / `error` / `interrupted` / `incomplete` 4 种终态，容忍 502/503/504 瞬时重试，连续 3 次既不在 `/history` 也不在 `/queue` 时提前报错退出，并递归扫描节点 `outputs`（含 `ui` 子桶）下载产物且防路径穿越与 Windows 保留名；
  - `download` 强化磁盘预检（计入覆写可回收空间）、`Content-Range` 与实收总长度断流校验、拦截 HTML 与 Git LFS 指针假文件、以及 HF/Civitai 401/403 明确提示；`run --upload` 固定 `overwrite=False` 防多图同名互覆并自动对齐 Windows 反斜杠；`--set`/`--set-str` 严格保序；支持 `COMFYUI_TOKEN` / `COMFYUI_API_KEY` 自动注入 Bearer 鉴权。
- **ComfyUI V3、Subgraph 与无线节点全覆盖**：
  - 完整支持 V3 `COMFY_DYNAMICGROUP_V3`、`CustomCombo`、`IMAGECOMPARE` 占位豁免，以及 `GetNode`/`SetNode`/`easy setNode`/`easy getNode`/`Reroute (rgthree)`/`PrimitiveNode`/Mute/Bypass 兼容类型透传；
  - `extract-png` 无有效 API `prompt` 时自动回退提取 UI `workflow` 并内置非 PNG 嗅探；`templates` 降级 `/api/workflow_templates`、`fetch-template` 按子目录核对已装模型并降级查对应 Loader `/object_info`、`ms-files` 自动由 `master` 降级 `main`。
- **零误替模型匹配与全量校验**：
  - `--auto-fix-paths` 的 `variant_match` 强制剥离量化词后核心词元严格相等（`val_core == opt_core`）并叠加规模/模式/版本硬区分词护栏；`validate` 补齐 `invalid_values` 与 `output_slot_out_of_range` 校验；`--random-seed` 覆盖驱动种子端口的 `PrimitiveInt` 节点。
- **跨平台硬件归属、FFmpeg、档案安全与文档全面精简对齐**：
  - 离散后端显存归属扣除 PyTorch 空闲池防误判，镜像/统一内存后端改用本机进程 RSS；自动识别 SSH 隧道与容器端口转发（`ram.attribution == "proxy_or_container_port_forward"`）并支持多卡 `devices_count`/`all_devices`；
  - FFmpeg 补充旋转元数据纠偏、末帧 `-sseof -1` 兜底与 `--count`/`--fps`/`--timestamps` 三参数互斥；本机档案支持损坏识别 `corrupted` 与敏感凭据防写入；全面瘦身去重 `SKILL.md` 及 5 份 `references/*.md` 并 100% 对齐 CLI 实测行为。

## 1.2.2

### 优化
- **显存与内存占用归属精准区分（不再把 ComfyUI 自身缓存误判为外部程序占用）**：
  - `probe` 结合 `/system_stats` 的 `torch_vram_total` / `torch_vram_free`（本地与远程均生效）以及本机监听端口进程 RSS + 外部 GPU 计算进程探测，清晰拆分 `comfyui_held_gib`（ComfyUI 自身缓存，复用同模型零开销、换模型 `free` 可回收）、`other_apps_gib`（外部程序真实占用）与 `effective_available_gib`（空闲时可供 ComfyUI 调度的真实有效容量），并解析 `system.argv` 中的 `--reserve-vram`/`--lowvram` 等调度参数。
  - `hardware_budget` 改为基于真实 `effective_available_gib` 判定档位，并输出 `occupancy_diagnosis` 明确提示占用来源是 ComfyUI 自身缓存还是外部程序。

## 1.2.1

### 新增能力
- **内置 FFmpeg 探测、国内免污染便携安装与视频抽帧工具**：
  - `comfy_ctl.py ffmpeg check`：依次探测本机档案、`~/.comfyui-control/bin/`、系统 `PATH`、`imageio_ffmpeg` 与常见系统目录；
  - `comfy_ctl.py ffmpeg ensure`：缺 FFmpeg 时按当前 OS 与架构（支持 Windows x64/ARM64、macOS arm64/x64、Linux x64/arm64）从国内直连源（**清华 PyPI → 阿里云 PyPI → 官方 PyPI**）下载 `imageio-ffmpeg` wheel，校验 SHA256 后仅解压单个静态 `ffmpeg` 至 `~/.comfyui-control/bin/` 并写入本机档案，不污染 `pip` 与系统 `PATH`；
  - `comfy_ctl.py ffmpeg info` 与 `ffmpeg extract-frames`（支持均匀 N 帧、指定时间点、按 fps 与 `--max-width` 缩放），便于 Agent 视觉验收生成视频或提取参考首尾帧。

## 1.2.0

### 新增能力
- **硬件/磁盘实时探测与 ComfyUI 动态加载预算**：`probe` 新增本机分区剩余空间探测（`local_disk`，支持 `--disk-path`）与结合 `VRAM + RAM Offload + 统一内存` 计算的软性默认档位参考 `hardware_budget`；`download` 新增下载前磁盘空间预检（留 1 GiB 余量防写爆硬盘）。
- **三层参数自适应决策纪律**：写入 `SKILL.md`——用户未指定参数时结合内容意图与硬件预算自动定参；用户明确指定时优先尽力满足；物理上不可达时提前预警并给出降分辨率/降时长/换量化/分段等替代建议。
- **分场景提示词编写规范手册**：新增 `references/prompting-by-workflow.md`，系统区分文生图（写实/排版/二次元）、图片编辑/重绘/扩图、文生视频（T2V）、图生视频（I2V）、首尾帧视频（FLF2V）、手绘/线稿生图与生视频、以及参考生视频（多图主体一致/动作迁移/音频对口型）的差异化提示词写法与避坑要点。

## 1.1.2

### 改进
- 在 `SKILL.md` 顶部明确写入「**以实际为准，自主破局，绝不卡死**」总原则：当文档或内置脚本与目标 ComfyUI 实际行为不一致、或遇到未覆盖的新节点/边缘转换报错时，优先以线上真实接口与 `/object_info` 为准，主动通过直调 HTTP、改临时 API JSON 或短脚本绕过并完成用户任务，不把可自行排查的问题卡死或推给人类。

## 1.1.1

### Bug 修复
- **Subgraph 展平输入/输出 slot 错位修复**：`convert_ui_workflow_to_api()` 改为按 `name + type` 将外层 Subgraph 包装节点的 `inputs`/`outputs` 精准映射到 `definitions.subgraphs[*].inputs/outputs`（并结合 `linkIds` 反查 `origin_id == -10` 内部连线），同时正确读取外层无 `proxyWidgets` 时的 `widgets_values`（如真实模板 `prompt`）；若端口无法确定或类型冲突，明确告警并拒绝静默错连。
- **`validate` 新增连线输入输出类型校验**：`validate_workflow_against_server()` 新增 `type_mismatches` 校验与输出槽位越界检查（支持 V1/V3 多类型、通配符、`COMBO/STRING`、`INT→FLOAT`、`COMFY_MATCHTYPE_V3`、`COMFY_AUTOGROW_V3` 与 `COMFY_DYNAMICCOMBO_V3` 点分字段），存在类型不兼容连线时直接判定 `valid: false` 并明确报告源节点/槽位/实际类型与期望类型。

## 1.1.0

### 新增能力
- **读取并复用本机 ComfyUI 已保存工作流**：新增 `read-workflow <名称>`（及 `workflows --read <名称>`），正确使用 URL 编码 `%2F` 访问 `/api/userdata/workflows%2F...`（兼容子目录、中文文件名与旧版 `/userdata/` 兜底），支持直接输出原内容、保存 UI JSON 或一键 `--to-api` 转可执行 API JSON 并校验。
- **跨技能更新持久化的本机档案（`~/.comfyui-control/machine-profile.json`）**：新增 `profile show / set / add-quirk / remove-quirk / save-recipe / reset` 与 `probe --save-profile`。档案存于技能目录之外，覆盖升级技能不丢失；内置硬上限（最多 6 个端点、10 条避坑备忘、15 条 LRU 配方）防止文件膨胀；默认端口发现自动优先尝试本机已记录端点。
- **版本标识**：在 `SKILL.md` frontmatter（`metadata.version`）、`CHANGELOG.md`、`comfy_ctl.py --version` 与 `probe` 输出中统一提供语义版本号，方便核对与升级。

### 修复与增强
- **模型变体智能匹配（`--auto-fix-paths` 与 `suggested_fix`）**：升级为两级安全匹配——`exact_path`（跨平台分隔符与子目录精确匹配）+ `variant_match`（同模型家族量化/精度/rank 重打包变体高置信度匹配，并硬保护架构规模 `4B/9B/14B`、模式 `t2v/i2v/fl2v/edit/high/low` 等防误替换护栏）。支持在 `validate`（附 `--write-fixed`）、`run`、`fetch-template`、`read-workflow`、`ui-to-api` 全部生效。
- **ComfyUI V3 深度兼容修复**：
  - `ui-to-api` 完整支持 V3 `COMFY_DYNAMICCOMBO_V3` 递归控件解包（修复 `SaveVideo.format`、`ResizeImageMaskNode.resize_type` 错位问题）与跳过 `hidden`/`forceInput` 字段；
  - `validate` 完整识别 V3 `COMFY_AUTOGROW_V3` 动态槽位（如 `ComfyMathExpression.values`）；
  - `extract_combo_options` 兼容 V3 `LoadImage` 嵌套目录树字典格式；
  - `ui-to-api` 自动裁剪无法到达任何终端输出节点的孤立草稿节点，消除假阳性校验报错。
- **更灵活通用**：消除文档与 CLI 行为偏差，面向任意操作系统、显卡与网络环境保持灵活决策边界。

## 1.0.0

- 初始版本：零依赖 `comfy_ctl.py`（`probe`/`models`/`workflows`/`templates`/`fetch-template`/`ui-to-api`/`extract-png`/`ms-search`/`ms-files`/`download`/`search-nodes`/`node`/`validate`/`upload`/`run`/`wait`/`queue`/`cancel`/`free`）与全模态中文技能手册。
