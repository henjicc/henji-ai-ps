---
name: comfyui-control
version: "1.6.0"
display_name: "ComfyUI 控制器"
display_name_en: "ComfyUI Controller"
description: >-
  面向 AI Agent 的通用全自动 ComfyUI 操控技能（适用任意系统、显卡与全球/国内网络环境）。凡是用户要求用
  ComfyUI 进行文生图(T2I)、图生图(I2I)、图片编辑/局部重绘(Inpaint)/扩图(Outpaint)/抠图/超分放大(Upscale)、
  ControlNet/LoRA 控图、文生视频(T2V)/图生视频(I2V)/首尾帧视频(FLF2V)/参考生视频(R2V 主体一致/动作迁移/对口型)、
  音频/3D 生成、模糊愿望小白智能推荐、批量出图、PNG 原图反扒工作流、UI 转 API、复用本地/官方/精选/社区工作流、
  搜索下载模型、缺失自定义节点排查与国内加速安全安装、受控重启、报错排障、队列管理、释放显存或视频抽帧验收时，立即启用本技能。
description_zh: >-
  面向 AI Agent 的通用全自动 ComfyUI 操控技能，适用任意系统、显卡与国内外网络环境。支持文生图、图生图、修图/重绘/扩图/抠图/超分、
  文生视频/图生视频/首尾帧/参考生视频与音频/3D，内置小白零门槛智能推荐、PNG 反扒与 UI 转 API、魔搭/HF-Mirror 高速下载、
  缺失自定义节点国内加速安装（含 PyTorch/CUDA 核保护）、受控重启及视频抽帧验收。
description_en: >-
  Universal autonomous ComfyUI controller skill for AI Agents across all operating systems, GPUs, and global or China networks.
  Supports T2I, I2I, image editing/inpaint/outpaint/rembg/upscale, T2V/I2V/FLF2V/R2V video, audio/3D, beginner-friendly smart workflow
  recommendation, PNG extraction & UI-to-API conversion, fast ModelScope/HF-Mirror model downloads, safe custom-node lookup & domestic-accelerated
  installation with PyTorch/CUDA protection, controlled restarts, and FFmpeg frame QA.
metadata:
  version: "1.6.0"
---

# ComfyUI 全自动操控指南（v1.6.0）

通过零依赖 Python CLI（[`scripts/comfy_ctl.py`](./scripts/comfy_ctl.py)）以无头 HTTP API 操控任意本地、局域网或远程 ComfyUI。

## 自主权与硬红线分层

- **硬红线（仅安全与正确性底线，必须严守）**：
  1. **以线上实测为准**：文档与脚本只是加速器，不是牢笼；凡与目标 ComfyUI 接口或 `/object_info` 实测不符，一律以实测为准。
  2. **安全与防损**：严禁写入或泄漏凭据；装依赖严禁破坏已有 PyTorch/CUDA 环境，默认不盲跑第三方 `install.py`；严禁盲杀未知外部启动器托管的 ComfyUI 进程；数 GB 大模型下载、第三方自定义节点安装或服务重启，未获用户授权前先用 `--dry-run` 或清晰列出体积与改动请求确认；严禁调用 ComfyUI-Manager 的 `/customnode/getlist`（会同步 `git fetch` 阻塞服务数分钟）。
  3. **非必要不擅自重新生成（尤其视频与长耗时任务）**：生成完成后先交付当前成品并附视觉/抽帧验收结论；若存在轻微瑕疵、风格微差或可进一步提升，**只向用户客观说明并给出具体改进与重跑建议，未经用户明确要求不得擅自重新生成**。仅在硬性失败或完全不可用（报错/空文件/损坏/纯黑纯灰全花屏）且明确可修根因时，才允许自动修复重试 1 次。
- **自主发挥区（充分释放 Agent 智能，禁止僵化照搬）**：
  1. **工具与资源皆为可选加速器**：`comfy_ctl.py`、`ComfyUI-Henjicc` 增强桥接、精选工作流目录均非硬绑定；遇脚本未覆盖的新模型、新节点或边缘报错，自主用 `node <Class>` / 短脚本 / 直调 HTTP 破局。
  2. **按用户熟练度与意图灵活应变**：用户只提模糊愿望（如“帮我生成一段视频”）时走小白零门槛推荐（静默盘点 → 零下载复用 → 否则给通俗 2 选 1 附体积再执行）；用户已指定工作流/模型/参数时直接高效落地；复杂创意需求自主多步编排（如文生图 → 精修 → 图生视频 → 抽帧验收并按需提出改进建议），参数与提示词依画面意图和硬件实况自主拿捏，不必死背静态表。

