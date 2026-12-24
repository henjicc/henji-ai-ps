"""自定义节点环境探测、缺失节点反查、国内加速安全安装（含 PyTorch 保护）与受控重启。"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path
from typing import Any

from ctl_constants import (
    ComfyError,
    EXTENSION_NODE_MAP_SOURCES,
    HIGH_RISK_COMPILED_PACKAGES,
    KNOWN_NODE_PACK_ALIASES,
    MAX_GIT_MIRROR_CHARS,
    MAX_NODE_MAP_BYTES,
    MAX_NODE_ZIP_BYTES,
    MAX_ZIP_MEMBERS,
    MAX_ZIP_UNCOMPRESSED_BYTES,
    NETWORK_EXCEPTIONS,
    NODE_MAP_CACHE_TTL_SECONDS,
    NON_EXECUTABLE_UI_TYPES,
    PIP_MIRROR_URLS,
    PROTECTED_CORE_PACKAGES,
    USER_AGENT,
    normalize_url,
)
from ctl_profile import (
    _detect_secret_reason,
    _inspect_endpoint_url,
    get_profile_home,
    load_machine_profile,
)
from ctl_http_client import (
    _SAFE_OPENER,
    _SafeRedirectHandler,
    _fetch_bounded_bytes,
    _is_loopback_host,
    _sanitize_http_url,
    external_request,
    http_json,
    http_request,
    is_tcp_port_open,
    resolve_base_url,
)
from ctl_schema_and_matching import (
    fetch_schemas,
    is_ui_workflow_format,
    load_api_workflow,
    validate_workflow_against_server,
)
from ctl_hardware_and_bridge import (
    _get_process_cwd,
    _get_process_exe_path,
    _is_valid_comfy_root,
    _probe_henjicc_bridge,
    inspect_local_comfyui_process,
)


# =============================================================================
# custom-nodes: 安全探测、缺失节点反查、国内加速安装（含 PyTorch/CUDA 保护）
# 注意：严禁调用 ComfyUI-Manager 的 /customnode/getlist（会同步 git fetch 阻塞事件循环）
# =============================================================================


def _probe_manager_info(base_url: str, *, include_installed: bool = True) -> dict[str, Any]:
    """轻量探测 ComfyUI-Manager 版本、boot_id 与已装扩展（绝不调用会阻塞事件循环的全量同步拉取端点）。"""
    installed = False
    version: str | None = None
    supports_boot_id = False
    boot_id: str | None = None
    installed_packs: Any = None
    installed_count: int | None = None

    for path in ("/manager/version", "/api/manager/version"):
        try:
            st, _, raw = http_request(base_url, path, method="GET", timeout=5.0)
            if st == 200:
                installed = True
                txt = raw.decode("utf-8", errors="replace").strip()
                try:
                    parsed = json.loads(txt)
                    if isinstance(parsed, str):
                        version = parsed.strip() or None
                    elif isinstance(parsed, dict):
                        version = str(parsed.get("version") or txt).strip() or None
                    else:
                        version = txt or None
                except json.JSONDecodeError:
                    version = txt or None
                break
            if st == 403:
                installed = True
                break
        except ComfyError:
            break

    for path in ("/manager/boot_id", "/api/manager/boot_id"):
        try:
            st, _, raw = http_request(base_url, path, method="GET", timeout=5.0)
            if st == 200:
                installed = True
                supports_boot_id = True
                txt = raw.decode("utf-8", errors="replace").strip()
                try:
                    parsed = json.loads(txt)
                    if isinstance(parsed, str):
                        boot_id = parsed.strip() or None
                    elif isinstance(parsed, dict):
                        val = parsed.get("boot_id") or parsed.get("id")
                        boot_id = str(val).strip() if val else (txt or None)
                    else:
                        boot_id = txt or None
                except json.JSONDecodeError:
                    boot_id = txt or None
                break
        except ComfyError:
            break

    if include_installed:
        for path in ("/customnode/installed", "/api/customnode/installed"):
            try:
                st, data = http_json(base_url, path, timeout=5.0, allow_status=(200, 403, 404, 405))
                if st == 200 and isinstance(data, (dict, list)):
                    installed = True
                    installed_packs = data
                    installed_count = len(data)
                    break
                if st == 403:
                    installed = True
                    break
            except ComfyError:
                break

    return {
        "installed": installed,
        "version": version,
        "supports_boot_id": supports_boot_id,
        "boot_id": boot_id,
        "installed_count": installed_count,
        "installed_packs": installed_packs,
    }


def _summarize_env_url_safe(var_name: str) -> dict[str, Any] | None:
    raw = (os.environ.get(var_name) or "").strip()
    if not raw:
        return None
    try:
        sp = urllib.parse.urlsplit(raw if "://" in raw else f"http://{raw}")
        try:
            port = sp.port
        except ValueError:
            port = None
        return {
            "set": True,
            "scheme": (sp.scheme or "").lower() or None,
            "host": sp.hostname or None,
            "port": port,
        }
    except Exception:
        return {"set": True, "scheme": None, "host": None, "port": None}


def _collect_sanitized_proxy_env() -> dict[str, Any]:
    proxy_env: dict[str, Any] = {}
    for var_group, label in (
        (("HTTPS_PROXY", "https_proxy"), "https_proxy"),
        (("HTTP_PROXY", "http_proxy"), "http_proxy"),
        (("ALL_PROXY", "all_proxy"), "all_proxy"),
        (("PIP_INDEX_URL",), "pip_index_url"),
        (("HF_ENDPOINT",), "hf_endpoint"),
    ):
        for vn in var_group:
            info = _summarize_env_url_safe(vn)
            if info:
                proxy_env[label] = info
                break
    return proxy_env


_MAX_OFFLINE_CUSTOM_NODES_SCAN = 500

_FALLBACK_OFFLINE_CORE_NODES = frozenset(
    {
        "CheckpointLoaderSimple",
        "UNETLoader",
        "CLIPLoader",
        "DualCLIPLoader",
        "QuadrupleCLIPLoader",
        "VAELoader",
        "LoraLoader",
        "LoraLoaderModelOnly",
        "ControlNetLoader",
        "UpscaleModelLoader",
        "CLIPVisionLoader",
        "CLIPVisionEncode",
        "AudioEncoderLoader",
        "CLIPTextEncode",
        "ConditioningCombine",
        "ConditioningConcat",
        "ConditioningSetArea",
        "ConditioningZeroOut",
        "ControlNetApply",
        "ControlNetApplyAdvanced",
        "KSampler",
        "KSamplerAdvanced",
        "SamplerCustom",
        "SamplerCustomAdvanced",
        "BasicGuider",
        "CFGGuider",
        "BasicScheduler",
        "KSamplerSelect",
        "RandomNoise",
        "EmptyLatentImage",
        "EmptySD3LatentImage",
        "LatentUpscale",
        "LatentUpscaleBy",
        "LatentComposite",
        "SetLatentNoiseMask",
        "VAEDecode",
        "VAEDecodeTiled",
        "VAEEncode",
        "VAEEncodeTiled",
        "VAEEncodeForInpaint",
        "LoadImage",
        "LoadImageMask",
        "SaveImage",
        "PreviewImage",
        "ImageScale",
        "ImageScaleBy",
        "ImageUpscaleWithModel",
        "ImageInvert",
        "ImageBatch",
        "ImagePadForOutpaint",
        "ModelSamplingSD3",
        "ModelSamplingAuraFlow",
        "FluxGuidance",
        "CreateVideo",
        "SaveVideo",
        "LoadVideo",
        "LoadAudio",
        "SaveAudio",
    }
)


def _discover_local_installations_safe() -> list[dict[str, Any]]:
    """防御性调用 hardware_and_bridge.discover_local_comfyui_installations，永不因异常阻塞离线降级。"""
    try:
        import ctl_hardware_and_bridge as _hw_mod

        fn = getattr(_hw_mod, "discover_local_comfyui_installations", None)
        if callable(fn):
            res = fn()
            if isinstance(res, list):
                return [item for item in res if isinstance(item, dict)]
    except Exception:
        pass
    return []


# OFFLINE_CORE_NODE_SCHEMAS 为支持离线转换/预检可能收录少量热门第三方节点，反查缺失节点时绝不可将其误作内置核心跳过
_KNOWN_THIRD_PARTY_IN_OFFLINE_SCHEMAS = frozenset(
    {
        "UnetLoaderGGUF",
        "VHS_LoadVideo",
        "VHS_VideoCombine",
    }
)


def _get_offline_core_node_names() -> set[str]:
    """获取内置核心节点类名集合（读取 constants.OFFLINE_CORE_NODE_SCHEMAS 并排除其中为离线转换收录的第三方节点）。"""
    import ctl_constants as _const_mod

    schemas = getattr(_const_mod, "OFFLINE_CORE_NODE_SCHEMAS", None)
    if isinstance(schemas, dict) and schemas:
        return set(schemas.keys()) - _KNOWN_THIRD_PARTY_IN_OFFLINE_SCHEMAS
    return set(_FALLBACK_OFFLINE_CORE_NODES)


def _infer_python_from_comfy_root(comfy_root: Path) -> str | None:
    """基于便携包与 venv 常见布局快速推导 Python 解释器（纯本地文件判断，零子进程）。"""
    candidates = [
        comfy_root.parent / "python_embeded" / "python.exe",
        comfy_root.parent / "python_embedded" / "python.exe",
        comfy_root / "python_embeded" / "python.exe",
        comfy_root / "python_embedded" / "python.exe",
        comfy_root / ".venv" / "Scripts" / "python.exe",
        comfy_root / "venv" / "Scripts" / "python.exe",
        comfy_root / ".venv" / "bin" / "python",
        comfy_root / "venv" / "bin" / "python",
    ]
    for cand in candidates:
        try:
            if cand.is_file():
                return str(cand.resolve())
        except OSError:
            continue
    return None


def _resolve_offline_local_paths(
    *,
    explicit_root: str | None,
    explicit_py: str | None,
    profile: dict[str, Any],
    discovered: list[dict[str, Any]],
) -> tuple[str | None, str | None, str | None, str | None, list[str]]:
    """按 --comfy-root/--python -> profile -> 本机自动发现 顺序解析本地 ComfyUI 目录与 Python。"""
    prof_paths = profile.get("paths") or {}
    path_warnings: list[str] = []

    comfy_root: str | None = None
    comfy_root_source: str | None = None

    if explicit_root:
        cand = Path(explicit_root).expanduser()
        if _is_valid_comfy_root(cand):
            comfy_root = str(cand.resolve())
            comfy_root_source = "cli_arg"
        else:
            path_warnings.append(f"--comfy-root 路径无效（需同时包含 main.py 与 custom_nodes/）: {explicit_root}")

    if not comfy_root and isinstance(prof_paths.get("comfy_root"), str) and prof_paths["comfy_root"].strip():
        cand = Path(prof_paths["comfy_root"]).expanduser()
        if _is_valid_comfy_root(cand):
            comfy_root = str(cand.resolve())
            comfy_root_source = "profile"

    matched_disc: dict[str, Any] | None = None
    if not comfy_root:
        for item in discovered:
            raw_root = item.get("comfy_root")
            if isinstance(raw_root, str) and raw_root.strip():
                cand = Path(raw_root).expanduser()
                if _is_valid_comfy_root(cand):
                    comfy_root = str(cand.resolve())
                    src = str(item.get("source") or "local").strip()
                    comfy_root_source = f"discovered:{src}"
                    matched_disc = item
                    break
    else:
        for item in discovered:
            raw_root = item.get("comfy_root")
            if isinstance(raw_root, str) and raw_root.strip():
                try:
                    if str(Path(raw_root).expanduser().resolve()) == comfy_root:
                        matched_disc = item
                        break
                except OSError:
                    continue

    python_exe: str | None = None
    python_exe_source: str | None = None

    if explicit_py:
        cand_py = Path(explicit_py).expanduser()
        if cand_py.is_file():
            python_exe = str(cand_py.resolve())
            python_exe_source = "cli_arg"
        else:
            path_warnings.append(f"--python 路径不存在或不是文件: {explicit_py}")

    if not python_exe and isinstance(prof_paths.get("python_exe"), str) and prof_paths["python_exe"].strip():
        cand_py = Path(prof_paths["python_exe"]).expanduser()
        if cand_py.is_file():
            python_exe = str(cand_py.resolve())
            python_exe_source = "profile"

    if not python_exe and matched_disc and isinstance(matched_disc.get("python_exe"), str):
        cand_py = Path(matched_disc["python_exe"]).expanduser()
        if cand_py.is_file():
            python_exe = str(cand_py.resolve())
            python_exe_source = "discovered"

    if not python_exe:
        for item in discovered:
            raw_py = item.get("python_exe")
            if isinstance(raw_py, str) and raw_py.strip():
                cand_py = Path(raw_py).expanduser()
                if cand_py.is_file():
                    python_exe = str(cand_py.resolve())
                    python_exe_source = "discovered"
                    break

    if not python_exe and comfy_root:
        inferred_py = _infer_python_from_comfy_root(Path(comfy_root))
        if inferred_py:
            python_exe = inferred_py
            python_exe_source = "comfy_root_layout"

    return comfy_root, comfy_root_source, python_exe, python_exe_source, path_warnings


def _scan_local_custom_nodes_dir(
    comfy_root: Path,
    *,
    max_entries: int = _MAX_OFFLINE_CUSTOM_NODES_SCAN,
) -> dict[str, Any]:
    """使用 os.scandir 快速只读扫描本地 custom_nodes/、models/ 与 extra_model_paths.yaml（零 git 调用）。"""
    cn_dir = comfy_root / "custom_nodes"
    folders: list[str] = []
    truncated = False
    has_manager = False
    has_henjicc = False

    if cn_dir.is_dir():
        try:
            with os.scandir(cn_dir) as it:
                for entry in it:
                    name = entry.name
                    if not name or name.startswith(".") or name == "__pycache__":
                        continue
                    try:
                        if not entry.is_dir():
                            continue
                    except OSError:
                        continue
                    low = name.lower()
                    if low in ("comfyui-manager", "comfyui_manager"):
                        has_manager = True
                    elif low in ("comfyui-henjicc", "comfyui_henjicc"):
                        has_henjicc = True
                    if len(folders) < max_entries:
                        folders.append(name)
                    else:
                        truncated = True
        except OSError:
            pass
    folders.sort(key=lambda s: s.lower())

    models_dir = comfy_root / "models"
    extra_yaml = comfy_root / "extra_model_paths.yaml"
    return {
        "custom_nodes_dir": str(cn_dir),
        "custom_nodes_dir_exists": cn_dir.is_dir(),
        "installed_custom_nodes": folders,
        "installed_custom_nodes_count": len(folders),
        "installed_custom_nodes_truncated": truncated,
        "has_comfy_manager_dir": has_manager,
        "has_henjicc_bridge_dir": has_henjicc,
        "models_dir": str(models_dir),
        "models_dir_exists": models_dir.is_dir(),
        "extra_model_paths_yaml": str(extra_yaml),
        "extra_model_paths_yaml_exists": extra_yaml.is_file(),
    }


def _load_workflow_json_any(path: str) -> dict[str, Any]:
    try:
        raw_text = Path(path).read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise ComfyError(f"无法读取工作流文件 ({path}): {exc}") from exc
    try:
        doc = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise ComfyError(f"工作流文件不是合法 JSON ({path}): {exc}") from exc
    if not isinstance(doc, dict) or not doc:
        raise ComfyError(f"工作流 JSON 必须是非空对象 ({path})。")
    return doc


def _extract_workflow_class_types(doc: dict[str, Any]) -> tuple[list[str], str]:
    """从 UI 格式（含 definitions.subgraphs）或 API 格式工作流中提取去重后的可执行节点类名列表。"""
    seen: set[str] = set()
    extracted: list[str] = []

    def _add(name: Any) -> None:
        s = str(name or "").strip()
        if not s or s in NON_EXECUTABLE_UI_TYPES or s in seen:
            return
        seen.add(s)
        extracted.append(s)

    if isinstance(doc.get("nodes"), list):
        defs = doc.get("definitions") if isinstance(doc.get("definitions"), dict) else {}
        subgraphs = defs.get("subgraphs") if isinstance(defs.get("subgraphs"), list) else []
        subgraph_ids: set[str] = set()
        for sg in subgraphs:
            if isinstance(sg, dict) and sg.get("id") is not None:
                sid = str(sg["id"]).strip()
                if sid:
                    subgraph_ids.add(sid)

        def _scan_ui_nodes(nodes_list: Any) -> None:
            if not isinstance(nodes_list, list):
                return
            for node in nodes_list:
                if not isinstance(node, dict):
                    continue
                ntype = str(node.get("type") or "").strip()
                if not ntype or ntype in subgraph_ids:
                    continue
                _add(ntype)

        _scan_ui_nodes(doc.get("nodes"))
        for sg in subgraphs:
            if isinstance(sg, dict):
                _scan_ui_nodes(sg.get("nodes"))
        return extracted, "ui"

    api_nodes = doc
    if isinstance(doc.get("prompt"), dict) and not any(
        isinstance(v, dict) and "class_type" in v for v in doc.values()
    ):
        api_nodes = doc["prompt"]

    found_api = False
    for node in api_nodes.values():
        if isinstance(node, dict) and "class_type" in node:
            found_api = True
            _add(node.get("class_type"))

    if not found_api:
        raise ComfyError("工作流 JSON 既不是 ComfyUI UI 格式（nodes/links），也不包含 API 格式节点的 class_type。")
    return extracted, "api"


def _extract_workflow_candidate_nodes_offline(doc: dict[str, Any]) -> tuple[list[str], str, list[str]]:
    """离线扫描工作流中的非内置核心节点候选类名（跳过 NON_EXECUTABLE_UI_TYPES 与 OFFLINE_CORE_NODE_SCHEMAS）。"""
    all_types, wf_fmt = _extract_workflow_class_types(doc)
    core_nodes = _get_offline_core_node_names()
    candidates: list[str] = []
    skipped_core: list[str] = []
    for ct in all_types:
        if ct in core_nodes:
            skipped_core.append(ct)
        else:
            candidates.append(ct)
    return candidates, wf_fmt, skipped_core


def _detect_local_comfy_env(
    base_url: str,
    *,
    stats: dict[str, Any] | None = None,
    profile: dict[str, Any] | None = None,
    bridge_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """仅当目标是本机环回且非端口转发时探测 python_exe、comfy_root、git/uv 与脱敏代理环境变量。
    若服务端装有 ComfyUI-Henjicc Bridge 且开放 /henjicc/ps/runtime，优先采用其精准运行路径。
    """
    prof = profile if profile is not None else load_machine_profile()
    prof_paths = prof.get("paths") or {}

    if stats is None:
        _, stats = http_json(base_url, "/system_stats", timeout=5.0)
    sys_info = stats.get("system", {}) if isinstance(stats, dict) else {}

    parsed_url = urllib.parse.urlparse(base_url)
    is_local_host = _is_loopback_host(parsed_url.hostname)
    try:
        port = parsed_url.port
    except ValueError:
        port = None
    if port is None:
        port = 443 if parsed_url.scheme == "https" else 80

    if not is_local_host:
        return {
            "is_local_host": False,
            "is_proxy_forward": False,
            "pid": None,
            "listener_pids": [],
            "python_exe": None,
            "python_exe_source": None,
            "comfy_root": None,
            "comfy_root_source": None,
            "git": None,
            "uv": None,
            "proxy_env": {},
        }

    local_proc = inspect_local_comfyui_process(port, server_os=sys_info.get("os"))
    is_proxy_forward = bool(local_proc.get("is_proxy_forward"))
    listener_pids: list[int] = list(local_proc.get("listener_pids") or [])

    if is_proxy_forward:
        return {
            "is_local_host": True,
            "is_proxy_forward": True,
            "pid": local_proc.get("pid"),
            "listener_pids": listener_pids,
            "python_exe": None,
            "python_exe_source": None,
            "comfy_root": None,
            "comfy_root_source": None,
            "git": None,
            "uv": None,
            "proxy_env": {},
        }

    if bridge_info is None:
        bridge_info = _probe_henjicc_bridge(base_url, include_telemetry=False, include_runtime=True)
    bridge_rt = (
        bridge_info.get("runtime")
        if isinstance(bridge_info, dict)
        and bridge_info.get("installed")
        and isinstance(bridge_info.get("runtime"), dict)
        else None
    )

    # 1) 探测 python_exe（优先采用 ComfyUI-Henjicc /runtime 精确回报，再降级到本机进程与档案）
    python_exe: str | None = None
    python_src: str | None = None
    if bridge_rt and isinstance(bridge_rt.get("pythonExecutable"), str) and bridge_rt["pythonExecutable"].strip():
        rt_py_raw = bridge_rt["pythonExecutable"].strip()
        rt_py_p = Path(rt_py_raw)
        python_exe = str(rt_py_p.resolve()) if rt_py_p.is_file() else rt_py_raw
        python_src = "henjicc_runtime"

    if not python_exe:
        pid_exes: list[tuple[int, str]] = []
        for p in listener_pids:
            exe = _get_process_exe_path(p)
            if exe and Path(exe).is_file():
                pid_exes.append((p, exe))
        for _, exe in pid_exes:
            if "python" in Path(exe).name.lower():
                python_exe = str(Path(exe).resolve())
                python_src = "listener_pid"
                break
        if not python_exe and pid_exes:
            python_exe = str(Path(pid_exes[0][1]).resolve())
            python_src = "listener_pid"
        if not python_exe and isinstance(prof_paths.get("python_exe"), str):
            p_cand = Path(prof_paths["python_exe"]).expanduser()
            if p_cand.is_file():
                python_exe = str(p_cand.resolve())
                python_src = "profile"

    # 2) 按严格验证顺序推导 comfy_root（优先采用 ComfyUI-Henjicc /runtime 精确 basePath）
    comfy_root: str | None = None
    comfy_root_src: str | None = None

    def _try_root(cand: Path | None, src: str) -> bool:
        nonlocal comfy_root, comfy_root_src
        if comfy_root is not None or cand is None:
            return False
        if _is_valid_comfy_root(cand):
            comfy_root = str(cand.resolve())
            comfy_root_src = src
            return True
        return False

    if bridge_rt and isinstance(bridge_rt.get("basePath"), str) and bridge_rt["basePath"].strip():
        rt_base_raw = bridge_rt["basePath"].strip()
        rt_base_p = Path(rt_base_raw)
        comfy_root = str(rt_base_p.resolve()) if rt_base_p.is_dir() else rt_base_raw
        comfy_root_src = "henjicc_runtime"

    # (a) 本机档案 paths.comfy_root
    if comfy_root is None and isinstance(prof_paths.get("comfy_root"), str) and prof_paths["comfy_root"].strip():
        _try_root(Path(prof_paths["comfy_root"]).expanduser(), "profile")

    # (b) /system_stats system.argv[0] 若为绝对路径 main.py（及 --base-directory）
    argv = sys_info.get("argv")
    if isinstance(argv, list) and argv:
        argv0 = str(argv[0] or "").strip()
        if argv0:
            p0 = Path(argv0)
            if p0.is_absolute() and p0.name.lower() == "main.py":
                _try_root(p0.parent, "system_stats_argv")
        for i, tok in enumerate(argv):
            ts = str(tok)
            if ts == "--base-directory" and i + 1 < len(argv):
                _try_root(Path(str(argv[i + 1])), "system_stats_base_dir")
            elif ts.startswith("--base-directory="):
                _try_root(Path(ts.split("=", 1)[1]), "system_stats_base_dir")

    # (c) Linux /proc/<pid>/cwd 或 macOS lsof cwd
    if comfy_root is None:
        for p in listener_pids:
            cwd = _get_process_cwd(p)
            if cwd:
                if _try_root(Path(cwd), "listener_cwd"):
                    break

    # (d) 便携包 / venv 目录启发式（无耗时子进程）
    if comfy_root is None and python_exe:
        py_p = Path(python_exe)
        py_low = str(py_p).lower()
        if "python_embeded" in py_low or "python_embedded" in py_low:
            _try_root(py_p.parent.parent / "ComfyUI", "portable_layout")
            _try_root(py_p.parent.parent, "portable_layout")
        else:
            # 常见布局：<comfy_root>/.venv/Scripts/python.exe 或 <comfy_root>/venv/bin/python
            if py_p.parent.name.lower() in ("scripts", "bin"):
                _try_root(py_p.parent.parent.parent, "venv_layout")
            _try_root(py_p.parent.parent, "python_parent_layout")

    # 3) git / uv 与脱敏代理环境变量
    git_exe = shutil.which("git")
    uv_exe = shutil.which("uv")
    if not uv_exe and python_exe:
        uv_sib = Path(python_exe).parent / ("uv.exe" if os.name == "nt" else "uv")
        if uv_sib.is_file():
            uv_exe = str(uv_sib.resolve())

    proxy_env = _collect_sanitized_proxy_env()

    return {
        "is_local_host": True,
        "is_proxy_forward": False,
        "pid": local_proc.get("pid"),
        "listener_pids": listener_pids,
        "python_exe": python_exe,
        "python_exe_source": python_src,
        "comfy_root": comfy_root,
        "comfy_root_source": comfy_root_src,
        "git": git_exe,
        "uv": uv_exe,
        "proxy_env": proxy_env,
    }


def _get_node_map_cache_path() -> Path:
    return get_profile_home() / "cache" / "extension-node-map.json"


def _read_cached_node_map(cache_path: Path, *, allow_stale: bool = False) -> dict[str, Any] | None:
    try:
        with open(cache_path, "rb") as fh:
            st = os.fstat(fh.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_size == 0 or st.st_size > MAX_NODE_MAP_BYTES:
                return None
            if not allow_stale and (time.time() - st.st_mtime) > NODE_MAP_CACHE_TTL_SECONDS:
                return None
            raw = fh.read(MAX_NODE_MAP_BYTES + 1)
        if len(raw) > MAX_NODE_MAP_BYTES:
            return None
        doc = json.loads(raw.decode("utf-8-sig"))
        return doc if isinstance(doc, dict) and doc else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _write_node_map_cache_atomic(cache_path: Path, raw_bytes: bytes) -> bool:
    if len(raw_bytes) > MAX_NODE_MAP_BYTES:
        return False
    tmp: Path | None = None
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache_path.parent / f".{cache_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw_bytes)
            fh.flush()
        os.replace(tmp, cache_path)
        return True
    except OSError:
        if tmp is not None:
            tmp.unlink(missing_ok=True)
        return False


def _load_extension_node_map(
    source: str = "auto",
    *,
    refresh_cache: bool = False,
) -> tuple[dict[str, Any], str, str, list[str]]:
    """加载 extension-node-map.json（24 小时本地缓存 + jsDelivr -> gh-proxy -> GitHub 容错）。"""
    cache_path = _get_node_map_cache_path()
    warnings: list[str] = []

    if source == "auto" and not refresh_cache:
        cached = _read_cached_node_map(cache_path, allow_stale=False)
        if cached is not None:
            return cached, "cache", str(cache_path), warnings

    order = ["jsdelivr", "gh-proxy", "github"] if source == "auto" else [source]
    errors: list[str] = []
    for src_name in order:
        url = EXTENSION_NODE_MAP_SOURCES[src_name]
        try:
            raw = _fetch_bounded_bytes(url, max_bytes=MAX_NODE_MAP_BYTES, timeout=25.0)
            doc = json.loads(raw.decode("utf-8-sig"))
            if not isinstance(doc, dict) or not doc:
                errors.append(f"{src_name}: 返回内容非有效映射对象")
                continue
            _write_node_map_cache_atomic(cache_path, raw)
            return doc, src_name, str(cache_path), warnings
        except (ComfyError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            errors.append(f"{src_name}: {exc}")

    # 离线兜底：若存在过期缓存仍可服务查询
    stale = _read_cached_node_map(cache_path, allow_stale=True)
    if stale is not None:
        warnings.append(f"在线拉取节点映射表失败，已降级使用本地过期缓存: {'; '.join(errors)}")
        return stale, "stale_cache", str(cache_path), warnings

    raise ComfyError(f"无法获取 extension-node-map.json（已尝试 {', '.join(order)}）: {'; '.join(errors)}")


def _query_comfy_registry(class_type: str, limit: int = 5) -> list[dict[str, Any]]:
    """兜底查询 Comfy Registry 官方搜索 API。"""
    qs = urllib.parse.urlencode({"search": class_type, "limit": str(max(1, limit))})
    url = f"https://api.comfy.org/nodes/search?{qs}"
    try:
        st, _, raw = external_request(url, method="GET", timeout=15.0)
        if st != 200 or not raw:
            return []
        doc = json.loads(raw.decode("utf-8", errors="replace"))
    except (ComfyError, json.JSONDecodeError):
        return []

    nodes = doc.get("nodes") if isinstance(doc, dict) else (doc if isinstance(doc, list) else [])
    if not isinstance(nodes, list):
        return []

    out: list[dict[str, Any]] = []
    for item in nodes[:limit]:
        if not isinstance(item, dict):
            continue
        repo = str(item.get("repository") or item.get("repo_url") or "").strip()
        if not repo:
            continue
        title = str(item.get("name") or item.get("id") or repo.rsplit("/", 1)[-1]).strip()
        out.append(
            {
                "repo_url": repo,
                "title": title,
                "match_type": "registry",
                "matched_registered_names": [],
                "source": "registry",
                "downloads": item.get("downloads"),
            }
        )
    return out


def _normalize_repo_key(url_or_name: str) -> tuple[str, str]:
    cleaned = str(url_or_name or "").strip().rstrip("/").lower()
    if cleaned.endswith(".git"):
        cleaned = cleaned[:-4]
    base = cleaned.replace("\\", "/").rsplit("/", 1)[-1]
    return cleaned, base


def _collect_installed_node_identifiers(
    base_url: str | None,
    comfy_root: str | None,
) -> tuple[bool, set[str], set[str]]:
    """收集已安装自定义节点包的规范化 URL 与目录名集合，用于 lookup 交叉核验。"""
    installed_urls: set[str] = set()
    installed_names: set[str] = set()
    server_checked = False

    if base_url:
        try:
            mgr = _probe_manager_info(base_url, include_installed=True)
            packs = mgr.get("installed_packs")
            if packs is not None:
                server_checked = True
                if isinstance(packs, dict):
                    for k, v in packs.items():
                        ku, kb = _normalize_repo_key(str(k))
                        if ku:
                            installed_urls.add(ku)
                        if kb:
                            installed_names.add(kb)
                        if isinstance(v, dict):
                            for fk in ("url", "reference", "repository", "cnr_id", "aux_id"):
                                fv = v.get(fk)
                                if isinstance(fv, str) and fv.strip():
                                    fu, fb = _normalize_repo_key(fv)
                                    if fu:
                                        installed_urls.add(fu)
                                    if fb:
                                        installed_names.add(fb)
                elif isinstance(packs, list):
                    for item in packs:
                        u, b = _normalize_repo_key(str(item))
                        if u:
                            installed_urls.add(u)
                        if b:
                            installed_names.add(b)
        except ComfyError:
            pass

    if comfy_root:
        cn_dir = Path(comfy_root) / "custom_nodes"
        if cn_dir.is_dir():
            try:
                for child in cn_dir.iterdir():
                    if child.is_dir() and not child.name.startswith(".") and child.name != "__pycache__":
                        installed_names.add(child.name.lower())
            except OSError:
                pass

    return server_checked, installed_urls, installed_names


def _tokenize_identifier(text: str) -> set[str]:
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text)
    return {t.lower() for t in re.split(r"[^A-Za-z0-9]+", spaced) if len(t) >= 2}


_EDGE_KEEP_ASCII = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789()[]")
_BRACKET_LEAD_RE = re.compile(r"^(?:\[[^\]]*\]|\([^)]*\)|【[^】]*】)\s*")
_BRACKET_TRAIL_RE = re.compile(r"\s*(?:\[[^\]]*\]|\([^)]*\)|【[^】]*】)$")
_VERSION_SUFFIX_RE = re.compile(
    r"(?i)(?:[\s_-]+(?:v\d+(?:\.\d+)?|\d+\.\d+|adv|advanced|plus|pro))+$"
)


def _strip_edge_decorations(text: str) -> str:
    """去除首尾空白、装饰符号与 emoji（保留普通字母数字、CJK 及用于后续剥离的括号）。"""
    s = text.strip()
    if not s:
        return ""
    start = 0
    end = len(s)
    if s[0] not in _EDGE_KEEP_ASCII:
        while start < end:
            ch = s[start]
            if ch in _EDGE_KEEP_ASCII or ch in ("【", "】"):
                break
            cat = unicodedata.category(ch)
            if cat[0] == "L" or cat == "Nd":
                break
            start += 1
    if end > start and s[end - 1] not in _EDGE_KEEP_ASCII:
        while end > start:
            ch = s[end - 1]
            if ch in _EDGE_KEEP_ASCII or ch in ("【", "】"):
                break
            cat = unicodedata.category(ch)
            if cat[0] == "L" or cat == "Nd":
                break
            end -= 1
    return s[start:end].strip()


def _strip_brackets_and_versions(text: str) -> str:
    s = _strip_edge_decorations(text)
    if not s:
        return ""
    for _ in range(6):
        prev = s
        for rx in (_BRACKET_LEAD_RE, _BRACKET_TRAIL_RE, _VERSION_SUFFIX_RE):
            nxt = rx.sub("", s).strip()
            if nxt:
                s = nxt
        nxt_clean = _strip_edge_decorations(s)
        if nxt_clean:
            s = nxt_clean
        if s == prev:
            break
    return s


def _extract_bare_segment(name: str) -> str:
    """提取去除装饰/首尾括号/版本后缀及命名空间前缀后的裸名片段（保留大小写便于分词）。"""
    raw = str(name or "").strip()
    if not raw:
        return ""
    cleaned_full = _strip_brackets_and_versions(raw)
    if not cleaned_full:
        return ""
    last_sep = max(cleaned_full.rfind(sep) for sep in (":", "：", "|", "/"))
    if last_sep >= 0:
        after_sep = _strip_brackets_and_versions(cleaned_full[last_sep + 1 :])
        collapsed_after = re.sub(r"[\s_\-:/：|]+", "", after_sep).lower()
        if len(collapsed_after) >= 2:
            return after_sep
    return cleaned_full


def _normalize_full_node_name(name: str) -> str:
    """保留命名空间前缀（仅去装饰/首尾括号/版本后缀并折叠空白与分隔符）的全名归一化，用作裸名匹配回退。"""
    raw = str(name or "").strip()
    if not raw:
        return ""
    cleaned_full = _strip_brackets_and_versions(raw)
    return re.sub(r"[\s_\-:/：|]+", "", cleaned_full).lower()


def _normalize_bare_node_name(name: str) -> str:
    """归一化节点裸类名：去装饰、提取最后一段命名空间、剥离首尾括号与版本后缀，并折叠空白/下划线/连字符。"""
    bare_seg = _extract_bare_segment(name)
    if not bare_seg:
        return ""
    collapsed = re.sub(r"[\s_\-:/：|]+", "", bare_seg).lower()
    if collapsed:
        return collapsed
    return _normalize_full_node_name(name)


def normalize_pep503_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name.strip()).lower()


def _extract_requirement_pkg_name(line: str) -> str | None:
    """从单条 pip requirement 行提取 PEP 503 归一化包名（兼容版本约束、extras、@ URL 与 #egg=）。"""
    s = line.strip()
    if not s or s.startswith("#"):
        return None
    # 处理 -e / --editable
    if s.startswith("-e "):
        s = s[3:].strip()
    elif s.startswith("--editable="):
        s = s[len("--editable=") :].strip()
    elif s.startswith("--editable "):
        s = s[len("--editable ") :].strip()
    elif s.startswith("-"):
        return None

    # 剥离环境标记 (; python_version < ...)
    s_no_marker = s.split(";", 1)[0].strip()
    if not s_no_marker:
        return None

    # 直接 URL / VCS 中的 #egg=pkg[extras]
    egg_m = re.search(r"#egg=([A-Za-z0-9][A-Za-z0-9._-]*)", s_no_marker)
    if egg_m:
        return normalize_pep503_name(egg_m.group(1))

    # PEP 508: pkg[extra] @ https://... 或常规 pkg[extra]>=1.0
    if not re.match(r"^(?:https?|git\+|hg\+|svn\+|bzr\+|file):", s_no_marker, re.IGNORECASE):
        m = re.match(r"^([A-Za-z0-9][A-Za-z0-9._-]*)", s_no_marker)
        if m:
            return normalize_pep503_name(m.group(1))
    return None


