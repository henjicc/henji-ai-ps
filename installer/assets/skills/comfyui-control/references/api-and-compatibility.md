# ComfyUI 原生 API、可选扩展端点与版本兼容矩阵

## 一、原生 ComfyUI 版本要求与端点降级矩阵

原生 HTTP/WebSocket 控制方式几乎**没有硬性版本门槛**，从早期 ComfyUI（v0.1.x）到 2026+ 新版均通用；版本差异集中在便利接口与 V3 Schema，均可在运行期探测并无损降级。

| 能力 / 端点 | 老版 ComfyUI | 新版 ComfyUI（2025–2026+） | Agent 稳健兼容策略 |
|---|---|---|---|
| `GET /system_stats` | 支持 | 扩展 `system.argv`、`os`、多卡 `devices[]` | 探活、版本、VRAM/RAM 归属与启动参数解析 |
| `POST /prompt`（API JSON） | 支持 | 支持客户端传 `prompt_id` | 始终预生成 UUID `prompt_id` + `client_id`；检测 200 带 `node_errors` 并自动撤单 |
| `GET /history/{prompt_id}` | 支持 | 扩展 `status.completed` 与 `execution_interrupted` | 全版本权威终态与输出产物来源；`wait` 递归扫描产物并容忍 502/503/504 |
| `POST /upload/image` / `GET /view` | 支持 | 一致 | 媒体收发；`PreviewImage` 走 `type=temp` |
| `GET /queue`、`POST /queue`、`POST /free` | 支持 | 一致 | 队列查看、删排队与卸模释显存（`unload_models` / `free_memory`） |
| `POST /api/jobs/{prompt_id}/cancel` | 不存在（404/405） | 新版与托管服务支持 | 若未装 `ComfyUI-Henjicc` 则优先尝试；遇 404/405/409/500/501 或 200 但 `cancelled: false` 时降级 Tier 2 |
| `POST /interrupt` | 极老版本可能全局中断 | 支持 `{"prompt_id": "..."}` 定向中断 | 先 `GET /queue` 确认目标在 `queue_running` 中再中断，绝不盲杀 |
| `GET /templates/index.json` | 不存在（404/405） | 700+ 官方工作流模板索引 | 探测失败自动降级 `GET /api/workflow_templates` 查自定义节点模板 |
| `GET /api/models/{folder}` | 不存在（404/405） | 按模型子目录列本地文件 | 不可用时降级查对应 Loader 的 `GET /object_info/{cls}` 选项列表 |
| `GET /api/userdata?dir=workflows` | 404（部分老版为 `/userdata`） | 枚举用户已存工作流 | `/api/userdata` 失败自动降级 `/userdata`，均失败则回退读本地磁盘 |
| `GET /api/userdata/workflows%2F<编码名>` | 404（部分老版为 `/userdata/...`） | **读取已存工作流内容** | **关键陷阱**：aiohttp `{file}` 路由不匹配裸 `/`，路径中 `/` 必须编码为 **`%2F`**（含子目录与中文名），`read-workflow` 已内置编码与 `/userdata/` 降级 |
| `GET /object_info/{class}` | V1 `[[选项...], cfg]` | V3 `COMBO`、`COMFY_DYNAMICCOMBO_V3`、`COMFY_DYNAMICGROUP_V3`、`COMFY_AUTOGROW_V3`、`COMFY_MATCHTYPE_V3`、`CustomCombo`、`IMAGECOMPARE`、`LoadImage` 嵌套目录树 | 按单类按需拉取，严禁全量塞上下文（`ui-to-api` 与 `validate` 已全兼容） |
| `WS /ws?clientId=...` | `executing` / `progress` / `executed` | `execution_success` / `progress_state` / `execution_interrupted` | WS 仅作实时进度参考，`/history/{id}` 为权威完成判据 |
| 网页 UI JSON（`nodes`/`links`） | 经典 LiteGraph | Subgraph、无线节点、V3 动态控件 | 永不把 UI JSON 提交给 `/prompt`，必须先 `ui-to-api` 转 API JSON |

---

## 二、ComfyUI-Manager 可选端点兼容矩阵

仅当目标 ComfyUI 安装了 ComfyUI-Manager 时可用；缺失时自动降级，不影响核心运行。