---

## 运行约定

- **Python 环境**：Python 3.9+ 标准库零依赖；Windows 用 `python`，macOS/Linux 优先 `python3`（下文简写 `python`）。
- **地址发现与环境变量**：
  - 地址优先级：`--url` > `$COMFYUI_URL` > 本机档案 > 常用端口 `8188 / 8000 / 8189`；
  - 鉴权：`COMFYUI_TOKEN`（或 `COMFYUI_API_KEY`），自动注入 `Authorization: Bearer`；
  - 持久化目录：`COMFYUI_CONTROL_HOME`（默认 `~/.comfyui-control`，存放本机档案、节点映射缓存与便携 FFmpeg）。
- **退出码契约**：
  - `0`：CLI 正常结束（`validate` / `extract-png` 需检查输出 JSON 的 `valid` / `ok`）；
  - `1`：参数、网络、鉴权、预检、磁盘或超时失败（错误 JSON 在 `stderr`）；
  - **`2`**：`run` / `wait` 服务端任务以 `status: "error"` 或 `"interrupted"` 终止（完整报错报告在 `stdout`，可直接解析排错）。

---

## 核心决策原则

1. **走 API 不点画布，禁拉全量 `/object_info`**：统一走无头 HTTP API；按需用 `models`、`search-nodes`、`node <Class>` 查询，绝不把全量 schema 塞进上下文。
2. **本机档案先读后探，跨更新保留**：档案存于 `~/.comfyui-control/machine-profile.json`（技能目录外、条数硬上限防膨胀，严禁写凭据）；先 `profile show` 检查端点与 `corrupted`，首次或失联再 `probe --save-profile`；支持持久化 `--models-dir` / `--comfy-root` / `--python-exe` / `--template-dir` / `--pip-mirror` / `--git-mirror` / `--relaunch-cmd`。
3. **服务不可达 / 502 / 离线降级闭环**：当 `probe` 显示无运行中 ComfyUI 服务或端点返回 502/超时时：① 先用 `probe --discover-local` 或 `custom-nodes env --offline` 扫描本机已安装的 ComfyUI 根目录与启动方式，若任务必须真正生图/出片且获授权则引导用户启动或按本机配置恢复服务；② 对**无需跑图的任务**（UI 转 API、核对本机模型有/缺、工作流预检与路径修正、查询核心节点、反查自定义节点包、`--dry-run` 预演），**优先直接调用 CLI 内置 `--offline` 降级能力**（`ui-to-api --offline`、`models --offline --models-dir`、`validate --offline --auto-fix-paths --write-fixed`、`node <Class> --offline`、`custom-nodes env --offline`、`custom-nodes lookup`、`custom-nodes install ... --dry-run`、`restart --dry-run`），**切勿弃用 CLI 写临时脚本破坏 `--auto-fix-paths` 仅修模型字段的边界**；报告中须如实标明 `mode: "offline_*"` 与仍待线上 `/object_info` 复核的项。
4. **小白推荐与工作流灵活获取**：模糊意图先用 `recommend` 聚合盘点本机已装模型、配方、工作流与模板；具体获取可在 `PNG 反扒 / 本地与自建目录 / 官方模板 / 精选目录 curated / 魔搭与社区 JSON / 最小骨架` 中择优复用（不设死顺序，能复用不手写复杂现代图）。
5. **可选增强桥接 `ComfyUI-Henjicc`（非强制）**：未装时全量功能自动走原生 API 无感降级；检测到服务端已装时自动解锁精准 GPU 遥测、真实目录只读探测与服务端原子取消。用户想在 Photoshop 里直接用某个工作流时，按 [api-and-compatibility.md](./references/api-and-compatibility.md) 的“让工作流出现在 Photoshop”搭建。
6. **静态预检与 `--auto-fix-paths` 边界**：`validate` 检查 `missing_nodes`、`missing_required`、`invalid_combos`、`invalid_values`、`broken_links`（含槽位越界）与 `type_mismatches`；`--auto-fix-paths`（在线与离线一致）仅做 `exact_path` 与模型 `variant_match`（去量化词后核词元严格相等 + 规模/模式/版本护栏），防跨架构误配且绝不修改非模型字段。
7. **硬件归属区分与三层定参**：读 `probe` 的 `vram_comfyui_held_gib` / `vram_other_apps_gib` / `vram_effective_available_gib` / `other_gpu_processes` 与 `ram.*`（留意端口转发归属、多卡与 WDDM/统一内存不跨池相加），结合 RAM Offload 与 `VAEDecodeTiled` 评估；按「未指定自主定参 / 已指定尽力达成 / 物理不可达预警给替代」灵活决策。
8. **自定义节点安全安装与受控重启**：优先纯 `comfy-core` 或本机已有节点替代；确需安装走 `env → lookup → install --dry-run` → 确认后装 → `restart --wait --verify-node`；内置国内镜像、PyTorch/CUDA 核保护、Zip-Slip 防护与 `install.py` 默认跳过，队列忙碌默认拦重启并用 `boot_id` 验活。
9. **分场景提示词、网络择源与视觉验收（先交成品再建议重跑）**：依意图确定性与工作流类型写提示词，留意工作流内置扩写节点防“双重改写”；国内优先魔搭 → HF-Mirror，海外直连 HF（`download` 断点续传 + 磁盘预检 + 拦截 HTML/LFS 假文件）；试错加 `--no-save`，交付前核验产物非空（图看图、视频 `ffmpeg extract-frames --auto-install` 抽帧验收）；**非硬性故障不擅自重跑（特别是视频），有问题先交成品并给重跑建议，待用户确认后再执行**。