def filter_requirements_lines(
    lines: list[str],
    installed_packages: set[str],
    *,
    base_dir: Path | None = None,
    repo_root: Path | None = None,
    _visited_files: set[str] | None = None,
) -> dict[str, Any]:
    """过滤 requirements.txt：拦截已安装的 PyTorch/CUDA 核心包防止覆盖降级，并标记高风险编译依赖。"""
    norm_installed = {normalize_pep503_name(p) for p in installed_packages if p}
    visited = _visited_files if _visited_files is not None else set()

    # 合并反斜杠续行并去除行内注释（保留 #egg= 等无前置空白的片段）
    logical_lines: list[str] = []
    buf = ""
    for raw in lines:
        s = raw.rstrip("\r\n")
        if s.endswith("\\"):
            buf += s[:-1]
            continue
        full = (buf + s).strip()
        buf = ""
        if not full or full.startswith("#"):
            continue
        cleaned = re.sub(r"\s+#.*$", "", full).strip()
        if cleaned:
            logical_lines.append(cleaned)
    if buf.strip():
        cleaned = re.sub(r"\s+#.*$", "", buf.strip()).strip()
        if cleaned and not cleaned.startswith("#"):
            logical_lines.append(cleaned)

    kept_lines: list[str] = []
    skipped_protected_packages: list[str] = []
    skipped_protected_lines: list[str] = []
    high_risk_packages: list[str] = []
    seen_skipped: set[str] = set()
    seen_high_risk: set[str] = set()

    for line in logical_lines:
        # 展开同仓库内的 -r / --requirement 子文件，防止核心包藏在子 requirements 中绕过保护
        req_m = re.match(r"^(?:-r|--requirement)(?:\s+|=)(.+)$", line)
        if req_m and base_dir is not None:
            sub_rel = req_m.group(1).strip().strip('"').strip("'")
            sub_path = (base_dir / sub_rel).resolve()
            root_bound = (repo_root or base_dir).resolve()
            if (
                sub_path.is_file()
                and sub_path.is_relative_to(root_bound)
                and str(sub_path) not in visited
            ):
                visited.add(str(sub_path))
                try:
                    sub_lines = sub_path.read_text(encoding="utf-8-sig", errors="replace").splitlines()
                    sub_res = filter_requirements_lines(
                        sub_lines,
                        norm_installed,
                        base_dir=sub_path.parent,
                        repo_root=root_bound,
                        _visited_files=visited,
                    )
                    kept_lines.extend(sub_res["kept_lines"])
                    for p in sub_res["skipped_protected_packages"]:
                        if p not in seen_skipped:
                            seen_skipped.add(p)
                            skipped_protected_packages.append(p)
                    skipped_protected_lines.extend(sub_res["skipped_protected_lines"])
                    for p in sub_res["high_risk_packages"]:
                        if p not in seen_high_risk:
                            seen_high_risk.add(p)
                            high_risk_packages.append(p)
                    continue
                except OSError:
                    pass

        pkg = _extract_requirement_pkg_name(line)
        if pkg is not None:
            if pkg in PROTECTED_CORE_PACKAGES and pkg in norm_installed:
                if pkg not in seen_skipped:
                    seen_skipped.add(pkg)
                    skipped_protected_packages.append(pkg)
                skipped_protected_lines.append(line)
                continue
            if pkg in HIGH_RISK_COMPILED_PACKAGES and pkg not in seen_high_risk:
                seen_high_risk.add(pkg)
                high_risk_packages.append(pkg)
        kept_lines.append(line)

    return {
        "kept_lines": kept_lines,
        "skipped_protected_packages": skipped_protected_packages,
        "skipped_protected_lines": skipped_protected_lines,
        "high_risk_packages": high_risk_packages,
    }


