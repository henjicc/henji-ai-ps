"""便携 FFmpeg 探测、国内 PyPI 镜像免污染安装与视频元信息/抽帧验收工具。"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import re
import shutil
import stat
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path
from typing import Any

from ctl_constants import ComfyError, NETWORK_EXCEPTIONS, USER_AGENT, format_size
from ctl_profile import get_profile_home, load_machine_profile, save_machine_profile
from ctl_http_client import _SAFE_OPENER, _sanitize_http_url, external_request


def get_portable_ffmpeg_path() -> Path:
    bin_name = "ffmpeg.exe" if os.name == "nt" else "ffmpeg"
    return get_profile_home() / "bin" / bin_name


def _is_usable_ffmpeg_file(p: Path) -> bool:
    try:
        if not p.is_file():
            return False
        if os.name != "nt" and not os.access(p, os.X_OK):
            return False
        return True
    except OSError:
        return False


def detect_ffmpeg_binary(*, verify: bool = False) -> tuple[str | None, str | None]:
    """按优先级探测本机已有 FFmpeg（不主动下载），返回 (路径, 来源)。verify=True 时验证 -version 可执行。"""
    candidates: list[tuple[Path, str]] = []

    # 1. 本机档案已记录路径
    prof = load_machine_profile()
    recorded = (prof.get("paths") or {}).get("ffmpeg")
    if isinstance(recorded, str) and recorded.strip():
        candidates.append((Path(recorded.strip()), "profile"))

    # 2. 便携目录 ~/.comfyui-control/bin/
    candidates.append((get_portable_ffmpeg_path(), "portable_bin"))

    # 3. 系统 PATH
    on_path = shutil.which("ffmpeg")
    if on_path:
        candidates.append((Path(on_path), "system_path"))

    # 4. 当前 Python 环境若已装 imageio_ffmpeg（常见于 ComfyUI 环境）
    try:
        import imageio_ffmpeg  # type: ignore

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe:
            candidates.append((Path(exe), "imageio_ffmpeg"))
    except Exception:
        pass

    # 5. 常见系统安装目录
    if os.name != "nt":
        for p in (
            Path("/opt/homebrew/bin/ffmpeg"),
            Path("/usr/local/bin/ffmpeg"),
            Path("/usr/bin/ffmpeg"),
        ):
            candidates.append((p, "common_location"))
    else:
        local_app = (os.environ.get("LOCALAPPDATA") or "").strip()
        if local_app:
            candidates.append((Path(local_app) / "Microsoft" / "WinGet" / "Links" / "ffmpeg.exe", "common_location"))
        candidates.append((Path.home() / "scoop" / "shims" / "ffmpeg.exe", "common_location"))
        candidates.append((Path("C:/ffmpeg/bin/ffmpeg.exe"), "common_location"))

    seen_resolved: set[str] = set()
    for cand, src in candidates:
        if not _is_usable_ffmpeg_file(cand):
            continue
        try:
            resolved = str(cand.resolve())
        except OSError:
            resolved = str(cand)
        if resolved in seen_resolved:
            continue
        seen_resolved.add(resolved)
        if verify and get_ffmpeg_version_line(resolved) is None:
            continue
        return resolved, src

    return None, None


def get_ffmpeg_version_line(ffmpeg_exe: str) -> str | None:
    try:
        r = subprocess.run(
            [ffmpeg_exe, "-version"],
            capture_output=True,
            text=True,
            timeout=10,
            encoding="utf-8",
            errors="replace",
        )
        if r.returncode == 0 and r.stdout:
            return r.stdout.splitlines()[0].strip()
    except Exception:
        pass
    return None


def select_imageio_ffmpeg_wheel_tag(
    sys_name: str | None = None, mach: str | None = None
) -> list[str]:
    """根据 OS 与 CPU 架构返回带 OS 前缀的 imageio-ffmpeg wheel 精确匹配正则列表（杜绝跨 OS 误选）。"""
    os_s = (sys_name if sys_name is not None else platform.system()).strip().lower()
    m_s = (mach if mach is not None else platform.machine()).strip().lower()
    is_arm64 = m_s in ("arm64", "aarch64", "armv8", "armv8l", "armv8b") or "arm64" in m_s or "aarch64" in m_s
    is_x64 = m_s in ("amd64", "x86_64", "x64", "em64t")
    is_x86 = m_s in ("x86", "i386", "i686")

    if os_s == "windows":
        if is_arm64:
            return [r"[-.]win_arm64\.whl$", r"[-.]win_amd64\.whl$"]
        if is_x64 or "64" in m_s:
            return [r"[-.]win_amd64\.whl$", r"[-.]win32\.whl$"]
        if is_x86:
            return [r"[-.]win32\.whl$"]
        return []
    if os_s == "darwin":
        if is_arm64:
            return [r"[-.]macosx_[^-.]+_arm64\.whl$", r"[-.]macosx_[^-.]+_universal2\.whl$", r"[-.]macosx_[^-.]+_x86_64\.whl$"]
        if is_x64:
            return [r"[-.]macosx_[^-.]+_x86_64\.whl$", r"[-.]macosx_[^-.]+_universal2\.whl$", r"[-.]macosx_[^-.]+_intel\.whl$"]
        return []
    if os_s == "linux":
        if is_arm64:
            return [r"[-.](?:manylinux[^-.]*|musllinux[^-.]*|linux)_aarch64\.whl$"]
        if is_x64:
            return [r"[-.](?:manylinux[^-.]*|musllinux[^-.]*|linux)_x86_64\.whl$"]
        return []
    return []


def fetch_pypi_wheel_candidates(index_url: str) -> list[dict[str, Any]]:
    """从 PyPI Simple 索引（兼容 PEP 691 JSON 与传统 HTML）解析非 yanked 的 imageio-ffmpeg wheel 列表。"""
    status, headers, raw = external_request(
        index_url,
        method="GET",
        headers={"Accept": "application/vnd.pypi.simple.v1+json, text/html;q=0.8"},
        timeout=15.0,
    )
    if status != 200 or not raw:
        return []
    text = raw.decode("utf-8", errors="replace")
    ctype = next((v for k, v in headers.items() if k.lower() == "content-type"), "").lower()
    entries: list[dict[str, Any]] = []

    if "json" in ctype or text.lstrip().startswith("{"):
        try:
            doc = json.loads(text)
            if isinstance(doc, dict):
                for f in doc.get("files") or []:
                    if not isinstance(f, dict):
                        continue
                    if f.get("yanked"):
                        continue
                    fname = str(f.get("filename", ""))
                    furl = str(f.get("url", ""))
                    if not fname.lower().endswith(".whl") or not furl:
                        continue
                    fsize = f.get("size")
                    entries.append(
                        {
                            "filename": fname,
                            "url": urllib.parse.urljoin(index_url, furl),
                            "sha256": (f.get("hashes") or {}).get("sha256") if isinstance(f.get("hashes"), dict) else None,
                            "size": fsize if isinstance(fsize, int) and fsize >= 0 else None,
                        }
                    )
                return entries
        except json.JSONDecodeError:
            pass

    # 兼容传统 HTML Simple 索引（支持单/双引号 href 与 data-yanked 过滤）
    for am in re.finditer(r"<a\b([^>]*)>([^<]*)</a>", text, re.IGNORECASE | re.DOTALL):
        attrs, label = am.group(1), am.group(2).strip()
        if re.search(r"\bdata-yanked\b", attrs, re.IGNORECASE):
            continue
        hm = re.search(r"""\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')""", attrs, re.IGNORECASE)
        if not hm:
            continue
        href = hm.group(1) or hm.group(2) or ""
        clean_href, _, frag = href.partition("#")
        fname = label or urllib.parse.unquote(clean_href.rsplit("/", 1)[-1])
        if not fname.lower().endswith(".whl"):
            continue
        sha_m = re.search(r"(?:^|&)sha256=([0-9a-fA-F]{64})(?:$|&)", frag)
        sha = sha_m.group(1).lower() if sha_m else None
        entries.append(
            {
                "filename": fname,
                "url": urllib.parse.urljoin(index_url, clean_href),
                "sha256": sha,
                "size": None,
            }
        )
    return entries