| 端点 | 用途 | 兼容与安全要点 |
|---|---|---|
| `GET /manager/version` | 探测 ComfyUI-Manager 是否存在及版本 | 404 视为未安装 |
| `GET /manager/boot_id` | 读取当前运行周期 `boot_id` | 供 `restart --wait` 精确核验服务确已重启，防止误把旧进程当成重启完成 |
| `GET /customnode/installed` | 轻量只读列举已安装自定义节点 | **推荐安全端点**，`custom-nodes env` 默认使用 |
| `POST /manager/reboot` | 触发 Manager 重启进程 | 需携带 `Content-Type: application/json`；遇 `HTTP 405` 自动回退 `GET /manager/reboot`；服务端执行 `os.execv` 导致的 **`ConnectionResetError` / 连接重置是预期成功信号**，随后轮询 `/system_stats` + `/manager/boot_id` 变化确认就绪 |
| `POST /customnode/install/git_url` | 委托 Manager 按 Git URL 安装节点包 | 仅在用户明确授权并完成预检后调用 |
| **`GET /customnode/getlist`** | **严禁调用（DO NOT CALL）** | **高危阻塞陷阱**：在 Manager V3 且已装 100+ 自定义节点时会同步对全部仓库执行 `git fetch`，冻结 ComfyUI 事件循环数分钟！一律改用 `/customnode/installed` 或 `custom-nodes env` |

---

## 三、可选增强桥接 `ComfyUI-Henjicc`（Henji Bridge v1，非必须、自动探测无感降级）

> **完全可选、零强依赖**：未安装 `ComfyUI-Henjicc` 时，所有功能 100% 走原生 ComfyUI API 自动降级；安装后由 `/henjicc/ps/capabilities` 自动探测并按能力逐项无感增强（开源地址与多渠道安装见 [sourcing-workflows-and-models.md](./sourcing-workflows-and-models.md)）。

| 端点 | 能力说明 | 权限与降级契约 |
|---|---|---|
| `GET /henjicc/ps/capabilities` | 握手探测 `nodeVersion` 及能力开关（`features.telemetry`、`features.preflight`、`features.jobsApi`、`features.runtimeInspect`） | 返回 404 时无缝回退纯原生模式 |
| `GET /henjicc/ps/telemetry` | 通过 **NVML + DXGI + PDH + MPS** 返回真实 GPU 利用率、温度、**独立显存 vs WDDM 共享显存**、统一内存状态与实时队列 | 解决 Windows WDDM 下 `torch.cuda.mem_get_info` 显存双计误差；缺失时回退 `/system_stats` |
| `GET /henjicc/ps/runtime` | 只读返回精确 `basePath`、`modelsRoot`、`modelSearchPaths`（完整展开 `extra_model_paths.yaml` 与 Desktop 2.0 `ComfyUI-Shared/models`）、`customNodesDirs`、`pythonExecutable`、`installedCustomNodes`、`importFailures` | **严格限 localhost 或有效 Bearer Token 访问**，彻底消除多部署路径与 Python 解释器猜测误差 |
| `POST /henjicc/ps/jobs/{prompt_id}/cancel` | 持有服务端 **`prompt_queue.mutex` 锁的真正原子取消** | **优先级高于原生 Tier 1 / Tier 2**，根除 `pending -> running` TOCTOU 竞态 |
| `POST /henjicc/ps/preflight` | 服务端内联 V1 + V3 Schema 校验 + 基于权重磁盘体积的 **`vramBudget` / `safeMegapixels`** 评估 | 缺失时由客户端 `validate` + `probe` 兜底 |
| `HEAD` / `POST /henjicc/ps/blob` | 基于 **SHA-256 去重**的输入素材秒传接口 | `HEAD` 命中直接复用跳过重复上传；缺失时回退原生 `/upload/image` |

### 让工作流出现在 Photoshop

仅当用户装有「痕迹AI - PS版」并希望在 Photoshop 里使用某个工作流时适用；只支持输出图片、遮罩或 SVG 的工作流。节点是否可用以 `node <Class>` 实查为准，旧版节点包没有 `HenjiccPSOption`。

| 节点 | 作用 | 要点 |
|---|---|---|
| `HenjiccLayerInput` | 接收 Photoshop 的选区、图层与遮罩 | 输出 `image` / `mask` / `has_image`；纯文生图不需要 |
| `HenjiccOutput` | 声明结果如何放回 Photoshop | 接在最终图片、遮罩或 SVG 之后 |
| `HenjiccPSOption` | 在创作页增加一个自定义选项 | 输出 `value`，接到要控制的输入上 |

`HenjiccPSOption` 在 API JSON 中的字段：