def _validate_git_repo_url(raw_url: str) -> str:
    """严格校验自定义节点 Git 仓库 URL，杜绝选项注入、非 HTTP(S) 协议、凭据与路径穿越。"""
    cleaned = (raw_url or "").strip()
    if not cleaned:
        raise ComfyError("Git 仓库 URL 不能为空。")
    if cleaned.startswith("-"):
        raise ComfyError(f"拒绝疑似参数注入的仓库 URL: {cleaned[:120]}")
    if any(ch.isspace() or ord(ch) < 32 for ch in cleaned):
        raise ComfyError(f"Git 仓库 URL 不能包含空白或控制字符: {cleaned[:120]}")
    if not re.match(r"(?i)^https?://", cleaned):
        raise ComfyError(
            f"仅允许 http:// 或 https:// 协议的 Git 仓库地址，已拒绝: {cleaned[:120]}"
        )
    sec = _detect_secret_reason(cleaned)
    if sec:
        raise ComfyError(f"拒绝包含敏感凭据的 Git 仓库地址（命中 {sec}）。")

    sp = urllib.parse.urlsplit(cleaned)
    if sp.username is not None or sp.password is not None or "@" in (sp.netloc or ""):
        raise ComfyError("拒绝在 Git 仓库地址中内嵌用户名/密码/Token 凭据。")
    if sp.query or sp.fragment or "?" in cleaned or "#" in cleaned:
        raise ComfyError("Git 仓库地址不能包含查询参数 (?) 或片段 (#)。")
    host = sp.hostname
    if not host:
        raise ComfyError(f"Git 仓库地址缺少有效主机名: {cleaned[:120]}")
    try:
        port = sp.port
    except ValueError as exc:
        raise ComfyError(f"Git 仓库地址端口非法: {cleaned[:120]}") from exc

    segments = [seg for seg in sp.path.split("/") if seg]
    if not segments or any(seg in (".", "..") for seg in segments):
        raise ComfyError(f"Git 仓库路径非法: {cleaned[:120]}")

    host_part = f"[{host}]" if ":" in host else host
    netloc = f"{host_part}:{port}" if port is not None else host_part
    clean_path = "/" + "/".join(segments)
    return urllib.parse.urlunsplit((sp.scheme.lower(), netloc, clean_path, "", ""))


def _derive_safe_repo_folder_name(clean_repo_url: str) -> str:
    sp = urllib.parse.urlsplit(clean_repo_url)
    segments = [seg for seg in sp.path.split("/") if seg]
    if not segments:
        raise ComfyError(f"无法从仓库地址推导目录名: {clean_repo_url}")
    raw_name = urllib.parse.unquote(segments[-1])
    if raw_name.lower().endswith(".git"):
        raw_name = raw_name[:-4]
    folder = re.sub(r"[^A-Za-z0-9._-]", "_", raw_name).strip(" .")
    if not folder or folder in (".", "..") or folder.startswith("-"):
        raise ComfyError(f"推导出的节点目录名非法: {raw_name!r}")
    return folder


def _validate_proxy_url(raw_proxy: str) -> tuple[str, str]:
    """校验代理地址并返回 (供子进程使用的原始代理 URL, 脱敏日志展示串)。"""
    cleaned = (raw_proxy or "").strip()
    if not cleaned:
        raise ComfyError("--proxy 不能为空白字符串。")
    if any(ch.isspace() or ord(ch) < 32 for ch in cleaned):
        raise ComfyError("--proxy 不能包含空白或控制字符。")
    sp = urllib.parse.urlsplit(cleaned)
    scheme = (sp.scheme or "").lower()
    if scheme not in ("http", "https", "socks5", "socks5h"):
        raise ComfyError(f"--proxy 仅支持 http/https/socks5/socks5h 协议，实际为: {scheme or '(缺失)'}")
    host = sp.hostname
    if not host:
        raise ComfyError("--proxy 缺少有效主机名。")
    try:
        port = sp.port
    except ValueError as exc:
        raise ComfyError("--proxy 端口非法。") from exc
    host_part = f"[{host}]" if ":" in host else host
    redacted = f"{scheme}://{host_part}:{port}" if port is not None else f"{scheme}://{host_part}"
    return cleaned, redacted


def _build_child_env_with_proxy(proxy_url: str | None) -> dict[str, str]:
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    if proxy_url:
        env["HTTP_PROXY"] = proxy_url
        env["HTTPS_PROXY"] = proxy_url
        env["http_proxy"] = proxy_url
        env["https_proxy"] = proxy_url
    return env


def _get_installed_python_packages(python_exe: str) -> set[str]:
    """查询目标 ComfyUI Python 环境中已安装的 PEP 503 归一化包名集合。"""
    probe_code = (
        "import importlib.metadata, json, re; "
        "names = sorted({re.sub(r'[-_.]+', '-', (d.metadata['Name'] or '').strip()).lower() "
        "for d in importlib.metadata.distributions() if d.metadata and d.metadata.get('Name')}); "
        "print(json.dumps(names))"
    )
    try:
        r = subprocess.run(
            [python_exe, "-c", probe_code],
            capture_output=True,
            text=True,
            timeout=15.0,
            encoding="utf-8",
            errors="replace",
        )
    except subprocess.TimeoutExpired as exc:
        raise ComfyError(f"查询目标 Python 已装包超时 ({python_exe})。") from exc
    except OSError as exc:
        raise ComfyError(f"无法执行目标 Python ({python_exe}): {exc}") from exc

    if r.returncode != 0:
        raise ComfyError(
            f"目标 Python 环境查询已安装包失败 ({python_exe}): {(r.stderr or r.stdout or '').strip()[:240]}"
        )
    try:
        parsed = json.loads((r.stdout or "").strip())
        if isinstance(parsed, list):
            return {normalize_pep503_name(str(x)) for x in parsed if x}
    except json.JSONDecodeError:
        pass
    return set()


def _is_pip_network_or_index_error(output_text: str) -> bool:
    """区分 pip 网络/镜像索引故障（可切下一镜像重试）与本地 C++/CUDA 编译失败（不盲目重试）。"""
    low = (output_text or "").lower()
    compile_markers = (
        "failed building wheel",
        "microsoft visual c++",
        "error: command",
        "compilation terminated",
        "nvcc fatal",
        "cmake error",
        "ninja: build stopped",
        "no module named 'cmake'",
    )
    network_markers = (
        "connectionerror",
        "readtimeouterror",
        "newconnectionerror",
        "maxretryerror",
        "proxyerror",
        "sslerror",
        "timed out",
        "failed to establish a new connection",
        "temporary failure in name resolution",
        "getaddrinfo failed",
        "could not find a version that satisfies",
        "no matching distribution found",
        "http error 403",
        "http error 404",
        "http error 502",
        "http error 503",
        "http error 504",
        "connection reset by peer",
        "remotedisconnected",
    )
    has_net = any(m in low for m in network_markers)
    has_compile = any(m in low for m in compile_markers)
    return has_net and not has_compile


def _validate_custom_git_mirror(raw: str) -> str:
    cleaned = (raw or "").strip()
    if any(c.isspace() or ord(c) < 32 for c in cleaned):
        raise ComfyError("--git-mirror 不能包含空白或控制字符。")
    if not re.match(r"(?i)^https?://", cleaned):
        raise ComfyError("--git-mirror 必须为 auto / direct / gh-proxy 或 http(s):// 开头的镜像前缀。")
    if len(cleaned) > MAX_GIT_MIRROR_CHARS:
        raise ComfyError(f"--git-mirror 长度不能超过 {MAX_GIT_MIRROR_CHARS} 字符。")
    sec = _detect_secret_reason(cleaned)
    if sec:
        raise ComfyError(f"拒绝包含敏感凭据的 --git-mirror（命中 {sec}）。")
    clean_gm, issues = _inspect_endpoint_url(cleaned)
    if issues:
        raise ComfyError(f"--git-mirror 不能包含凭据、查询参数或片段（检测到: {', '.join(issues)}）。")
    return clean_gm


def _resolve_git_clone_candidates(
    clean_repo_url: str,
    git_mirror_arg: str,
    profile_git_mirror: str | None,
    *,
    git_exe: str,
    child_env: dict[str, str],
    dry_run: bool,
) -> list[tuple[str, str]]:
    """根据 --git-mirror 与档案偏好决定 Git clone 候选 (mirror_label, clone_url) 顺序。"""
    host = (urllib.parse.urlsplit(clean_repo_url).hostname or "").lower()
    is_github = host == "github.com"

    if git_mirror_arg == "direct":
        return [("direct", clean_repo_url)]

    if git_mirror_arg == "gh-proxy":
        if is_github:
            return [("gh-proxy", f"https://gh-proxy.org/{clean_repo_url}")]
        return [("direct", clean_repo_url)]

    if git_mirror_arg != "auto":
        prefix = _validate_custom_git_mirror(git_mirror_arg)
        return [("custom_mirror", f"{prefix.rstrip('/')}/{clean_repo_url}")]

    # --git-mirror auto
    if not is_github:
        return [("direct", clean_repo_url)]

    if profile_git_mirror:
        p_clean = profile_git_mirror.rstrip("/")
        return [
            ("profile_mirror", f"{p_clean}/{clean_repo_url}"),
            ("direct", clean_repo_url),
            ("gh-proxy", f"https://gh-proxy.org/{clean_repo_url}"),
        ]

    if dry_run:
        return [
            ("direct (auto-fallback -> gh-proxy)", clean_repo_url),
            ("gh-proxy", f"https://gh-proxy.org/{clean_repo_url}"),
        ]

    # 先快速探直连 (10s)，失败则自动切国内 gh-proxy 加速镜像
    direct_ok = False
    try:
        probe = subprocess.run(
            [git_exe, "ls-remote", "--heads", "--", clean_repo_url],
            capture_output=True,
            text=True,
            timeout=10.0,
            env=child_env,
            encoding="utf-8",
            errors="replace",
        )
        direct_ok = probe.returncode == 0
    except (subprocess.TimeoutExpired, OSError):
        direct_ok = False

    if direct_ok:
        return [
            ("direct", clean_repo_url),
            ("gh-proxy", f"https://gh-proxy.org/{clean_repo_url}"),
        ]
    return [
        ("gh-proxy", f"https://gh-proxy.org/{clean_repo_url}"),
        ("direct", clean_repo_url),
    ]


def _install_custom_node_manager(
    base_url: str,
    clean_repo_url: str,
    *,
    dry_run: bool,
) -> dict[str, Any]:
    if dry_run:
        return {
            "mode": "manager",
            "dry_run": True,
            "url": base_url,
            "repo_url": clean_repo_url,
            "planned_endpoint": "/customnode/install/git_url",
            "planned_payload": {"url": clean_repo_url},
            "restart_recommended": True,
        }

    last_st = 404
    last_body: Any = None
    used_ep = "/customnode/install/git_url"
    for ep in ("/customnode/install/git_url", "/api/customnode/install/git_url"):
        used_ep = ep
        st, body = http_json(
            base_url,
            ep,
            method="POST",
            json_body={"url": clean_repo_url},
            timeout=180.0,
            allow_status=(200, 400, 403, 404, 405, 500),
        )
        last_st, last_body = st, body
        if st not in (404, 405):
            break

    if last_st == 403:
        raise ComfyError(
            "ComfyUI-Manager 拒绝通过 Git URL 安装节点 (HTTP 403)："
            "当前 security_level 或 allow_git_url_install 禁止外部 Git URL 安装。"
            "若 ComfyUI 在本机运行，建议改用 `--mode local`（支持国内镜像与 PyTorch 保护），"
            "或在 ComfyUI-Manager config.ini 中放开限制。"
        )
    if last_st == 400:
        raise ComfyError(f"ComfyUI-Manager 安装请求被拒 (HTTP 400): {last_body}")
    if last_st != 200:
        raise ComfyError(f"ComfyUI-Manager 安装接口调用失败 (HTTP {last_st}, {used_ep}): {last_body}")

    changed = True
    if isinstance(last_body, dict) and last_body.get("changed") is False:
        changed = False
    return {
        "mode": "manager",
        "url": base_url,
        "repo_url": clean_repo_url,
        "endpoint": used_ep,
        "status": "installed" if changed else "already_installed",
        "changed": changed,
        "manager_response": last_body,
        "restart_required": changed,
    }


class _ZipSecurityError(ComfyError):
    """ZIP 安全校验失败（Zip-Slip、符号链接、超限），绝不静默跳过。"""


def _validate_zip_archive_url(raw_url: str) -> str:
    """严格校验节点 ZIP 发布包 URL，仅允许干净的 http(s)://.../*.zip 地址。"""
    cleaned = (raw_url or "").strip()
    if not cleaned:
        raise ComfyError("ZIP 下载地址不能为空。")
    if cleaned.startswith("-"):
        raise ComfyError(f"拒绝疑似参数注入的 ZIP 地址: {cleaned[:120]}")
    if any(ch.isspace() or ord(ch) < 32 for ch in cleaned):
        raise ComfyError(f"ZIP 地址不能包含空白或控制字符: {cleaned[:120]}")
    if not re.match(r"(?i)^https?://", cleaned):
        raise ComfyError(f"仅允许 http:// 或 https:// 协议的 ZIP 地址，已拒绝: {cleaned[:120]}")
    sec = _detect_secret_reason(cleaned)
    if sec:
        raise ComfyError(f"拒绝包含敏感凭据的 ZIP 地址（命中 {sec}）。")
    sp = urllib.parse.urlsplit(cleaned)
    if sp.username is not None or sp.password is not None or "@" in (sp.netloc or ""):
        raise ComfyError("拒绝在 ZIP 地址中内嵌用户名/密码/Token 凭据。")
    if not sp.hostname:
        raise ComfyError(f"ZIP 地址缺少有效主机名: {cleaned[:120]}")
    try:
        _ = sp.port
    except ValueError as exc:
        raise ComfyError(f"ZIP 地址端口非法: {cleaned[:120]}") from exc
    segments = [seg for seg in sp.path.split("/") if seg]
    if not segments or any(seg in (".", "..") for seg in segments):
        raise ComfyError(f"ZIP 下载路径非法: {cleaned[:120]}")
    if not sp.path.lower().endswith(".zip"):
        raise ComfyError(f"目标地址不是 .zip 压缩包: {cleaned[:120]}")
    return _sanitize_http_url(cleaned)


def _derive_safe_zip_folder_name(clean_zip_url: str) -> str:
    sp = urllib.parse.urlsplit(clean_zip_url)
    segments = [seg for seg in sp.path.split("/") if seg]
    if not segments:
        raise ComfyError(f"无法从 ZIP 地址推导目录名: {clean_zip_url}")
    raw_name = urllib.parse.unquote(segments[-1])
    if raw_name.lower().endswith(".zip"):
        raw_name = raw_name[:-4]
    folder = re.sub(r"[^A-Za-z0-9._-]", "_", raw_name).strip(" .")
    if not folder or folder in (".", "..") or folder.startswith("-"):
        raise ComfyError(f"推导出的 ZIP 节点目录名非法: {raw_name!r}")
    return folder


def _classify_install_target(raw_target: str) -> dict[str, Any]:
    """区分节点包别名（如 comfyui-henjicc）、ZIP 发布包 URL 与普通 Git 仓库 URL。"""
    cleaned = (raw_target or "").strip()
    if not cleaned:
        raise ComfyError("必须指定节点包别名、ZIP 下载地址或 Git 仓库 URL。")
    alias_key = cleaned.lower()
    if alias_key in KNOWN_NODE_PACK_ALIASES:
        spec = KNOWN_NODE_PACK_ALIASES[alias_key]
        return {
            "kind": "alias",
            "alias": alias_key,
            "folder_name": str(spec["folder_name"]),
            "zip_urls": tuple(str(u) for u in spec["zip_urls"]),
            "git_urls": tuple(str(u) for u in spec["git_urls"]),
            "needs_git": False,
        }
    if re.match(r"(?i)^https?://", cleaned):
        sp = urllib.parse.urlsplit(cleaned)
        if sp.path.lower().endswith(".zip"):
            clean_zip = _validate_zip_archive_url(cleaned)
            return {
                "kind": "zip",
                "zip_url": clean_zip,
                "folder_name": _derive_safe_zip_folder_name(clean_zip),
                "needs_git": False,
            }
    clean_git = _validate_git_repo_url(cleaned)
    return {
        "kind": "git",
        "repo_url": clean_git,
        "folder_name": _derive_safe_repo_folder_name(clean_git),
        "needs_git": True,
    }


def _build_safe_opener_for_proxy(proxy_url: str | None) -> urllib.request.OpenerDirector:
    if not proxy_url:
        return _SAFE_OPENER
    scheme = (urllib.parse.urlsplit(proxy_url).scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ComfyError(
            f"ZIP 直链下载仅支持 http/https 代理（当前为 {scheme}）；请改用 http 代理或 Git 仓库安装。"
        )
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}),
        _SafeRedirectHandler(),
    )