def _wheel_ver_key(fname: str) -> tuple[tuple[int, ...], int, int, int]:
    """版本排序键：正式版高于同版本号预发布版（dev < a < b < rc < final < post）。"""
    parts = fname.split("-")
    ver = parts[1] if len(parts) > 1 else "0"
    m = re.match(r"^(\d+(?:\.\d+)*)(?:\.?(dev|a|b|rc|post)\.?(\d*))?", ver, re.IGNORECASE)
    if not m:
        nums = tuple(int(x) for x in re.findall(r"\d+", ver)) or (0,)
        return (nums, 1, 0, 0)
    nums = tuple(int(x) for x in m.group(1).split("."))
    tag = (m.group(2) or "").lower()
    tag_num = int(m.group(3)) if (m.group(3) and m.group(3).isdigit()) else 0
    if tag == "dev":
        return (nums, -1, 0, tag_num)
    if tag in ("a", "b", "rc"):
        return (nums, 0, {"a": 1, "b": 2, "rc": 3}[tag], tag_num)
    if tag == "post":
        return (nums, 2, 0, tag_num)
    return (nums, 1, 0, 0)


def install_portable_ffmpeg(source_pref: str = "auto", force: bool = False) -> dict[str, Any]:
    """从国内优先镜像（清华 PyPI -> 阿里云 PyPI -> 官方 PyPI）下载对应平台 imageio-ffmpeg wheel，
    全流程先校验临时二进制可执行再原子替换至 ~/.comfyui-control/bin/，单镜像失败自动降级且不污染目标。
    """
    target = get_portable_ffmpeg_path()
    if _is_usable_ffmpeg_file(target) and not force:
        existing_ver = get_ffmpeg_version_line(str(target))
        if existing_ver:
            return {
                "status": "already_installed",
                "ffmpeg": str(target.resolve()),
                "version": existing_ver,
            }

    want_patterns = select_imageio_ffmpeg_wheel_tag()
    if not want_patterns:
        raise ComfyError(
            f"当前平台 ({platform.system()}/{platform.machine()}) 暂不支持自动下载 imageio-ffmpeg 便携包，请手动安装系统 FFmpeg。"
        )

    mirrors = {
        "tsinghua": "https://pypi.tuna.tsinghua.edu.cn/simple/imageio-ffmpeg/",
        "aliyun": "https://mirrors.aliyun.com/pypi/simple/imageio-ffmpeg/",
        "pypi": "https://pypi.org/simple/imageio-ffmpeg/",
    }
    if source_pref in mirrors:
        order = [source_pref] + [k for k in ("tsinghua", "aliyun", "pypi") if k != source_pref]
    else:
        order = ["tsinghua", "aliyun", "pypi"]

    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise ComfyError(f"无法创建便携 FFmpeg 目录 ({target.parent}): {exc}") from exc

    errors: list[str] = []
    for m_name in order:
        try:
            wheels = fetch_pypi_wheel_candidates(mirrors[m_name])
        except ComfyError as exc:
            errors.append(f"{m_name}: {exc}")
            continue
        if not wheels:
            errors.append(f"{m_name}: 未获取到有效 wheel 列表")
            continue

        chosen: dict[str, Any] | None = None
        for pat in want_patterns:
            rx = re.compile(pat, re.IGNORECASE)
            matched = [w for w in wheels if rx.search(w["filename"])]
            if matched:
                matched.sort(key=lambda w: _wheel_ver_key(w["filename"]), reverse=True)
                chosen = matched[0]
                break
        if not chosen:
            errors.append(f"{m_name}: 未匹配当前平台 wheel ({platform.system()}/{platform.machine()})")
            continue

        uid = uuid.uuid4().hex[:8]
        whl_tmp = target.parent / f".{chosen['filename']}.{uid}.part"
        bin_tmp = (
            target.parent / f".ffmpeg.{uid}.tmp.exe"
            if os.name == "nt"
            else target.parent / f".ffmpeg.{uid}.tmp"
        )
        try:
            safe_dl_url = _sanitize_http_url(chosen["url"])
            req = urllib.request.Request(safe_dl_url, headers={"User-Agent": USER_AGENT})
            started = time.monotonic()
            written = 0
            expected_clen: int | None = None
            h = hashlib.sha256()

            try:
                with _SAFE_OPENER.open(req, timeout=300.0) as resp:
                    clen_hdr = resp.headers.get("Content-Length")
                    if clen_hdr and clen_hdr.strip().isdigit():
                        expected_clen = int(clen_hdr.strip())
                        need = expected_clen + 200 * 1024 * 1024
                        try:
                            free_b = shutil.disk_usage(target.parent).free
                        except OSError as exc:
                            raise ComfyError(f"检查目标磁盘空间失败 ({target.parent}): {exc}") from exc
                        if free_b < need:
                            raise ComfyError(
                                f"目标分区剩余空间不足以解压 FFmpeg ({target.parent}，需约 {format_size(need)}，剩 {format_size(free_b)})。"
                            )
                    try:
                        fh = open(whl_tmp, "wb")
                    except OSError as exc:
                        raise ComfyError(f"无法创建本地临时文件 ({whl_tmp}): {exc}") from exc
                    with fh:
                        while True:
                            buf = resp.read(1024 * 1024)
                            if not buf:
                                break
                            try:
                                fh.write(buf)
                            except OSError as exc:
                                raise ComfyError(f"写入本地临时文件失败 ({whl_tmp}): {exc}") from exc
                            written += len(buf)
                            h.update(buf)
            except ComfyError:
                raise
            except urllib.error.HTTPError as exc:
                errors.append(f"{m_name}: 下载失败 HTTP {exc.code} ({chosen['filename']})")
                continue
            except NETWORK_EXCEPTIONS as exc:
                reason = getattr(exc, "reason", None) or str(exc)
                errors.append(f"{m_name}: 下载网络异常 ({reason})")
                continue

            if written == 0:
                errors.append(f"{m_name}: 下载的 wheel 为空 (0 bytes)")
                continue
            if expected_clen is not None and written != expected_clen:
                errors.append(f"{m_name}: wheel 下载截断（期望 {expected_clen} bytes，实收 {written} bytes）")
                continue
            if chosen.get("size") is not None and written != chosen["size"]:
                errors.append(f"{m_name}: wheel 大小与索引不符（期望 {chosen['size']} bytes，实收 {written} bytes）")
                continue
            if chosen.get("sha256") and h.hexdigest().lower() != str(chosen["sha256"]).lower():
                errors.append(f"{m_name}: wheel SHA256 校验失败 ({chosen['filename']})")
                continue

            # 仅抽取 binaries/ 下单个静态可执行文件
            extracted_member: str | None = None
            try:
                with zipfile.ZipFile(whl_tmp, "r") as zf:
                    for info in zf.infolist():
                        low = info.filename.lower()
                        if "/binaries/ffmpeg" in low and not low.endswith((".py", ".txt", ".md", "/")):
                            extracted_member = info.filename
                            with zf.open(info, "r") as src_f, open(bin_tmp, "wb") as dst_f:
                                shutil.copyfileobj(src_f, dst_f)
                            break
            except zipfile.BadZipFile as exc:
                errors.append(f"{m_name}: wheel 压缩包损坏 ({exc})")
                continue
            except OSError as exc:
                raise ComfyError(f"解压 FFmpeg 写入本地磁盘失败 ({bin_tmp}): {exc}") from exc

            if not extracted_member:
                errors.append(f"{m_name}: wheel {chosen['filename']} 中未找到 ffmpeg 二进制文件")
                continue

            if os.name != "nt":
                try:
                    bin_tmp.chmod(bin_tmp.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
                except OSError as exc:
                    raise ComfyError(f"设置 FFmpeg 可执行权限失败 ({bin_tmp}): {exc}") from exc
                if platform.system().lower() == "darwin":
                    try:
                        subprocess.run(
                            ["xattr", "-d", "com.apple.quarantine", str(bin_tmp)],
                            capture_output=True,
                            timeout=5,
                        )
                    except Exception:
                        pass

            # 关键：先校验 bin_tmp 可正常执行 `-version`，通过后再原子替换 target，防坏二进制毒化
            ver_line = get_ffmpeg_version_line(str(bin_tmp))
            if not ver_line:
                errors.append(f"{m_name}: 解压出的 FFmpeg 二进制校验 `-version` 失败 ({chosen['filename']})")
                continue

            try:
                bin_tmp.replace(target)
            except OSError as exc:
                raise ComfyError(f"原子落盘 FFmpeg 失败 ({target}): {exc}") from exc
            elapsed = round(time.monotonic() - started, 2)

            prof = load_machine_profile()
            paths = dict(prof.get("paths") or {})
            paths["ffmpeg"] = str(target.resolve())
            prof["paths"] = paths
            save_machine_profile(prof)

            return {
                "status": "installed",
                "mirror": m_name,
                "wheel": chosen["filename"],
                "extracted_member": extracted_member,
                "ffmpeg": str(target.resolve()),
                "size": format_size(target.stat().st_size),
                "elapsed_s": elapsed,
                "version": ver_line,
            }
        finally:
            whl_tmp.unlink(missing_ok=True)
            bin_tmp.unlink(missing_ok=True)

    raise ComfyError(
        f"所有镜像均未能成功安装当前平台 ({platform.system()}/{platform.machine()}) 的便携 FFmpeg: {errors}"
    )


def _run_ffmpeg_cmd(cmd: list[str], *, timeout: float = 60.0) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            encoding="utf-8",
            errors="replace",
        )
    except subprocess.TimeoutExpired as exc:
        raise ComfyError(f"FFmpeg 执行超时 ({timeout}s): {' '.join(cmd[:6])}") from exc
    except OSError as exc:
        raise ComfyError(f"无法启动 FFmpeg ({cmd[0]}): {exc}") from exc