- `label` 为显示名；`placement` 取 `primary`（常用）或 `advanced`（更多选项）。
- `control` 取 `dropdown` / `slider` / `toggle` / `text`，当前值写在 `control.value`。
- 下拉用 `control.choices`，每行一个 `显示名=实际值`，也可只写值；`control.value` 必须填实际值，不是显示名。
- 滑块用 `control.min` / `control.max` / `control.step`，需要整数时设 `control.integer: true`；最小值必须小于最大值，当前值不能越界。

LoRA 不需要选项节点：ComfyUI 自带的 `LoadLoraModel`、`LoadLoraTextEncoder` 与 `Power Lora Loader (rgthree)` 会自动成为可增删的 LoRA 列表，普通 LoRA 加载节点会显示为常用项。

**同步由 ComfyUI 网页完成**：让用户在 ComfyUI 中打开工作流并保存（或在侧边栏同步），参数改名、排序与范围也在该侧边栏设置。不要自行拼装工作流包提交到 `/henjicc/ps/workflows`，也不要未经同意改动用户已有工作流。

---

## 四、核心原生端点与 `comfy_ctl.py` 实操契约

- **`GET /system_stats`**：返回 `system.comfyui_version`、`system.os`、`system.argv`（提取 `--reserve-vram`/`--lowvram`/`--highvram`/`--novram`/`--cpu` 等 `vram_flags`）、`ram_total/free` 与多卡 `devices[]`。`probe` 的显存与内存归属规则：
  - **离散 GPU 后端（CUDA / ROCm / XPU 等）**：`vram_comfyui_held_gib = torch_vram_total - torch_vram_free`，扣除 PyTorch 空闲池（`vram_comfyui_pool_free_gib`），避免误判外部占用；
  - **镜像/统一内存后端（MPS / CPU / DirectML `privateuseone` 或 `torch_vram == vram`）**：结合本机监听进程 RSS 拆分，不把镜像显存当独立显存；
  - **代理与容器端口转发识别**：经 SSH 隧道、反代、WSL/Docker 转发或 `system.os` 与本机不符时，标记 `ram.attribution == "proxy_or_container_port_forward"`，跳过本机 `nvidia-smi` 与默认本机磁盘混报（显式 `--disk-path` 照常探测）。
- **`GET /object_info/{node_class}`**：返回 `input.required`、`input.optional`、`input.hidden`、`output`、`output_name`、`output_node`，单类按需查询。
- **`POST /upload/image`**：`multipart/form-data` 上传 `image`、`type="input"`、`overwrite`（可选 `subfolder`），有子目录时拼 `subfolder/name`。**注意 CLI 两种覆盖语义**：
  - `run --upload <节点ID>.<字段>=<文件>`：固定 `overwrite=False`（防不同目录同名文件互覆；同一次运行内同文件自动复用），注入后自动对齐服务端 Windows 反斜杠 COMBO；
  - 独立 `upload <文件>`：默认 `overwrite=True`（保副本传 `--no-overwrite`）。
- **`POST /prompt`**：请求体 `{"prompt": {...}, "client_id": "...", "prompt_id": "<预生成UUID>"}`。检测 HTTP 200 带非空 `node_errors` 时立即调安全取消撤单，杜绝残留僵尸任务。
- **`GET /history/{prompt_id}`**：`wait` 区分 **4 种终态/中间态**——`success`（递归扫描 `outputs[node_id]` 及嵌套 `ui` 字典内所有带非空 `filename` 产物，经 `GET /view` 原子落盘并净化保留文件名）、`error`（退出码 `2`）、`interrupted`（含 `completed == false` 且已脱离 `/queue`，退出码 `2`）、`incomplete`（继续轮询）。容忍 HTTP `502/503/504` 最多重试 5 次；连续 3 次既不在 `/history` 也不在 `/queue` 则提前报错退出。
- **`POST /queue` / `POST /interrupt` / `POST /free`**：删排队 `{"delete": [id]}`、定向中断 `{"prompt_id": id}`、释显存 `{"unload_models": true, "free_memory": true}`（`free --keep-models` 时 `unload_models: false`）。

---

## 五、生产级可靠性与 `--auto-fix-paths` 权威边界