def _download_and_extract_node_zip(
    zip_url: str,
    custom_nodes_dir: Path,
    folder_name: str,
    *,
    proxy_url: str | None = None,
    timeout: float = 180.0,
) -> dict[str, Any]:
    """流式下载 ZIP 发布包（<=128 MiB、校验 PK\\x03\\x04、防 Zip-Slip 与符号链接、自动剥离单一顶层目录、原子落盘）。"""
    safe_url = _sanitize_http_url(zip_url)
    cn_root = custom_nodes_dir.resolve()
    dest_dir = (cn_root / folder_name).resolve()
    if dest_dir.parent != cn_root:
        raise ComfyError(f"目标节点目录越界，已拦截: {dest_dir}")
    if dest_dir.exists():
        raise ComfyError(f"目标节点目录已存在，为防误覆盖已拒绝 ZIP 解压安装: {dest_dir}")

    opener = _build_safe_opener_for_proxy(proxy_url)
    uid = f"{os.getpid()}.{uuid.uuid4().hex[:8]}"
    zip_tmp = cn_root / f".{folder_name}.{uid}.zip.part"
    stage_dir = cn_root / f".{folder_name}.{uid}.stage"

    try:
        req = urllib.request.Request(safe_url, headers={"User-Agent": USER_AGENT}, method="GET")
        written = 0
        magic = b""
        try:
            with opener.open(req, timeout=timeout) as resp:
                if resp.status != 200:
                    raise ComfyError(f"ZIP 下载失败 (HTTP {resp.status}): {safe_url}")
                clen_hdr = resp.headers.get("Content-Length")
                if clen_hdr and clen_hdr.strip().isdigit():
                    if int(clen_hdr.strip()) > MAX_NODE_ZIP_BYTES:
                        raise ComfyError(
                            f"ZIP 包体积超过安全上限 ({MAX_NODE_ZIP_BYTES // (1024 * 1024)} MiB): {safe_url}"
                        )
                with open(zip_tmp, "wb") as out_fh:
                    while True:
                        buf = resp.read(256 * 1024)
                        if not buf:
                            break
                        if len(magic) < 4:
                            magic += buf[: 4 - len(magic)]
                        written += len(buf)
                        if written > MAX_NODE_ZIP_BYTES:
                            raise ComfyError(
                                f"ZIP 包下载体积超过安全上限 ({MAX_NODE_ZIP_BYTES // (1024 * 1024)} MiB): {safe_url}"
                            )
                        out_fh.write(buf)
        except urllib.error.HTTPError as exc:
            raise ComfyError(f"ZIP 下载失败 (HTTP {exc.code}): {safe_url}") from exc
        except NETWORK_EXCEPTIONS as exc:
            reason = getattr(exc, "reason", None) or str(exc)
            raise ComfyError(f"ZIP 下载连接失败 ({safe_url}): {reason}") from exc

        if written < 4 or magic[:4] != b"PK\x03\x04":
            raise ComfyError(f"下载内容不是有效 ZIP 压缩包（魔数校验失败，可能为错误页面）: {safe_url}")

        # 严格预检所有 ZIP 成员（Zip-Slip / 绝对路径 / 盘符 / 符号链接 / 体积炸弹）
        try:
            with zipfile.ZipFile(zip_tmp, "r") as zf:
                infos = zf.infolist()
                if not infos:
                    raise ComfyError(f"ZIP 压缩包为空: {safe_url}")
                if len(infos) > MAX_ZIP_MEMBERS:
                    raise _ZipSecurityError(f"ZIP 条目数超过安全上限 ({len(infos)} > {MAX_ZIP_MEMBERS})。")

                parsed_entries: list[tuple[zipfile.ZipInfo, list[str]]] = []
                declared_uncompressed = 0
                for info in infos:
                    unix_mode = info.external_attr >> 16
                    if (
                        stat.S_ISLNK(unix_mode)
                        or stat.S_ISFIFO(unix_mode)
                        or stat.S_ISCHR(unix_mode)
                        or stat.S_ISBLK(unix_mode)
                        or stat.S_ISSOCK(unix_mode)
                    ):
                        raise _ZipSecurityError(
                            f"ZIP 包含不允许的符号链接或特殊文件条目，已拒绝解压: {info.filename!r}"
                        )
                    raw_name = info.filename
                    if "\x00" in raw_name:
                        raise _ZipSecurityError(f"ZIP 条目名包含非法 NUL 字符: {raw_name!r}")
                    if raw_name.startswith(("/", "\\")):
                        raise _ZipSecurityError(f"ZIP 包含绝对路径条目，已拒绝解压: {raw_name!r}")
                    if re.match(r"^[A-Za-z]:", raw_name):
                        raise _ZipSecurityError(f"ZIP 包含 Windows 盘符路径条目，已拒绝解压: {raw_name!r}")
                    raw_parts = [seg for seg in re.split(r"[/\\]+", raw_name) if seg]
                    if any(seg == ".." for seg in raw_parts):
                        raise _ZipSecurityError(f"ZIP 包含路径穿越条目 (..)，已拒绝解压: {raw_name!r}")
                    if any(":" in seg for seg in raw_parts):
                        raise _ZipSecurityError(f"ZIP 包含非法冒号/盘符段，已拒绝解压: {raw_name!r}")
                    norm_parts = [seg for seg in raw_parts if seg != "."]
                    if not norm_parts or norm_parts[0] == "__MACOSX":
                        continue
                    declared_uncompressed += max(0, int(info.file_size))
                    if declared_uncompressed > MAX_ZIP_UNCOMPRESSED_BYTES:
                        raise _ZipSecurityError(
                            f"ZIP 解压后总大小超过安全上限 ({MAX_ZIP_UNCOMPRESSED_BYTES // (1024 * 1024)} MiB)。"
                        )
                    parsed_entries.append((info, norm_parts))

                if not parsed_entries:
                    raise ComfyError(f"ZIP 压缩包不包含有效可解压文件: {safe_url}")

                top_names = {parts[0] for _, parts in parsed_entries}
                has_nested = any(len(parts) >= 2 for _, parts in parsed_entries)
                stripped_root: str | None = next(iter(top_names)) if (len(top_names) == 1 and has_nested) else None

                final_entries: list[tuple[zipfile.ZipInfo, list[str]]] = []
                file_count = 0
                for info, parts in parsed_entries:
                    rel_parts = parts[1:] if stripped_root is not None else parts
                    if not rel_parts:
                        continue
                    if not info.is_dir():
                        file_count += 1
                    final_entries.append((info, rel_parts))

                if file_count == 0:
                    raise ComfyError(f"ZIP 压缩包不含任何普通文件: {safe_url}")

                # 原子暂存目录解压（失败时由 finally 彻底清理，绝不留下半解压残留）
                stage_dir.mkdir(parents=False, exist_ok=False)
                stage_root = stage_dir.resolve()
                actual_written = 0
                for info, rel_parts in final_entries:
                    target_p = (stage_root / Path(*rel_parts)).resolve()
                    if not target_p.is_relative_to(stage_root):
                        raise _ZipSecurityError(f"ZIP 条目解压路径越界，已拦截: {info.filename!r}")
                    if info.is_dir():
                        target_p.mkdir(parents=True, exist_ok=True)
                    else:
                        target_p.parent.mkdir(parents=True, exist_ok=True)
                        with zf.open(info, "r") as src_f, open(target_p, "wb") as dst_f:
                            while True:
                                chunk = src_f.read(256 * 1024)
                                if not chunk:
                                    break
                                actual_written += len(chunk)
                                if actual_written > MAX_ZIP_UNCOMPRESSED_BYTES:
                                    raise _ZipSecurityError(
                                        f"ZIP 实际解压大小超过安全上限 ({MAX_ZIP_UNCOMPRESSED_BYTES // (1024 * 1024)} MiB)。"
                                    )
                                dst_f.write(chunk)
        except zipfile.BadZipFile as exc:
            raise ComfyError(f"ZIP 压缩包已损坏 ({safe_url}): {exc}") from exc

        stage_dir.rename(dest_dir)
        return {
            "source_url": safe_url,
            "zip_bytes": written,
            "extracted_files_count": file_count,
            "stripped_root_dir": stripped_root,
            "dest_dir": str(dest_dir),
        }
    finally:
        zip_tmp.unlink(missing_ok=True)
        if stage_dir.exists():
            shutil.rmtree(stage_dir, ignore_errors=True)


def _finalize_local_node_install(
    *,
    dest_dir: Path,
    py_path: Path,
    pip_order: list[str],
    child_env: dict[str, str],
    no_deps: bool,
    run_install_script: bool,
    source_label: str,
) -> tuple[dict[str, Any], bool, bool, list[str]]:
    """对本地安装目录统一执行 PyTorch 保护的 requirements.txt 依赖安装与 install.py 安全门禁。"""
    deps_report: dict[str, Any] = {
        "has_requirements": False,
        "installed": False,
        "skipped_protected_packages": [],
        "high_risk_packages": [],
        "pip_mirror_used": None,
    }
    req_file = dest_dir / "requirements.txt"
    if req_file.is_file():
        deps_report["has_requirements"] = True
        if no_deps:
            deps_report["skipped_reason"] = "--no-deps"
        else:
            installed_pkgs = _get_installed_python_packages(str(py_path))
            req_lines = req_file.read_text(encoding="utf-8-sig", errors="replace").splitlines()
            filtered = filter_requirements_lines(
                req_lines, installed_pkgs, base_dir=dest_dir, repo_root=dest_dir
            )
            deps_report["skipped_protected_packages"] = filtered["skipped_protected_packages"]
            deps_report["high_risk_packages"] = filtered["high_risk_packages"]
            deps_report["kept_count"] = len(filtered["kept_lines"])

            if not filtered["kept_lines"]:
                deps_report["installed"] = True
                deps_report["skipped_reason"] = "所有依赖均在核心保护清单中或为空"
            else:
                tmp_path: str | None = None
                try:
                    with tempfile.NamedTemporaryFile(
                        mode="w",
                        suffix=".txt",
                        prefix="comfy_ctl_req_",
                        encoding="utf-8",
                        delete=False,
                    ) as tf:
                        tmp_path = tf.name
                        tf.write("\n".join(filtered["kept_lines"]) + "\n")

                    pip_errors: list[str] = []
                    pip_ok = False
                    for idx_m, m_name in enumerate(pip_order):
                        m_url, m_host = PIP_MIRROR_URLS[m_name]
                        cmd = [
                            str(py_path),
                            "-m",
                            "pip",
                            "install",
                            "--upgrade-strategy",
                            "only-if-needed",
                            "-r",
                            tmp_path,
                            "-i",
                            m_url,
                            "--trusted-host",
                            m_host,
                        ]
                        try:
                            pr = subprocess.run(
                                cmd,
                                capture_output=True,
                                text=True,
                                timeout=600.0,
                                env=child_env,
                                encoding="utf-8",
                                errors="replace",
                            )
                        except subprocess.TimeoutExpired:
                            pip_errors.append(f"{m_name}: pip 安装超时 (600s)")
                            continue
                        except OSError as exc:
                            raise ComfyError(f"无法启动 pip ({py_path}): {exc}") from exc

                        if pr.returncode == 0:
                            pip_ok = True
                            deps_report["installed"] = True
                            deps_report["pip_mirror_used"] = m_name
                            break

                        combined_out = ((pr.stderr or "") + "\n" + (pr.stdout or "")).strip()
                        pip_errors.append(f"{m_name}: {combined_out[-400:]}")
                        if idx_m + 1 < len(pip_order) and _is_pip_network_or_index_error(combined_out):
                            continue
                        break

                    if not pip_ok:
                        hr_hint = ""
                        if filtered["high_risk_packages"]:
                            hr_hint = (
                                f"（检测到高风险编译依赖 {filtered['high_risk_packages']}，"
                                "Windows/CUDA 环境通常需要对应 Python 版本的预编译 wheel。）"
                            )
                        raise ComfyError(
                            f"{source_label}已落盘至 {dest_dir}，但依赖安装失败{hr_hint}: {'; '.join(pip_errors)}"
                        )
                finally:
                    if tmp_path:
                        try:
                            Path(tmp_path).unlink(missing_ok=True)
                        except OSError:
                            pass

    install_py = dest_dir / "install.py"
    has_install_script = install_py.is_file()
    install_script_executed = False
    if has_install_script and run_install_script:
        try:
            ir = subprocess.run(
                [str(py_path), str(install_py)],
                cwd=str(dest_dir),
                capture_output=True,
                text=True,
                timeout=300.0,
                env=child_env,
                encoding="utf-8",
                errors="replace",
            )
            if ir.returncode != 0:
                raise ComfyError(
                    f"执行节点 install.py 失败 ({install_py}): {((ir.stderr or '') + (ir.stdout or '')).strip()[-400:]}"
                )
            install_script_executed = True
        except subprocess.TimeoutExpired as exc:
            raise ComfyError(f"执行节点 install.py 超时 (300s): {install_py}") from exc
        except OSError as exc:
            raise ComfyError(f"无法执行 install.py ({install_py}): {exc}") from exc

    hints: list[str] = []
    if has_install_script and not install_script_executed:
        hints.append(
            f"节点包包含 install.py ({install_py})；出于安全考虑未自动执行，请审阅后再按需带 `--run-install-script` 运行。"
        )
    if deps_report["skipped_protected_packages"]:
        hints.append(
            f"已跳过受保护核心包 {deps_report['skipped_protected_packages']}，避免覆盖当前 PyTorch/CUDA 环境。"
        )
    if deps_report["high_risk_packages"]:
        hints.append(
            f"依赖列表含高风险编译包 {deps_report['high_risk_packages']}，若后续导入失败请安装匹配 Python/CUDA 版本的预编译 wheel。"
        )
    hints.append("安装完成后需重启 ComfyUI 才能加载新节点（可执行 `comfy_ctl.py restart --wait`）。")
    return deps_report, has_install_script, install_script_executed, hints


def _resolve_pip_mirror_order(pip_mirror_arg: str, profile: dict[str, Any]) -> list[str]:
    prefs = profile.get("preferences") or {}
    eff_pip_pref = pip_mirror_arg
    if eff_pip_pref == "auto" and prefs.get("pip_mirror") in ("tsinghua", "aliyun", "pypi"):
        eff_pip_pref = str(prefs["pip_mirror"])
    if eff_pip_pref in PIP_MIRROR_URLS:
        return [eff_pip_pref] + [m for m in ("tsinghua", "aliyun", "pypi") if m != eff_pip_pref]
    return ["tsinghua", "aliyun", "pypi"]


def _install_custom_node_zip_local(
    *,
    zip_urls: tuple[str, ...],
    folder_name: str,
    comfy_root: str,
    python_exe: str,
    pip_mirror_arg: str,
    proxy_url: str | None,
    proxy_redacted: str | None,
    no_deps: bool,
    run_install_script: bool,
    dry_run: bool,
    profile: dict[str, Any],
    alias: str | None = None,
    git_fallback_urls: tuple[str, ...] = (),
    git_exe: str | None = None,
    git_mirror_arg: str = "auto",
) -> dict[str, Any]:
    root_path = Path(comfy_root).resolve()
    if not _is_valid_comfy_root(root_path):
        raise ComfyError(f"无效的 ComfyUI 根目录（缺少 main.py 或 custom_nodes/）: {comfy_root}")
    py_path = Path(python_exe).resolve()
    if not py_path.is_file():
        raise ComfyError(f"无效的 Python 可执行文件路径: {python_exe}")

    custom_nodes_dir = (root_path / "custom_nodes").resolve()
    dest_dir = (custom_nodes_dir / folder_name).resolve()
    if dest_dir.parent != custom_nodes_dir:
        raise ComfyError(f"目标节点目录越界，已拦截: {dest_dir}")

    pip_order = _resolve_pip_mirror_order(pip_mirror_arg, profile)
    child_env = _build_child_env_with_proxy(proxy_url)
    prefs = profile.get("preferences") or {}
    profile_git_mirror = prefs.get("git_mirror") if isinstance(prefs.get("git_mirror"), str) else None

    if dry_run:
        already_exists = dest_dir.exists()
        already_cloned = dest_dir.is_dir() and (dest_dir / ".git").exists()
        req_preview: dict[str, Any] | None = None
        req_file = dest_dir / "requirements.txt"
        if already_exists and req_file.is_file() and not no_deps:
            installed_pkgs = _get_installed_python_packages(str(py_path))
            req_lines = req_file.read_text(encoding="utf-8-sig", errors="replace").splitlines()
            req_preview = filter_requirements_lines(
                req_lines, installed_pkgs, base_dir=dest_dir, repo_root=dest_dir
            )
        install_py = dest_dir / "install.py"
        planned_git: list[dict[str, str]] = []
        for gurl in git_fallback_urls:
            cands = _resolve_git_clone_candidates(
                gurl,
                git_mirror_arg,
                profile_git_mirror,
                git_exe=git_exe or "git",
                child_env=child_env,
                dry_run=True,
            )
            for lbl, cu in cands:
                planned_git.append({"repo_url": gurl, "mirror": lbl, "clone_url": cu})
        out_dry: dict[str, Any] = {
            "mode": "local",
            "dry_run": True,
            "target_type": "alias" if alias else "zip",
            "folder_name": folder_name,
            "planned_install_method": (
                "zip_with_git_fallback" if (git_fallback_urls and git_exe) else "zip"
            ),
            "planned_zip_urls": list(zip_urls),
            "dest_dir": str(dest_dir),
            "already_exists": already_exists,
            "already_cloned": already_cloned,
            "comfy_root": str(root_path),
            "python_exe": str(py_path),
            "git_available": bool(git_exe),
            "pip_mirror_order": pip_order,
            "proxy": proxy_redacted,
            "no_deps": no_deps,
            "has_install_script": bool(already_exists and install_py.is_file()),
            "requirements_preview": req_preview,
            "restart_recommended": True,
        }
        if alias:
            out_dry["alias"] = alias
        if planned_git:
            out_dry["planned_git_fallback"] = planned_git
        return out_dry

    # 若别名目录已是现有 Git 仓库，直接复用其目录并校验依赖（与 Git 模式一致）
    if alias and dest_dir.is_dir() and (dest_dir / ".git").exists():
        deps_report, has_install_script, install_script_executed, hints = _finalize_local_node_install(
            dest_dir=dest_dir,
            py_path=py_path,
            pip_order=pip_order,
            child_env=child_env,
            no_deps=no_deps,
            run_install_script=run_install_script,
            source_label="节点仓库",
        )
        return {
            "mode": "local",
            "install_method": "existing_git",
            "alias": alias,
            "status": "already_exists",
            "dest_dir": str(dest_dir),
            "comfy_root": str(root_path),
            "python_exe": str(py_path),
            "proxy": proxy_redacted,
            "dependencies": deps_report,
            "has_install_script": has_install_script,
            "install_script_path": str(dest_dir / "install.py") if has_install_script else None,
            "install_script_executed": install_script_executed,
            "restart_required": True,
            "hints": hints,
        }

    if dest_dir.exists():
        raise ComfyError(f"目标节点目录已存在，为防误覆盖已拒绝覆盖安装: {dest_dir}")

    zip_errors: list[str] = []
    extract_info: dict[str, Any] | None = None
    for z_url in zip_urls:
        try:
            extract_info = _download_and_extract_node_zip(
                z_url,
                custom_nodes_dir,
                folder_name,
                proxy_url=proxy_url,
                timeout=180.0,
            )
            break
        except _ZipSecurityError:
            raise
        except ComfyError as exc:
            zip_errors.append(f"{z_url}: {exc}")

    if extract_info is not None:
        deps_report, has_install_script, install_script_executed, hints = _finalize_local_node_install(
            dest_dir=dest_dir,
            py_path=py_path,
            pip_order=pip_order,
            child_env=child_env,
            no_deps=no_deps,
            run_install_script=run_install_script,
            source_label="ZIP 节点包",
        )
        res_zip: dict[str, Any] = {
            "mode": "local",
            "install_method": "zip",
            "status": "installed",
            "source_url": extract_info["source_url"],
            "zip_bytes": extract_info["zip_bytes"],
            "extracted_files_count": extract_info["extracted_files_count"],
            "stripped_root_dir": extract_info["stripped_root_dir"],
            "dest_dir": extract_info["dest_dir"],
            "comfy_root": str(root_path),
            "python_exe": str(py_path),
            "proxy": proxy_redacted,
            "dependencies": deps_report,
            "has_install_script": has_install_script,
            "install_script_path": str(dest_dir / "install.py") if has_install_script else None,
            "install_script_executed": install_script_executed,
            "restart_required": True,
            "hints": hints,
        }
        if alias:
            res_zip["alias"] = alias
        if zip_errors:
            res_zip["fallback_errors"] = zip_errors
        return res_zip

    # 若为别名且所有 ZIP 渠道失败且本机有 git，自动降级走 CNB -> GitHub (+ gh-proxy) Git 克隆
    if git_fallback_urls and git_exe:
        git_errors: list[str] = []
        for g_url in git_fallback_urls:
            try:
                res_git = _install_custom_node_local(
                    clean_repo_url=g_url,
                    comfy_root=str(root_path),
                    python_exe=str(py_path),
                    git_exe=git_exe,
                    git_mirror_arg=git_mirror_arg,
                    pip_mirror_arg=pip_mirror_arg,
                    proxy_url=proxy_url,
                    proxy_redacted=proxy_redacted,
                    no_deps=no_deps,
                    run_install_script=run_install_script,
                    dry_run=False,
                    profile=profile,
                    folder_name_override=folder_name,
                )
                if alias:
                    res_git["alias"] = alias
                res_git["install_method"] = "git_fallback"
                res_git["zip_fallback_errors"] = zip_errors
                return res_git
            except ComfyError as exc:
                git_errors.append(f"{g_url}: {exc}")
        raise ComfyError(
            f"安装 '{alias or folder_name}' 失败（ZIP 与 Git 渠道均不可用）: "
            f"ZIP=[{'; '.join(zip_errors)}]; GIT=[{'; '.join(git_errors)}]"
        )

    raise ComfyError(f"通过 ZIP 安装 '{alias or folder_name}' 失败: {'; '.join(zip_errors)}")