def probe_video_with_ffmpeg(ffmpeg_exe: str, video_path: str) -> dict[str, Any]:
    """用单个 ffmpeg 二进制解析视频时长、分辨率、帧率、旋转角与音轨（不依赖额外 ffprobe）。"""
    vp = Path(video_path)
    if not vp.is_file():
        raise ComfyError(f"视频文件不存在: {video_path}")
    resolved_vp = str(vp.resolve())
    r = _run_ffmpeg_cmd([ffmpeg_exe, "-hide_banner", "-i", resolved_vp], timeout=20.0)
    stderr = r.stderr or ""
    if not re.search(r"Input #0|^\s*Stream #\d+:\d+", stderr, re.MULTILINE):
        snippet = stderr.strip().splitlines()[-3:] if stderr.strip() else []
        raise ComfyError(
            f"FFmpeg 无法解析输入媒体文件（文件损坏或非支持格式）: {video_path}"
            + (f" | {' / '.join(snippet)}" if snippet else "")
        )

    duration_s = None
    dm = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", stderr)
    if dm:
        duration_s = round(int(dm.group(1)) * 3600 + int(dm.group(2)) * 60 + float(dm.group(3)), 3)

    stream_re = re.compile(r"^\s*Stream #\d+:\d+.*?:\s*(Video|Audio|Subtitle|Data):", re.IGNORECASE)
    video_streams: list[dict[str, Any]] = []
    cur_v: dict[str, Any] | None = None
    has_audio = False

    for line in stderr.splitlines():
        sm = stream_re.match(line)
        if sm:
            kind = sm.group(1).lower()
            cur_v = None
            if kind == "audio":
                has_audio = True
            elif kind == "video":
                is_attached = "(attached pic)" in line.lower()
                w = h = None
                rm = re.search(r",\s*(\d{1,5})x(\d{1,5})(?:[\s,\[]|$)", line)
                if rm:
                    w, h = int(rm.group(1)), int(rm.group(2))
                fps_val = None
                fm = re.search(r",\s*(\d+(?:\.\d+)?)\s*fps\b", line)
                if fm:
                    cand_f = float(fm.group(1))
                    if 0.0 < cand_f <= 240.0:
                        fps_val = cand_f
                if fps_val is None:
                    tm = re.search(r",\s*(\d+(?:\.\d+)?)\s*tbr\b", line)
                    if tm:
                        cand_t = float(tm.group(1))
                        if 0.0 < cand_t <= 240.0:
                            fps_val = cand_t
                cur_v = {
                    "line": line.strip(),
                    "is_attached": is_attached,
                    "width": w,
                    "height": h,
                    "fps": fps_val,
                    "rotation": None,
                }
                video_streams.append(cur_v)
            continue

        if cur_v is not None:
            if re.match(r"^\s*(?:Output #|At least one output)", line):
                cur_v = None
                continue
            rot_m = re.search(r"displaymatrix:\s*rotation\s+of\s+(-?\d+(?:\.\d+)?)\s*degrees", line, re.IGNORECASE)
            if not rot_m:
                rot_m = re.search(r"^\s*rotate\s*:\s*(-?\d+(?:\.\d+)?)\s*$", line, re.IGNORECASE)
            if rot_m and cur_v["rotation"] is None:
                cur_v["rotation"] = int(round(float(rot_m.group(1)))) % 360

    chosen_v = next((v for v in video_streams if not v["is_attached"]), None) or (
        video_streams[0] if video_streams else None
    )
    width = chosen_v["width"] if chosen_v else None
    height = chosen_v["height"] if chosen_v else None
    fps = chosen_v["fps"] if chosen_v else None
    rotation = chosen_v["rotation"] if chosen_v else None
    video_line = chosen_v["line"] if chosen_v else None

    if rotation in (90, 270) and width is not None and height is not None:
        width, height = height, width

    return {
        "file": resolved_vp,
        "size": format_size(vp.stat().st_size),
        "duration_s": duration_s,
        "width": width,
        "height": height,
        "fps": fps,
        "rotation": rotation,
        "has_audio": has_audio,
        "video_stream": video_line,
    }