---

## 标准命令速查

### 1. 档案、探测与智能推荐（小白/模糊意图一步起手）

```bash
python "<SKILL_DIR>/scripts/comfy_ctl.py" profile show

# 装有 ComfyUI-Henjicc 时自动解锁精准 GPU 遥测与真实目录探测；服务未启动或 502 时可离线定位本机部署
python "<SKILL_DIR>/scripts/comfy_ctl.py" probe --save-profile --disk-path "<可选模型目录>"
python "<SKILL_DIR>/scripts/comfy_ctl.py" probe --discover-local

# 小白/模糊意图一步盘点（另支持 image/video 等常见别名及 --include-cloud）
python "<SKILL_DIR>/scripts/comfy_ctl.py" recommend --task <t2i|i2i|edit|inpaint|outpaint|upscale|rembg|t2v|i2v|flf2v|r2v|v2v|lipsync|audio|3d> --url <URL>

# 持久化本机偏好（另支持 --comfy-root / --python-exe / --git-mirror / --relaunch-cmd）
python "<SKILL_DIR>/scripts/comfy_ctl.py" profile set --models-dir "<路径>" --download-source modelscope --template-dir "<自建模板目录>" --pip-mirror auto
python "<SKILL_DIR>/scripts/comfy_ctl.py" profile add-quirk "VAE 需 Tiled 防 OOM"
```

### 2. 工作流获取与转换（灵活择优，不设死顺序）