def _install_custom_node_local(
    *,
    clean_repo_url: str,
    comfy_root: str,
    python_exe: str,
    git_exe: str,
    git_mirror_arg: str,
    pip_mirror_arg: str,
    proxy_url: str | None,
    proxy_redacted: str | None,
    no_deps: bool,
    run_install_script: bool,
    dry_run: bool,
    profile: dict[str, Any],
    folder_name_override: str | None = None,
) -> dict[str, Any]:
    root_path = Path(comfy_root).resolve()
    if not _is_valid_comfy_root(root_path):
        raise ComfyError(f"无效的 ComfyUI 根目录（缺少 main.py 或 custom_nodes/）: {comfy_root}")
    py_path = Path(python_exe).resolve()
    if not py_path.is_file():
        raise ComfyError(f"无效的 Python 可执行文件路径: {python_exe}")

    custom_nodes_dir = (root_path / "custom_nodes").resolve()
    folder_name = folder_name_override or _derive_safe_repo_folder_name(clean_repo_url)
    dest_dir = (custom_nodes_dir / folder_name).resolve()
    if dest_dir.parent != custom_nodes_dir:
        raise ComfyError(f"目标节点目录越界，已拦截: {dest_dir}")

    already_cloned = dest_dir.is_dir() and (dest_dir / ".git").exists()
    if dest_dir.exists() and not already_cloned:
        raise ComfyError(
            f"目标目录已存在但不是 Git 仓库，为防误覆盖已拒绝安装: {dest_dir}"
        )

    prefs = profile.get("preferences") or {}
    profile_git_mirror = prefs.get("git_mirror") if isinstance(prefs.get("git_mirror"), str) else None
    child_env = _build_child_env_with_proxy(proxy_url)

    clone_candidates = _resolve_git_clone_candidates(
        clean_repo_url,
        git_mirror_arg,
        profile_git_mirror,
        git_exe=git_exe,
        child_env=child_env,
        dry_run=dry_run,
    )
    pip_order = _resolve_pip_mirror_order(pip_mirror_arg, profile)

    if dry_run:
        req_preview: dict[str, Any] | None = None
        req_file = dest_dir / "requirements.txt"
        if already_cloned and req_file.is_file() and not no_deps:
            installed_pkgs = _get_installed_python_packages(str(py_path))
            req_lines = req_file.read_text(encoding="utf-8-sig", errors="replace").splitlines()
            req_preview = filter_requirements_lines(
                req_lines, installed_pkgs, base_dir=dest_dir, repo_root=dest_dir
            )
        install_py = dest_dir / "install.py"
        return {
            "mode": "local",
            "dry_run": True,
            "repo_url": clean_repo_url,
            "planned_clone_url": clone_candidates[0][1],
            "planned_git_mirror": clone_candidates[0][0],
            "dest_dir": str(dest_dir),
            "already_cloned": already_cloned,
            "comfy_root": str(root_path),
            "python_exe": str(py_path),
            "pip_mirror_order": pip_order,
            "proxy": proxy_redacted,
            "no_deps": no_deps,
            "has_install_script": bool(already_cloned and install_py.is_file()),
            "requirements_preview": req_preview,
            "restart_recommended": True,
        }

    # 1) Git clone（若尚未克隆）
    used_mirror = "existing"
    used_clone_url = clean_repo_url
    clone_status = "already_exists"
    if not already_cloned:
        clone_errors: list[str] = []
        cloned_ok = False
        for m_label, c_url in clone_candidates:
            if dest_dir.exists():
                shutil.rmtree(dest_dir, ignore_errors=True)
            try:
                r = subprocess.run(
                    [git_exe, "clone", "--depth", "1", "--", c_url, str(dest_dir)],
                    capture_output=True,
                    text=True,
                    timeout=300.0,
                    env=child_env,
                    encoding="utf-8",
                    errors="replace",
                )
            except subprocess.TimeoutExpired:
                clone_errors.append(f"{m_label}: git clone 超时 (300s)")
                shutil.rmtree(dest_dir, ignore_errors=True)
                continue
            except OSError as exc:
                raise ComfyError(f"无法执行 git ({git_exe}): {exc}") from exc

            if r.returncode == 0 and (dest_dir / ".git").exists():
                cloned_ok = True
                used_mirror = m_label
                used_clone_url = c_url
                clone_status = "cloned"
                break
            err_snip = (r.stderr or r.stdout or "").strip()[-300:]
            clone_errors.append(f"{m_label}: {err_snip}")
            shutil.rmtree(dest_dir, ignore_errors=True)

        if not cloned_ok:
            raise ComfyError(f"克隆节点仓库失败 ({clean_repo_url}): {'; '.join(clone_errors)}")

        # 若通过镜像加速克隆，立即将 origin 重置回原仓库 URL，避免长期绑定第三方代理
        if used_clone_url != clean_repo_url:
            try:
                subprocess.run(
                    [git_exe, "-C", str(dest_dir), "remote", "set-url", "origin", "--", clean_repo_url],
                    capture_output=True,
                    text=True,
                    timeout=15.0,
                    env=child_env,
                    encoding="utf-8",
                    errors="replace",
                )
            except Exception:
                pass

    # 2) requirements.txt 依赖安全安装（拦截已装 PyTorch/CUDA 核心包）与 install.py 安全门禁
    deps_report, has_install_script, install_script_executed, hints = _finalize_local_node_install(
        dest_dir=dest_dir,
        py_path=py_path,
        pip_order=pip_order,
        child_env=child_env,
        no_deps=no_deps,
        run_install_script=run_install_script,
        source_label="仓库",
    )

    install_py = dest_dir / "install.py"
    return {
        "mode": "local",
        "repo_url": clean_repo_url,
        "clone_status": clone_status,
        "git_mirror_used": used_mirror,
        "origin_reset_to_upstream": used_clone_url != clean_repo_url and clone_status == "cloned",
        "dest_dir": str(dest_dir),
        "comfy_root": str(root_path),
        "python_exe": str(py_path),
        "proxy": proxy_redacted,
        "dependencies": deps_report,
        "has_install_script": has_install_script,
        "install_script_path": str(install_py) if has_install_script else None,
        "install_script_executed": install_script_executed,
        "restart_required": True,
        "hints": hints,
    }


def _build_offline_env_response(
    *,
    attempted_url: str | None,
    online_error: str | None,
    explicit_root: str | None,
    explicit_py: str | None,
    profile: dict[str, Any],
) -> dict[str, Any]:
    """在 --offline 或服务端不可达时降级构造纯本地只读环境探测报告（零异常、零 git 子进程）。"""
    prefs = profile.get("preferences") or {}
    relaunch_cmd_raw = prefs.get("relaunch_cmd")
    relaunch_cmd = relaunch_cmd_raw.strip() if isinstance(relaunch_cmd_raw, str) and relaunch_cmd_raw.strip() else None
    has_relaunch = bool(relaunch_cmd)

    discovered = _discover_local_installations_safe()
    c_root, c_root_src, c_py, c_py_src, path_warnings = _resolve_offline_local_paths(
        explicit_root=explicit_root,
        explicit_py=explicit_py,
        profile=profile,
        discovered=discovered,
    )

    git_exe = shutil.which("git")
    uv_exe = shutil.which("uv")
    if not uv_exe and c_py:
        uv_sib = Path(c_py).parent / ("uv.exe" if os.name == "nt" else "uv")
        if uv_sib.is_file():
            uv_exe = str(uv_sib.resolve())
    proxy_env = _collect_sanitized_proxy_env()

    scan_info: dict[str, Any] | None = None
    if c_root:
        scan_info = _scan_local_custom_nodes_dir(Path(c_root))

    has_manager_dir = bool(scan_info and scan_info["has_comfy_manager_dir"])
    has_henjicc_dir = bool(scan_info and scan_info["has_henjicc_bridge_dir"])
    can_local = bool(c_root and c_py and git_exe)
    can_local_zip = bool(c_root and c_py)
    restart_strategy = "profile_relaunch_cmd" if has_relaunch else "start_service_required"

    local_env_out: dict[str, Any] = {
        "pid": None,
        "python_exe": c_py,
        "python_exe_source": c_py_src,
        "comfy_root": c_root,
        "comfy_root_source": c_root_src,
        "git": git_exe,
        "uv": uv_exe,
        "proxy_env": proxy_env,
    }
    if scan_info is not None:
        local_env_out.update(scan_info)

    hints: list[str] = []
    hints.extend(path_warnings)
    if online_error:
        hints.append(f"当前 ComfyUI 服务未运行或端点不可达，已自动降级为本地离线探测（原因: {online_error}）。")
    else:
        hints.append("当前为离线本地探测模式（--offline），未连接 ComfyUI HTTP 服务。")
    if not c_root:
        hints.append(
            "未自动定位到本机 ComfyUI 根目录，请传入 `--comfy-root <路径>` 或执行 `comfy_ctl.py profile set --comfy-root <路径>`。"
        )
    if not c_py:
        hints.append(
            "未自动定位到 ComfyUI Python 解释器，请传入 `--python <路径>` 或执行 `comfy_ctl.py profile set --python-exe <路径>`。"
        )
    if not git_exe:
        hints.append(
            "本机 PATH 未找到 git（Git 仓库安装需要 Git，但 ZIP 发布包与 `comfyui-henjicc` 别名仍可直接免 Git 安装）。"
        )
    launch_hints = [
        str(d["launch_hint"]).strip()
        for d in discovered
        if isinstance(d, dict) and isinstance(d.get("launch_hint"), str) and d["launch_hint"].strip()
    ]
    if launch_hints:
        hints.append(f"可参考启动本机 ComfyUI: {launch_hints[0]}")
    elif not has_relaunch:
        hints.append("如需在线执行工作流或管理重启，请先启动本机 ComfyUI，或通过 `profile set --relaunch-cmd` 配置启动命令。")

    return {
        "mode": "offline_local",
        "online": False,
        "online_error": online_error,
        "url": attempted_url,
        "is_local_host": True,
        "is_proxy_forward": False,
        "git_available": bool(git_exe),
        "uv_available": bool(uv_exe),
        "proxy_env": proxy_env,
        "profile_relaunch_cmd": relaunch_cmd,
        "discovered_installations": discovered,
        "manager": {
            "installed": has_manager_dir,
            "detected_via": "local_custom_nodes_dir" if has_manager_dir else "offline_unavailable",
            "version": None,
            "supports_boot_id": False,
            "boot_id": None,
            "installed_count": scan_info["installed_custom_nodes_count"] if scan_info else None,
        },
        "henjicc_bridge": {
            "installed": has_henjicc_dir,
            "detected_via": "local_custom_nodes_dir" if has_henjicc_dir else "offline_unavailable",
        },
        "local_env": local_env_out,
        "profile_preferences": {
            "pip_mirror": prefs.get("pip_mirror"),
            "git_mirror": prefs.get("git_mirror"),
            "has_relaunch_cmd": has_relaunch,
        },
        "can_auto_install_local": can_local,
        "can_install_zip_local": can_local_zip,
        "can_use_manager_api": False,
        "restart_strategy": restart_strategy,
        "hints": hints,
    }


def _build_offline_install_dry_run(
    *,
    raw_target: str,
    target_info: dict[str, Any],
    explicit_root: str | None,
    explicit_py: str | None,
    git_exe: str | None,
    git_mirror_arg: str,
    pip_mirror_arg: str,
    proxy_url: str | None,
    proxy_redacted: str | None,
    no_deps: bool,
    profile: dict[str, Any],
    online_error: str | None,
    requested_mode: str = "auto",
) -> dict[str, Any]:
    """在 --dry-run 且服务端离线/不可达（即使无本机 ComfyUI 目录）时生成完整安全的离线预演报告。"""
    t_kind = target_info["kind"]
    folder_name = str(target_info["folder_name"])
    needs_git = bool(target_info["needs_git"])

    discovered = _discover_local_installations_safe()
    c_root, c_root_src, c_py, c_py_src, _ = _resolve_offline_local_paths(
        explicit_root=explicit_root,
        explicit_py=explicit_py,
        profile=profile,
        discovered=discovered,
    )

    prefs = profile.get("preferences") or {}
    profile_git_mirror = prefs.get("git_mirror") if isinstance(prefs.get("git_mirror"), str) else None
    pip_order = _resolve_pip_mirror_order(pip_mirror_arg, profile)
    child_env = _build_child_env_with_proxy(proxy_url)

    zip_candidates: list[str] = []
    clone_candidates: list[dict[str, str]] = []
    if t_kind == "alias":
        zip_candidates = list(target_info["zip_urls"])
        for gurl in target_info["git_urls"]:
            cands = _resolve_git_clone_candidates(
                gurl,
                git_mirror_arg,
                profile_git_mirror,
                git_exe=git_exe or "git",
                child_env=child_env,
                dry_run=True,
            )
            for lbl, cu in cands:
                clone_candidates.append({"repo_url": gurl, "mirror": lbl, "clone_url": cu})
    elif t_kind == "zip":
        zip_candidates = [str(target_info["zip_url"])]
    else:
        raw_cands = _resolve_git_clone_candidates(
            target_info["repo_url"],
            git_mirror_arg,
            profile_git_mirror,
            git_exe=git_exe or "git",
            child_env=child_env,
            dry_run=True,
        )
        for lbl, cu in raw_cands:
            clone_candidates.append({"mirror": lbl, "clone_url": cu})

    target_dir: str | None = None
    already_exists = False
    already_cloned = False
    has_install_script = False
    req_preview: dict[str, Any] | None = None

    if c_root:
        root_path = Path(c_root).resolve()
        custom_nodes_dir = (root_path / "custom_nodes").resolve()
        dest_dir = (custom_nodes_dir / folder_name).resolve()
        if dest_dir.parent != custom_nodes_dir:
            raise ComfyError(f"目标节点目录越界，已拦截: {dest_dir}")
        target_dir = str(dest_dir)
        already_exists = dest_dir.exists()
        already_cloned = dest_dir.is_dir() and (dest_dir / ".git").exists()
        has_install_script = bool(already_exists and (dest_dir / "install.py").is_file())
        req_file = dest_dir / "requirements.txt"
        if already_exists and req_file.is_file() and not no_deps:
            req_lines = req_file.read_text(encoding="utf-8-sig", errors="replace").splitlines()
            installed_pkgs: set[str] | None = None
            if c_py:
                try:
                    installed_pkgs = _get_installed_python_packages(c_py)
                except ComfyError:
                    installed_pkgs = None
            if installed_pkgs is not None:
                req_preview = filter_requirements_lines(
                    req_lines, installed_pkgs, base_dir=dest_dir, repo_root=dest_dir
                )
            else:
                req_preview = filter_requirements_lines(
                    req_lines, set(PROTECTED_CORE_PACKAGES), base_dir=dest_dir, repo_root=dest_dir
                )
                req_preview["static_preview"] = True
                req_preview["note"] = "未定位到可执行 Python，已按静态核心保护清单预演受保护包与高风险编译包。"

    missing_local_env: list[str] = []
    if not c_root:
        missing_local_env.append("comfy_root")
    if not c_py:
        missing_local_env.append("python_exe")
    if needs_git and not git_exe:
        missing_local_env.append("git")

    hint_parts: list[str] = []
    if requested_mode == "manager":
        hint_parts.append("`--mode manager` 实际安装需要在线 ComfyUI-Manager 服务；当前仅展示离线预演信息。")
    if missing_local_env:
        hint_parts.append(
            f"实际执行本地安装前需补齐: {', '.join(missing_local_env)}（可传 `--comfy-root` / `--python` 或执行 `profile set`）。"
        )
    else:
        hint_parts.append("本机安装前提已齐备，去掉 `--dry-run` 即可执行本地加速安装（含 PyTorch/CUDA 保护）。")
    if online_error:
        hint_parts.append(f"在线服务端点当前不可达（{online_error}），已安全降级为离线预演。")

    out: dict[str, Any] = {
        "mode": "offline_dry_run",
        "online": False,
        "online_error": online_error,
        "dry_run": True,
        "target": raw_target,
        "target_type": t_kind,
        "folder_name": folder_name,
        "target_dir": target_dir,
        "dest_dir": target_dir,
        "comfy_root": c_root,
        "comfy_root_source": c_root_src,
        "python_exe": c_py,
        "python_exe_source": c_py_src,
        "git_available": bool(git_exe),
        "already_exists": already_exists,
        "already_cloned": already_cloned,
        "pip_mirror_order": pip_order,
        "proxy": proxy_redacted,
        "no_deps": no_deps,
        "protected_core_packages": sorted(PROTECTED_CORE_PACKAGES),
        "high_risk_compiled_packages": sorted(HIGH_RISK_COMPILED_PACKAGES),
        "has_install_script": has_install_script,
        "requirements_preview": req_preview,
        "discovered_installations": discovered,
        "restart_recommended": True,
        "restart_note": "ComfyUI 当前未运行或处于离线模式；实际安装完成后请启动或重启 ComfyUI 以加载新节点。",
        "hint": " ".join(hint_parts),
    }
    if t_kind == "alias":
        out["alias"] = target_info["alias"]
        out["planned_install_method"] = (
            "zip_with_git_fallback" if (clone_candidates and git_exe) else "zip"
        )
        out["zip_candidates"] = zip_candidates
        out["planned_zip_urls"] = zip_candidates
        out["clone_candidates"] = clone_candidates
        out["planned_git_fallback"] = clone_candidates
    elif t_kind == "zip":
        out["planned_install_method"] = "zip"
        out["zip_candidates"] = zip_candidates
        out["planned_zip_urls"] = zip_candidates
    else:
        out["repo_url"] = target_info["repo_url"]
        out["clone_candidates"] = clone_candidates
        if clone_candidates:
            out["planned_clone_url"] = clone_candidates[0]["clone_url"]
            out["planned_git_mirror"] = clone_candidates[0]["mirror"]
    if missing_local_env:
        out["missing_local_env"] = missing_local_env
    return out