_FFMPEG_TIMESTAMP_RE = re.compile(r"^(?:\d+(?:\.\d+)?|\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$")


def _build_ffmpeg_vf_and_enc(base_vf: str | None, max_width: int | None, ext: str) -> tuple[list[str], list[str]]:
    filters: list[str] = []
    if base_vf:
        filters.append(base_vf)
    if max_width is not None:
        filters.append(f"scale='max(2,trunc(min({max_width},iw)/2)*2)':-2")
    if ext in ("jpg", "jpeg"):
        filters.append("format=yuvj420p")
    vf_args = ["-vf", ",".join(filters)] if filters else []
    enc_args = ["-q:v", "2"] if ext in ("jpg", "jpeg") else []
    return vf_args, enc_args


def cmd_ffmpeg(args: argparse.Namespace) -> dict[str, Any]:
    action = args.ffmpeg_cmd

    if action == "check":
        exe, src = detect_ffmpeg_binary(verify=False)
        return {
            "found": exe is not None,
            "ffmpeg": exe,
            "source": src,
            "version": get_ffmpeg_version_line(exe) if exe else None,
            "portable_target": str(get_portable_ffmpeg_path()),
        }

    if action == "ensure":
        if not args.force:
            exe, src = detect_ffmpeg_binary(verify=True)
            if exe:
                ver = get_ffmpeg_version_line(exe)
                if ver:
                    return {
                        "status": "found",
                        "ffmpeg": exe,
                        "source": src,
                        "version": ver,
                    }
        return install_portable_ffmpeg(source_pref=args.mirror, force=True)

    # 其余媒体子命令：先找本机可用 FFmpeg，缺失时按 --auto-install 自动补齐
    exe, _ = detect_ffmpeg_binary(verify=True)
    if not exe:
        if getattr(args, "auto_install", False):
            inst = install_portable_ffmpeg(source_pref="auto", force=False)
            exe = inst["ffmpeg"]
        else:
            raise ComfyError(
                "本机未检测到可用 FFmpeg。请先运行 `comfy_ctl.py ffmpeg ensure`（国内优先清华/阿里云镜像，自动便携安装至 ~/.comfyui-control/bin/），"
                "或加 `--auto-install` 自动获取。"
            )

    if action == "info":
        info = probe_video_with_ffmpeg(exe, args.video)
        info["ffmpeg"] = exe
        return info

    if action == "extract-frames":
        # 严格参数校验：--timestamps / --fps / 显式 --count 互斥
        mode_flags = sum(
            1
            for flag in (args.timestamps is not None, args.fps is not None, args.count is not None)
            if flag
        )
        if mode_flags > 1:
            raise ComfyError("--timestamps、--fps、--count 三个参数互斥，请仅指定其中一项。")
        if args.fps is not None:
            if not math.isfinite(args.fps) or args.fps <= 0:
                raise ComfyError(f"--fps 必须为大于 0 的有限数值，实际为: {args.fps}")
        if args.count is not None and args.count < 1:
            raise ComfyError(f"--count 必须 >= 1，实际为: {args.count}")
        if args.max_width is not None and args.max_width < 2:
            raise ComfyError(f"--max-width 必须 >= 2，实际为: {args.max_width}")

        ts_list: list[str] = []
        if args.timestamps is not None:
            ts_list = [t.strip() for t in args.timestamps.split(",") if t.strip()]
            if not ts_list:
                raise ComfyError("--timestamps 不能为空。")
            for ts in ts_list:
                if not _FFMPEG_TIMESTAMP_RE.match(ts):
                    raise ComfyError(
                        f"--timestamps 包含非法时间点 '{ts}'（仅允许秒数或 HH:MM:SS[.ms]，如 0,1.5,00:00:02）。"
                    )

        info = probe_video_with_ffmpeg(exe, args.video)
        if not info.get("video_stream"):
            raise ComfyError(f"输入文件不含有效视频流，无法抽帧: {args.video}")

        video_abs = info["file"]
        out_dir = Path(args.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        ext = args.format.lower().lstrip(".")
        frames: list[str] = []
        failed: list[dict[str, str]] = []
        last_err = ""

        def _extract_one(ts_str: str, out_file: Path, *, is_last: bool = False) -> bool:
            nonlocal last_err
            vf_args, enc_args = _build_ffmpeg_vf_and_enc(None, args.max_width, ext)
            # 1) 快速前置 -ss 寻址（全部单帧加 -update 1 防目录含 % 触发 image2 序列解析）
            cmd_fast = [
                exe, "-hide_banner", "-loglevel", "error", "-y",
                "-ss", ts_str, "-i", video_abs, "-frames:v", "1",
                *vf_args, *enc_args, "-update", "1", str(out_file),
            ]
            r = _run_ffmpeg_cmd(cmd_fast, timeout=60.0)
            if r.returncode == 0 and out_file.is_file() and out_file.stat().st_size > 0:
                return True
            last_err = (r.stderr or "").strip() or last_err
            out_file.unlink(missing_ok=True)

            # 2) 兜底慢寻址（-i 在前，精确解码到目标时间点）
            cmd_slow = [
                exe, "-hide_banner", "-loglevel", "error", "-y",
                "-i", video_abs, "-ss", ts_str, "-frames:v", "1",
                *vf_args, *enc_args, "-update", "1", str(out_file),
            ]
            r2 = _run_ffmpeg_cmd(cmd_slow, timeout=90.0)
            if r2.returncode == 0 and out_file.is_file() and out_file.stat().st_size > 0:
                return True
            last_err = (r2.stderr or "").strip() or last_err
            out_file.unlink(missing_ok=True)

            # 3) 末帧仍失败时用 -sseof -1 -i <video> -update 1 兜底捕获真实末帧
            if is_last:
                cmd_eof = [
                    exe, "-hide_banner", "-loglevel", "error", "-y",
                    "-sseof", "-1", "-i", video_abs,
                    *vf_args, *enc_args, "-update", "1", str(out_file),
                ]
                r3 = _run_ffmpeg_cmd(cmd_eof, timeout=60.0)
                if r3.returncode == 0 and out_file.is_file() and out_file.stat().st_size > 0:
                    return True
                last_err = (r3.stderr or "").strip() or last_err
                out_file.unlink(missing_ok=True)
            return False

        if args.timestamps is not None:
            for idx, ts in enumerate(ts_list, 1):
                safe_ts_tag = ts.replace(":", "-").replace(".", "p")
                out_file = out_dir / f"frame_{idx:02d}_{safe_ts_tag}.{ext}"
                if _extract_one(ts, out_file, is_last=False):
                    frames.append(str(out_file.resolve()))
                else:
                    failed.append({"target": ts, "error": last_err[:200] or "未生成有效帧文件"})
        elif args.fps is not None:
            run_prefix = f"frame_{uuid.uuid4().hex[:6]}_"
            escaped_dir = str(out_dir).replace("%", "%%")
            pattern = os.path.join(escaped_dir, f"{run_prefix}%04d.{ext}")
            vf_args, enc_args = _build_ffmpeg_vf_and_enc(f"fps={args.fps}", args.max_width, ext)
            cmd = [
                exe, "-hide_banner", "-loglevel", "error", "-y",
                "-i", video_abs, *vf_args, *enc_args, pattern,
            ]
            r = _run_ffmpeg_cmd(cmd, timeout=180.0)
            if r.returncode != 0:
                raise ComfyError(f"FFmpeg 按帧率抽帧失败: {(r.stderr or '').strip()[:300]}")
            last_err = (r.stderr or "").strip()
            frames = [
                str(p.resolve())
                for p in sorted(out_dir.glob(f"{run_prefix}*.{ext}"))
                if p.is_file() and p.stat().st_size > 0
            ]
        else:
            count = int(args.count) if args.count is not None else 5
            dur = info.get("duration_s")
            v_fps = info.get("fps")
            if dur and dur > 0.1:
                if count == 1:
                    points = [0.0]
                else:
                    margin = max(0.08, (1.05 / v_fps) if (v_fps and v_fps > 0) else 0.08)
                    end_t = max(dur - margin, 0.0)
                    points = [round(end_t * i / (count - 1), 3) for i in range(count)]
                for idx, sec in enumerate(points, 1):
                    out_file = out_dir / f"frame_{idx:02d}_{sec:.2f}s.{ext}"
                    is_last = idx == len(points) and count > 1
                    if _extract_one(f"{sec:.3f}", out_file, is_last=is_last):
                        frames.append(str(out_file.resolve()))
                    else:
                        failed.append({"target": f"{sec:.3f}s", "error": last_err[:200] or "未生成有效帧文件"})
            else:
                out_file = out_dir / f"frame_01.{ext}"
                vf_args, enc_args = _build_ffmpeg_vf_and_enc(None, args.max_width, ext)
                cmd = [
                    exe, "-hide_banner", "-loglevel", "error", "-y",
                    "-i", video_abs, "-frames:v", "1",
                    *vf_args, *enc_args, "-update", "1", str(out_file),
                ]
                r = _run_ffmpeg_cmd(cmd, timeout=60.0)
                if r.returncode == 0 and out_file.is_file() and out_file.stat().st_size > 0:
                    frames.append(str(out_file.resolve()))
                else:
                    last_err = (r.stderr or "").strip()
                    out_file.unlink(missing_ok=True)
                    failed.append({"target": "0.000s", "error": last_err[:200] or "未生成有效帧文件"})

        if not frames:
            raise ComfyError(
                f"FFmpeg 抽帧未产出任何有效图像文件: {last_err[:300] or '未知错误'}"
            )

        out_res: dict[str, Any] = {
            "ffmpeg": exe,
            "video": info,
            "extracted_count": len(frames),
            "frames": frames,
        }
        if failed:
            out_res["failed"] = failed
        return out_res

    raise ComfyError(f"未知 ffmpeg 子命令: {action}")