1. **预生成 `prompt_id` 防僵尸任务**：`POST /prompt` 前先生成 UUID；往返中不强行断连，拿到确认或超时后用该 ID 调 `cancel`。
2. **三级 + TOCTOU 防竞态取消**（`comfy_ctl.py cancel`）：
   - **Tier 0（若装有 `ComfyUI-Henjicc`）**：优先 `POST /henjicc/ps/jobs/{id}/cancel`（`prompt_queue.mutex` 服务端真正原子取消）；
   - **Tier 1（原生 Jobs API）**：尝试 `POST /api/jobs/{id}/cancel`；遇 404/405/409/500/501 或 200 但 `cancelled: false` 时降级；
   - **Tier 2（全版本兜底）**：查 `GET /queue` → 若在 `pending`，发 `POST /queue {"delete": [id]}` → **再次查 `GET /queue`** 防删除落地前恰好进入 `running` 的 TOCTOU 竞态 → 若已在 `running`，补发定向 `POST /interrupt {"prompt_id": id}`。
3. **防污染输出目录**：`--no-save` 仅在内存中将 `SaveImage` 改为 `PreviewImage`（删 `filename_prefix`），从 `/view?type=temp` 落盘，不影响 `SaveVideo` 等视频输出节点。
4. **`--auto-fix-paths` 两级安全匹配边界**（`validate` / `run` / `fetch-template` / `read-workflow` / `ui-to-api` 通用）：
   - **Level 1 `exact_path`（置信度 `1.0`）**：跨平台分隔符归一化与大小写无关路径匹配；跨子目录唯一 basename 匹配**仅限模型字段或原值不含子目录**（防止 `LoadImage` 错换不同子目录同名图片）。
   - **Level 2 `variant_match`（置信度 `0.85~0.99`）**：**仅对模型/权重文件字段启用**；剥离量化/精度/格式/rank 修饰词后，要求**核心词元集合严格相等（`val_core == opt_core`）**，拒绝仅剩单个泛用词或纯数字的匹配（放行 `t5xxl`/`umt5xxl`/`ae` 等专有单核心词），并叠加**硬区分词纵深护栏**——严禁跨参数规模（`1.3B/4B/5B/9B/14B`）、跨任务模式（`t2v/i2v/fl2v/edit/inpaint/control/high_noise/low_noise`）、跨大版本（`2.1/2.2`）或跨架构误替换。未自动匹配时，由 `similar_options` 供 Agent 决策。

---

## 六、新版本工作流图特性、校验报告字段与退出码契约

- **图特性与 V3 Schema**：
  - `ui-to-api` 完整处理 `SetNode`/`GetNode`/`easy setNode`/`easy getNode` 无线透传、`Reroute`/`Reroute (rgthree)`/`PrimitiveNode` 展开、Mute（`mode=2`）与 Bypass（`mode=4`）透传，并在展平后自动裁剪无法到达输出节点的孤立草稿节点；
  - **Subgraph（2025–2026 官方模板）**：按 `name + type` 映射外层包装节点与 `definitions.subgraphs[*]` 端口，结合 `linkIds` 反查 `origin_id == -10` 连线，同时兼容 `proxyWidgets` 与无 `proxyWidgets` 时的外层 `widgets_values`，端口歧义/类型冲突时明确告警；
  - **V3 控件**：兼容 `COMFY_DYNAMICCOMBO_V3`、`COMFY_DYNAMICGROUP_V3`、`COMFY_AUTOGROW_V3`、`CustomCombo`、`IMAGECOMPARE`（纯展示豁免必填）以及 `required + hidden` / `forceInput: true` 严格跳过 `widgets_values` 消费。
- **`validate` 报告字段**（全为空时 `valid: true`）：`missing_nodes`、`missing_required`、`invalid_combos`（附 `suggested_fix` 与 `similar_options`）、`invalid_values`、`broken_links`（含 `output_slot_out_of_range`）、`type_mismatches`（兼容 `*`、`COMBO/STRING`、`INT→FLOAT`、`COMFY_MATCHTYPE_V3`）、`auto_fixed`。
- **退出码契约**：
  - `0`：CLI 正常完成并输出 JSON 至 `stdout`（`validate` 看 `valid`，`extract-png` 看 `ok` 与 `format`）；
  - `1`：参数错误、网络/鉴权失败、预检阻断、磁盘不足、下载校验失败或 `wait` 超时（`{"ok": false, "error": "..."}` 在 `stderr`）；
  - **`2`**：`run` / `wait` 的服务端任务以 `status: "error"` 或 `"interrupted"` 终止（完整诊断 JSON 在 `stdout`）。

---

## 七、离线与端点不可达降级契约（`--offline`）

