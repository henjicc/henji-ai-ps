"""魔搭社区检索与断点续传下载、2026 精选工作流目录与小白零门槛智能推荐。"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import stat
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from ctl_constants import (
    CURATED_MANIFEST_CACHE_TTL_SECONDS,
    CURATED_MANIFEST_URLS,
    CURATED_TEMPLATE_BASES,
    ComfyError,
    DEFAULT_PROBE_PORTS,
    GENERIC_MODEL_TOKENS,
    MAX_CURATED_MANIFEST_BYTES,
    MAX_CURATED_TEMPLATE_BYTES,
    MODEL_FILE_EXTS,
    MODEL_FOLDER_LOADER_FALLBACK,
    NETWORK_EXCEPTIONS,
    USER_AGENT,
    VERSION_PAIR_RE,
    _ML_CONFIG_JSON_NOISE,
    format_size,
    normalize_url,
)
from ctl_profile import get_profile_home, load_machine_profile
from ctl_http_client import (
    _SAFE_OPENER,
    _fetch_bounded_bytes,
    _is_loopback_host,
    _sanitize_http_url,
    external_request,
    http_json,
    is_tcp_port_open,
    resolve_base_url,
)
from ctl_schema_and_matching import (
    _preprocess_model_stem,
    extract_combo_options,
    extract_model_core_tokens,
    has_hard_discriminator_conflict,
    suggest_option_match,
    validate_workflow_against_server,
)
from ctl_workflow_convert import _list_user_workflows
from ctl_hardware_and_bridge import _collect_hardware_state, _probe_henjicc_bridge


def _parse_ms_json(raw: bytes, ctx: str) -> dict[str, Any]:
    """解析并校验 ModelScope API 响应 JSON，防止非 JSON、非 dict、Success=False 或错误 Code 静默吞错。"""
    text = raw.decode("utf-8", errors="replace")
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ComfyError(f"{ctx}返回非合法 JSON: {text[:240]}") from exc
    if not isinstance(data, dict):
        raise ComfyError(f"{ctx}返回格式异常（期望 JSON 对象）: {text[:240]}")
    code = data.get("Code")
    if data.get("Success") is False or (code is not None and code != 200):
        msg = data.get("Message") or data.get("Msg") or text[:240]
        raise ComfyError(f"{ctx}接口报错 (Code={code}): {msg}")
    return data


def cmd_ms_search(args: argparse.Namespace) -> dict[str, Any]:
    query = (args.query or "").strip()
    if not query:
        raise ComfyError("ModelScope 搜索关键词不能为空。")
    limit = max(1, int(args.limit))
    status, _, raw = external_request(
        "https://www.modelscope.cn/api/v1/dolphin/models",
        method="PUT",
        json_body={
            "PageSize": limit,
            "PageNumber": 1,
            "Sort": "Default",
            "Name": query,
        },
        timeout=15.0,
    )
    if status != 200:
        raise ComfyError(f"ModelScope 搜索失败 (HTTP {status}): {raw.decode('utf-8', errors='replace')[:300]}")
    data = _parse_ms_json(raw, "ModelScope 搜索")
    d_obj = data.get("Data")
    m_obj = d_obj.get("Model") if isinstance(d_obj, dict) else None
    models = m_obj.get("Models") if isinstance(m_obj, dict) else None
    if not isinstance(models, list):
        models = []
    items = []
    for m in models:
        if not isinstance(m, dict):
            continue
        owner = str(m.get("Path") or "")
        name = str(m.get("Name") or "")
        repo_id = f"{owner}/{name}" if owner else name
        items.append(
            {
                "repo_id": repo_id,
                "downloads": m.get("Downloads"),
                "stars": m.get("Stars"),
                "url": f"https://www.modelscope.cn/models/{repo_id}",
                "description": str(m.get("ChineseName") or m.get("Description") or "")[:120],
            }
        )
    return {"source": "modelscope", "query": query, "count": len(items), "models": items}


def is_likely_workflow_json_filename(fpath: str) -> bool:
    """判断路径是否为候选 ComfyUI 工作流 JSON（仅保留 .json 且排除常见 ML 配置噪声文件）。"""
    norm = str(fpath or "").replace("\\", "/").strip()
    leaf = norm.rsplit("/", 1)[-1].lower()
    if not leaf.endswith(".json"):
        return False
    if leaf in _ML_CONFIG_JSON_NOISE:
        return False
    if leaf.endswith(".index.json"):
        return False
    return True


def cmd_ms_files(args: argparse.Namespace) -> dict[str, Any]:
    repo_clean = (args.repo or "").strip().strip("/")
    parts = [p.strip() for p in repo_clean.split("/")]
    if len(parts) != 2 or not parts[0] or not parts[1]:
        raise ComfyError("ModelScope 仓库格式应为 <owner>/<repo>（恰好两段），例如 Comfy-Org/z_image_turbo。")
    owner, rname = parts
    repo_id = f"{owner}/{rname}"
    enc_repo = f"{urllib.parse.quote(owner, safe='')}/{urllib.parse.quote(rname, safe='')}"
    req_revision = (args.revision or "master").strip() or "master"
    limit = max(1, int(args.limit))

    def _fetch_revision(rev: str) -> tuple[int, dict[str, Any] | None, str | None]:
        qs = urllib.parse.urlencode({"Revision": rev, "Recursive": "True"})
        url = f"https://www.modelscope.cn/api/v1/models/{enc_repo}/repo/files?{qs}"
        st, _, raw = external_request(url, method="GET", timeout=20.0)
        if st in (400, 404):
            return st, None, f"HTTP {st}: {raw.decode('utf-8', errors='replace')[:240]}"
        if st != 200:
            raise ComfyError(f"获取 ModelScope 文件列表失败 (HTTP {st}): {raw.decode('utf-8', errors='replace')[:300]}")
        try:
            parsed = _parse_ms_json(raw, "ModelScope 文件列表")
            return st, parsed, None
        except ComfyError as exc:
            return st, None, str(exc)

    resolved_revision = req_revision
    st, data, err_msg = _fetch_revision(resolved_revision)
    if data is None and req_revision == "master":
        err_low = (err_msg or "").lower()
        is_branch_miss = st in (400, 404) or any(
            k in err_low for k in ("revision", "branch", "ref", "not found", "not exist", "不存在", "404", "100102")
        )
        if is_branch_miss:
            _, data2, err_msg2 = _fetch_revision("main")
            if data2 is not None:
                resolved_revision = "main"
                data = data2
            else:
                raise ComfyError(
                    f"获取 ModelScope 文件列表失败（已尝试 master 与 main 分支）: master={err_msg}; main={err_msg2}"
                )
    if data is None:
        raise ComfyError(f"获取 ModelScope 文件列表失败: {err_msg}")

    d_obj = data.get("Data")
    files = d_obj.get("Files") if isinstance(d_obj, dict) else None
    if not isinstance(files, list):
        files = []
    kw = (args.filter or "").lower().strip()
    workflows_only = bool(getattr(args, "workflows_only", False))
    enc_rev = urllib.parse.quote(resolved_revision, safe="")
    out = []
    for f in files:
        if not isinstance(f, dict) or f.get("Type") != "blob":
            continue
        fpath = str(f.get("Path", ""))
        if workflows_only and not is_likely_workflow_json_filename(fpath):
            continue
        if kw and kw not in fpath.lower():
            continue
        dl_url = (
            f"https://www.modelscope.cn/api/v1/models/{enc_repo}/repo"
            f"?Revision={enc_rev}&FilePath={urllib.parse.quote(fpath, safe='/')}"
        )
        out.append(
            {
                "path": fpath,
                "size_bytes": f.get("Size"),
                "size": format_size(f.get("Size")),
                "sha256": f.get("Sha256") or None,
                "download_url": dl_url,
            }
        )
    out.sort(key=lambda x: x["path"].lower())
    return {
        "source": "modelscope",
        "repo_id": repo_id,
        "revision": resolved_revision,
        "resolved_revision": resolved_revision,
        "workflows_only": workflows_only,
        "total_files": len(out),
        "files": out[:limit],
    }


_CONTENT_RANGE_RE = re.compile(r"(?i)^bytes\s+(\d+)-(\d+)/(\d+|\*)$")
_BAD_MODEL_HEAD_PREFIXES = (
    b"<!doctype html",
    b"<html",
    b"<?xml",
    b"<error",
    b'{"error"',
    b'{"code"',
    b'{"message"',
    b"version https://git-lfs.github.com/spec/",
)


def _parse_content_range(hdr: str | None) -> tuple[int | None, int | None, int | None]:
    if not hdr:
        return None, None, None
    m = _CONTENT_RANGE_RE.match(hdr.strip())
    if not m:
        return None, None, None
    start = int(m.group(1))
    end = int(m.group(2))
    total = int(m.group(3)) if m.group(3) != "*" else None
    return start, end, total


def _format_download_auth_error(code: int, url: str, body: bytes) -> str:
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    snippet = body[:512].decode("utf-8", errors="replace").strip()
    hint = ""
    if host.endswith("huggingface.co") or host.endswith("hf-mirror.com"):
        hint = "该 HuggingFace/HF-Mirror 资源可能为 gated 受限模型（需先在官网同意协议并携带 Token），或改用魔搭 ModelScope (`ms-search` / `ms-files`) 免鉴权直链。"
    elif host.endswith("civitai.com"):
        hint = "该 Civitai 模型下载需要登录或附带 API Token（?token=... 或 Authorization 头）。"
    parts = [f"下载鉴权被拒 (HTTP {code}): {url}"]
    if hint:
        parts.append(hint)
    if snippet:
        parts.append(f"响应摘要: {snippet[:300]}")
    return " | ".join(parts)


def cmd_download(args: argparse.Namespace) -> dict[str, Any]:
    safe_url = _sanitize_http_url(args.url)
    dest = Path(args.dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = Path(str(dest) + ".part")

    if dest.exists() and not args.overwrite:
        return {
            "status": "already_exists",
            "dest": str(dest.resolve()),
            "size_bytes": dest.stat().st_size,
            "size": format_size(dest.stat().st_size),
        }

    existing = part.stat().st_size if part.exists() else 0
    started = time.monotonic()

    for attempt in range(2):
        headers = {"User-Agent": USER_AGENT}
        if existing > 0:
            headers["Range"] = f"bytes={existing}-"

        req = urllib.request.Request(safe_url, headers=headers, method="GET")
        try:
            with _SAFE_OPENER.open(req, timeout=args.timeout) as resp:
                status = resp.status
                ctype = (resp.headers.get("Content-Type") or "").lower()
                clen_hdr = resp.headers.get("Content-Length")
                expected_chunk = int(clen_hdr.strip()) if clen_hdr and clen_hdr.strip().isdigit() else None
                expected_total: int | None = None

                if status == 206:
                    cr_hdr = resp.headers.get("Content-Range")
                    cr_start, cr_end, cr_total = _parse_content_range(cr_hdr)
                    if cr_start is None or cr_start != existing:
                        if attempt == 0 and existing > 0:
                            part.unlink(missing_ok=True)
                            existing = 0
                            continue
                        raise ComfyError(
                            f"断点续传 Content-Range 偏移校验失败：期望起始 {existing}，实际 Content-Range={cr_hdr!r}。"
                        )
                    expected_total = cr_total
                    if expected_chunk is None and cr_end is not None:
                        expected_chunk = cr_end - cr_start + 1
                    if expected_total is None and expected_chunk is not None:
                        expected_total = existing + expected_chunk
                else:
                    expected_total = expected_chunk

                if "text/html" in ctype and (expected_chunk is None or expected_chunk < 2 * 1024 * 1024):
                    raise ComfyError(
                        f"下载被拦截或链接失效（返回 HTML 页面而非模型文件，Content-Type={ctype}）。"
                    )

                # 先决定打开模式，磁盘余量预检计入 wb 覆写可回收的旧 .part 空间
                mode = "ab" if status == 206 and existing > 0 else "wb"
                reclaimable = existing if mode == "wb" else 0
                if expected_chunk is not None:
                    try:
                        free_bytes = shutil.disk_usage(dest.parent).free
                        need_bytes = expected_chunk + 1024**3
                        if free_bytes + reclaimable < need_bytes:
                            raise ComfyError(
                                f"目标磁盘空间不足：需约 {format_size(expected_chunk)}（含 1 GiB 余量），"
                                f"当前可用 {format_size(free_bytes + reclaimable)}（含可回收临时文件 {format_size(reclaimable)}）({dest.parent})。请清理空间或换目录。"
                            )
                    except OSError:
                        pass

                written = 0
                with open(part, mode) as fh:
                    while True:
                        buf = resp.read(1024 * 1024)
                        if not buf:
                            break
                        fh.write(buf)
                        written += len(buf)

                actual_part_size = part.stat().st_size if part.exists() else 0
                if expected_chunk is not None and written != expected_chunk:
                    raise ComfyError(
                        f"下载未完成（连接提前截断）：期望接收 {expected_chunk} bytes，实收 {written} bytes；"
                        f"已保留临时文件 {part}（{actual_part_size} bytes）以便断点续传，未覆盖目标。"
                    )
                if expected_total is not None and actual_part_size != expected_total:
                    raise ComfyError(
                        f"下载总长度校验失败：期望 {expected_total} bytes，实际 {actual_part_size} bytes；"
                        f"已保留临时文件 {part}，未覆盖目标。"
                    )
                if actual_part_size == 0:
                    raise ComfyError(f"下载内容为空（0 bytes），已保留临时文件 {part} 并拒绝落盘。")
                break
        except urllib.error.HTTPError as exc:
            err_body = b""
            try:
                if exc.fp:
                    err_body = exc.fp.read(512)
            except Exception:
                pass
            if exc.code == 416 and existing > 0 and attempt == 0:
                part.unlink(missing_ok=True)
                existing = 0
                continue
            if exc.code in (401, 403):
                raise ComfyError(_format_download_auth_error(exc.code, safe_url, err_body)) from exc
            snippet = err_body.decode("utf-8", errors="replace").strip()[:200]
            reason_txt = str(getattr(exc, "reason", "") or "").strip()
            extra_parts = [p for p in (reason_txt, snippet) if p]
            extra = f" | {' / '.join(extra_parts)}" if extra_parts else ""
            raise ComfyError(f"下载失败 (HTTP {exc.code}): {safe_url}{extra}") from exc
        except NETWORK_EXCEPTIONS as exc:
            reason = getattr(exc, "reason", None) or str(exc)
            raise ComfyError(f"下载连接异常 ({safe_url}): {reason}") from exc

    if dest.suffix.lower() in MODEL_FILE_EXTS:
        with open(part, "rb") as fh:
            head = fh.read(128).lstrip().lower()
        if head.startswith(_BAD_MODEL_HEAD_PREFIXES):
            part.unlink(missing_ok=True)
            if head.startswith(b"version https://git-lfs.github.com/spec/"):
                raise ComfyError("下载内容实为 Git LFS 指针文本而非真实权重二进制文件（可能使用了 /blob/ 链接），已自动删除残余文件。")
            raise ComfyError("下载内容实为 HTML/XML/JSON 错误响应页而非权重文件，已自动删除残余文件。")

    part.replace(dest)
    elapsed = max(time.monotonic() - started, 0.001)
    size_bytes = dest.stat().st_size

    h = hashlib.sha256()
    with open(dest, "rb") as fh:
        h.update(fh.read(1024 * 1024))

    return {
        "status": "downloaded",
        "url": safe_url,
        "dest": str(dest.resolve()),
        "size_bytes": size_bytes,
        "size": format_size(size_bytes),
        "elapsed_s": round(elapsed, 2),
        "avg_mb_s": round((size_bytes / (1024 * 1024)) / elapsed, 2),
        "head_sha256_16": h.hexdigest()[:16],
    }


CANONICAL_TASKS: tuple[str, ...] = (
    "t2i",
    "i2i",
    "edit",
    "inpaint",
    "outpaint",
    "upscale",
    "rembg",
    "t2v",
    "i2v",
    "flf2v",
    "r2v",
    "v2v",
    "lipsync",
    "audio",
    "3d",
)

TASK_ALIAS_MAP: dict[str, str] = {
    # t2i
    "t2i": "t2i",
    "txt2img": "t2i",
    "text2img": "t2i",
    "text-to-image": "t2i",
    "image": "t2i",
    "img": "t2i",
    "generate": "t2i",
    "gen": "t2i",
    "文生图": "t2i",
    "生图": "t2i",
    "画图": "t2i",
    # i2i
    "i2i": "i2i",
    "img2img": "i2i",
    "image2image": "i2i",
    "image-to-image": "i2i",
    "图生图": "i2i",
    "重绘": "i2i",
    # edit
    "edit": "edit",
    "image-edit": "edit",
    "img-edit": "edit",
    "retouch": "edit",
    "修图": "edit",
    "改图": "edit",
    "图像编辑": "edit",
    "图片编辑": "edit",
    # inpaint
    "inpaint": "inpaint",
    "inpainting": "inpaint",
    "erase": "inpaint",
    "局部重绘": "inpaint",
    "局部修改": "inpaint",
    "消除": "inpaint",
    # outpaint
    "outpaint": "outpaint",
    "outpainting": "outpaint",
    "expand": "outpaint",
    "uncrop": "outpaint",
    "扩图": "outpaint",
    "外扩": "outpaint",
    # upscale
    "upscale": "upscale",
    "upscaling": "upscale",
    "upscaler": "upscale",
    "super-resolution": "upscale",
    "superres": "upscale",
    "sr": "upscale",
    "hires": "upscale",
    "高清放大": "upscale",
    "超分": "upscale",
    "放大": "upscale",
    # rembg
    "rembg": "rembg",
    "remove-bg": "rembg",
    "removebg": "rembg",
    "remove-background": "rembg",
    "bg-remove": "rembg",
    "matting": "rembg",
    "cutout": "rembg",
    "segment": "rembg",
    "抠图": "rembg",
    "去背景": "rembg",
    "去底": "rembg",
    # t2v
    "t2v": "t2v",
    "txt2vid": "t2v",
    "text2vid": "t2v",
    "text-to-video": "t2v",
    "video": "t2v",
    "vid": "t2v",
    "文生视频": "t2v",
    "生成视频": "t2v",
    # i2v
    "i2v": "i2v",
    "img2vid": "i2v",
    "image2vid": "i2v",
    "image-to-video": "i2v",
    "图生视频": "i2v",
    # flf2v
    "flf2v": "flf2v",
    "fl2v": "flf2v",
    "first-last-frame": "flf2v",
    "first-last": "flf2v",
    "首尾帧": "flf2v",
    "首尾帧视频": "flf2v",
    # r2v
    "r2v": "r2v",
    "ref2v": "r2v",
    "ref2vid": "r2v",
    "reference-to-video": "r2v",
    "subject": "r2v",
    "motion-transfer": "r2v",
    "参考生视频": "r2v",
    "主体一致": "r2v",
    "动作迁移": "r2v",
    # v2v
    "v2v": "v2v",
    "vid2vid": "v2v",
    "video2video": "v2v",
    "video-to-video": "v2v",
    "video-edit": "v2v",
    "视频生视频": "v2v",
    "视频编辑": "v2v",
    "视频重绘": "v2v",
    # lipsync
    "lipsync": "lipsync",
    "lip-sync": "lipsync",
    "talking": "lipsync",
    "talking-head": "lipsync",
    "s2v": "lipsync",
    "a2v": "lipsync",
    "audio2vid": "lipsync",
    "对口型": "lipsync",
    "数字人": "lipsync",
    "说话": "lipsync",
    # audio
    "audio": "audio",
    "music": "audio",
    "tts": "audio",
    "speech": "audio",
    "sound": "audio",
    "sfx": "audio",
    "text-to-audio": "audio",
    "t2a": "audio",
    "音频": "audio",
    "音乐": "audio",
    "语音": "audio",
    "音效": "audio",
    # 3d
    "3d": "3d",
    "mesh": "3d",
    "model3d": "3d",
    "3d-gen": "3d",
    "text-to-3d": "3d",
    "image-to-3d": "3d",
    "t23d": "3d",
    "i23d": "3d",
    "三维": "3d",
    "建模": "3d",
}

_TASK_SPECS: dict[str, dict[str, Any]] = {
    "t2i": {
        "media_types": {"image"},
        "reject_media_types": {"video", "audio", "3d"},
        "strong_positive": ("text to image", "text-to-image", "text_to_image", "txt2img", "t2i"),
        "positive": (
            "z_image", "z-image", "qwen_image", "qwen-image", "flux", "sdxl", "sd3",
            "hidream", "chroma", "lumina", "kolors", "auraflow", "pixart",
            "checkpoint", "image generation", "文生图", "生图",
        ),
        "negative": (
            "i2v", "t2v", "flf2v", "fl2v", "v2v", "r2v", "s2v", "video",
            "image to video", "text to video", "inpaint", "outpaint",
            "upscale", "upscaler", "rembg", "remove background", "background removal",
            "image to image", "img2img", "i2i", "edit", "kontext",
            "controlnet", "canny", "depth", "pose", "3d", "audio", "music", "lipsync", "talking",
        ),
        "allow_category_baseline": True,
    },
    "i2i": {
        "media_types": {"image"},
        "reject_media_types": {"video", "audio", "3d"},
        "strong_positive": (
            "image to image", "image-to-image", "image_to_image", "img2img", "i2i",
            "redux", "style transfer", "restyle", "variation", "图生图",
        ),
        "positive": ("controlnet", "ipadapter", "ip-adapter", "reference", "canny", "depth", "重绘"),
        "negative": ("video", "i2v", "t2v", "flf2v", "v2v", "r2v", "3d", "audio", "lipsync"),
        "allow_category_baseline": False,
    },
    "edit": {
        "media_types": {"image"},
        "reject_media_types": {"video", "audio", "3d"},
        "strong_positive": (
            "image edit", "image-edit", "image_edit", "kontext", "qwen_image_edit",
            "qwen-image-edit", "omnigen", "instruct", "flux_kontext", "edit",
            "修图", "改图", "图像编辑",
        ),
        "positive": ("relight", "swap", "replace", "modify", "retouch", "klein"),
        "negative": ("video", "v2v", "i2v", "t2v", "video_edit", "video edit", "audio", "3d"),
        "allow_category_baseline": False,
    },
    "inpaint": {
        "media_types": {"image"},
        "reject_media_types": {"video", "audio", "3d"},
        "strong_positive": ("inpaint", "inpainting", "flux_fill", "fill", "局部重绘", "消除"),
        "positive": ("erase", "object removal", "remove object", "brushnet", "mask"),
        "negative": ("outpaint", "video", "i2v", "t2v", "3d", "audio"),
        "allow_category_baseline": False,
    },
    "outpaint": {
        "media_types": {"image"},
        "reject_media_types": {"video", "audio", "3d"},
        "strong_positive": ("outpaint", "outpainting", "uncrop", "expand", "扩图", "外扩"),
        "positive": ("pad", "extend image", "canvas"),
        "negative": ("video", "i2v", "t2v", "3d", "audio"),
        "allow_category_baseline": False,
    },
    "upscale": {
        "media_types": {"image", "video"},
        "reject_media_types": {"audio", "3d"},
        "strong_positive": (
            "upscale", "upscaling", "upscaler", "super resolution", "super-resolution",
            "esrgan", "seedvr", "ultimate_sd_upscale", "hires", "高清放大", "超分", "放大",
        ),
        "positive": ("4x", "2x", "enhance", "detailer", "tiled"),
        "negative": ("audio", "3d", "rembg"),
        "allow_category_baseline": False,
    },
    "rembg": {
        "media_types": {"image"},
        "reject_media_types": {"audio", "3d"},
        "strong_positive": (
            "rembg", "remove background", "background removal", "bg_remove", "rmbg",
            "birefnet", "matting", "cutout", "transparent", "segment", "抠图", "去背景", "去底",
        ),
        "positive": ("sam", "alpha", "foreground", "layerdiffuse"),
        "negative": ("audio", "3d"),
        "allow_category_baseline": False,
    },
    "t2v": {
        "media_types": {"video"},
        "reject_media_types": {"image", "audio", "3d"},
        "strong_positive": ("text to video", "text-to-video", "text_to_video", "txt2vid", "t2v", "ti2v", "文生视频"),
        "positive": ("wan", "ltx", "hunyuan_video", "hunyuanvideo", "cogvideo", "mochi", "cosmos", "skyreels", "video"),
        "negative": (
            "i2v", "image to video", "image-to-video", "image_to_video", "img2vid",
            "flf2v", "fl2v", "first_last", "first-last", "first to last", "first last",
            "v2v", "video to video", "video-to-video", "video_edit", "video edit",
            "r2v", "ref2v", "reference to video", "lipsync", "s2v", "talking",
            "audio to video", "sound to video", "upscale", "3d", "audio",
        ),
        "allow_category_baseline": False,
    },
    "i2v": {
        "media_types": {"video"},
        "reject_media_types": {"image", "audio", "3d"},
        "strong_positive": ("image to video", "image-to-video", "image_to_video", "img2vid", "i2v", "ti2v", "图生视频"),
        "positive": ("wan", "ltx", "hunyuan_video", "hunyuanvideo", "cogvideo", "svd", "framepack", "video"),
        "negative": (
            "t2v", "text to video", "text-to-video", "text_to_video",
            "flf2v", "fl2v", "first_last", "first-last", "v2v", "lipsync", "s2v", "3d", "audio",
        ),
        "allow_category_baseline": False,
    },
    "flf2v": {
        "media_types": {"video"},
        "reject_media_types": {"image", "audio", "3d"},
        "strong_positive": (
            "flf2v", "fl2v", "first_last", "first-last", "first last",
            "first_to_last", "first to last", "start_end", "keyframe", "interpolation", "首尾帧",
        ),
        "positive": ("wan", "ltx", "frame", "transition", "video"),
        "negative": ("3d", "audio"),
        "allow_category_baseline": False,
    },
    "r2v": {
        "media_types": {"video"},
        "reject_media_types": {"image", "audio", "3d"},
        "strong_positive": (
            "r2v", "ref2v", "reference to video", "reference-to-video", "reference_to_video",
            "vace", "phantom", "animate", "motion transfer", "character", "subject",
            "参考生视频", "主体一致", "动作迁移",
        ),
        "positive": ("wan", "control", "pose", "mimic", "replace", "consistent", "video"),
        "negative": ("3d", "audio"),
        "allow_category_baseline": False,
    },
    "v2v": {
        "media_types": {"video"},
        "reject_media_types": {"image", "audio", "3d"},
        "strong_positive": (
            "v2v", "vid2vid", "video to video", "video-to-video", "video_to_video",
            "video edit", "video_edit", "video-edit", "video_restyle", "vace",
            "视频生视频", "视频编辑", "视频重绘",
        ),
        "positive": ("video", "style", "controlnet", "relight", "inpaint"),
        "negative": ("3d", "audio"),
        "allow_category_baseline": False,
    },
    "lipsync": {
        "media_types": {"video"},
        "reject_media_types": {"3d"},
        "strong_positive": (
            "lipsync", "lip_sync", "lip-sync", "lip sync", "s2v", "sound to video",
            "audio to video", "talking", "infinitetalk", "multitalk", "sonic",
            "echomimic", "liveportrait", "latentsync", "fantasytalking", "humo",
            "对口型", "数字人", "说话",
        ),
        "positive": ("speech", "avatar", "portrait", "voice", "audio", "video"),
        "negative": ("3d",),
        "allow_category_baseline": False,
    },
    "audio": {
        "media_types": {"audio"},
        "reject_media_types": {"3d"},
        "strong_positive": (
            "audio", "music", "ace_step", "acestep", "ace-step", "stable_audio",
            "stable audio", "tts", "speech", "voice", "sound", "sfx", "mmaudio",
            "foley", "song", "音频", "音乐", "语音", "音效",
        ),
        "positive": ("text to audio", "text-to-audio", "text to music", "video to audio"),
        "negative": ("3d", "lipsync", "s2v", "talking"),
        "allow_category_baseline": False,
    },
    "3d": {
        "media_types": {"3d"},
        "reject_media_types": {"audio"},
        "strong_positive": (
            "3d", "hunyuan3d", "hunyuan_3d", "trellis", "triposr", "mesh",
            "gaussian", "splat", "glb", "multiview", "zero123", "三维", "建模",
        ),
        "positive": ("image to 3d", "text to 3d", "model3d"),
        "negative": ("audio",),
        "allow_category_baseline": False,
    },
}

_SIGNAL_RE_CACHE: dict[str, re.Pattern[str]] = {}
_FLEX_DIGIT_SIGNALS = {"wan", "ltx", "flux", "qwen", "sdxl", "sd3", "svd", "sam"}
_MODERN_FLAGSHIP_FAMILIES = (
    "z_image", "z-image", "qwen_image", "qwen-image", "flux",
    "wan2_2", "wan2.2", "ltx2", "ltx_2", "ltx-2", "hunyuan3d", "hunyuan_3d",
    "ace_step", "acestep", "ace-step",
)
_CLASSIC_PROVEN_FAMILIES = (
    "sdxl", "wan2_1", "wan2.1", "ltxv", "ltx_video", "stable_audio",
    "birefnet", "rmbg", "hunyuan_video", "hunyuanvideo", "seedvr",
)
_RECOMMEND_MODEL_FOLDERS = (
    "checkpoints",
    "diffusion_models",
    "unet",
    "text_encoders",
    "clip",
    "vae",
    "loras",
    "upscale_models",
    "controlnet",
    "clip_vision",
    "audio_encoders",
)
_PRIMARY_MODEL_FOLDERS = {"checkpoints", "diffusion_models", "unet", "upscale_models"}
_MODE_CONFLICT_TOKENS = {
    "t2v", "i2v", "flf2v", "fl2v", "s2v", "v2v", "r2v",
    "inpaint", "outpaint", "edit", "kontext", "fill", "redux",
    "dev", "schnell",
}


def normalize_recommend_task(raw_task: str) -> str:
    cleaned = (raw_task or "").strip().lower()
    if not cleaned:
        raise ComfyError(f"必须指定 --task。有效任务: {', '.join(CANONICAL_TASKS)}")
    if cleaned in TASK_ALIAS_MAP:
        return TASK_ALIAS_MAP[cleaned]
    hyphened = re.sub(r"[\s_]+", "-", cleaned)
    if hyphened in TASK_ALIAS_MAP:
        return TASK_ALIAS_MAP[hyphened]
    compact = re.sub(r"[\s_-]+", "", cleaned)
    if compact in TASK_ALIAS_MAP:
        return TASK_ALIAS_MAP[compact]
    raise ComfyError(
        f"不支持的任务类型 '{raw_task}'。有效任务: {', '.join(CANONICAL_TASKS)}"
        "（亦支持常用别名如 image/video/img2img/img2vid/remove-bg/talking/music 等）。"
    )


def _text_has_signal(text_lower: str, signal: str) -> bool:
    sig = signal.lower().strip()
    if not sig:
        return False
    if not sig.isascii():
        return sig in text_lower
    pat = _SIGNAL_RE_CACHE.get(sig)
    if pat is None:
        if sig == "3d":
            pat = re.compile(r"(?<![0-9])3d(?![a-z0-9])")
        elif sig == "edit":
            pat = re.compile(r"(?<![a-z0-9])edit(?:ing|or)?(?![a-z0-9])")
        elif sig in _FLEX_DIGIT_SIGNALS:
            pat = re.compile(r"(?<![a-z])" + re.escape(sig) + r"(?![a-z])")
        else:
            parts = [re.escape(p) for p in re.split(r"[\s_-]+", sig) if p]
            body = r"[\s_-]+".join(parts)
            pat = re.compile(r"(?<![a-z0-9])" + body + r"(?![a-z0-9])")
        _SIGNAL_RE_CACHE[sig] = pat
    return bool(pat.search(text_lower))


def _score_filename_for_task(text_lower: str, task: str) -> float:
    spec = _TASK_SPECS[task]
    score = 0.0
    strong_hits = sum(1 for s in spec["strong_positive"] if _text_has_signal(text_lower, s))
    pos_hits = sum(1 for s in spec["positive"] if _text_has_signal(text_lower, s))
    neg_hits = sum(1 for s in spec["negative"] if _text_has_signal(text_lower, s))
    score += min(strong_hits * 20.0, 32.0)
    score += min(pos_hits * 6.0, 12.0)
    score -= neg_hits * 18.0
    return score


def _snapshot_installed_models(
    base_url: str,
) -> tuple[dict[str, list[str]], dict[str, int], list[dict[str, Any]]]:
    """轻量快照本地已安装模型（优先 /api/models/{folder}，404/405 按目录降级到对应 Loader /object_info）。"""
    by_folder: dict[str, list[str]] = {}
    counts: dict[str, int] = {}
    loader_cache: dict[str, dict[str, Any] | None] = {}

    for folder in _RECOMMEND_MODEL_FOLDERS:
        items: list[str] = []
        seen: set[str] = set()
        st = 404
        flist: Any = None
        try:
            st, flist = http_json(
                base_url,
                f"/api/models/{urllib.parse.quote(folder, safe='')}",
                timeout=5.0,
                allow_status=(200, 404, 405),
            )
        except ComfyError:
            st = 404

        if st == 200 and isinstance(flist, list):
            for fn in flist:
                s = str(fn).strip()
                if s and s not in seen:
                    seen.add(s)
                    items.append(s)
        elif st in (404, 405):
            for cls_name, field_name in MODEL_FOLDER_LOADER_FALLBACK.get(folder, []):
                if cls_name not in loader_cache:
                    try:
                        lst, linfo = http_json(
                            base_url,
                            f"/object_info/{urllib.parse.quote(cls_name, safe='')}",
                            timeout=6.0,
                            allow_status=(200, 404, 405),
                        )
                        loader_cache[cls_name] = (
                            linfo[cls_name] if lst == 200 and isinstance(linfo, dict) and cls_name in linfo else None
                        )
                    except ComfyError:
                        loader_cache[cls_name] = None
                node_def = loader_cache.get(cls_name)
                if not isinstance(node_def, dict):
                    continue
                inp = node_def.get("input") or {}
                spec = (inp.get("required") or {}).get(field_name) or (inp.get("optional") or {}).get(field_name)
                for fn in extract_combo_options(spec) or []:
                    s = str(fn).strip()
                    if s and s not in seen:
                        seen.add(s)
                        items.append(s)

        by_folder[folder] = items
        if items:
            counts[folder] = len(items)

    flat_index: list[dict[str, Any]] = []
    seen_entry: set[tuple[str, str]] = set()
    for folder, flist in by_folder.items():
        is_primary = folder in _PRIMARY_MODEL_FOLDERS
        for fn in flist:
            norm_base = fn.replace("\\", "/").rsplit("/", 1)[-1].lower()
            key = (folder, norm_base)
            if key in seen_entry:
                continue
            seen_entry.add(key)
            stem = norm_base
            for ext in MODEL_FILE_EXTS:
                if stem.endswith(ext):
                    stem = stem[: -len(ext)]
                    break
            core = frozenset(extract_model_core_tokens(fn, ignore_lightx2v=False))
            flat_index.append(
                {
                    "folder": folder,
                    "filename": fn,
                    "base_lower": norm_base,
                    "stem": stem,
                    "core": core,
                    "is_primary": is_primary,
                }
            )
    return by_folder, counts, flat_index


def _scan_local_template_dirs(template_dirs: list[str], task: str) -> tuple[list[dict[str, Any]], int]:
    """非阻塞扫描本机档案登记的自定义模板目录（深度 <= 2，总文件上限 200），按任务相关性排序。"""
    matched: list[dict[str, Any]] = []
    total_scanned = 0
    max_files = 200
    skip_dirs = {".git", "__pycache__", "node_modules", ".venv", "venv"}

    for raw_dir in template_dirs:
        if total_scanned >= max_files:
            break
        root = Path(raw_dir).expanduser()
        if not root.is_dir():
            continue
        root_depth = len(root.parts)
        try:
            for cur_root, dirs, files in os.walk(root):
                cur_path = Path(cur_root)
                depth = len(cur_path.parts) - root_depth
                if depth >= 2:
                    dirs[:] = []
                else:
                    dirs[:] = [d for d in dirs if d not in skip_dirs and not d.startswith(".")]
                for fname in sorted(files):
                    if total_scanned >= max_files:
                        break
                    if not is_likely_workflow_json_filename(fname):
                        continue
                    total_scanned += 1
                    fpath = cur_path / fname
                    try:
                        rel = str(fpath.relative_to(root)).replace("\\", "/")
                    except ValueError:
                        rel = fname
                    sc = _score_filename_for_task(rel.lower(), task)
                    if sc > 0:
                        matched.append(
                            {
                                "name": rel,
                                "path": str(fpath),
                                "dir": str(root),
                                "score": round(sc, 1),
                            }
                        )
                if total_scanned >= max_files:
                    break
        except OSError:
            continue

    matched.sort(key=lambda x: (-x["score"], x["name"].lower()))
    return matched[:10], total_scanned


_TEMPLATE_NAME_WRAPPER_TOKENS = {
    "example", "simple", "basic", "workflow", "template", "default", "demo",
    "t2i", "i2i", "t2v", "i2v", "ti2v", "flf2v", "fl2v", "v2v", "r2v", "s2v",
    "txt2img", "img2img", "txt2vid", "img2vid", "inpaint", "outpaint",
    "upscale", "edit", "gen", "generation", "custom", "pack",
}


def _match_template_to_local_models(
    tname: str,
    title: str,
    models_list: list[str],
    flat_index: list[dict[str, Any]],
) -> tuple[list[str], str, float]:
    """基于规范化词干与核心词元对比模板依赖模型与本地已安装模型，返回 (命中列表, 就绪度, 加分)。"""
    if not flat_index:
        return [], "needs_download", 0.0

    tpl_core = set(extract_model_core_tokens(f"{tname} {title}", ignore_lightx2v=False))
    tpl_modes = tpl_core & _MODE_CONFLICT_TOKENS
    tpl_versions = set(VERSION_PAIR_RE.findall(_preprocess_model_stem(f"{tname} {title}")))

    refs = [m.strip() for m in models_list if isinstance(m, str) and m.strip()]
    used_fallback_name = False
    if not refs:
        refs = [tname]
        used_fallback_name = True

    matched_files: list[tuple[int, str]] = []
    seen_files: set[str] = set()
    matched_ref_count = 0
    matched_primary = False

    for ref in refs:
        ref_norm = ref.replace("\\", "/").rsplit("/", 1)[-1].lower()
        is_filename_like = ref_norm.endswith(MODEL_FILE_EXTS)
        ref_stem = ref_norm
        for ext in MODEL_FILE_EXTS:
            if ref_stem.endswith(ext):
                ref_stem = ref_stem[: -len(ext)]
                break

        raw_ref_core = set(extract_model_core_tokens(ref, ignore_lightx2v=False))
        drop_tokens = (
            GENERIC_MODEL_TOKENS | _TEMPLATE_NAME_WRAPPER_TOKENS
            if used_fallback_name
            else GENERIC_MODEL_TOKENS
        )
        meaningful_core = raw_ref_core - drop_tokens
        # 避免 "Z-Image" 去掉 "image" 后仅剩单字母 "z" 造成误匹配
        if not meaningful_core or all(len(t) <= 1 for t in meaningful_core):
            meaningful_core = raw_ref_core - (_TEMPLATE_NAME_WRAPPER_TOKENS if used_fallback_name else set())
        if not meaningful_core or (len(meaningful_core) == 1 and next(iter(meaningful_core)) in GENERIC_MODEL_TOKENS):
            continue

        ref_versions = set(VERSION_PAIR_RE.findall(_preprocess_model_stem(ref)))
        ref_hit = False

        for entry in flat_index:
            inst_core = entry["core"]
            if not inst_core:
                continue

            if is_filename_like:
                if entry["base_lower"] == ref_norm or entry["stem"] == ref_stem:
                    is_match = True
                elif not has_hard_discriminator_conflict(ref, entry["filename"]) and (
                    raw_ref_core == inst_core or (len(meaningful_core) >= 2 and meaningful_core <= inst_core)
                ):
                    is_match = True
                else:
                    is_match = False
            else:
                if not (meaningful_core <= inst_core):
                    is_match = False
                else:
                    # 主模型文件做模式/版本一致性护栏，防止 i2v 权重误算为 t2v 已就绪
                    if entry["is_primary"]:
                        inst_modes = inst_core & _MODE_CONFLICT_TOKENS
                        if tpl_modes and inst_modes and not (tpl_modes & inst_modes):
                            is_match = False
                        else:
                            inst_versions = set(VERSION_PAIR_RE.findall(_preprocess_model_stem(entry["filename"])))
                            check_vers = ref_versions or tpl_versions
                            if check_vers and inst_versions and not (check_vers & inst_versions):
                                is_match = False
                            else:
                                is_match = True
                    else:
                        is_match = True

            if is_match:
                ref_hit = True
                if entry["is_primary"]:
                    matched_primary = True
                if entry["filename"] not in seen_files:
                    seen_files.add(entry["filename"])
                    matched_files.append((0 if entry["is_primary"] else 1, entry["filename"]))

        if ref_hit:
            matched_ref_count += 1

    matched_files.sort(key=lambda x: (x[0], x[1].lower()))
    top_matched = [fn for _, fn in matched_files[:6]]

    if not top_matched:
        return [], "needs_download", 0.0

    if used_fallback_name:
        if matched_primary:
            return top_matched, "likely_ready", 42.0
        return top_matched, "partial_models", 15.0

    ratio = matched_ref_count / max(1, len(refs))
    if matched_ref_count >= len(refs):
        return top_matched, "likely_ready", 45.0
    if ratio >= 0.65 and matched_primary:
        return top_matched, "likely_ready", 38.0
    return top_matched, "partial_models", round(10.0 + 18.0 * ratio, 1)


def _match_verified_recipes(recipes: list[dict[str, Any]], task: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for rec in recipes:
        if not isinstance(rec, dict):
            continue
        r_task = str(rec.get("task") or "").strip()
        try:
            if normalize_recommend_task(r_task) == task:
                out.append(rec)
                continue
        except ComfyError:
            pass
        hay = f"{rec.get('id', '')} {r_task} {rec.get('workflow', '')} {rec.get('notes', '')}".lower()
        if _score_filename_for_task(hay, task) >= 12.0:
            out.append(rec)
    return out


_DEFAULT_CURATED_MIRROR_TEMPLATES: dict[str, str] = {
    "modelscope": "https://modelscope.cn/models/{repo}/resolve/master/{path}",
    "hf-mirror": "https://hf-mirror.com/{repo}/resolve/main/{path}",
    "huggingface": "https://huggingface.co/{repo}/resolve/main/{path}",
}

_CURATED_FOLDER_ALIASES: dict[str, tuple[str, ...]] = {
    "diffusion_models": ("diffusion_models", "unet"),
    "unet": ("unet", "diffusion_models"),
    "text_encoders": ("text_encoders", "clip"),
    "clip": ("clip", "text_encoders"),
    "vae": ("vae",),
    "loras": ("loras",),
    "model_patches": ("model_patches",),
    "checkpoints": ("checkpoints",),
    "controlnet": ("controlnet",),
    "upscale_models": ("upscale_models",),
}


def _get_curated_manifest_cache_path() -> Path:
    return get_profile_home() / "cache" / "curated-workflows-manifest.json"


def _read_cached_curated_manifest(cache_path: Path, *, allow_stale: bool = False) -> dict[str, Any] | None:
    try:
        with open(cache_path, "rb") as fh:
            st = os.fstat(fh.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_size == 0 or st.st_size > MAX_CURATED_MANIFEST_BYTES:
                return None
            if not allow_stale and (time.time() - st.st_mtime) > CURATED_MANIFEST_CACHE_TTL_SECONDS:
                return None
            raw = fh.read(MAX_CURATED_MANIFEST_BYTES + 1)
        if len(raw) > MAX_CURATED_MANIFEST_BYTES:
            return None
        doc = json.loads(raw.decode("utf-8-sig"))
        return doc if isinstance(doc, dict) and isinstance(doc.get("workflows"), list) else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _write_curated_manifest_cache_atomic(cache_path: Path, raw_bytes: bytes) -> bool:
    if len(raw_bytes) > MAX_CURATED_MANIFEST_BYTES:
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


def _load_curated_manifest(
    *,
    refresh_cache: bool = False,
    timeout: float = 12.0,
) -> tuple[dict[str, Any], str, str, list[str]]:
    """加载公开精选工作流清单（24h 磁盘缓存 + jsDelivr CDN -> 站内兜底 -> GitHub Raw 容错）。"""
    cache_path = _get_curated_manifest_cache_path()
    warnings: list[str] = []

    if not refresh_cache:
        cached = _read_cached_curated_manifest(cache_path, allow_stale=False)
        if cached is not None:
            return cached, "cache", str(cache_path), warnings

    errors: list[str] = []
    for url in CURATED_MANIFEST_URLS:
        try:
            raw = _fetch_bounded_bytes(url, max_bytes=MAX_CURATED_MANIFEST_BYTES, timeout=timeout)
            doc = json.loads(raw.decode("utf-8-sig"))
            if not isinstance(doc, dict) or not isinstance(doc.get("workflows"), list):
                errors.append(f"{url}: 清单 JSON 缺少 workflows 数组")
                continue
            _write_curated_manifest_cache_atomic(cache_path, raw)
            return doc, url, str(cache_path), warnings
        except (ComfyError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            errors.append(f"{url}: {exc}")

    stale = _read_cached_curated_manifest(cache_path, allow_stale=True)
    if stale is not None:
        warnings.append(f"在线拉取精选工作流清单失败，已降级使用本地过期缓存: {'; '.join(errors)}")
        return stale, "stale_cache", str(cache_path), warnings

    raise ComfyError(f"无法获取精选工作流清单: {'; '.join(errors)}")


def _load_curated_manifest_best_effort(*, timeout: float = 3.5) -> dict[str, Any] | None:
    try:
        doc, _, _, _ = _load_curated_manifest(refresh_cache=False, timeout=timeout)
        return doc
    except ComfyError:
        return None


def _normalize_curated_template_relpath(raw_path: str) -> str:
    cleaned = str(raw_path or "").strip().replace("\\", "/").lstrip("/")
    if cleaned.startswith("templates/"):
        cleaned = cleaned[len("templates/") :]
    parts = [p for p in cleaned.split("/") if p]
    if not parts or any(p in (".", "..") for p in parts):
        raise ComfyError(f"精选模板路径非法: {raw_path!r}")
    return "/".join(parts)


def _fetch_curated_template_json(rel_path: str, *, timeout: float = 15.0) -> tuple[dict[str, Any], str]:
    clean_rel = _normalize_curated_template_relpath(rel_path)
    enc_rel = urllib.parse.quote(clean_rel, safe="/")
    errors: list[str] = []
    for base in CURATED_TEMPLATE_BASES:
        url = f"{base.rstrip('/')}/{enc_rel}"
        try:
            raw = _fetch_bounded_bytes(url, max_bytes=MAX_CURATED_TEMPLATE_BYTES, timeout=timeout)
            doc = json.loads(raw.decode("utf-8-sig"))
            if not isinstance(doc, dict) or not doc:
                errors.append(f"{url}: 模板 JSON 不是非空对象")
                continue
            return doc, url
        except (ComfyError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            errors.append(f"{url}: {exc}")
    raise ComfyError(f"无法下载精选工作流模板 '{clean_rel}': {'; '.join(errors)}")


def _resolve_curated_model_entry(
    model_id: str,
    model_def: dict[str, Any],
    mirror_templates: dict[str, str],
    *,
    optional: bool = False,
) -> dict[str, Any]:
    provider_urls: dict[str, str] = {}
    for src in model_def.get("sources") or []:
        if not isinstance(src, dict):
            continue
        prov = str(src.get("provider") or "").strip().lower()
        if not prov or prov in provider_urls:
            continue
        direct_u = src.get("url")
        if isinstance(direct_u, str) and direct_u.strip():
            provider_urls[prov] = direct_u.strip()
            continue
        repo = str(src.get("repo") or "").strip().strip("/")
        fpath = str(src.get("path") or "").strip().lstrip("/")
        tpl = mirror_templates.get(prov) or _DEFAULT_CURATED_MIRROR_TEMPLATES.get(prov)
        if tpl and repo and fpath:
            provider_urls[prov] = tpl.replace("{repo}", repo).replace("{path}", fpath)

    size_raw = model_def.get("sizeBytes")
    size_gb = (
        round(float(size_raw) / (1024**3), 2)
        if isinstance(size_raw, (int, float)) and not isinstance(size_raw, bool) and size_raw > 0
        else None
    )
    match_rules = model_def.get("matchRules") if isinstance(model_def.get("matchRules"), dict) else {}
    exact_names = [
        str(x).strip()
        for x in (match_rules.get("exactNames") or [])
        if isinstance(x, str) and x.strip()
    ]
    return {
        "model_id": model_id,
        "role": model_def.get("role"),
        "subdir": model_def.get("subdir"),
        "filename": model_def.get("filename"),
        "size_gb": size_gb,
        "optional": bool(optional),
        "modelscope_url": provider_urls.get("modelscope"),
        "hf_mirror_url": provider_urls.get("hf-mirror"),
        "huggingface_url": provider_urls.get("huggingface"),
        "_exact_names": exact_names,
    }


def _resolve_curated_workflow_models(
    wf: dict[str, Any],
    manifest: dict[str, Any],
) -> list[dict[str, Any]]:
    models_map = manifest.get("models") if isinstance(manifest.get("models"), dict) else {}
    raw_tpls = manifest.get("mirrorTemplates") if isinstance(manifest.get("mirrorTemplates"), dict) else {}
    mirror_templates = {str(k).lower(): str(v) for k, v in raw_tpls.items() if isinstance(v, str)}

    resolved: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for slot in wf.get("slots") or []:
        if not isinstance(slot, dict):
            continue
        mid = str(slot.get("modelId") or "").strip()
        if not mid or mid in seen_ids:
            continue
        mdef = models_map.get(mid)
        if not isinstance(mdef, dict):
            continue
        seen_ids.add(mid)
        resolved.append(
            _resolve_curated_model_entry(
                mid,
                mdef,
                mirror_templates,
                optional=bool(slot.get("optional", False)),
            )
        )
    return resolved


def _try_resolve_server_url_fast(explicit_url: str | None) -> tuple[str | None, str | None]:
    """非阻塞可选探测 ComfyUI 服务地址：显式传入或本机快速可达时返回 URL，离线绝不卡死。"""
    if explicit_url:
        cand = normalize_url(explicit_url)
        try:
            st, stats = http_json(cand, "/system_stats", timeout=2.5, allow_status=(200, 404))
            if st == 200 and isinstance(stats, dict) and isinstance(stats.get("system"), dict):
                return cand, None
            return None, f"目标服务未返回有效 /system_stats (HTTP {st}): {cand}"
        except ComfyError as exc:
            return None, f"未能连接指定服务 ({cand}): {exc}"

    env_url = os.environ.get("COMFYUI_URL")
    candidates: list[str] = []
    if env_url:
        try:
            candidates.append(normalize_url(env_url))
        except ComfyError:
            pass
    prof = load_machine_profile()
    for ep in prof.get("endpoints") or []:
        if isinstance(ep, dict) and ep.get("url"):
            try:
                u = normalize_url(str(ep["url"]))
            except ComfyError:
                continue
            if _is_loopback_host(urllib.parse.urlparse(u).hostname) and u not in candidates:
                candidates.append(u)
    for port in DEFAULT_PROBE_PORTS:
        u = f"http://127.0.0.1:{port}"
        if u not in candidates:
            candidates.append(u)

    for cand in candidates:
        parsed = urllib.parse.urlparse(cand)
        host = (parsed.hostname or "").lower()
        if not host:
            continue
        try:
            port = parsed.port
        except ValueError:
            continue
        if port is None:
            port = 443 if parsed.scheme == "https" else 80
        if _is_loopback_host(host) and not is_tcp_port_open(host, port, timeout=0.15):
            continue
        try:
            st, stats = http_json(cand, "/system_stats", timeout=1.0)
            if (
                st == 200
                and isinstance(stats, dict)
                and isinstance(stats.get("system"), dict)
                and isinstance(stats.get("devices"), list)
            ):
                return cand, None
        except ComfyError:
            continue
    return None, None


def _fetch_server_model_folders(base_url: str, subdirs: set[str]) -> dict[str, list[str]]:
    """按需拉取指定模型目录列表（/api/models/{dir} 优先，404/405 降级到对应 Loader）。"""
    folders_to_query: list[str] = []
    seen_q: set[str] = set()
    for sd in sorted(subdirs):
        for cand in _CURATED_FOLDER_ALIASES.get(sd, (sd,)):
            if cand not in seen_q:
                seen_q.add(cand)
                folders_to_query.append(cand)

    by_folder: dict[str, list[str]] = {}
    loader_cache: dict[str, dict[str, Any] | None] = {}
    for folder in folders_to_query:
        items: list[str] = []
        seen: set[str] = set()
        st = 404
        flist: Any = None
        try:
            st, flist = http_json(
                base_url,
                f"/api/models/{urllib.parse.quote(folder, safe='')}",
                timeout=5.0,
                allow_status=(200, 404, 405),
            )
        except ComfyError:
            st = 404
        if st == 200 and isinstance(flist, list):
            for fn in flist:
                s = str(fn).strip()
                if s and s not in seen:
                    seen.add(s)
                    items.append(s)
        elif st in (404, 405):
            for cls_name, field_name in MODEL_FOLDER_LOADER_FALLBACK.get(folder.lower(), []):
                if cls_name not in loader_cache:
                    try:
                        lst, linfo = http_json(
                            base_url,
                            f"/object_info/{urllib.parse.quote(cls_name, safe='')}",
                            timeout=6.0,
                            allow_status=(200, 404, 405),
                        )
                        loader_cache[cls_name] = (
                            linfo[cls_name] if lst == 200 and isinstance(linfo, dict) and cls_name in linfo else None
                        )
                    except ComfyError:
                        loader_cache[cls_name] = None
                node_def = loader_cache.get(cls_name)
                if not isinstance(node_def, dict):
                    continue
                inp = node_def.get("input") or {}
                spec = (inp.get("required") or {}).get(field_name) or (inp.get("optional") or {}).get(field_name)
                for fn in extract_combo_options(spec) or []:
                    s = str(fn).strip()
                    if s and s not in seen:
                        seen.add(s)
                        items.append(s)
        by_folder[folder] = items
    return by_folder


def _match_curated_model_in_folders(
    model_item: dict[str, Any],
    by_folder: dict[str, list[str]],
) -> tuple[bool, str | None, str | None]:
    subdir = str(model_item.get("subdir") or "").strip().lower()
    filename = str(model_item.get("filename") or "").strip()
    exact_names = list(model_item.get("_exact_names") or [])
    if not filename:
        return False, None, None

    cand_files: list[str] = []
    seen_c: set[str] = set()
    for folder in _CURATED_FOLDER_ALIASES.get(subdir, (subdir,)):
        for fn in by_folder.get(folder) or []:
            if fn not in seen_c:
                seen_c.add(fn)
                cand_files.append(fn)
    if not cand_files:
        return False, None, None

    target_bases = {filename.replace("\\", "/").rsplit("/", 1)[-1].lower()}
    for ex in exact_names:
        target_bases.add(ex.replace("\\", "/").rsplit("/", 1)[-1].lower())

    for fn in cand_files:
        base_low = fn.replace("\\", "/").rsplit("/", 1)[-1].lower()
        if base_low in target_bases:
            return True, fn, "exact"

    suggested, match_type, _ = suggest_option_match("model_name", filename, cand_files)
    if suggested is not None:
        return True, suggested, match_type
    return False, None, None


def _finalize_curated_model_output(
    model_item: dict[str, Any],
    by_folder: dict[str, list[str]] | None,
) -> dict[str, Any]:
    out = {k: v for k, v in model_item.items() if not k.startswith("_")}
    if by_folder is not None:
        installed, matched_file, match_type = _match_curated_model_in_folders(model_item, by_folder)
        out["installed"] = installed
        if matched_file is not None:
            out["local_match"] = matched_file
            if match_type:
                out["local_match_type"] = match_type
    return out


def _curated_workflows_for_recommend(
    task: str,
    installed_by_folder: dict[str, list[str]],
    effective_vram: float | None,
    *,
    timeout: float = 3.5,
) -> list[dict[str, Any]]:
    """为 recommend 轻量筛选最多 4 条匹配的 2026 精选工作流（离线或非图生/编辑任务静默返回 []）。"""
    if task == "t2i":
        target_mode = "generate"
    elif task in ("edit", "i2i"):
        target_mode = "edit"
    else:
        return []

    manifest = _load_curated_manifest_best_effort(timeout=timeout)
    if not manifest:
        return []

    readiness_rank = {"likely_ready": 2, "partial_models": 1, "needs_download": 0}
    vram_rank = {"comfortable": 3, "unknown": 2, "offload": 1, "too_heavy": 0}
    scored: list[tuple[tuple[int, int, int, int], dict[str, Any]]] = []

    for orig_idx, wf in enumerate(manifest.get("workflows") or []):
        if not isinstance(wf, dict) or not wf.get("id"):
            continue
        modes = [str(m).strip().lower() for m in (wf.get("supportedModes") or []) if m]
        if target_mode not in modes:
            continue

        wf_id = str(wf["id"])
        category = str(wf.get("category") or "").strip().lower()
        min_vram_raw = wf.get("minVramGB")
        min_vram_gb = (
            float(min_vram_raw)
            if isinstance(min_vram_raw, (int, float)) and not isinstance(min_vram_raw, bool) and min_vram_raw > 0
            else None
        )
        if min_vram_gb is None or effective_vram is None or effective_vram <= 0:
            vram_fit = "unknown"
        elif min_vram_gb <= effective_vram * 0.9:
            vram_fit = "comfortable"
        elif min_vram_gb <= effective_vram * 1.35:
            vram_fit = "offload"
        else:
            vram_fit = "too_heavy"

        raw_models = _resolve_curated_workflow_models(wf, manifest)
        required_models = [m for m in raw_models if not m.get("optional")]
        matched_local: list[str] = []
        req_matched = 0
        for m in required_models:
            inst, local_f, _ = _match_curated_model_in_folders(m, installed_by_folder)
            if inst:
                req_matched += 1
                if local_f and local_f not in matched_local:
                    matched_local.append(local_f)
        if required_models and req_matched >= len(required_models):
            readiness = "likely_ready"
        elif req_matched > 0:
            readiness = "partial_models"
        else:
            readiness = "needs_download"

        cat_primary = 1 if category == target_mode else 0
        entry = {
            "id": wf_id,
            "name": wf.get("name"),
            "category": category or None,
            "supported_modes": modes,
            "tags": wf.get("tags") or [],
            "min_vram_gb": min_vram_gb,
            "vram_fit": vram_fit,
            "summary": wf.get("summary"),
            "requires_node_pack": "ComfyUI-Henjicc",
            "estimated_readiness": readiness,
            "matched_local_models": matched_local,
            "required_models_count": len(required_models),
            "fetch_cmd": f"comfy_ctl.py curated fetch {wf_id} --out wf.api.json --auto-fix-paths",
        }
        sort_key = (
            -readiness_rank.get(readiness, 0),
            -cat_primary,
            -vram_rank.get(vram_fit, 0),
            orig_idx,
        )
        scored.append((sort_key, entry))

    scored.sort(key=lambda pair: pair[0])
    return [item for _, item in scored[:4]]


def cmd_curated(args: argparse.Namespace) -> dict[str, Any]:
    action = args.curated_cmd
    manifest, manifest_src, cache_file, warnings = _load_curated_manifest(
        refresh_cache=bool(args.refresh_cache),
        timeout=15.0,
    )
    all_wfs = [wf for wf in (manifest.get("workflows") or []) if isinstance(wf, dict) and wf.get("id")]

    if action == "list":
        mode_filter = (args.mode or "").strip().lower()
        kw_tokens = [t for t in re.split(r"\s+", (args.filter or "").lower().strip()) if t]

        matched_raw: list[tuple[dict[str, Any], list[dict[str, Any]]]] = []
        needed_subdirs: set[str] = set()
        for wf in all_wfs:
            modes = [str(m).strip().lower() for m in (wf.get("supportedModes") or []) if m]
            if mode_filter and mode_filter not in modes:
                continue
            models_raw = _resolve_curated_workflow_models(wf, manifest)
            tpl_info = wf.get("template") if isinstance(wf.get("template"), dict) else {}
            hay = " ".join(
                [
                    str(wf.get("id", "")),
                    str(wf.get("name", "")),
                    str(wf.get("category", "")),
                    str(wf.get("summary", "")),
                    str(tpl_info.get("file", "")),
                    " ".join(str(x) for x in (wf.get("tags") or [])),
                    " ".join(str(m.get("filename") or "") for m in models_raw),
                ]
            ).lower()
            if kw_tokens and not all(tok in hay for tok in kw_tokens):
                continue
            for m in models_raw:
                sd = str(m.get("subdir") or "").strip().lower()
                if sd:
                    needed_subdirs.add(sd)
            matched_raw.append((wf, models_raw))

        server_url, srv_warn = _try_resolve_server_url_fast(args.url)
        if srv_warn:
            warnings.append(srv_warn)
        henjicc_installed: bool | None = None
        by_folder: dict[str, list[str]] | None = None
        if server_url:
            bridge = _probe_henjicc_bridge(server_url, include_telemetry=False, include_runtime=False)
            henjicc_installed = bool(bridge.get("installed"))
            if needed_subdirs:
                by_folder = _fetch_server_model_folders(server_url, needed_subdirs)
            else:
                by_folder = {}

        wf_items: list[dict[str, Any]] = []
        for wf, models_raw in matched_raw:
            tpl_info = wf.get("template") if isinstance(wf.get("template"), dict) else {}
            wf_items.append(
                {
                    "id": wf.get("id"),
                    "name": wf.get("name"),
                    "category": wf.get("category"),
                    "supported_modes": wf.get("supportedModes") or [],
                    "tags": wf.get("tags") or [],
                    "min_comfy_version": wf.get("minComfyVersion"),
                    "min_vram_gb": wf.get("minVramGB"),
                    "node_count": wf.get("nodeCount"),
                    "summary": wf.get("summary"),
                    "requires_node_pack": "ComfyUI-Henjicc",
                    "api_template": tpl_info.get("file"),
                    "ui_template": tpl_info.get("uiFile"),
                    "models": [_finalize_curated_model_output(m, by_folder) for m in models_raw],
                }
            )

        out: dict[str, Any] = {
            "manifest_source": manifest_src,
            "manifest_revision": manifest.get("manifestRevision"),
            "min_bridge_version": manifest.get("minBridgeVersion"),
            "cache_file": cache_file,
            "url": server_url,
            "henjicc_installed": henjicc_installed,
            "total": len(wf_items),
            "workflows": wf_items,
            "warnings": warnings,
        }
        if henjicc_installed is False:
            out["install_node_pack_cmd"] = "comfy_ctl.py custom-nodes install comfyui-henjicc"
        return out

    if action == "fetch":
        query = (args.workflow_id or "").strip()
        if not query:
            raise ComfyError("必须提供要拉取的精选工作流 ID 或关键词。")
        q_low = query.lower()

        exact_id = [wf for wf in all_wfs if str(wf.get("id", "")).lower() == q_low]
        if len(exact_id) == 1:
            chosen = exact_id[0]
        else:
            exact_alt = []
            for wf in all_wfs:
                tpl_info = wf.get("template") if isinstance(wf.get("template"), dict) else {}
                api_f = str(tpl_info.get("file") or "")
                api_base = api_f.replace("\\", "/").rsplit("/", 1)[-1].lower()
                if str(wf.get("name", "")).lower() == q_low or api_base == q_low or api_f.lower() == q_low:
                    exact_alt.append(wf)
            if len(exact_alt) == 1:
                chosen = exact_alt[0]
            else:
                sub_hits = []
                for wf in all_wfs:
                    tpl_info = wf.get("template") if isinstance(wf.get("template"), dict) else {}
                    hay = f"{wf.get('id', '')} {wf.get('name', '')} {tpl_info.get('file', '')}".lower()
                    if q_low in hay:
                        sub_hits.append(wf)
                if len(sub_hits) == 1:
                    chosen = sub_hits[0]
                elif len(sub_hits) > 1:
                    ids = [str(w.get("id")) for w in sub_hits]
                    raise ComfyError(f"关键词 '{query}' 命中多个精选工作流，请指定精确 ID: {ids}")
                else:
                    avail = [str(w.get("id")) for w in all_wfs]
                    raise ComfyError(f"未找到精选工作流 '{query}'，可用 ID: {avail}")

        tpl_info = chosen.get("template") if isinstance(chosen.get("template"), dict) else {}
        api_rel = tpl_info.get("file")
        if not isinstance(api_rel, str) or not api_rel.strip():
            raise ComfyError(f"精选工作流 '{chosen.get('id')}' 缺少有效 API 模板路径。")
        api_doc, api_src_url = _fetch_curated_template_json(api_rel, timeout=15.0)

        saved_ui: str | None = None
        ui_src_url: str | None = None
        if args.ui_out:
            ui_rel = tpl_info.get("uiFile")
            if not isinstance(ui_rel, str) or not ui_rel.strip():
                raise ComfyError(f"精选工作流 '{chosen.get('id')}' 未提供 UI 模板文件。")
            ui_doc, ui_src_url = _fetch_curated_template_json(ui_rel, timeout=15.0)
            ui_path = Path(args.ui_out)
            ui_path.parent.mkdir(parents=True, exist_ok=True)
            ui_path.write_text(json.dumps(ui_doc, ensure_ascii=False, indent=2), encoding="utf-8")
            saved_ui = str(ui_path.resolve())

        models_raw = _resolve_curated_workflow_models(chosen, manifest)
        needed_subdirs = {str(m.get("subdir") or "").strip().lower() for m in models_raw if m.get("subdir")}

        server_url, srv_warn = _try_resolve_server_url_fast(args.url)
        if srv_warn:
            warnings.append(srv_warn)

        henjicc_installed: bool | None = None
        by_folder: dict[str, list[str]] | None = None
        validation: dict[str, Any] | None = None
        if server_url:
            bridge = _probe_henjicc_bridge(server_url, include_telemetry=False, include_runtime=False)
            henjicc_installed = bool(bridge.get("installed"))
            validation = validate_workflow_against_server(
                server_url,
                api_doc,
                auto_fix_paths=bool(args.auto_fix_paths),
            )
            by_folder = _fetch_server_model_folders(server_url, needed_subdirs) if needed_subdirs else {}

        saved_api: str | None = None
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(api_doc, ensure_ascii=False, indent=2), encoding="utf-8")
            saved_api = str(out_path.resolve())

        models_out = [_finalize_curated_model_output(m, by_folder) for m in models_raw]
        result: dict[str, Any] = {
            "workflow": {
                "id": chosen.get("id"),
                "name": chosen.get("name"),
                "category": chosen.get("category"),
                "supported_modes": chosen.get("supportedModes") or [],
                "tags": chosen.get("tags") or [],
                "min_comfy_version": chosen.get("minComfyVersion"),
                "min_vram_gb": chosen.get("minVramGB"),
                "node_count": chosen.get("nodeCount"),
                "summary": chosen.get("summary"),
                "requires_node_pack": "ComfyUI-Henjicc",
                "api_template": api_rel,
                "ui_template": tpl_info.get("uiFile"),
            },
            "manifest_source": manifest_src,
            "manifest_revision": manifest.get("manifestRevision"),
            "source_url": api_src_url,
            "saved_api": saved_api,
            "api_node_count": len(api_doc),
            "url": server_url,
            "henjicc_installed": henjicc_installed,
            "models": models_out,
            "warnings": warnings,
        }
        if saved_ui is not None:
            result["saved_ui"] = saved_ui
            result["ui_source_url"] = ui_src_url
        if validation is not None:
            result["validation"] = validation
        if by_folder is not None:
            result["missing_models"] = [m for m in models_out if m.get("installed") is False]
        if henjicc_installed is not True:
            result["install_node_pack_cmd"] = "comfy_ctl.py custom-nodes install comfyui-henjicc"
        return result

    raise ComfyError(f"未知 curated 子命令: {action}")


def cmd_recommend(args: argparse.Namespace) -> dict[str, Any]:
    task = normalize_recommend_task(args.task)
    base_url = resolve_base_url(args.url)
    limit = max(1, int(args.limit))

    # 1) 本机档案：配方 + 自定义模板目录
    prof = load_machine_profile()
    matching_recipes = _match_verified_recipes(prof.get("verified_recipes") or [], task)
    template_dirs = list((prof.get("paths") or {}).get("template_dirs") or [])
    local_tpl_files, local_tpl_scanned = _scan_local_template_dirs(template_dirs, task)

    # 2) 轻量硬件摘要（复用 probe 归属、可选 Henji Bridge 与预算逻辑）
    hw = _collect_hardware_state(
        base_url,
        check_nvidia=False,
        fetch_queue=True,
        probe_bridge=True,
        include_bridge_runtime=False,
    )
    dev_out = hw["device_out"]
    hb = hw["hardware_budget"]
    effective_vram = hw["effective_vram_for_planning"]
    henjicc_bridge_installed = bool(hw.get("henjicc_bridge", {}).get("installed"))
    hardware_summary: dict[str, Any] = {
        "comfyui_version": hw["sys_info"].get("comfyui_version"),
        "device_name": dev_out.get("name"),
        "device_type": dev_out.get("type"),
        "vram_total_gib": dev_out.get("vram_total_gib"),
        "effective_vram_gib": effective_vram,
        "ram_total_gib": hw["ram_total"],
        "ram_effective_available_gib": hw["ram_effective_available"],
        "unified_memory": bool(hb.get("unified_memory_hint")),
        "ram_offload_available": bool(hb.get("ram_offload_available")),
        "hardware_tier": hb.get("tier"),
    }

    # 3) 服务端已保存用户工作流
    wf_supported, all_wfs = _list_user_workflows(base_url)
    scored_wfs: list[dict[str, Any]] = []
    for wf in all_wfs:
        sc = _score_filename_for_task(wf.replace("\\", "/").lower(), task)
        if sc > 0:
            scored_wfs.append({"name": wf, "score": round(sc, 1)})
    scored_wfs.sort(key=lambda x: (-x["score"], x["name"].lower()))
    local_workflows = {
        "supported": wf_supported,
        "total": len(all_wfs),
        "relevant": scored_wfs[:8],
    }

    # 4) 本地已安装模型快照
    installed_by_folder, installed_counts, flat_model_index = _snapshot_installed_models(base_url)

    # 5) 官方模板索引（不可用时降级到 /api/workflow_templates）
    official_supported = False
    raw_candidates: list[dict[str, Any]] = []
    st_idx, idx = http_json(base_url, "/templates/index.json", timeout=15.0, allow_status=(200, 404, 405))
    if st_idx == 200 and isinstance(idx, list):
        official_supported = True
        for cat in idx:
            if not isinstance(cat, dict):
                continue
            cat_title = str(cat.get("title") or "")
            cat_type = str(cat.get("type") or "")
            for t in cat.get("templates") or []:
                if not isinstance(t, dict) or not t.get("name"):
                    continue
                tname = str(t.get("name", ""))
                tags = [str(x) for x in (t.get("tags") or [])]
                is_cloud = (
                    tname.startswith("api_")
                    or any(x.upper() == "API" for x in tags)
                    or cat_title.strip().lower() == "api"
                )
                if is_cloud and not args.include_cloud:
                    continue
                raw_vram = t.get("vram")
                if isinstance(raw_vram, (int, float)) and not isinstance(raw_vram, bool) and raw_vram > 0:
                    vram_gb = round(raw_vram / (1024**3), 1)
                elif isinstance(t.get("vram_gb"), (int, float)) and not isinstance(t.get("vram_gb"), bool) and t["vram_gb"] > 0:
                    vram_gb = round(float(t["vram_gb"]), 1)
                else:
                    vram_gb = None
                raw_models = t.get("models") or []
                models_list = [
                    str(m.get("name", "")) if isinstance(m, dict) else str(m)
                    for m in raw_models
                    if m
                ]
                raw_candidates.append(
                    {
                        "name": tname,
                        "title": str(t.get("title") or tname),
                        "category": cat_title,
                        "media_type": str(t.get("mediaType") or cat_type or "").strip().lower(),
                        "tags": tags,
                        "models": models_list,
                        "vram_gb": vram_gb,
                        "module_name": str(t.get("moduleName") or "default"),
                        "description": str(t.get("description") or "")[:160],
                    }
                )
    else:
        st2, custom_tpls = http_json(
            base_url, "/api/workflow_templates", timeout=10.0, allow_status=(200, 404, 405)
        )
        if st2 == 200 and isinstance(custom_tpls, dict):
            for mod_name, tnames in custom_tpls.items():
                if not isinstance(tnames, list):
                    continue
                for tn in tnames:
                    tname = str(tn)
                    if tname.startswith("api_") and not args.include_cloud:
                        continue
                    raw_candidates.append(
                        {
                            "name": tname,
                            "title": tname,
                            "category": str(mod_name),
                            "media_type": "",
                            "tags": [],
                            "models": [],
                            "vram_gb": None,
                            "module_name": str(mod_name),
                            "description": "",
                        }
                    )

    # 6) 透明确定性打分
    spec = _TASK_SPECS[task]
    scored_templates: list[dict[str, Any]] = []

    for cand in raw_candidates:
        tname = cand["name"]
        title = cand["title"]
        cat_title = cand["category"]
        media_type = cand["media_type"]
        tags_str = " ".join(cand["tags"])
        desc = cand["description"]
        models_list = cand["models"]

        if media_type and media_type in spec["reject_media_types"]:
            continue

        primary_text = f"{tname} {title} {tags_str}".lower()
        full_text = f"{primary_text} {desc} {' '.join(models_list)} {cat_title}".lower()

        strong_p = sum(1 for s in spec["strong_positive"] if _text_has_signal(primary_text, s))
        strong_d = sum(1 for s in spec["strong_positive"] if _text_has_signal(desc.lower(), s))
        pos_hits = sum(1 for s in spec["positive"] if _text_has_signal(full_text, s))
        neg_p = sum(1 for s in spec["negative"] if _text_has_signal(primary_text, s))

        # 强负面模式冲突门禁（例如 t2v 排除 i2v，t2i 排除 edit/inpaint/video 等）
        if neg_p > 0 and strong_p == 0:
            continue

        task_score = 0.0
        if strong_p > 0:
            task_score += min(22.0 + (strong_p - 1) * 8.0, 36.0)
        elif strong_d > 0:
            task_score += min(14.0 + (strong_d - 1) * 5.0, 20.0)
        elif spec["allow_category_baseline"]:
            if media_type == "image" or cat_title.strip().lower() in ("image", "basics", "getting started"):
                if neg_p == 0:
                    task_score += 18.0
        elif media_type in spec["media_types"] and pos_hits > 0 and neg_p == 0:
            task_score += 12.0

        if task_score < 12.0:
            continue

        task_score += min(pos_hits * 3.0, 10.0)
        if neg_p > 0:
            task_score -= neg_p * 24.0
        if task_score < 6.0:
            continue

        # 本地模型重合度
        matched_models, readiness, overlap_bonus = _match_template_to_local_models(
            tname, title, models_list, flat_model_index
        )

        # 显存适配度
        vram_gb = cand["vram_gb"]
        if vram_gb is None or effective_vram is None or effective_vram <= 0:
            vram_fit = "unknown"
            vram_bonus = 0.0
        elif vram_gb <= effective_vram * 0.9:
            vram_fit = "comfortable"
            vram_bonus = 15.0
        elif vram_gb <= effective_vram * 1.35:
            vram_fit = "offload"
            vram_bonus = -4.0
        else:
            vram_fit = "too_heavy"
            vram_bonus = -25.0

        # 现代低摩擦主流家族与官方核心模板加分
        family_bonus = 0.0
        if any(_text_has_signal(full_text, fam) for fam in _MODERN_FLAGSHIP_FAMILIES):
            family_bonus = 6.0
        elif any(_text_has_signal(full_text, fam) for fam in _CLASSIC_PROVEN_FAMILIES):
            family_bonus = 3.0
        core_bonus = 3.0 if cand["module_name"] in ("", "default", "comfy-core") else 0.0

        total_score = round(task_score + overlap_bonus + vram_bonus + family_bonus + core_bonus, 1)
        scored_templates.append(
            {
                "name": tname,
                "title": title,
                "category": cat_title,
                "vram_gb": vram_gb,
                "vram_fit": vram_fit,
                "models": models_list,
                "matched_local_models": matched_models,
                "estimated_readiness": readiness,
                "score": total_score,
                "description": desc,
            }
        )

    readiness_rank = {"likely_ready": 2, "partial_models": 1, "needs_download": 0}
    vram_rank = {"comfortable": 3, "unknown": 2, "offload": 1, "too_heavy": 0}
    scored_templates.sort(
        key=lambda x: (
            -x["score"],
            -readiness_rank.get(x["estimated_readiness"], 0),
            -vram_rank.get(x["vram_fit"], 0),
            x["name"].lower(),
        )
    )
    top_templates = scored_templates[:limit]

    # 7) 面向 Agent 的清晰下一步指引
    if matching_recipes:
        r0 = matching_recipes[0]
        next_step_hint = (
            f"命中本机已跑通配方 '{r0['id']}'（workflow={r0['workflow']}），"
            "建议直接复用该成熟工作流，零额外下载且成功率最高。"
        )
    elif top_templates and top_templates[0]["estimated_readiness"] == "likely_ready":
        t0 = top_templates[0]
        next_step_hint = (
            f"推荐零下载直接拉取本地已命中模型的模板 '{t0['name']}'："
            f"执行 `comfy_ctl.py fetch-template {t0['name']} --to-api wf.api.json --auto-fix-paths` 即可校验并出图。"
        )
    elif local_workflows["relevant"] or local_tpl_files:
        hint_ref = (
            local_workflows["relevant"][0]["name"]
            if local_workflows["relevant"]
            else local_tpl_files[0]["path"]
        )
        next_step_hint = (
            f"发现与任务相关的本机工作流（如 '{hint_ref}'），"
            "建议优先用 `read-workflow` 或 `ui-to-api --auto-fix-paths` 复检复用；若缺模型再从推荐模板择一补齐。"
        )
    elif top_templates:
        next_step_hint = (
            "当前候选模板均需下载模型；建议向用户给出 2 个简洁选项（轻量快速档 vs 旗舰画质档），"
            "注明预估显存需求与下载体积，待用户确认后再用 `fetch-template` 与国内镜像（ModelScope 优先）拉取。"
        )
    else:
        next_step_hint = (
            "未在内置模板索引中命中合适候选；建议检查本地工作流目录、使用 `templates --filter` 扩大关键词，"
            "或结合 `ms-search` / `ms-files --workflows-only` 查找社区配套工作流。"
        )

    curated_workflows = _curated_workflows_for_recommend(
        task,
        installed_by_folder,
        effective_vram,
        timeout=3.5,
    )

    out: dict[str, Any] = {
        "url": base_url,
        "task": task,
        "hardware_summary": hardware_summary,
        "henjicc_bridge_installed": henjicc_bridge_installed,
        "installed_model_counts": installed_counts,
        "verified_recipes": matching_recipes,
        "local_workflows": local_workflows,
        "user_template_dir_files": local_tpl_files,
        "user_template_dirs_scanned_files": local_tpl_scanned,
        "official_templates_supported": official_supported,
        "recommended_templates": top_templates,
        "curated_workflows": curated_workflows,
        "next_step_hint": next_step_hint,
    }
    if args.task.strip().lower() != task:
        out["requested_task"] = args.task
    return out