```bash
# PNG 反扒（看 ok 与 format："api" 直接用，"ui" 再接 ui-to-api）
python "<SKILL_DIR>/scripts/comfy_ctl.py" extract-png ./sample.png --out ./wf.json

# 本机已存工作流（兼容子目录与中文名）
python "<SKILL_DIR>/scripts/comfy_ctl.py" workflows --url <URL> --filter <关键词>
python "<SKILL_DIR>/scripts/comfy_ctl.py" read-workflow "<名>" --url <URL> --to-api ./wf.api.json --auto-fix-paths

# 官方 700+ 模板（--local-only 排除付费云端模板，自动展平 Subgraph）
python "<SKILL_DIR>/scripts/comfy_ctl.py" templates --url <URL> --local-only --filter <关键词>
python "<SKILL_DIR>/scripts/comfy_ctl.py" fetch-template <模板名> --url <URL> --to-api ./wf.api.json --auto-fix-paths

# 可选 2026 精选工作流（CDN 优先 + 官网/GitHub 兜底，含 ModelScope 权重直链）
python "<SKILL_DIR>/scripts/comfy_ctl.py" curated list --url <URL>
python "<SKILL_DIR>/scripts/comfy_ctl.py" curated fetch <id> --url <URL> --out ./wf.api.json --auto-fix-paths

# 魔搭仓库直接检索工作流 JSON / 社区 UI JSON 转 API（兼容 V3 与无线节点；无在线服务时自动降级或显式加 --offline --models-dir "<目录>"）
python "<SKILL_DIR>/scripts/comfy_ctl.py" ms-files <owner>/<repo> --workflows-only
python "<SKILL_DIR>/scripts/comfy_ctl.py" ui-to-api ./community.ui.json --out ./wf.api.json --auto-fix-paths
```

### 3. 查/下模型

```bash
python "<SKILL_DIR>/scripts/comfy_ctl.py" models --url <URL> --kind unet --filter <关键词>   # --kind all 全量盘点
# 无在线服务时自动离线扫盘（含 extra_model_paths.yaml），也可显式指定离线与目录
python "<SKILL_DIR>/scripts/comfy_ctl.py" models --kind checkpoint --offline --models-dir "<目录>"
python "<SKILL_DIR>/scripts/comfy_ctl.py" ms-search "Wan2.2 ComfyUI"
python "<SKILL_DIR>/scripts/comfy_ctl.py" ms-files Comfy-Org/Wan_2.2_ComfyUI_Repackaged --filter fp8
python "<SKILL_DIR>/scripts/comfy_ctl.py" download "<直链URL>" --dest "<模型目录>/<子目录>/<文件名>"
```

### 4. 预检、执行与异步回收

```bash
# 静态预检并可选落盘修正后的 API JSON（支持 --url <URL> 或 --offline --models-dir "<目录>"，离线同样严守模型字段边界）
python "<SKILL_DIR>/scripts/comfy_ctl.py" validate ./wf.api.json --auto-fix-paths --write-fixed ./wf.fixed.api.json

# 图像/短任务（纯文本优先 --set-str 防 JSON 解析；--upload 固定 overwrite=False；确认兼容需绕过误报时可加 --skip-validate）
python "<SKILL_DIR>/scripts/comfy_ctl.py" run ./wf.api.json --url <URL> \
  --set-str <ID>.text="..." --set <ID>.steps=20 \
  --upload <ID>.image=./input.png --auto-fix-paths --random-seed --no-save --out-dir ./comfy-out

# 视频/长任务：异步提交 + 分段等待回收（超时先查 queue 或继续 wait，绝不盲目重复 run）
python "<SKILL_DIR>/scripts/comfy_ctl.py" run ./video.api.json --url <URL> --auto-fix-paths --random-seed --free-before --async
python "<SKILL_DIR>/scripts/comfy_ctl.py" wait <prompt_id> --url <URL> --timeout 1800 --out-dir ./comfy-out

# 跑通高频模板后可沉淀简短配方（LRU 上限 15 条）
python "<SKILL_DIR>/scripts/comfy_ctl.py" profile save-recipe --id <id> --task "<任务>" --workflow "<模板或路径>" --notes "<参数>"
```

### 5. 自定义节点排查、国内加速安装与受控重启（可选，优先原生核心节点）