当本机无运行中 ComfyUI 服务，或目标端点返回 `Connection refused` / `HTTP 502` / 超时时，以下只读、格式转换、静态预检与预演命令支持**自动或显式 `--offline` 降级**（基于本机档案、本地安装扫描、`--comfy-root`、`--models-dir`、`extra_model_paths.yaml` 及本地缓存运行）。离线输出统一标明 `mode: "offline_*"`、`online_verified: false` 以及待服务上线后复核的 `unverified_online_checks`。

| 命令与离线参数 | 触发方式 | 离线核验内容（本地事实） | 标为 `unverified_online_checks` 的项 |
|---|---|---|---|
| `probe --discover-local` | 显式发现 | 本机 Portable / Desktop 2.0 / Conda / venv 根目录、Python、`models/`、`extra_model_paths.yaml` 与启动提示 | 在线 ComfyUI 版本、实时 GPU/VRAM 占用、队列与运行时插件状态 |
| `models --offline [--models-dir "<目录>"]` | 无在线服务自动降级或显式 `--offline` | 扫描本机 `models/` 与 `extra_model_paths.yaml`（含 Desktop 2.0 共享库）各分类权重列表 | 服务端 `/api/models/{folder}` 实时视图与自定义 Loader 额外注册目录 |
| `ui-to-api <ui.json> --out <api.json> [--auto-fix-paths] [--offline --models-dir "<目录>"]` | 无在线服务自动降级或显式 `--offline` | Subgraph 展平、无线/Reroute/Mute/Bypass 透传、孤立节点裁剪、基于内置核心节点与缓存 schema 的控件解包及离线模型路径修正 | 未缓存第三方自定义节点的真实 V1/V3 控件布局与动态端口 |
| `validate <api.json> [--auto-fix-paths] [--write-fixed <路径>] [--offline --models-dir "<目录>"]` | 无在线服务自动降级或显式 `--offline` | 图连通性、`broken_links`、内置核心节点/缓存 schema 必填项与类型检查、基于本机磁盘的模型路径与变体匹配 | 服务端未缓存自定义节点是否存在（完整 `missing_nodes`）、动态 COMBO 枚举及非核心节点端口类型 |
| `node <ClassName> --offline` | 无在线服务自动降级或显式 `--offline` | 查询内置核心节点与本地映射缓存的精简输入/输出 schema | 服务端实时 `/object_info/{class}`（含自定义节点最新字段与实时文件枚举） |
| `custom-nodes env --offline [--comfy-root "<目录>"]` | 无在线服务自动降级或显式 `--offline` | 本机 ComfyUI 根目录、`custom_nodes/` 磁盘目录清单、Python 解释器、`git`/`uv` 与镜像配置 | 在线 ComfyUI-Manager 版本、`/customnode/installed` 与 `ComfyUI-Henjicc` 导入失败清单 |
| `custom-nodes lookup <Class...> [--from-workflow <api.json>] [--offline]` | 默认离线查表（缓存/CDN），`--from-workflow` 支持 `--offline` | 四级匹配（`exact` / `bare_name` / `pattern` / `substring`）反查节点归属仓库；离线提取工作流中非核心候选节点 | 服务端当前精确 `missing_nodes` 列表（需线上 `/object_info` 核实） |
| `custom-nodes install <目标> --dry-run --offline [--comfy-root "<目录>"] [--python "<路径>"]` | 显式 `--dry-run --offline` | 预览克隆/ZIP 地址、目标 `custom_nodes/` 目录、PyTorch/CUDA 核保护过滤与 `install.py` 跳过策略 | Manager 远端安装模式可用性与重启后在线加载结果 |
| `restart --dry-run --offline` | 显式 `--dry-run --offline` | 读取本机档案 `relaunch_cmd` 与已发现部署形态，预览拉起/重启策略与安全提示 | 在线队列忙碌状态、Manager `/manager/reboot` 可用性与 `boot_id` 变更复核 |

- **离线 `--auto-fix-paths` 边界铁律（与在线模式 100% 一致）**：离线模式下启用 `--auto-fix-paths` 严格沿用第五节完全相同的 **Level 1 `exact_path` + Level 2 `variant_match`** 两级安全护栏（去量化词后核词元严格相等 + 规模/模式/版本硬区分词防跨架构误配），**绝不修改任何非模型字段**（如提示词文本、采样数值、`LoadImage` 图像文件名等）；未达高置信度匹配时仅给出 `similar_options`，严禁绕过 CLI 手写临时脚本破坏该边界。
