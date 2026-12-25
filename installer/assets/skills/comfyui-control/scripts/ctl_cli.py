"""命令行参数解析器（argparse）与 CLI 主入口调度。"""

from __future__ import annotations

import argparse
import json
import sys

from ctl_constants import ComfyError, MODEL_LOADER_MAP, PIP_MIRROR_CHOICES, SKILL_NAME, SKILL_VERSION
from ctl_profile import cmd_profile
from ctl_schema_and_matching import cmd_models, cmd_node, cmd_search_nodes, cmd_validate
from ctl_workflow_convert import (
    cmd_extract_png,
    cmd_fetch_template,
    cmd_read_workflow,
    cmd_templates,
    cmd_ui_to_api,
    cmd_workflows,
)
from ctl_hardware_and_bridge import cmd_probe
from ctl_execution import cmd_cancel, cmd_free, cmd_queue, cmd_run, cmd_upload, cmd_wait
from ctl_sourcing import (
    CANONICAL_TASKS,
    cmd_curated,
    cmd_download,
    cmd_ms_files,
    cmd_ms_search,
    cmd_recommend,
)
from ctl_ffmpeg_tools import cmd_ffmpeg
from ctl_custom_nodes import cmd_custom_nodes, cmd_restart


class _OrderedPatchAction(argparse.Action):
    """保持 --set 与 --set-str 在命令行中的真实出现顺序。"""

    def __init__(self, option_strings, dest, force_str: bool = False, **kwargs):
        self.force_str = force_str
        super().__init__(option_strings, dest, **kwargs)

    def __call__(self, parser, namespace, values, option_string=None):
        items = getattr(namespace, self.dest, None)
        if items is None:
            items = []
            setattr(namespace, self.dest, items)
        items.append((self.force_str, values))


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=f"面向 AI Agent 的零依赖 ComfyUI 全自动控制 CLI (v{SKILL_VERSION})")
    p.add_argument("--version", action="store_true", help="输出技能名称与版本号")
    sub = p.add_subparsers(dest="cmd")

    def add_url(sp: argparse.ArgumentParser) -> None:
        sp.add_argument("--url", help="ComfyUI 服务地址（默认按 $COMFYUI_URL -> 本机档案 -> 常用端口自动发现）")

    sp_probe = sub.add_parser("probe", help="探活并获取版本、GPU/VRAM、内存、磁盘余量、动态加载预算与特性")
    add_url(sp_probe)
    sp_probe.add_argument("--disk-path", help="可选：指定要探测剩余空间的目录（如模型目录）")
    sp_probe.add_argument("--save-profile", action="store_true", help="将探测到的地址与硬件摘要记入 ~/.comfyui-control/machine-profile.json")
    sp_probe.add_argument("--discover-local", action="store_true", help="离线扫描本机已安装的 ComfyUI 目录、模型目录与启动提示")
    sp_probe.set_defaults(func=cmd_probe)

    sp_prof = sub.add_parser("profile", help="读写跨更新持久化的本机环境档案（~/.comfyui-control/machine-profile.json）")
    psub = sp_prof.add_subparsers(dest="profile_cmd", required=True)
    psub.add_parser("show", help="查看当前本机档案").set_defaults(func=cmd_profile)
    psub.add_parser("reset", help="重置清空本机档案").set_defaults(func=cmd_profile)

    sp_pset = psub.add_parser("set", help="更新本机路径与偏好")
    sp_pset.add_argument("--url", help="记录常用 ComfyUI 服务地址")
    sp_pset.add_argument("--note", help="该端点简短备注")
    sp_pset.add_argument("--comfy-root", help="ComfyUI 根目录路径")
    sp_pset.add_argument("--models-dir", help="主模型目录路径")
    sp_pset.add_argument("--python-exe", help="ComfyUI 使用的 Python 可执行文件路径")
    sp_pset.add_argument("--extra-models-dir", action="append", help="额外共享模型目录（可重复传）")
    sp_pset.add_argument("--template-dir", action="append", help="自定义本地工作流/模板目录（可重复传，上限 6 个）")
    sp_pset.add_argument("--download-source", choices=["modelscope", "hf-mirror", "huggingface"], help="首选模型下载源")
    sp_pset.add_argument("--preferred-quant", help="本机推荐精度档位（如 fp8 / bf16 / gguf-q4）")
    sp_pset.add_argument("--default-out-dir", help="默认产物下载目录")
    sp_pset.add_argument("--pip-mirror", choices=list(PIP_MIRROR_CHOICES), help="首选 PyPI 镜像源（auto/tsinghua/aliyun/pypi）")
    sp_pset.add_argument("--git-mirror", help="Git 加速镜像前缀（如 https://gh-proxy.org/；传空串 \"\" 清空）")
    sp_pset.add_argument("--relaunch-cmd", help="无 ComfyUI-Manager 时使用的受控重启命令（传空串 \"\" 清空）")
    sp_pset.set_defaults(func=cmd_profile)

    sp_paq = psub.add_parser("add-quirk", help="记录一条本机避坑备忘（上限 10 条防膨胀）")
    sp_paq.add_argument("note", help="简短备忘（<=160字）")
    sp_paq.set_defaults(func=cmd_profile)

    sp_prq = psub.add_parser("remove-quirk", help="按索引删除一条本机备忘")
    sp_prq.add_argument("index", type=int, help="0 开始的索引")
    sp_prq.set_defaults(func=cmd_profile)

    sp_prec = psub.add_parser("save-recipe", help="保存一条已跑通任务配方摘要（LRU 上限 15 条）")
    sp_prec.add_argument("--id", required=True, help="配方短标识（如 t2i-zimage）")
    sp_prec.add_argument("--task", required=True, help="适用任务（如 文生图 / 图生视频）")
    sp_prec.add_argument("--workflow", required=True, help="模板名或本地工作流路径")
    sp_prec.add_argument("--notes", default="", help="关键参数或注意项")
    sp_prec.set_defaults(func=cmd_profile)

    sp_models = sub.add_parser("models", help="按类别列出服务端已安装的本地模型（支持离线目录扫描）")
    add_url(sp_models)
    sp_models.add_argument("--kind", choices=["all", *MODEL_LOADER_MAP.keys()], default="all", help="模型分类")
    sp_models.add_argument("--filter", help="大小写不敏感子串过滤")
    sp_models.add_argument("--offline", action="store_true", help="强制离线模式：直接扫描本机模型目录而不连接 ComfyUI 服务")
    sp_models.add_argument("--models-dir", help="离线/本地扫描时显式指定 models 目录路径")
    sp_models.add_argument("--comfy-root", help="离线/本地扫描时显式指定 ComfyUI 根目录路径")
    sp_models.set_defaults(func=cmd_models)

    sp_wf = sub.add_parser("workflows", help="列出或直接读取服务端已保存的用户工作流")
    add_url(sp_wf)
    sp_wf.add_argument("--filter", help="文件名过滤关键词")
    sp_wf.add_argument("--limit", type=int, default=60, help="最多返回条数")
    sp_wf.add_argument("--read", help="直接读取指定工作流名（等价于 read-workflow）")
    sp_wf.add_argument("--out", help="配合 --read：保存原始工作流 JSON 到路径")
    sp_wf.add_argument("--to-api", help="配合 --read：直接转为可执行 API JSON 并校验")
    sp_wf.add_argument("--auto-fix-paths", action="store_true", help="配合 --read --to-api：自动修正路径与同家族量化变体")
    sp_wf.add_argument("--show", action="store_true", help="配合 --read：在输出中包含完整 JSON 内容")
    sp_wf.set_defaults(func=cmd_workflows)

    sp_rwf = sub.add_parser("read-workflow", help="读取服务端已保存工作流内容，并可选一键转为 API JSON")
    add_url(sp_rwf)
    sp_rwf.add_argument("name", help="工作流名或相对路径（由 workflows 命令查得，支持中文与子目录）")
    sp_rwf.add_argument("--out", help="可选：保存原始 JSON 到指定路径")
    sp_rwf.add_argument("--to-api", help="可选：转为可执行 API JSON 并校验")
    sp_rwf.add_argument("--auto-fix-paths", action="store_true", help="配合 --to-api：自动修正路径与同家族量化变体")
    sp_rwf.add_argument("--show", action="store_true", help="在输出 JSON 的 content 字段中返回完整内容")
    sp_rwf.set_defaults(func=cmd_read_workflow)

    sp_tpl = sub.add_parser("templates", help="搜索 ComfyUI 内置 700+ 官方工作流模板")
    add_url(sp_tpl)
    sp_tpl.add_argument("--filter", help="多关键词过滤（空格分隔，如 'wan i2v' 或 'flux edit'）")
    sp_tpl.add_argument("--category", help="按分类过滤（如 Image / Video / Image Tools / Video Tools / Audio / 3D）")
    sp_tpl.add_argument("--local-only", action="store_true", help="排除需付费 API 的云端模板（api_*），仅保留纯本地开源模板")
    sp_tpl.add_argument("--limit", type=int, default=30, help="最多返回条数")
    sp_tpl.set_defaults(func=cmd_templates)

    sp_fetch = sub.add_parser("fetch-template", help="拉取官方模板、提取模型依赖清单并可选一键转为 API JSON")
    add_url(sp_fetch)
    sp_fetch.add_argument("name", help="模板精确 name（由 templates 命令查得）")
    sp_fetch.add_argument("--out", help="可选：保存原始 UI 模板 JSON 到指定路径")
    sp_fetch.add_argument("--to-api", help="可选：直接展平子图转换为可执行 API JSON 并校验")
    sp_fetch.add_argument("--auto-fix-paths", action="store_true", help="配合 --to-api：自动修正路径与同家族量化变体")
    sp_fetch.set_defaults(func=cmd_fetch_template)

    sp_u2a = sub.add_parser("ui-to-api", help="将任意 UI Workflow JSON（含 Subgraph 与 V3 节点）转为可执行 API JSON")
    add_url(sp_u2a)
    sp_u2a.add_argument("ui_workflow", help="输入 UI Workflow JSON 路径")
    sp_u2a.add_argument("--out", required=True, help="输出 API Format JSON 路径")
    sp_u2a.add_argument("--auto-fix-paths", action="store_true", help="转换后自动修正路径与同家族量化变体")
    sp_u2a.add_argument("--offline", action="store_true", help="强制离线模式：使用内置核心节点 schema 与本地模型目录转换")
    sp_u2a.add_argument("--models-dir", help="离线转换/路径修正时显式指定 models 目录路径")
    sp_u2a.add_argument("--comfy-root", help="离线转换/路径修正时显式指定 ComfyUI 根目录路径")
    sp_u2a.set_defaults(func=cmd_ui_to_api)

    sp_ms_s = sub.add_parser("ms-search", help="在魔搭 ModelScope（国内高速优先）搜索模型仓库")
    sp_ms_s.add_argument("query", help="搜索关键词（如 'Wan2.2 ComfyUI' / 'Qwen-Image' / 'z_image_turbo'）")
    sp_ms_s.add_argument("--limit", type=int, default=12, help="最多返回仓库数")
    sp_ms_s.set_defaults(func=cmd_ms_search)

    sp_ms_f = sub.add_parser("ms-files", help="列出魔搭 ModelScope 仓库内的文件体积与国内直链")
    sp_ms_f.add_argument("repo", help="仓库 ID（<owner>/<repo>，例如 Comfy-Org/z_image_turbo）")
    sp_ms_f.add_argument("--filter", help="按文件名子串过滤（如 fp8 / safetensors / vae）")
    sp_ms_f.add_argument("--workflows-only", action="store_true", help="仅保留候选工作流 .json（排除 config/tokenizer/index 等 ML 配置噪声）")
    sp_ms_f.add_argument("--revision", default="master", help="分支或标签（默认 master）")
    sp_ms_f.add_argument("--limit", type=int, default=60, help="最多返回文件数")
    sp_ms_f.set_defaults(func=cmd_ms_files)

    sp_dl = sub.add_parser("download", help="支持断点续传、原子落盘与防 HTML 错误页拦截的模型下载器")
    sp_dl.add_argument("url", help="文件直链（国内优先 ModelScope，次选 HF-Mirror）")
    sp_dl.add_argument("--dest", required=True, help="目标落盘文件路径")
    sp_dl.add_argument("--overwrite", action="store_true", help="若目标已存在是否覆盖")
    sp_dl.add_argument("--timeout", type=float, default=600.0, help="单次读取超时秒数")
    sp_dl.set_defaults(func=cmd_download)

    sp_png = sub.add_parser("extract-png", help="从 ComfyUI 生成的 PNG 中提取内嵌工作流（优先 API prompt，无 prompt 时回退 UI workflow）")
    sp_png.add_argument("png", help="ComfyUI 生成的 PNG 图片路径")
    sp_png.add_argument("--out", help="可选：将提取出的 API JSON 写入指定路径")
    sp_png.set_defaults(func=cmd_extract_png)

    sp_search = sub.add_parser("search-nodes", help="按关键词检索已安装节点类名")
    add_url(sp_search)
    sp_search.add_argument("keyword", nargs="?", default="", help="匹配关键词")
    sp_search.add_argument("--limit", type=int, default=40, help="最多返回条数")
    sp_search.set_defaults(func=cmd_search_nodes)

    sp_node = sub.add_parser("node", help="查询单个节点的精简输入输出 schema")
    add_url(sp_node)
    sp_node.add_argument("class_type", help="节点精确 class_type")
    sp_node.add_argument("--offline", action="store_true", help="强制离线模式：从内置核心节点 schema 查询")
    sp_node.set_defaults(func=cmd_node)

    sp_val = sub.add_parser("validate", help="对照线上 ComfyUI 预检 API 工作流并给出路径/变体修正建议（支持离线降级）")
    add_url(sp_val)
    sp_val.add_argument("workflow", help="API 格式工作流 JSON 路径")
    sp_val.add_argument("--auto-fix-paths", action="store_true", help="在预检中启用精确路径与同家族量化变体自动修正")
    sp_val.add_argument("--write-fixed", help="可选：将修正后的 API JSON 写入指定文件")
    sp_val.add_argument("--offline", action="store_true", help="强制离线模式：对照内置核心节点 schema 与本地模型目录静态预检")
    sp_val.add_argument("--models-dir", help="离线预检时显式指定 models 目录路径")
    sp_val.add_argument("--comfy-root", help="离线预检时显式指定 ComfyUI 根目录路径")
    sp_val.set_defaults(func=cmd_validate)

    sp_up = sub.add_parser("upload", help="上传参考图/视频/音频/蒙版至 ComfyUI input 目录")
    add_url(sp_up)
    sp_up.add_argument("file", help="本地文件路径")
    sp_up.add_argument("--subfolder", default="", help="可选子目录")
    sp_up.add_argument("--no-overwrite", action="store_true")
    sp_up.set_defaults(func=cmd_upload)

    sp_run = sub.add_parser("run", help="改参、上传、预检、提交并回收工作流产物")
    add_url(sp_run)
    sp_run.add_argument("workflow", help="API 格式工作流 JSON 路径")
    sp_run.add_argument("--set", dest="patches", action=_OrderedPatchAction, force_str=False, help="改参：<节点ID>.<字段>=<JSON或字符串>")
    sp_run.add_argument("--set-str", dest="patches", action=_OrderedPatchAction, force_str=True, help="强制按字符串改参：<节点ID>.<字段>=<文本>")
    sp_run.add_argument("--upload", action="append", help="上传并注入：<节点ID>.<字段>=<本地文件>")
    sp_run.add_argument("--auto-fix-paths", action="store_true", help="自动修正路径分隔符及同家族量化变体模型名")
    sp_run.add_argument("--random-seed", action="store_true", help="自动随机化 seed/noise_seed")
    sp_run.add_argument("--no-save", action="store_true", help="内存中将 SaveImage 改写为 PreviewImage")
    sp_run.add_argument("--free-before", action="store_true", help="队列空闲时执行前自动调用 /free")
    sp_run.add_argument("--skip-validate", action="store_true", help="跳过提交前静态预检")
    sp_run.add_argument("--async", dest="async_mode", action="store_true", help="异步提交，立即返回 prompt_id")
    sp_run.add_argument("--out-dir", default="./comfy-out", help="结果下载目录")
    sp_run.add_argument("--poll-interval", type=float, default=1.5, help="轮询间隔秒数")
    sp_run.add_argument("--timeout", type=float, default=600.0, help="最长等待秒数")
    sp_run.set_defaults(func=cmd_run)

    sp_wait = sub.add_parser("wait", help="等待指定 prompt_id 完成并下载全部输出")
    add_url(sp_wait)
    sp_wait.add_argument("prompt_id", help="目标 prompt_id")
    sp_wait.add_argument("--out-dir", default="./comfy-out", help="结果下载目录")
    sp_wait.add_argument("--poll-interval", type=float, default=1.5, help="轮询间隔秒数")
    sp_wait.add_argument("--timeout", type=float, default=600.0, help="最长等待秒数")
    sp_wait.set_defaults(func=cmd_wait)

    sp_q = sub.add_parser("queue", help="查看当前运行中与排队中的 prompt_id")
    add_url(sp_q)
    sp_q.set_defaults(func=cmd_queue)

    sp_cancel = sub.add_parser("cancel", help="安全取消排队中或运行中的任务")
    add_url(sp_cancel)
    sp_cancel.add_argument("prompt_id", help="目标 prompt_id")
    sp_cancel.set_defaults(func=cmd_cancel)

    sp_rec = sub.add_parser("recommend", help="按任务类型结合本地已装模型、有效显存与配方库一键智能推荐工作流")
    add_url(sp_rec)
    sp_rec.add_argument("--task", required=True, help=f"任务类型（{', '.join(CANONICAL_TASKS)} 或常见别名如 image/video/img2vid/remove-bg/talking/music）")
    sp_rec.add_argument("--limit", type=int, default=6, help="最多返回推荐模板数（默认 6）")
    sp_rec.add_argument("--include-cloud", action="store_true", help="包含云端付费 API 模板（默认排除）")
    sp_rec.set_defaults(func=cmd_recommend)

    sp_cur = sub.add_parser("curated", help="浏览与拉取公开 2026 精选工作流目录（配套 ModelScope 国内直链与可选服务端预检）")
    cursub = sp_cur.add_subparsers(dest="curated_cmd", required=True)

    sp_curl = cursub.add_parser("list", help="列出公开 2026 精选工作流及模型下载清单")
    add_url(sp_curl)
    sp_curl.add_argument("--filter", help="多关键词过滤（空格分隔，匹配 ID/名称/标签/模型名）")
    sp_curl.add_argument("--mode", choices=["generate", "edit"], help="按支持模式过滤（generate / edit）")
    sp_curl.add_argument("--refresh-cache", action="store_true", help="忽略本地 24h 缓存，强制重新拉取清单")
    sp_curl.set_defaults(func=cmd_curated)

    sp_curf = cursub.add_parser("fetch", help="拉取指定精选工作流 API/UI JSON，可选对照服务端预检并自动修正模型路径")
    add_url(sp_curf)
    sp_curf.add_argument("workflow_id", help="精选工作流精确 ID 或唯一子串（如 henji_qwen21_edit）")
    sp_curf.add_argument("--out", help="可选：保存 API Format 工作流 JSON 路径")
    sp_curf.add_argument("--ui-out", help="可选：保存 UI Format 工作流 JSON 路径")
    sp_curf.add_argument("--auto-fix-paths", action="store_true", help="服务端可达时自动修正模型路径/量化变体并写回 --out")
    sp_curf.add_argument("--refresh-cache", action="store_true", help="忽略本地 24h 缓存，强制重新拉取清单")
    sp_curf.set_defaults(func=cmd_curated)

    sp_cn = sub.add_parser("custom-nodes", help="自定义节点环境探测、缺失节点反查与国内加速安全安装")
    cnsub = sp_cn.add_subparsers(dest="cn_cmd", required=True)

    sp_cne = cnsub.add_parser("env", help="只读探测 ComfyUI-Manager、ComfyUI-Henjicc 运行时、本机 Python/根目录与重启能力（支持离线降级）")
    add_url(sp_cne)
    sp_cne.add_argument("--offline", action="store_true", help="强制离线模式：仅探测本机 ComfyUI 目录、Python/Git/uv 与本地自定义节点")
    sp_cne.add_argument("--comfy-root", help="显式指定 ComfyUI 根目录（离线或覆盖自动探测）")
    sp_cne.add_argument("--python", help="显式指定 ComfyUI Python 可执行文件（离线或覆盖自动探测）")
    sp_cne.add_argument("--verbose", action="store_true", help="输出 Manager / Henji Bridge 已安装扩展包完整列表")
    sp_cne.set_defaults(func=cmd_custom_nodes)

    sp_cnl = cnsub.add_parser("lookup", help="按缺失节点 class_type（或工作流预检/离线扫描）反查对应 GitHub 扩展包仓库")
    add_url(sp_cnl)
    sp_cnl.add_argument("class_types", nargs="*", help="待反查的节点 class_type 列表")
    sp_cnl.add_argument("--from-workflow", help="可选：在线预检或离线扫描工作流（支持 API 与 UI 格式）并自动提取待查节点")
    sp_cnl.add_argument("--offline", action="store_true", help="强制离线模式：跳过在线 ComfyUI 探测，直接离线扫描工作流或仅查扩展映射表")
    sp_cnl.add_argument("--source", choices=["auto", "jsdelivr", "gh-proxy", "github", "registry"], default="auto", help="节点映射表来源（默认 auto：缓存->jsDelivr->gh-proxy->GitHub）")
    sp_cnl.add_argument("--refresh-cache", action="store_true", help="忽略本地 24h 缓存，强制重新拉取映射表")
    sp_cnl.add_argument("--limit", type=int, default=5, help="每个节点最多返回候选仓库数")
    sp_cnl.set_defaults(func=cmd_custom_nodes)

    sp_cni = cnsub.add_parser("install", help="安全安装自定义节点包（支持 comfyui-henjicc 别名、ZIP 直链与 Git 仓库 + PyTorch 保护）")
    add_url(sp_cni)
    sp_cni.add_argument("repo_url", metavar="target", help="节点包别名（如 comfyui-henjicc）、ZIP 直链（https://.../*.zip）或 Git 仓库地址")
    sp_cni.add_argument("--mode", choices=["auto", "local", "manager"], default="auto", help="安装模式（默认 auto：本机优先 local，远端走 manager）")
    sp_cni.add_argument("--comfy-root", help="显式指定 ComfyUI 根目录（覆盖自动探测）")
    sp_cni.add_argument("--python", help="显式指定 ComfyUI Python 可执行文件（覆盖自动探测）")
    sp_cni.add_argument("--git-mirror", default="auto", help="Git 镜像策略（auto / direct / gh-proxy / 自定义 https://... 前缀）")
    sp_cni.add_argument("--pip-mirror", choices=list(PIP_MIRROR_CHOICES), default="auto", help="PyPI 镜像源（默认 auto：清华->阿里云->官方）")
    sp_cni.add_argument("--proxy", help="可选代理地址（http/https/socks5），仅传递给当前 git/pip 子进程且不落盘")
    sp_cni.add_argument("--no-deps", action="store_true", help="仅克隆仓库，跳过 requirements.txt 依赖安装")
    sp_cni.add_argument("--run-install-script", action="store_true", help="显式允许执行仓库根目录 install.py（默认禁止）")
    sp_cni.add_argument("--dry-run", action="store_true", help="仅预览克隆地址、目标目录与依赖保护结果，不做任何改动")
    sp_cni.add_argument("--offline", action="store_true", help="强制离线模式：跳过在线 ComfyUI 服务探测（配合 --dry-run 可无服务预览安装方案）")
    sp_cni.add_argument("--restart", action="store_true", help="安装成功后自动触发 `restart --wait`（仅队列空闲时生效）")
    sp_cni.set_defaults(func=cmd_custom_nodes)

    sp_rst = sub.add_parser("restart", help="受控安全重启 ComfyUI（含队列保护、boot_id 复连验证与节点上线核验）")
    add_url(sp_rst)
    sp_rst.add_argument("--wait", action="store_true", help="触发重启后等待服务重新上线并核验 boot_id 变化")
    sp_rst.add_argument("--timeout", type=float, default=120.0, help="配合 --wait 的最长等待秒数（默认 120）")
    sp_rst.add_argument("--verify-node", action="append", help="配合 --wait：复连后校验该节点 class_type 是否已加载（可重复传）")
    sp_rst.add_argument("--force", action="store_true", help="队列中有运行/排队任务时仍强制重启")
    sp_rst.add_argument("--dry-run", action="store_true", help="仅探测重启策略、队列状态与 boot_id，不实际重启")
    sp_rst.add_argument("--offline", action="store_true", help="强制离线模式（配合 --dry-run 无服务预览重启/启动策略）")
    sp_rst.set_defaults(func=cmd_restart)

    sp_free = sub.add_parser("free", help="卸载缓存模型并释放显存")
    add_url(sp_free)
    sp_free.add_argument("--keep-models", action="store_true", help="仅清缓存、不卸载已加载模型")
    sp_free.set_defaults(func=cmd_free)

    sp_ff = sub.add_parser("ffmpeg", help="探测/免污染便携安装 FFmpeg（国内优先清华/阿里云镜像）及视频信息与抽帧")
    ffsub = sp_ff.add_subparsers(dest="ffmpeg_cmd", required=True)
    ffsub.add_parser("check", help="检测本机是否已有可用 FFmpeg").set_defaults(func=cmd_ffmpeg)

    sp_ffe = ffsub.add_parser("ensure", help="若缺 FFmpeg，从国内镜像下载单文件便携版至 ~/.comfyui-control/bin/")
    sp_ffe.add_argument("--mirror", choices=["auto", "tsinghua", "aliyun", "pypi"], default="auto", help="下载源（默认国内优先清华->阿里云->官方PyPI）")
    sp_ffe.add_argument("--force", action="store_true", help="强制重新下载便携版 FFmpeg")
    sp_ffe.set_defaults(func=cmd_ffmpeg)

    sp_ffi = ffsub.add_parser("info", help="解析视频时长、分辨率、帧率与音轨")
    sp_ffi.add_argument("video", help="视频文件路径")
    sp_ffi.add_argument("--auto-install", action="store_true", help="若本机无 FFmpeg 则自动便携下载")
    sp_ffi.set_defaults(func=cmd_ffmpeg)

    sp_ffx = ffsub.add_parser("extract-frames", help="从视频抽帧（均匀 N 帧 / 指定时间点 / 按 fps），用于验收视频或提取首尾帧")
    sp_ffx.add_argument("video", help="视频文件路径")
    sp_ffx.add_argument("--out-dir", default="./frames", help="抽帧输出目录")
    sp_ffx.add_argument("--count", type=int, default=None, help="均匀抽取帧数（默认 5 帧，覆盖首尾；与 --fps/--timestamps 互斥）")
    sp_ffx.add_argument("--fps", type=float, help="按固定每秒帧率抽帧（与 --count / --timestamps 互斥）")
    sp_ffx.add_argument("--timestamps", help="按逗号分隔指定时间点抽帧（如 0,1.5,4.2 或 00:00:02）")
    sp_ffx.add_argument("--format", choices=["jpg", "png"], default="jpg", help="输出图片格式（默认 jpg 更省体积）")
    sp_ffx.add_argument("--max-width", type=int, help="可选：限制最大宽度缩放以节省读图 Token（如 960）")
    sp_ffx.add_argument("--auto-install", action="store_true", help="若本机无 FFmpeg 则自动便携下载")
    sp_ffx.set_defaults(func=cmd_ffmpeg)

    return p


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    parser = build_parser()
    args = parser.parse_args()
    if args.version:
        print(json.dumps({"skill": SKILL_NAME, "version": SKILL_VERSION}, ensure_ascii=False))
        return 0
    if not args.cmd:
        parser.print_help()
        return 1
    try:
        output = args.func(args)
        print(json.dumps(output, ensure_ascii=False, indent=2))
        if isinstance(output, dict) and output.get("status") in ("error", "interrupted"):
            return 2
        return 0
    except ComfyError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