def _build_offline_restart_dry_run(
    attempted_url: str | None,
    online_error: str | None,
) -> dict[str, Any]:
    prof = load_machine_profile()
    relaunch_cmd_raw = (prof.get("preferences") or {}).get("relaunch_cmd")
    has_relaunch = bool(isinstance(relaunch_cmd_raw, str) and relaunch_cmd_raw.strip())
    discovered = _discover_local_installations_safe()
    strategy = "profile_relaunch_cmd" if has_relaunch else "start_service_required"
    return {
        "mode": "offline_dry_run",
        "online": False,
        "online_error": online_error,
        "url": attempted_url,
        "dry_run": True,
        "restarted": False,
        "strategy": strategy,
        "relaunch_cmd_configured": has_relaunch,
        "has_relaunch_cmd": has_relaunch,
        "manual_restart_required": not has_relaunch,
        "discovered_installations": discovered,
        "hint": "当前 ComfyUI 服务未运行或端点不可达，无需重启；请先启动本机 ComfyUI 或恢复服务端点。",
    }


def cmd_custom_nodes(args: argparse.Namespace) -> dict[str, Any]:
    action = args.cn_cmd

    if action == "env":
        offline_flag = bool(getattr(args, "offline", False))
        explicit_root_arg = getattr(args, "comfy_root", None)
        explicit_py_arg = getattr(args, "python", None)
        prof = load_machine_profile()
        attempted_url = normalize_url(args.url) if args.url else None

        if offline_flag:
            return _build_offline_env_response(
                attempted_url=attempted_url,
                online_error=None,
                explicit_root=explicit_root_arg,
                explicit_py=explicit_py_arg,
                profile=prof,
            )

        try:
            base_url = resolve_base_url(args.url)
            _, stats = http_json(base_url, "/system_stats", timeout=5.0)
            if not isinstance(stats, dict) or not isinstance(stats.get("system"), dict):
                raise ComfyError(f"/system_stats 返回格式异常（目标服务可能不是 ComfyUI）: {str(stats)[:200]}")
        except ComfyError as exc:
            return _build_offline_env_response(
                attempted_url=attempted_url,
                online_error=str(exc),
                explicit_root=explicit_root_arg,
                explicit_py=explicit_py_arg,
                profile=prof,
            )

        mgr = _probe_manager_info(base_url, include_installed=True)
        bridge = _probe_henjicc_bridge(base_url, include_telemetry=False, include_runtime=True)
        bridge_rt = (
            bridge.get("runtime")
            if bridge.get("installed") and isinstance(bridge.get("runtime"), dict)
            else None
        )
        local_env = _detect_local_comfy_env(base_url, stats=stats, profile=prof, bridge_info=bridge)
        if local_env["is_local_host"] and not local_env["is_proxy_forward"]:
            if explicit_root_arg:
                cand_r = Path(explicit_root_arg).expanduser()
                if _is_valid_comfy_root(cand_r):
                    local_env["comfy_root"] = str(cand_r.resolve())
                    local_env["comfy_root_source"] = "cli_arg"
            if explicit_py_arg:
                cand_p = Path(explicit_py_arg).expanduser()
                if cand_p.is_file():
                    local_env["python_exe"] = str(cand_p.resolve())
                    local_env["python_exe_source"] = "cli_arg"

        prefs = prof.get("preferences") or {}

        can_local = bool(
            local_env["is_local_host"]
            and not local_env["is_proxy_forward"]
            and local_env["comfy_root"]
            and local_env["python_exe"]
            and local_env["git"]
        )
        can_local_zip = bool(
            local_env["is_local_host"]
            and not local_env["is_proxy_forward"]
            and local_env["comfy_root"]
            and local_env["python_exe"]
        )
        can_manager = bool(mgr["installed"])
        has_relaunch = bool(prefs.get("relaunch_cmd"))

        if can_manager:
            restart_strategy = "manager_api"
        elif local_env["is_local_host"] and not local_env["is_proxy_forward"] and has_relaunch:
            restart_strategy = "profile_relaunch_cmd"
        else:
            restart_strategy = "manual_required"

        hints: list[str] = []
        if local_env["is_local_host"] and not local_env["is_proxy_forward"]:
            if not local_env["comfy_root"]:
                hints.append(
                    "未能自动推导 ComfyUI 根目录，请传入 `--comfy-root <路径>` 或执行 `comfy_ctl.py profile set --comfy-root <路径>`。"
                )
            if not local_env["python_exe"]:
                hints.append(
                    "未能自动定位 ComfyUI Python 可执行文件，请传入 `--python <路径>` 或执行 `comfy_ctl.py profile set --python-exe <路径>`。"
                )
            if not local_env["git"]:
                hints.append(
                    "本机 PATH 未找到 git（Git 仓库安装需要 Git，但 ZIP 发布包与 `comfyui-henjicc` 别名仍可直接免 Git 安装）。"
                )
        elif local_env["is_proxy_forward"]:
            hints.append("检测到端口转发/容器/跨系统环境，仅支持通过 ComfyUI-Manager API 安装与重启。")
        else:
            hints.append("目标为远端 ComfyUI 服务，仅支持通过 ComfyUI-Manager API 安装与重启。")
        if restart_strategy == "manual_required":
            hints.append(
                "未检测到 ComfyUI-Manager 且未配置 relaunch_cmd；装完节点后需人工重启，或通过 `profile set --relaunch-cmd` 配置受控重启命令。"
            )
        if not bridge.get("installed"):
            hints.append(
                "可选：安装 `comfyui-henjicc`（`comfy_ctl.py custom-nodes install comfyui-henjicc`）可解锁精准硬件遥测、运行目录探测、原子取消任务与 8 套 2026 精选工作流。"
            )

        mgr_out: dict[str, Any] = {
            "installed": mgr["installed"],
            "version": mgr["version"],
            "supports_boot_id": mgr["supports_boot_id"],
            "boot_id": mgr["boot_id"],
            "installed_count": mgr["installed_count"],
        }
        if args.verbose and mgr["installed_packs"] is not None:
            mgr_out["installed_packs"] = mgr["installed_packs"]

        bridge_out: dict[str, Any] = {"installed": bool(bridge.get("installed"))}
        if bridge.get("installed"):
            bridge_out["node_version"] = bridge.get("node_version")
            bridge_out["bridge_protocol"] = bridge.get("bridge_protocol")
            bridge_out["features"] = bridge.get("features") or {}
            if bridge_rt is not None:
                inst_nodes = bridge_rt.get("installedCustomNodes")
                rt_out: dict[str, Any] = {
                    "basePath": bridge_rt.get("basePath"),
                    "modelsRoot": bridge_rt.get("modelsRoot"),
                    "pythonExecutable": bridge_rt.get("pythonExecutable"),
                    "customNodesDirs": bridge_rt.get("customNodesDirs"),
                    "modelSearchPaths": bridge_rt.get("modelSearchPaths"),
                    "hasComfyManager": bridge_rt.get("hasComfyManager"),
                    "installedCustomNodesCount": len(inst_nodes) if isinstance(inst_nodes, list) else None,
                    "importFailures": bridge_rt.get("importFailures") or [],
                }
                if args.verbose and isinstance(inst_nodes, list):
                    rt_out["installedCustomNodes"] = inst_nodes
                bridge_out["runtime"] = rt_out

        local_env_out: dict[str, Any] | None = None
        if local_env["is_local_host"] and not local_env["is_proxy_forward"]:
            local_env_out = {
                "pid": local_env["pid"],
                "python_exe": local_env["python_exe"],
                "python_exe_source": local_env["python_exe_source"],
                "comfy_root": local_env["comfy_root"],
                "comfy_root_source": local_env["comfy_root_source"],
                "git": local_env["git"],
                "uv": local_env["uv"],
                "proxy_env": local_env["proxy_env"],
            }
            if bridge_rt is not None:
                inst_nodes = bridge_rt.get("installedCustomNodes")
                local_env_out["models_root"] = bridge_rt.get("modelsRoot")
                local_env_out["model_search_paths"] = bridge_rt.get("modelSearchPaths")
                local_env_out["custom_nodes_dirs"] = bridge_rt.get("customNodesDirs")
                local_env_out["has_comfy_manager"] = bridge_rt.get("hasComfyManager")
                local_env_out["installed_custom_nodes_count"] = (
                    len(inst_nodes) if isinstance(inst_nodes, list) else None
                )
                local_env_out["import_failures"] = bridge_rt.get("importFailures") or []

        return {
            "mode": "online",
            "online": True,
            "url": base_url,
            "is_local_host": local_env["is_local_host"],
            "is_proxy_forward": local_env["is_proxy_forward"],
            "manager": mgr_out,
            "henjicc_bridge": bridge_out,
            "local_env": local_env_out,
            "profile_preferences": {
                "pip_mirror": prefs.get("pip_mirror"),
                "git_mirror": prefs.get("git_mirror"),
                "has_relaunch_cmd": has_relaunch,
            },
            "can_auto_install_local": can_local,
            "can_install_zip_local": can_local_zip,
            "can_use_manager_api": can_manager,
            "restart_strategy": restart_strategy,
            "hints": hints,
        }

    if action == "lookup":
        offline_flag = bool(getattr(args, "offline", False))
        queries: list[str] = []
        seen_q: set[str] = set()
        for ct in args.class_types or []:
            s = str(ct).strip()
            if s and s not in seen_q:
                seen_q.add(s)
                queries.append(s)

        resolved_url: str | None = None
        lookup_mode: str | None = "offline" if offline_flag else None
        online_status: bool | None = False if offline_flag else None
        online_error: str | None = None
        wf_format: str | None = None
        skipped_core_nodes: list[str] = []

        if args.from_workflow:
            raw_wf_doc = _load_workflow_json_any(args.from_workflow)
            wf_is_ui = is_ui_workflow_format(raw_wf_doc) or isinstance(raw_wf_doc.get("nodes"), list)
            if args.url and not offline_flag:
                normalize_url(args.url)

            use_offline_wf_scan = offline_flag
            if not use_offline_wf_scan:
                try:
                    resolved_url = resolve_base_url(args.url)
                    if not wf_is_ui:
                        wf = load_api_workflow(args.from_workflow)
                        report = validate_workflow_against_server(resolved_url, wf, auto_fix_paths=False)
                        wf_format = "api"
                        online_status = True
                        for mn in report.get("missing_nodes") or []:
                            s = str(mn).strip()
                            if s and s not in seen_q:
                                seen_q.add(s)
                                queries.append(s)
                    else:
                        ui_types, wf_format = _extract_workflow_class_types(raw_wf_doc)
                        schemas = fetch_schemas(resolved_url, ui_types)
                        online_status = True
                        for ct in ui_types:
                            if ct not in schemas and ct not in seen_q:
                                seen_q.add(ct)
                                queries.append(ct)
                except ComfyError as exc:
                    resolved_url = None
                    online_error = str(exc)
                    use_offline_wf_scan = True

            if use_offline_wf_scan:
                lookup_mode = "offline_workflow_scan"
                online_status = False
                offline_cands, wf_format, skipped_core_nodes = _extract_workflow_candidate_nodes_offline(raw_wf_doc)
                for cn in offline_cands:
                    if cn not in seen_q:
                        seen_q.add(cn)
                        queries.append(cn)
                if not queries:
                    out_empty_off: dict[str, Any] = {
                        "mode": "offline_workflow_scan",
                        "online": False,
                        "url": None,
                        "from_workflow": str(Path(args.from_workflow).resolve()),
                        "workflow_format": wf_format,
                        "skipped_core_nodes": skipped_core_nodes,
                        "queries": [],
                        "results": {},
                        "unique_repos": [],
                        "note": "离线扫描未检测到内置核心节点之外的第三方自定义节点。",
                    }
                    if online_error:
                        out_empty_off["online_error"] = online_error
                    return out_empty_off
            elif not queries:
                return {
                    "online": True,
                    "url": resolved_url,
                    "from_workflow": str(Path(args.from_workflow).resolve()),
                    "workflow_format": wf_format,
                    "queries": [],
                    "results": {},
                    "unique_repos": [],
                    "note": "工作流中未检测到缺失节点，无需安装额外自定义节点包。",
                }

        if not queries:
            raise ComfyError("请提供至少一个节点 class_type，或使用 --from-workflow <wf.json> 自动提取缺失节点。")

        limit = max(1, int(args.limit))
        warnings: list[str] = []
        node_map: dict[str, Any] = {}
        map_source = args.source
        cache_file: str | None = None

        if args.source != "registry":
            try:
                node_map, map_source, cache_file, map_warnings = _load_extension_node_map(
                    args.source, refresh_cache=args.refresh_cache
                )
                warnings.extend(map_warnings)
            except ComfyError as exc:
                if offline_flag or lookup_mode == "offline_workflow_scan":
                    map_source = "unavailable"
                    warnings.append(f"离线模式下未能加载节点映射表（无本地缓存且无法联网）: {exc}")
                else:
                    raise

        # 可选在线交叉核验已装扩展包（--offline 或未启动服务时绝不阻塞/报错）
        prof = load_machine_profile()
        comfy_root_hint = (prof.get("paths") or {}).get("comfy_root")
        if resolved_url is None and not offline_flag and lookup_mode != "offline_workflow_scan":
            if args.url:
                try:
                    cand_url = normalize_url(args.url)
                    st, _ = http_json(cand_url, "/system_stats", timeout=2.0, allow_status=(200, 404))
                    if st == 200:
                        resolved_url = cand_url
                except ComfyError:
                    pass
            else:
                try:
                    resolved_url = resolve_base_url(None)
                except ComfyError:
                    resolved_url = None

        if resolved_url and not comfy_root_hint:
            try:
                loc = _detect_local_comfy_env(resolved_url, profile=prof)
                comfy_root_hint = loc.get("comfy_root")
            except ComfyError:
                pass

        if not comfy_root_hint:
            for item in _discover_local_installations_safe():
                cand_r = item.get("comfy_root")
                if isinstance(cand_r, str) and cand_r.strip() and _is_valid_comfy_root(Path(cand_r)):
                    comfy_root_hint = cand_r
                    break

        server_checked, installed_urls, installed_names = _collect_installed_node_identifiers(
            resolved_url, comfy_root_hint
        )

        def _is_installed(repo_url: str, title: str = "") -> bool:
            ru, rb = _normalize_repo_key(repo_url)
            if ru in installed_urls or rb in installed_names:
                return True
            if title:
                _, tb = _normalize_repo_key(title)
                if tb in installed_names:
                    return True
            return False

        # 单遍构建 4 级匹配索引（exact / bare_name / pattern / substring）
        repo_meta_map: dict[str, dict[str, Any]] = {}
        exact_lower_idx: dict[str, dict[str, list[str]]] = {}
        bare_idx: dict[str, dict[str, list[str]]] = {}
        full_idx: dict[str, dict[str, list[str]]] = {}
        pattern_entries: list[tuple[str, re.Pattern[str], str]] = []

        if node_map:
            for repo_url, val in node_map.items():
                if not isinstance(val, list) or not val:
                    continue
                r_url = str(repo_url).strip()
                if not r_url:
                    continue
                node_list_raw = val[0] if isinstance(val[0], list) else []
                meta = val[1] if len(val) >= 2 and isinstance(val[1], dict) else {}
                title = str(meta.get("title_aux") or r_url.rstrip("/").rsplit("/", 1)[-1])
                host = (urllib.parse.urlsplit(r_url).hostname or "").lower()
                is_github = 0 if host == "github.com" else 1
                is_gist = 1 if "gist." in host else 0
                repo_tokens = _tokenize_identifier(f"{r_url.rsplit('/', 1)[-1]} {title}")

                norm_nodes: list[tuple[str, str, str]] = []
                for raw_n in node_list_raw:
                    if not isinstance(raw_n, str):
                        continue
                    reg = raw_n.strip()
                    if not reg:
                        continue
                    reg_low = reg.lower()
                    exact_lower_idx.setdefault(reg_low, {}).setdefault(r_url, []).append(reg)
                    reg_bare = _normalize_bare_node_name(reg)
                    reg_full = _normalize_full_node_name(reg)
                    if len(reg_bare) >= 4:
                        bare_idx.setdefault(reg_bare, {}).setdefault(r_url, []).append(reg)
                    if len(reg_full) >= 4 and reg_full != reg_bare:
                        full_idx.setdefault(reg_full, {}).setdefault(r_url, []).append(reg)
                    norm_nodes.append((reg, reg_bare, reg_full))

                repo_meta_map[r_url] = {
                    "title": title,
                    "is_github": is_github,
                    "is_gist": is_gist,
                    "repo_tokens": repo_tokens,
                    "norm_nodes": norm_nodes,
                }

                pat_str = meta.get("nodename_pattern")
                if isinstance(pat_str, str) and pat_str.strip() and len(pat_str) <= 256:
                    try:
                        pattern_entries.append((r_url, re.compile(pat_str), title))
                    except re.error:
                        continue

        def _dedup_cap(names: list[str], cap: int = 6) -> list[str]:
            out_n: list[str] = []
            seen_n: set[str] = set()
            for n in names:
                if n not in seen_n:
                    seen_n.add(n)
                    out_n.append(n)
                    if len(out_n) >= cap:
                        break
            return out_n

        results: dict[str, list[dict[str, Any]]] = {}
        unique_repo_map: dict[str, dict[str, Any]] = {}

        for cls_name in queries:
            cls_lower = cls_name.lower()
            q_bare = _normalize_bare_node_name(cls_name)
            q_full = _normalize_full_node_name(cls_name)
            cls_tokens = _tokenize_identifier(cls_name)
            bare_tokens = _tokenize_identifier(_extract_bare_segment(cls_name))
            q_meaningful = {t for t in bare_tokens if len(t) >= 3}

            candidates: list[tuple[tuple[int, int, int, int, int, int, int, str], dict[str, Any]]] = []
            seen_repos: set[str] = set()

            if node_map:
                # Tier 1: exact (case-sensitive first, then case-insensitive)
                for r_url, matched_list in (exact_lower_idx.get(cls_lower) or {}).items():
                    if r_url in seen_repos:
                        continue
                    seen_repos.add(r_url)
                    rm = repo_meta_map[r_url]
                    title = rm["title"]
                    overlap = len(cls_tokens & rm["repo_tokens"])
                    inst = _is_installed(r_url, title)
                    exact_case = any(n == cls_name for n in matched_list)
                    sorted_names = sorted(matched_list, key=lambda n: (0 if n == cls_name else 1, n.lower()))
                    hint = (
                        "该扩展包已安装；若节点仍缺失，通常为导入失败（缺依赖/版本冲突），请检查启动日志或重装依赖。"
                        if inst
                        else "未安装，可通过 `custom-nodes install` 安装后重启。"
                    )
                    sort_key = (
                        1,
                        0 if exact_case else 1,
                        rm["is_gist"],
                        rm["is_github"],
                        -overlap,
                        0,
                        len(r_url),
                        r_url.lower(),
                    )
                    candidates.append(
                        (
                            sort_key,
                            {
                                "repo_url": r_url,
                                "title": title,
                                "match_type": "exact",
                                "matched_registered_names": _dedup_cap(sorted_names, 6),
                                "source": map_source,
                                "already_installed": inst,
                                "status_hint": hint,
                            },
                        )
                    )

                # Tier 2: bare_name (ignore namespace prefix, brackets & version suffixes; len >= 4)
                bare_hits_by_repo: dict[str, tuple[bool, list[str]]] = {}
                if len(q_bare) >= 4:
                    for r_url, m_list in (bare_idx.get(q_bare) or {}).items():
                        if r_url in seen_repos:
                            continue
                        bare_hits_by_repo.setdefault(r_url, (True, []))[1].extend(m_list)
                    for r_url, m_list in (full_idx.get(q_bare) or {}).items():
                        if r_url in seen_repos:
                            continue
                        prev_b, prev_l = bare_hits_by_repo.get(r_url, (False, []))
                        prev_l.extend(m_list)
                        bare_hits_by_repo[r_url] = (prev_b, prev_l)
                if len(q_full) >= 4 and q_full != q_bare:
                    for idx_map in (bare_idx, full_idx):
                        for r_url, m_list in (idx_map.get(q_full) or {}).items():
                            if r_url in seen_repos:
                                continue
                            prev_b, prev_l = bare_hits_by_repo.get(r_url, (False, []))
                            prev_l.extend(m_list)
                            bare_hits_by_repo[r_url] = (prev_b, prev_l)

                for r_url, (is_bare_exact, m_list) in bare_hits_by_repo.items():
                    if r_url in seen_repos:
                        continue
                    seen_repos.add(r_url)
                    rm = repo_meta_map[r_url]
                    title = rm["title"]
                    overlap = len(cls_tokens & rm["repo_tokens"])
                    inst = _is_installed(r_url, title)
                    sorted_names = sorted(
                        m_list,
                        key=lambda n: (
                            0 if _normalize_bare_node_name(n) == q_bare else 1,
                            abs(len(n) - len(cls_name)),
                            len(n),
                            n.lower(),
                        ),
                    )
                    hint = (
                        "该扩展包已安装；若节点仍缺失，通常为导入失败（缺依赖/版本冲突），请检查启动日志或重装依赖。"
                        if inst
                        else "通过裸类名归一匹配命中（已忽略命名空间前缀与版本后缀），可通过 `custom-nodes install` 安装后重启。"
                    )
                    sort_key = (
                        2,
                        0 if is_bare_exact else 1,
                        rm["is_gist"],
                        rm["is_github"],
                        -overlap,
                        0,
                        len(r_url),
                        r_url.lower(),
                    )
                    candidates.append(
                        (
                            sort_key,
                            {
                                "repo_url": r_url,
                                "title": title,
                                "match_type": "bare_name",
                                "matched_registered_names": _dedup_cap(sorted_names, 6),
                                "source": map_source,
                                "already_installed": inst,
                                "status_hint": hint,
                            },
                        )
                    )

                # Tier 3: pattern (nodename_pattern regex)
                for r_url, rx, title_aux in pattern_entries:
                    if r_url in seen_repos:
                        continue
                    if rx.search(cls_name):
                        seen_repos.add(r_url)
                        rm = repo_meta_map.get(r_url)
                        title = title_aux or r_url.rstrip("/").rsplit("/", 1)[-1]
                        if rm:
                            is_gist = rm["is_gist"]
                            is_github = rm["is_github"]
                            overlap = len(cls_tokens & rm["repo_tokens"])
                            pat_names = [
                                reg
                                for reg, rb, _ in rm["norm_nodes"]
                                if (len(q_bare) >= 4 and q_bare in rb) or rx.search(reg)
                            ]
                        else:
                            host = (urllib.parse.urlsplit(r_url).hostname or "").lower()
                            is_github = 0 if host == "github.com" else 1
                            is_gist = 1 if "gist." in host else 0
                            repo_tokens = _tokenize_identifier(f"{r_url.rsplit('/', 1)[-1]} {title}")
                            overlap = len(cls_tokens & repo_tokens)
                            pat_names = []
                        inst = _is_installed(r_url, title)
                        hint = (
                            "该扩展包已安装；若节点仍缺失，通常为导入失败（缺依赖/版本冲突），请检查启动日志或重装依赖。"
                            if inst
                            else "通过节点名正则命中，安装前建议确认仓库描述。"
                        )
                        sort_key = (3, 0, is_gist, is_github, -overlap, 0, len(r_url), r_url.lower())
                        candidates.append(
                            (
                                sort_key,
                                {
                                    "repo_url": r_url,
                                    "title": title,
                                    "match_type": "pattern",
                                    "matched_registered_names": _dedup_cap(pat_names, 6),
                                    "source": map_source,
                                    "already_installed": inst,
                                    "status_hint": hint,
                                },
                            )
                        )

                # Tier 4: substring / all-meaningful-tokens fallback when Tiers 1-3 < limit and len(q_bare) >= 5
                if len(candidates) < limit and len(q_bare) >= 5:
                    for r_url, rm in repo_meta_map.items():
                        if r_url in seen_repos:
                            continue
                        sub_matches: list[tuple[int, int, int, str]] = []
                        for reg, reg_bare, reg_full in rm["norm_nodes"]:
                            if not reg_bare:
                                continue
                            is_sub = (q_bare in reg_bare) or (len(q_full) >= 5 and q_full in reg_full)
                            is_tok = False
                            if not is_sub and len(q_meaningful) >= 2:
                                reg_tokens = _tokenize_identifier(reg)
                                if q_meaningful <= reg_tokens:
                                    is_tok = True
                            if is_sub or is_tok:
                                sub_matches.append(
                                    (
                                        0 if is_sub else 1,
                                        abs(len(reg_bare) - len(q_bare)),
                                        len(reg),
                                        reg,
                                    )
                                )
                        if not sub_matches:
                            continue
                        seen_repos.add(r_url)
                        sub_matches.sort(key=lambda x: (x[0], x[1], x[2], x[3].lower()))
                        best_sub_pen, best_len_diff = sub_matches[0][0], sub_matches[0][1]
                        matched_names = _dedup_cap([m[3] for m in sub_matches], 6)
                        title = rm["title"]
                        overlap = len(cls_tokens & rm["repo_tokens"])
                        inst = _is_installed(r_url, title)
                        hint = (
                            "该扩展包已安装；若节点仍缺失，通常为导入失败（缺依赖/版本冲突），请检查启动日志或重装依赖。"
                            if inst
                            else "通过子串/词元匹配命中，安装前请核对 matched_registered_names 与仓库说明。"
                        )
                        sort_key = (
                            4,
                            best_sub_pen,
                            rm["is_gist"],
                            rm["is_github"],
                            -overlap,
                            best_len_diff,
                            len(r_url),
                            r_url.lower(),
                        )
                        candidates.append(
                            (
                                sort_key,
                                {
                                    "repo_url": r_url,
                                    "title": title,
                                    "match_type": "substring",
                                    "matched_registered_names": matched_names,
                                    "source": map_source,
                                    "already_installed": inst,
                                    "status_hint": hint,
                                },
                            )
                        )

            candidates.sort(key=lambda x: x[0])
            top_items = [item for _, item in candidates[:limit]]

            # 若指定 registry 或映射表 0 命中，兜底查 Comfy Registry
            if args.source == "registry" or not top_items:
                reg_items = _query_comfy_registry(cls_name, limit=limit)
                for ri in reg_items:
                    inst = _is_installed(ri["repo_url"], ri["title"])
                    ri["already_installed"] = inst
                    ri.setdefault("matched_registered_names", [])
                    ri["match_type"] = "registry"
                    ri["status_hint"] = (
                        "该扩展包已安装；若节点仍缺失，请排查启动导入报错。"
                        if inst
                        else "来自 Comfy Registry 搜索结果，安装前请确认仓库匹配。"
                    )
                if reg_items:
                    top_items = reg_items[:limit]

            results[cls_name] = top_items
            if top_items:
                best = top_items[0]
                ru = best["repo_url"]
                if ru not in unique_repo_map:
                    unique_repo_map[ru] = {
                        "repo_url": ru,
                        "title": best["title"],
                        "match_type": best.get("match_type"),
                        "provides_nodes": [cls_name],
                        "already_installed": best["already_installed"],
                        "status_hint": best["status_hint"],
                    }
                else:
                    unique_repo_map[ru]["provides_nodes"].append(cls_name)

        out_lookup: dict[str, Any] = {
            "source": map_source,
            "cache_file": cache_file,
            "server_checked": server_checked,
            "url": resolved_url,
            "queries": queries,
            "results": results,
            "unique_repos": list(unique_repo_map.values()),
            "warnings": warnings,
        }
        if lookup_mode:
            out_lookup["mode"] = lookup_mode
        if online_status is not None:
            out_lookup["online"] = online_status
        if online_error:
            out_lookup["online_error"] = online_error
        if args.from_workflow:
            out_lookup["from_workflow"] = str(Path(args.from_workflow).resolve())
            if wf_format:
                out_lookup["workflow_format"] = wf_format
            if lookup_mode == "offline_workflow_scan":
                out_lookup["skipped_core_nodes"] = skipped_core_nodes
        return out_lookup

    if action == "install":
        target_info = _classify_install_target(args.repo_url)
        t_kind = target_info["kind"]
        needs_git = bool(target_info["needs_git"])
        offline_flag = bool(getattr(args, "offline", False))

        proxy_url: str | None = None
        proxy_redacted: str | None = None
        if args.proxy:
            proxy_url, proxy_redacted = _validate_proxy_url(args.proxy)
        if args.git_mirror not in ("auto", "direct", "gh-proxy"):
            _validate_custom_git_mirror(args.git_mirror)

        prof = load_machine_profile()
        explicit_root = str(Path(args.comfy_root).expanduser().resolve()) if args.comfy_root else None
        explicit_py = str(Path(args.python).expanduser().resolve()) if args.python else None
        if explicit_root and not _is_valid_comfy_root(Path(explicit_root)):
            raise ComfyError(f"--comfy-root 路径无效（需同时包含 main.py 与 custom_nodes/）: {args.comfy_root}")
        if explicit_py and not Path(explicit_py).is_file():
            raise ComfyError(f"--python 路径不存在或不是文件: {args.python}")

        git_exe = shutil.which("git")
        chosen_mode = args.mode
        resolved_url: str | None = None
        local_env: dict[str, Any] | None = None
        mgr_info: dict[str, Any] | None = None

        if offline_flag and args.dry_run:
            return _build_offline_install_dry_run(
                raw_target=args.repo_url,
                target_info=target_info,
                explicit_root=explicit_root,
                explicit_py=explicit_py,
                git_exe=git_exe,
                git_mirror_arg=args.git_mirror,
                pip_mirror_arg=args.pip_mirror,
                proxy_url=proxy_url,
                proxy_redacted=proxy_redacted,
                no_deps=args.no_deps,
                profile=prof,
                online_error=None,
                requested_mode=chosen_mode,
            )

        def _run_local_dispatch(c_root: str, c_py: str) -> dict[str, Any]:
            if t_kind == "alias":
                return _install_custom_node_zip_local(
                    zip_urls=target_info["zip_urls"],
                    folder_name=target_info["folder_name"],
                    comfy_root=c_root,
                    python_exe=c_py,
                    pip_mirror_arg=args.pip_mirror,
                    proxy_url=proxy_url,
                    proxy_redacted=proxy_redacted,
                    no_deps=args.no_deps,
                    run_install_script=args.run_install_script,
                    dry_run=args.dry_run,
                    profile=prof,
                    alias=target_info["alias"],
                    git_fallback_urls=target_info["git_urls"],
                    git_exe=git_exe,
                    git_mirror_arg=args.git_mirror,
                )
            if t_kind == "zip":
                return _install_custom_node_zip_local(
                    zip_urls=(target_info["zip_url"],),
                    folder_name=target_info["folder_name"],
                    comfy_root=c_root,
                    python_exe=c_py,
                    pip_mirror_arg=args.pip_mirror,
                    proxy_url=proxy_url,
                    proxy_redacted=proxy_redacted,
                    no_deps=args.no_deps,
                    run_install_script=args.run_install_script,
                    dry_run=args.dry_run,
                    profile=prof,
                )
            if not git_exe:
                raise ComfyError("本地 Git 仓库安装模式需要本机安装 git（PATH 中未找到 git）。")
            return _install_custom_node_local(
                clean_repo_url=target_info["repo_url"],
                comfy_root=c_root,
                python_exe=c_py,
                git_exe=git_exe,
                git_mirror_arg=args.git_mirror,
                pip_mirror_arg=args.pip_mirror,
                proxy_url=proxy_url,
                proxy_redacted=proxy_redacted,
                no_deps=args.no_deps,
                run_install_script=args.run_install_script,
                dry_run=args.dry_run,
                profile=prof,
            )

        def _run_manager_dispatch(srv_url: str) -> dict[str, Any]:
            if t_kind == "zip":
                raise ComfyError(
                    "ComfyUI-Manager API 仅支持 Git 仓库 URL 安装，ZIP 发布包请使用 `--mode local`（或默认 `--mode auto`）。"
                )
            if t_kind == "alias":
                gurls = target_info["git_urls"]
                if args.dry_run:
                    m_dry = _install_custom_node_manager(srv_url, gurls[0], dry_run=True)
                    m_dry["alias"] = target_info["alias"]
                    m_dry["fallback_git_urls"] = list(gurls[1:])
                    return m_dry
                mgr_errs: list[str] = []
                for gurl in gurls:
                    try:
                        m_res = _install_custom_node_manager(srv_url, gurl, dry_run=False)
                        m_res["alias"] = target_info["alias"]
                        if mgr_errs:
                            m_res["fallback_errors"] = mgr_errs
                        return m_res
                    except ComfyError as exc:
                        mgr_errs.append(f"{gurl}: {exc}")
                raise ComfyError(f"通过 ComfyUI-Manager 安装 '{target_info['alias']}' 失败: {'; '.join(mgr_errs)}")
            return _install_custom_node_manager(srv_url, target_info["repo_url"], dry_run=args.dry_run)

        if offline_flag:
            if chosen_mode == "manager":
                raise ComfyError("`--mode manager` 需要在线 ComfyUI 服务，无法与 `--offline` 同时使用。")
            discovered = _discover_local_installations_safe()
            c_root, _, c_py, _, _ = _resolve_offline_local_paths(
                explicit_root=explicit_root,
                explicit_py=explicit_py,
                profile=prof,
                discovered=discovered,
            )
            if needs_git and not git_exe:
                raise ComfyError("本地安装模式需要本机安装 git（PATH 中未找到 git）。")
            if not c_root:
                raise ComfyError("离线安装未能定位 ComfyUI 根目录，请传入 --comfy-root 或执行 `profile set --comfy-root`。")
            if not c_py:
                raise ComfyError("离线安装未能定位 ComfyUI Python 解释器，请传入 --python 或执行 `profile set --python-exe`。")
            res = _run_local_dispatch(c_root, c_py)
        elif chosen_mode == "local":
            c_root = explicit_root
            c_py = explicit_py
            online_err: str | None = None
            if not c_root or not c_py:
                try:
                    resolved_url = resolve_base_url(args.url)
                    local_env = _detect_local_comfy_env(resolved_url, profile=prof)
                    c_root = c_root or local_env.get("comfy_root")
                    c_py = c_py or local_env.get("python_exe")
                except ComfyError as exc:
                    online_err = str(exc)
                if not c_root or not c_py:
                    discovered = _discover_local_installations_safe()
                    d_root, _, d_py, _, _ = _resolve_offline_local_paths(
                        explicit_root=c_root,
                        explicit_py=c_py,
                        profile=prof,
                        discovered=discovered,
                    )
                    c_root = c_root or d_root
                    c_py = c_py or d_py
            if args.dry_run and (online_err is not None or not c_root or not c_py or (needs_git and not git_exe)):
                return _build_offline_install_dry_run(
                    raw_target=args.repo_url,
                    target_info=target_info,
                    explicit_root=c_root,
                    explicit_py=c_py,
                    git_exe=git_exe,
                    git_mirror_arg=args.git_mirror,
                    pip_mirror_arg=args.pip_mirror,
                    proxy_url=proxy_url,
                    proxy_redacted=proxy_redacted,
                    no_deps=args.no_deps,
                    profile=prof,
                    online_error=online_err,
                    requested_mode=chosen_mode,
                )
            if needs_git and not git_exe:
                raise ComfyError("本地安装模式需要本机安装 git（PATH 中未找到 git）。")
            if not c_root:
                raise ComfyError("未能定位 ComfyUI 根目录，请传入 --comfy-root 或执行 `profile set --comfy-root`。")
            if not c_py:
                raise ComfyError("未能定位 ComfyUI Python 解释器，请传入 --python 或执行 `profile set --python-exe`。")
            res = _run_local_dispatch(c_root, c_py)
        elif chosen_mode == "manager":
            if args.dry_run:
                if args.url:
                    normalize_url(args.url)
                try:
                    resolved_url = resolve_base_url(args.url)
                    _, _ = http_json(resolved_url, "/system_stats", timeout=5.0)
                except ComfyError as exc:
                    return _build_offline_install_dry_run(
                        raw_target=args.repo_url,
                        target_info=target_info,
                        explicit_root=explicit_root,
                        explicit_py=explicit_py,
                        git_exe=git_exe,
                        git_mirror_arg=args.git_mirror,
                        pip_mirror_arg=args.pip_mirror,
                        proxy_url=proxy_url,
                        proxy_redacted=proxy_redacted,
                        no_deps=args.no_deps,
                        profile=prof,
                        online_error=str(exc),
                        requested_mode=chosen_mode,
                    )
            else:
                resolved_url = resolve_base_url(args.url)
            res = _run_manager_dispatch(resolved_url)
        else:
            # auto：若已显式传齐本地 --comfy-root 与 --python（且不需要 git 或本机有 git），直接走本地加速模式
            if explicit_root and explicit_py and (git_exe or not needs_git):
                res = _run_local_dispatch(explicit_root, explicit_py)
            else:
                if args.url:
                    normalize_url(args.url)
                try:
                    resolved_url = resolve_base_url(args.url)
                    local_env = _detect_local_comfy_env(resolved_url, profile=prof)
                except ComfyError as exc:
                    if args.dry_run:
                        return _build_offline_install_dry_run(
                            raw_target=args.repo_url,
                            target_info=target_info,
                            explicit_root=explicit_root,
                            explicit_py=explicit_py,
                            git_exe=git_exe,
                            git_mirror_arg=args.git_mirror,
                            pip_mirror_arg=args.pip_mirror,
                            proxy_url=proxy_url,
                            proxy_redacted=proxy_redacted,
                            no_deps=args.no_deps,
                            profile=prof,
                            online_error=str(exc),
                            requested_mode=chosen_mode,
                        )
                    raise
                c_root = explicit_root or local_env.get("comfy_root")
                c_py = explicit_py or local_env.get("python_exe")
                if (
                    local_env["is_local_host"]
                    and not local_env["is_proxy_forward"]
                    and c_root
                    and c_py
                    and (git_exe or not needs_git)
                ):
                    res = _run_local_dispatch(c_root, c_py)
                elif t_kind == "zip":
                    missing_parts = []
                    if not c_root:
                        missing_parts.append("comfy_root (--comfy-root)")
                    if not c_py:
                        missing_parts.append("python_exe (--python)")
                    raise ComfyError(
                        f"ZIP 发布包仅支持本地安装，当前缺少 {', '.join(missing_parts) or '本机直连条件'}；"
                        "请传入 `--comfy-root` 与 `--python`。"
                    )
                else:
                    mgr_info = _probe_manager_info(resolved_url, include_installed=False)
                    if mgr_info["installed"]:
                        res = _run_manager_dispatch(resolved_url)
                    else:
                        missing_parts = []
                        if needs_git and not git_exe:
                            missing_parts.append("git")
                        if not c_root:
                            missing_parts.append("comfy_root (--comfy-root)")
                        if not c_py:
                            missing_parts.append("python_exe (--python)")
                        raise ComfyError(
                            f"无法自动完成安装：本地模式缺少 {', '.join(missing_parts) or '本机直连条件'}，"
                            "且服务端未检测到 ComfyUI-Manager。请补充 `--comfy-root` / `--python` 或安装 ComfyUI-Manager。"
                        )

        if args.restart and not args.dry_run:
            if offline_flag:
                res["restart"] = {
                    "ok": False,
                    "restarted": False,
                    "skipped": True,
                    "reason": "离线模式 (--offline) 已跳过自动重启；请手动启动 ComfyUI。",
                }
            else:
                try:
                    restart_url = resolved_url or resolve_base_url(args.url)
                    res["restart"] = _execute_restart(
                        restart_url,
                        wait=True,
                        timeout=120.0,
                        verify_nodes=[],
                        force=False,
                        dry_run=False,
                    )
                except ComfyError as exc:
                    res["restart"] = {"ok": False, "restarted": False, "error": str(exc)}
        return res

    raise ComfyError(f"未知 custom-nodes 子命令: {action}")