```bash
# 探测 Manager / ComfyUI-Henjicc / 本机 Python 与目录（绝不调阻塞的 /customnode/getlist；离线支持 --offline --comfy-root）
python "<SKILL_DIR>/scripts/comfy_ctl.py" custom-nodes env --url <URL>
python "<SKILL_DIR>/scripts/comfy_ctl.py" custom-nodes env --offline --comfy-root "<目录>"

# 反查缺失节点归属仓库（四级匹配：exact → 去前缀/版本后缀裸名 bare_name → 正则 → 子串，如 ImageScaleByAspectRatio；支持 --from-workflow --offline）
python "<SKILL_DIR>/scripts/comfy_ctl.py" custom-nodes lookup <ClassName...> --url <URL>

# 先 --dry-run 预览并获授权再安装（支持 --mode / --comfy-root / --python / --git-mirror / --pip-mirror / --proxy / --no-deps / --run-install-script / --restart / --offline）
# 内置 PyTorch/CUDA 核保护与 Zip-Slip 防护；传 comfyui-henjicc 时优先走 CNB 高并发 ZIP 免 Git
python "<SKILL_DIR>/scripts/comfy_ctl.py" custom-nodes install <repo_url|zip_url|comfyui-henjicc> --url <URL> --dry-run   # 离线预演：--dry-run --offline

# 受控重启（支持 --dry-run / --offline / --force；队列忙碌默认拦截，优先 Manager /manager/reboot + boot_id 复核，无 Manager 且无 --relaunch-cmd 绝不盲杀）
python "<SKILL_DIR>/scripts/comfy_ctl.py" restart --url <URL> --wait --verify-node <ClassName>
python "<SKILL_DIR>/scripts/comfy_ctl.py" restart --dry-run --offline
```

### 6. 队列、取消、显存、FFmpeg 与节点查 Schema

```bash
python "<SKILL_DIR>/scripts/comfy_ctl.py" queue --url <URL>
python "<SKILL_DIR>/scripts/comfy_ctl.py" cancel <prompt_id> --url <URL>        # 有 ComfyUI-Henjicc 自动服务端原子取消，原生降级两级+TOCTOU
python "<SKILL_DIR>/scripts/comfy_ctl.py" free --url <URL>                      # 加 --keep-models 仅清缓存不卸模型
python "<SKILL_DIR>/scripts/comfy_ctl.py" upload ./ref.png --url <URL>          # 默认 overwrite=True；防覆写加 --no-overwrite
python "<SKILL_DIR>/scripts/comfy_ctl.py" ffmpeg ensure                         # 装入 ~/.comfyui-control/bin/；海外可加 --mirror pypi
python "<SKILL_DIR>/scripts/comfy_ctl.py" ffmpeg info ./clip.mp4
python "<SKILL_DIR>/scripts/comfy_ctl.py" ffmpeg extract-frames ./clip.mp4 --out-dir ./qa --count 5 --max-width 960 --auto-install
# --count / --fps / --timestamps 三者互斥；提取无损参考帧或尾帧接力加 --format png 且不加 --max-width
python "<SKILL_DIR>/scripts/comfy_ctl.py" search-nodes <关键词> --url <URL>
python "<SKILL_DIR>/scripts/comfy_ctl.py" node <ClassName> --url <URL>
python "<SKILL_DIR>/scripts/comfy_ctl.py" node <ClassName> --offline            # 离线查内置核心节点与缓存映射
python "<SKILL_DIR>/scripts/comfy_ctl.py" --version
```

---

## 按需查阅手册（渐进式加载）

| 遇到以下场景 | 按需读取 |
|---|---|
| 5 级改写强度、内置扩写防双重改写、图级负向词判定及全模态差异化提示词写法 | [references/prompting-by-workflow.md](./references/prompting-by-workflow.md) |
| 小白推荐、精选 2026 目录、自定义节点国内加速安全安装、魔搭/HF-Mirror 下载与目录映射 | [references/sourcing-workflows-and-models.md](./references/sourcing-workflows-and-models.md) |
| 全模态路由、2026 主流模型参数与 Latent 通道表、视频帧数公式、长视频尾帧接力与最小骨架 | [references/multimodal-scenarios.md](./references/multimodal-scenarios.md) |
| 报错排查（提交/运行/连接/502 离线降级/取消/退出码 `2`）、OOM 与 WDDM/UMA 归属判断、8 大静默陷阱 | [references/troubleshooting-and-experience.md](./references/troubleshooting-and-experience.md) |
| 原生/Manager/`ComfyUI-Henjicc` 端点兼容矩阵、把工作流接入 Photoshop（PS 输入/输出/选项节点）、`--offline` 降级契约、V3/Subgraph/无线节点与 `--auto-fix-paths` 边界 | [references/api-and-compatibility.md](./references/api-and-compatibility.md) |
| 查看各版本功能演进与兼容性变更记录 | [CHANGELOG.md](./CHANGELOG.md) |