# =============================================================================
# restart: 队列安全门禁 + 分级受控重启 + boot_id 权威复连 + 节点核验
# =============================================================================


def _is_expected_reboot_disconnect(exc: BaseException) -> bool:
    """判定连接中断是否属于 ComfyUI-Manager os.execv 重启导致的预期断链。"""
    if isinstance(exc, ConnectionRefusedError):
        return False
    if isinstance(
        exc,
        (
            ConnectionResetError,
            ConnectionAbortedError,
            BrokenPipeError,
            http.client.RemoteDisconnected,
            http.client.BadStatusLine,
            http.client.IncompleteRead,
        ),
    ):
        return True
    if isinstance(exc, urllib.error.URLError):
        reason = getattr(exc, "reason", None)
        if isinstance(reason, ConnectionRefusedError):
            return False
        if isinstance(
            reason,
            (
                ConnectionResetError,
                ConnectionAbortedError,
                BrokenPipeError,
                http.client.RemoteDisconnected,
                http.client.BadStatusLine,
                http.client.IncompleteRead,
                EOFError,
            ),
        ):
            return True
        txt = str(reason or exc).lower()
        if any(k in txt for k in ("connection reset", "remote end closed", "badstatusline", "eof", "aborted")):
            return True
    return False


def _trigger_manager_reboot(base_url: str) -> dict[str, Any]:
    """按 POST /manager/reboot -> POST /api/manager/reboot -> GET /manager/reboot 容错触发 Manager 重启。"""
    token = os.environ.get("COMFYUI_TOKEN") or os.environ.get("COMFYUI_API_KEY")

    def _send(method: str, path: str) -> tuple[str, int | None, str]:
        url = f"{normalize_url(base_url)}{path}"
        headers: dict[str, str] = {"User-Agent": USER_AGENT}
        data: bytes | None = None
        if method == "POST":
            data = b"{}"
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with _SAFE_OPENER.open(req, timeout=10.0) as resp:
                body = resp.read().decode("utf-8", errors="replace")
                return "ok", resp.status, body
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
            return "http_error", exc.code, body
        except BaseException as exc:
            if _is_expected_reboot_disconnect(exc):
                return "reboot_disconnect", None, str(exc)
            if isinstance(exc, NETWORK_EXCEPTIONS):
                reason = getattr(exc, "reason", None) or str(exc)
                raise ComfyError(f"触发 ComfyUI-Manager 重启连接失败 ({method} {path}): {reason}") from exc
            raise

    attempts: list[tuple[str, str]] = [("POST", "/manager/reboot")]
    tried: list[str] = []

    idx = 0
    while idx < len(attempts):
        method, path = attempts[idx]
        idx += 1
        tried.append(f"{method} {path}")
        kind, code, body = _send(method, path)

        if kind == "reboot_disconnect":
            return {
                "endpoint": f"{method} {path}",
                "signal": "connection_reset_during_execv",
            }
        if kind == "ok" and code in (200, 202, 204):
            return {
                "endpoint": f"{method} {path}",
                "signal": f"http_{code}",
            }
        if code == 403:
            raise ComfyError(
                "ComfyUI-Manager 安全策略 (security_level) 拒绝了远程重启请求 (HTTP 403)。"
                "请在 ComfyUI-Manager 的 config.ini 中将 security_level 设为 normal，或手动重启 ComfyUI。"
            )
        if code == 404:
            if method == "POST" and path == "/manager/reboot":
                attempts.append(("POST", "/api/manager/reboot"))
                continue
            if method == "GET" and path == "/manager/reboot":
                attempts.append(("GET", "/api/manager/reboot"))
                continue
        if code == 405:
            if ("GET", "/manager/reboot") not in attempts:
                attempts.append(("GET", "/manager/reboot"))
                continue
        raise ComfyError(
            f"ComfyUI-Manager 重启接口返回异常 (HTTP {code}, {method} {path}): {body[:240]}"
        )

    raise ComfyError(f"未能找到可用的 ComfyUI-Manager 重启端点（已尝试 {', '.join(tried)}）。")


def _trigger_relaunch_cmd_restart(
    base_url: str,
    relaunch_cmd: str,
    listener_pids: list[int],
    comfy_root: str | None,
) -> dict[str, Any]:
    """仅当用户显式在档案中配置 preferences.relaunch_cmd 且为本机非代理服务时执行优雅停机+脱离式重启。"""
    parsed = urllib.parse.urlparse(base_url)
    host = parsed.hostname or "127.0.0.1"
    try:
        port = parsed.port
    except ValueError:
        port = None
    if port is None:
        port = 443 if parsed.scheme == "https" else 80

    try:
        cmd_tokens = shlex.split(relaunch_cmd, posix=(os.name != "nt"))
    except ValueError as exc:
        raise ComfyError(f"preferences.relaunch_cmd 语法解析失败: {exc}") from exc
    if os.name == "nt":
        cmd_tokens = [
            t[1:-1] if len(t) >= 2 and t[0] == t[-1] and t[0] in ('"', "'") else t
            for t in cmd_tokens
        ]
    if not cmd_tokens:
        raise ComfyError("preferences.relaunch_cmd 解析结果为空。")

    # 1) 优雅终止本机监听 PID
    terminated_pids: list[int] = []
    for pid in listener_pids:
        if pid <= 0 or pid == os.getpid():
            continue
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(pid)], capture_output=True, timeout=5)
            else:
                os.kill(pid, signal.SIGTERM)
            terminated_pids.append(pid)
        except OSError:
            continue

    # 2) 等待端口释放（最长 15s）
    port_released = False
    stop_deadline = time.monotonic() + 15.0
    while time.monotonic() < stop_deadline:
        if not is_tcp_port_open(host, port, timeout=0.25):
            port_released = True
            break
        time.sleep(0.3)

    if not port_released and os.name == "nt" and terminated_pids:
        for pid in terminated_pids:
            try:
                subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True, timeout=5)
            except OSError:
                pass
        end_wait = time.monotonic() + 5.0
        while time.monotonic() < end_wait:
            if not is_tcp_port_open(host, port, timeout=0.25):
                port_released = True
                break
            time.sleep(0.3)

    if not port_released:
        raise ComfyError(f"等待端口 {host}:{port} 释放超时，已中止启动新实例以防端口冲突。")

    # 3) 脱离会话拉起新 ComfyUI 进程
    popen_kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
    }
    if comfy_root and Path(comfy_root).is_dir():
        popen_kwargs["cwd"] = comfy_root
    if os.name == "nt":
        flags = 0
        for attr in ("DETACHED_PROCESS", "CREATE_NEW_PROCESS_GROUP", "CREATE_NO_WINDOW"):
            flags |= getattr(subprocess, attr, 0)
        popen_kwargs["creationflags"] = flags
    else:
        popen_kwargs["start_new_session"] = True

    try:
        proc = subprocess.Popen(cmd_tokens, **popen_kwargs)
    except OSError as exc:
        raise ComfyError(f"执行 relaunch_cmd 启动 ComfyUI 失败 ({cmd_tokens[0]}): {exc}") from exc

    return {
        "terminated_pids": terminated_pids,
        "spawned_pid": proc.pid,
        "cwd": popen_kwargs.get("cwd"),
    }


def _wait_and_verify_restart(
    base_url: str,
    *,
    started: float,
    timeout: float,
    old_boot_id: str | None,
    saw_disconnect: bool,
    verify_nodes: list[str] | None,
    result: dict[str, Any],
) -> dict[str, Any]:
    """等待 ComfyUI 复连、核验 boot_id 变化并按需校验指定节点已注册到 /object_info。"""
    deadline = started + max(5.0, float(timeout))
    new_boot_id: str | None = None
    back_online = False

    while time.monotonic() < deadline:
        elapsed = time.monotonic() - started
        if old_boot_id:
            try:
                mgr_now = _probe_manager_info(base_url, include_installed=False)
                cand_bid = mgr_now.get("boot_id")
                if cand_bid and cand_bid != old_boot_id:
                    st_s, stats_now = http_json(base_url, "/system_stats", timeout=3.0, allow_status=(200, 502, 503))
                    if st_s == 200 and isinstance(stats_now, dict) and isinstance(stats_now.get("system"), dict):
                        new_boot_id = cand_bid
                        back_online = True
                        break
            except ComfyError:
                saw_disconnect = True
        else:
            try:
                st_s, stats_now = http_json(base_url, "/system_stats", timeout=3.0, allow_status=(200, 502, 503))
                if st_s == 200 and isinstance(stats_now, dict) and isinstance(stats_now.get("system"), dict):
                    if saw_disconnect or elapsed >= 2.0:
                        back_online = True
                        break
                else:
                    saw_disconnect = True
            except ComfyError:
                saw_disconnect = True

        sleep_s = 0.4 if elapsed < 5.0 else 1.0
        rem = deadline - time.monotonic()
        if rem > 0:
            time.sleep(min(sleep_s, rem))

    if not back_online:
        raise ComfyError(f"等待 ComfyUI 重启后复连超时 ({timeout}s): {base_url}")

    result["back_online"] = True
    result["new_boot_id"] = new_boot_id
    result["elapsed_s"] = round(time.monotonic() - started, 2)

    nodes_to_verify: list[str] = []
    seen_v: set[str] = set()
    for vn in verify_nodes or []:
        s = str(vn).strip()
        if s and s not in seen_v:
            seen_v.add(s)
            nodes_to_verify.append(s)

    if nodes_to_verify:
        verified_map: dict[str, bool] = {}
        for cls_name in nodes_to_verify:
            try:
                st_n, info = http_json(
                    base_url,
                    f"/object_info/{urllib.parse.quote(cls_name, safe='')}",
                    timeout=10.0,
                    allow_status=(200, 404),
                )
                verified_map[cls_name] = bool(st_n == 200 and isinstance(info, dict) and cls_name in info)
            except ComfyError:
                verified_map[cls_name] = False
        result["verified_nodes"] = verified_map
        result["all_verified"] = all(verified_map.values())

    return result


def _execute_restart(
    base_url: str,
    *,
    wait: bool = False,
    timeout: float = 120.0,
    verify_nodes: list[str] | None = None,
    force: bool = False,
    dry_run: bool = False,
    prefetched_queue: dict[str, Any] | None = None,
) -> dict[str, Any]:
    # 1) 队列安全门禁
    if prefetched_queue is not None:
        queue = prefetched_queue
    else:
        _, queue = http_json(base_url, "/queue", timeout=8.0)
        if not isinstance(queue, dict):
            raise ComfyError(f"/queue 返回格式异常: {str(queue)[:200]}")
    running_count = len(queue.get("queue_running") or [])
    pending_count = len(queue.get("queue_pending") or [])
    queue_busy = (running_count > 0) or (pending_count > 0)

    if queue_busy and not force and not dry_run:
        raise ComfyError(
            f"当前队列尚有活动任务（running={running_count}, pending={pending_count}），已拒绝重启。"
            "请等待任务完成、先用 `cancel` 取消，或明确传入 `--force` 强制重启。"
        )

    # 2) 探测重启策略与旧 boot_id
    prof = load_machine_profile()
    mgr = _probe_manager_info(base_url, include_installed=False)
    old_boot_id = mgr.get("boot_id")
    relaunch_cmd = (prof.get("preferences") or {}).get("relaunch_cmd")
    local_env = _detect_local_comfy_env(base_url, profile=prof)

    if mgr["installed"]:
        strategy = "manager_api"
    elif local_env["is_local_host"] and not local_env["is_proxy_forward"] and relaunch_cmd:
        strategy = "profile_relaunch_cmd"
    else:
        strategy = "manual_required"

    if dry_run:
        return {
            "url": base_url,
            "dry_run": True,
            "restarted": False,
            "strategy": strategy,
            "manual_restart_required": strategy == "manual_required",
            "old_boot_id": old_boot_id,
            "queue_running": running_count,
            "queue_pending": pending_count,
            "blocked_by_queue": bool(queue_busy and not force),
            "manager_installed": mgr["installed"],
            "manager_version": mgr["version"],
            "supports_boot_id": mgr["supports_boot_id"],
            "has_relaunch_cmd": bool(relaunch_cmd),
        }

    if strategy == "manual_required":
        return {
            "url": base_url,
            "restarted": False,
            "strategy": "manual_required",
            "manual_restart_required": True,
            "reason": "未检测到 ComfyUI-Manager 重启接口，且本机档案未配置 preferences.relaunch_cmd；为防误杀未知托管进程，已拒绝强制结束进程。",
            "hint": "请手动重启 ComfyUI；若需后续自动重启，可安装 ComfyUI-Manager 或通过 `comfy_ctl.py profile set --relaunch-cmd \"...\"` 配置重启命令。",
        }

    started = time.monotonic()
    trigger_detail: dict[str, Any] = {}
    saw_disconnect = False

    if strategy == "manager_api":
        trigger_detail = _trigger_manager_reboot(base_url)
        saw_disconnect = trigger_detail.get("signal") == "connection_reset_during_execv"
    else:
        trigger_detail = _trigger_relaunch_cmd_restart(
            base_url,
            str(relaunch_cmd),
            local_env.get("listener_pids") or [],
            local_env.get("comfy_root"),
        )
        saw_disconnect = True

    result: dict[str, Any] = {
        "url": base_url,
        "restarted": True,
        "strategy": strategy,
        "manual_restart_required": False,
        "old_boot_id": old_boot_id,
        "trigger": trigger_detail,
    }

    if not wait:
        return result

    return _wait_and_verify_restart(
        base_url,
        started=started,
        timeout=timeout,
        old_boot_id=old_boot_id,
        saw_disconnect=saw_disconnect,
        verify_nodes=verify_nodes,
        result=result,
    )


def cmd_restart(args: argparse.Namespace) -> dict[str, Any]:
    offline_flag = bool(getattr(args, "offline", False))
    attempted_url = normalize_url(args.url) if args.url else None

    if offline_flag:
        if args.dry_run:
            return _build_offline_restart_dry_run(attempted_url, None)
        raise ComfyError(
            "当前处于 `--offline` 离线模式，无法执行重启；请先启动本机 ComfyUI，或使用 `restart --dry-run --offline` 预览重启/启动策略。"
        )

    if args.dry_run:
        try:
            base_url = resolve_base_url(args.url)
            return _execute_restart(
                base_url,
                wait=args.wait,
                timeout=args.timeout,
                verify_nodes=args.verify_node or [],
                force=args.force,
                dry_run=True,
            )
        except ComfyError as exc:
            return _build_offline_restart_dry_run(attempted_url, str(exc))

    try:
        base_url = resolve_base_url(args.url)
        _, queue = http_json(base_url, "/queue", timeout=8.0)
        if not isinstance(queue, dict):
            raise ComfyError(f"/queue 返回格式异常: {str(queue)[:200]}")
    except ComfyError as exc:
        prof = load_machine_profile()
        relaunch_cmd_raw = (prof.get("preferences") or {}).get("relaunch_cmd")
        relaunch_cmd = (
            relaunch_cmd_raw.strip() if isinstance(relaunch_cmd_raw, str) and relaunch_cmd_raw.strip() else None
        )
        is_local_target = attempted_url is None or _is_loopback_host(urllib.parse.urlparse(attempted_url).hostname)
        if relaunch_cmd and is_local_target:
            target_url = attempted_url
            if not target_url:
                for ep in prof.get("endpoints") or []:
                    if isinstance(ep, dict) and ep.get("url"):
                        try:
                            cand = normalize_url(str(ep["url"]))
                            if _is_loopback_host(urllib.parse.urlparse(cand).hostname):
                                target_url = cand
                                break
                        except ComfyError:
                            continue
            target_url = target_url or "http://127.0.0.1:8188"
            discovered = _discover_local_installations_safe()
            c_root, _, _, _, _ = _resolve_offline_local_paths(
                explicit_root=None,
                explicit_py=None,
                profile=prof,
                discovered=discovered,
            )
            started = time.monotonic()
            trigger_detail = _trigger_relaunch_cmd_restart(target_url, relaunch_cmd, [], c_root)
            result: dict[str, Any] = {
                "url": target_url,
                "restarted": True,
                "cold_start": True,
                "strategy": "profile_relaunch_cmd",
                "manual_restart_required": False,
                "old_boot_id": None,
                "trigger": trigger_detail,
            }
            if not args.wait:
                return result
            return _wait_and_verify_restart(
                target_url,
                started=started,
                timeout=args.timeout,
                old_boot_id=None,
                saw_disconnect=True,
                verify_nodes=args.verify_node or [],
                result=result,
            )

        discovered = _discover_local_installations_safe()
        launch_hints = [
            str(d["launch_hint"]).strip()
            for d in discovered
            if isinstance(d, dict) and isinstance(d.get("launch_hint"), str) and d["launch_hint"].strip()
        ]
        hint_suffix = f" 已发现本机安装启动参考: {launch_hints[0]}" if launch_hints else ""
        raise ComfyError(
            f"ComfyUI 服务未运行或端点不可达，无法执行重启 ({exc})。"
            f"请先启动本机 ComfyUI、检查服务地址，或通过 `profile set --relaunch-cmd` 配置本机启动命令。{hint_suffix}"
        ) from exc

    return _execute_restart(
        base_url,
        wait=args.wait,
        timeout=args.timeout,
        verify_nodes=args.verify_node or [],
        force=args.force,
        dry_run=False,
        prefetched_queue=queue,
    )
