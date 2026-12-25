"""跨更新持久化的本机环境档案（~/.comfyui-control/machine-profile.json）与凭据防泄漏校验。"""

from __future__ import annotations

import argparse
import base64
import json
import math
import os
import re
import shutil
import stat
import time
import urllib.parse
import uuid
from pathlib import Path
from typing import Any

from ctl_constants import (
    ComfyError,
    MAX_ENDPOINT_NOTE_CHARS,
    MAX_EXTRA_MODEL_DIRS,
    MAX_GIT_MIRROR_CHARS,
    MAX_PATH_CHARS,
    MAX_PROFILE_ENDPOINTS,
    MAX_PROFILE_FILE_BYTES,
    MAX_PROFILE_QUIRKS,
    MAX_PROFILE_RECIPES,
    MAX_QUIRK_CHARS,
    MAX_RECIPE_ID_CHARS,
    MAX_RECIPE_NOTES_CHARS,
    MAX_RECIPE_TASK_CHARS,
    MAX_RECIPE_WORKFLOW_CHARS,
    MAX_TEMPLATE_DIRS,
    PIP_MIRROR_CHOICES,
    SKILL_VERSION,
    normalize_url,
    utc_now_iso,
)


def get_profile_home() -> Path:
    env_home = os.environ.get("COMFYUI_CONTROL_HOME")
    if env_home is not None:
        cleaned = env_home.strip()
        if not cleaned:
            raise ComfyError("环境变量 COMFYUI_CONTROL_HOME 不能为空白字符串。")
        return Path(cleaned).expanduser()
    return Path.home() / ".comfyui-control"


def get_profile_path() -> Path:
    return get_profile_home() / "machine-profile.json"


def empty_profile() -> dict[str, Any]:
    return {
        "schema_version": 1,
        "updated_at": None,
        "endpoints": [],
        "hardware": {},
        "paths": {},
        "preferences": {},
        "verified_recipes": [],
        "quirks": [],
    }


_SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("PEM 私钥", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("Bearer 凭据", re.compile(r"(?i)\bbearer\s+\S+")),
    ("Authorization 头", re.compile(r"(?i)\bauthorization\s*:\s*\S+")),
    ("sk- 密钥", re.compile(r"(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{6,}")),
    (
        "HuggingFace Token",
        re.compile(r"(?<![A-Za-z0-9_-])hf_(?:[A-Za-z0-9]{10,}|(?=[A-Za-z0-9]{6,})[A-Za-z0-9]*[A-Z0-9][A-Za-z0-9]*)"),
    ),
    ("GitHub Token", re.compile(r"(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})")),
    ("Google API Key", re.compile(r"(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{10,}")),
    ("AWS Access Key", re.compile(r"(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{12,}")),
    ("JWT Token", re.compile(r"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{4,}")),
    (
        "明文键值凭据",
        re.compile(r"(?i)(?<![A-Za-z0-9_])(?:api[_-]?key|password|passwd|access[_-]?token|auth[_-]?token|token)\s*=\s*\S+"),
    ),
]
_BASIC_AUTH_RE = re.compile(r"(?i)\bbasic\s+([A-Za-z0-9+/=]{4,})")


def _detect_secret_reason(text: str) -> str | None:
    """检测文本中是否包含常见 Token/API Key/私钥/HTTP Basic 凭据。"""
    if not isinstance(text, str) or not text.strip():
        return None
    for label, pat in _SECRET_PATTERNS:
        if pat.search(text):
            return label
    for m in _BASIC_AUTH_RE.finditer(text):
        tok = m.group(1)
        if "=" in tok:
            return "Basic 凭据"
        if any(c.isdigit() for c in tok) and any(c.isalpha() for c in tok) and len(tok) >= 6:
            return "Basic 凭据"
        try:
            decoded = base64.b64decode(tok, validate=True)
            if b":" in decoded and all(32 <= b < 127 for b in decoded):
                return "Basic 凭据"
        except Exception:
            pass
    return None


def _inspect_endpoint_url(url: str) -> tuple[str, list[str]]:
    """校验并剥离端点 URL 中的 userinfo/query/fragment，返回 (规范清洁 URL, 问题项列表)。"""
    norm = normalize_url(url)
    sp = urllib.parse.urlsplit(norm)
    issues: list[str] = []
    if sp.username is not None or sp.password is not None or "@" in (sp.netloc or ""):
        issues.append("userinfo")
    if sp.query or "?" in norm:
        issues.append("query")
    if sp.fragment or "#" in norm:
        issues.append("fragment")

    host = sp.hostname
    if not host:
        raise ComfyError(f"无效的服务地址 URL（缺少主机名）: {url}")
    try:
        port = sp.port
    except ValueError as exc:
        raise ComfyError(f"服务地址 URL 端口非法: {url}") from exc
    host_part = f"[{host}]" if ":" in host else host
    netloc = f"{host_part}:{port}" if port is not None else host_part
    path = sp.path.rstrip("/")
    clean_url = urllib.parse.urlunsplit((sp.scheme.lower(), netloc, path, "", ""))
    return clean_url, issues


def _normalize_profile_dict(raw: Any) -> dict[str, Any]:
    """统一收敛并清洗本机档案：顶层与嵌套严格白名单、类型校验、凭据清理与容量硬上限。"""
    out = empty_profile()
    if not isinstance(raw, dict):
        return out

    upd = raw.get("updated_at")
    if isinstance(upd, str) and upd.strip() and not _detect_secret_reason(upd):
        out["updated_at"] = upd.strip()[:64]

    # 1) endpoints
    dedup_eps: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    raw_eps = raw.get("endpoints")
    if isinstance(raw_eps, list):
        for ep in raw_eps:
            if not isinstance(ep, dict):
                continue
            raw_u = ep.get("url")
            if not isinstance(raw_u, str) or not raw_u.strip():
                continue
            try:
                clean_u, _ = _inspect_endpoint_url(raw_u)
            except ComfyError:
                continue
            if _detect_secret_reason(clean_u):
                continue
            if clean_u in seen_urls:
                continue
            seen_urls.add(clean_u)
            item: dict[str, Any] = {"url": clean_u}
            note = ep.get("note")
            if isinstance(note, str) and note.strip() and not _detect_secret_reason(note):
                item["note"] = note.strip()[:MAX_ENDPOINT_NOTE_CHARS]
            ver = ep.get("comfyui_version")
            if isinstance(ver, str) and ver.strip() and not _detect_secret_reason(ver):
                item["comfyui_version"] = ver.strip()[:64]
            last_ok = ep.get("last_ok_at")
            if isinstance(last_ok, str) and last_ok.strip() and not _detect_secret_reason(last_ok):
                item["last_ok_at"] = last_ok.strip()[:64]
            dedup_eps.append(item)
            if len(dedup_eps) >= MAX_PROFILE_ENDPOINTS:
                break
    out["endpoints"] = dedup_eps

    # 2) hardware
    hw_out: dict[str, Any] = {}
    raw_hw = raw.get("hardware")
    if isinstance(raw_hw, dict):
        for str_k, max_len in (
            ("os", 64),
            ("device_name", 128),
            ("device_type", 64),
            ("comfyui_version", 64),
        ):
            val = raw_hw.get(str_k)
            if isinstance(val, str) and val.strip() and not _detect_secret_reason(val):
                hw_out[str_k] = val.strip()[:max_len]
        for num_k in ("vram_total_gib", "ram_total_gib"):
            val = raw_hw.get(num_k)
            if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) and val >= 0:
                hw_out[num_k] = round(float(val), 2)
    out["hardware"] = hw_out

    # 3) paths
    paths_out: dict[str, Any] = {}
    raw_paths = raw.get("paths")
    if isinstance(raw_paths, dict):
        for pk in ("comfy_root", "models_dir", "ffmpeg", "python_exe"):
            val = raw_paths.get(pk)
            if isinstance(val, str) and val.strip() and not _detect_secret_reason(val):
                paths_out[pk] = val.strip()[:MAX_PATH_CHARS]
        for list_k, max_items in (("extra_model_dirs", MAX_EXTRA_MODEL_DIRS), ("template_dirs", MAX_TEMPLATE_DIRS)):
            raw_dirs = raw_paths.get(list_k)
            if isinstance(raw_dirs, list):
                cleaned_dirs: list[str] = []
                seen_dirs: set[str] = set()
                for d in raw_dirs:
                    if not isinstance(d, str):
                        continue
                    ds = d.strip()[:MAX_PATH_CHARS]
                    if ds and not _detect_secret_reason(ds) and ds not in seen_dirs:
                        seen_dirs.add(ds)
                        cleaned_dirs.append(ds)
                        if len(cleaned_dirs) >= max_items:
                            break
                if cleaned_dirs:
                    paths_out[list_k] = cleaned_dirs
    out["paths"] = paths_out

    # 4) preferences
    prefs_out: dict[str, Any] = {}
    raw_prefs = raw.get("preferences")
    if isinstance(raw_prefs, dict):
        ds = raw_prefs.get("download_source")
        if isinstance(ds, str) and ds.strip() in ("modelscope", "hf-mirror", "huggingface"):
            prefs_out["download_source"] = ds.strip()
        pq = raw_prefs.get("preferred_quant")
        if isinstance(pq, str) and pq.strip() and not _detect_secret_reason(pq):
            prefs_out["preferred_quant"] = pq.strip()[:64]
        dod = raw_prefs.get("default_out_dir")
        if isinstance(dod, str) and dod.strip() and not _detect_secret_reason(dod):
            prefs_out["default_out_dir"] = dod.strip()[:MAX_PATH_CHARS]
        pm = raw_prefs.get("pip_mirror")
        if isinstance(pm, str) and pm.strip() in PIP_MIRROR_CHOICES:
            prefs_out["pip_mirror"] = pm.strip()
        gm = raw_prefs.get("git_mirror")
        if isinstance(gm, str) and gm.strip() and not _detect_secret_reason(gm):
            gm_s = gm.strip()
            if (
                len(gm_s) <= MAX_GIT_MIRROR_CHARS
                and re.match(r"(?i)^https?://", gm_s)
                and not any(c.isspace() or ord(c) < 32 for c in gm_s)
            ):
                try:
                    clean_gm, gm_issues = _inspect_endpoint_url(gm_s)
                    if "userinfo" not in gm_issues and not _detect_secret_reason(clean_gm):
                        prefs_out["git_mirror"] = clean_gm[:MAX_GIT_MIRROR_CHARS]
                except ComfyError:
                    pass
        rc = raw_prefs.get("relaunch_cmd")
        if isinstance(rc, str) and rc.strip() and not _detect_secret_reason(rc):
            rc_s = rc.strip()
            if not any(ch in rc_s for ch in ("\r", "\n", "\x00")):
                prefs_out["relaunch_cmd"] = rc_s[:MAX_PATH_CHARS]
    out["preferences"] = prefs_out

    # 5) verified_recipes
    dedup_rec: list[dict[str, Any]] = []
    seen_rid: set[str] = set()
    raw_rec = raw.get("verified_recipes")
    if isinstance(raw_rec, list):
        for r in raw_rec:
            if not isinstance(r, dict):
                continue
            rid_raw = r.get("id")
            if not isinstance(rid_raw, str) or not rid_raw.strip():
                continue
            if _detect_secret_reason(rid_raw):
                continue
            rid = rid_raw.strip()[:MAX_RECIPE_ID_CHARS]
            if rid in seen_rid:
                continue
            task_raw = r.get("task")
            wf_raw = r.get("workflow")
            if not isinstance(task_raw, str) or not task_raw.strip() or _detect_secret_reason(task_raw):
                continue
            if not isinstance(wf_raw, str) or not wf_raw.strip() or _detect_secret_reason(wf_raw):
                continue
            notes_raw = r.get("notes")
            notes = ""
            if isinstance(notes_raw, str) and notes_raw.strip() and not _detect_secret_reason(notes_raw):
                notes = notes_raw.strip()[:MAX_RECIPE_NOTES_CHARS]
            rec_item: dict[str, Any] = {
                "id": rid,
                "task": task_raw.strip()[:MAX_RECIPE_TASK_CHARS],
                "workflow": wf_raw.strip()[:MAX_RECIPE_WORKFLOW_CHARS],
                "notes": notes,
            }
            rupd = r.get("updated_at")
            if isinstance(rupd, str) and rupd.strip() and not _detect_secret_reason(rupd):
                rec_item["updated_at"] = rupd.strip()[:64]
            seen_rid.add(rid)
            dedup_rec.append(rec_item)
            if len(dedup_rec) >= MAX_PROFILE_RECIPES:
                break
    out["verified_recipes"] = dedup_rec

    # 6) quirks
    dedup_quirks: list[str] = []
    seen_q: set[str] = set()
    raw_quirks = raw.get("quirks")
    if isinstance(raw_quirks, list):
        for q in raw_quirks:
            if not isinstance(q, str):
                continue
            if _detect_secret_reason(q):
                continue
            s = q.strip()[:MAX_QUIRK_CHARS]
            if s and s.lower() not in seen_q:
                seen_q.add(s.lower())
                dedup_quirks.append(s)
                if len(dedup_quirks) >= MAX_PROFILE_QUIRKS:
                    break
    out["quirks"] = dedup_quirks

    return out


def _load_machine_profile_with_status() -> tuple[dict[str, Any], dict[str, Any]]:
    """无 TOCTOU 读取本机档案并返回 (标准化档案, 状态元数据)。"""
    path = get_profile_path()
    try:
        with open(path, "rb") as fh:
            st = os.fstat(fh.fileno())
            if not stat.S_ISREG(st.st_mode):
                return empty_profile(), {
                    "exists": True,
                    "size_bytes": 0,
                    "corrupted": True,
                    "corrupted_reason": "目标路径不是普通文件",
                }
            if st.st_size > MAX_PROFILE_FILE_BYTES:
                return empty_profile(), {
                    "exists": True,
                    "size_bytes": st.st_size,
                    "corrupted": True,
                    "corrupted_reason": f"档案体积超过上限 ({st.st_size} > {MAX_PROFILE_FILE_BYTES} bytes)",
                }
            raw_bytes = fh.read(MAX_PROFILE_FILE_BYTES + 1)
    except FileNotFoundError:
        return empty_profile(), {
            "exists": False,
            "size_bytes": 0,
            "corrupted": False,
            "corrupted_reason": None,
        }
    except OSError as exc:
        return empty_profile(), {
            "exists": True,
            "size_bytes": 0,
            "corrupted": True,
            "corrupted_reason": f"读取失败: {exc}",
        }

    if len(raw_bytes) > MAX_PROFILE_FILE_BYTES:
        return empty_profile(), {
            "exists": True,
            "size_bytes": len(raw_bytes),
            "corrupted": True,
            "corrupted_reason": f"档案体积超过上限 (>{MAX_PROFILE_FILE_BYTES} bytes)",
        }

    try:
        text = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        return empty_profile(), {
            "exists": True,
            "size_bytes": len(raw_bytes),
            "corrupted": True,
            "corrupted_reason": f"UTF-8 解码失败: {exc}",
        }

    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        return empty_profile(), {
            "exists": True,
            "size_bytes": len(raw_bytes),
            "corrupted": True,
            "corrupted_reason": f"JSON 解析失败: {exc}",
        }

    if not isinstance(data, dict):
        return empty_profile(), {
            "exists": True,
            "size_bytes": len(raw_bytes),
            "corrupted": True,
            "corrupted_reason": f"顶层 JSON 类型非法（期望 object，实际 {type(data).__name__}）",
        }

    return _normalize_profile_dict(data), {
        "exists": True,
        "size_bytes": len(raw_bytes),
        "corrupted": False,
        "corrupted_reason": None,
    }


def load_machine_profile() -> dict[str, Any]:
    prof, _ = _load_machine_profile_with_status()
    return prof


def save_machine_profile(profile: dict[str, Any]) -> Path:
    """严格白名单清洗、上限裁剪、坏档单份备份与跨进程独占原子写入。"""
    cleaned = _normalize_profile_dict(profile)
    cleaned["schema_version"] = 1
    cleaned["updated_at"] = utc_now_iso()

    try:
        payload = json.dumps(cleaned, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
    except ValueError as exc:
        raise ComfyError(f"本机档案包含非法 JSON 数值: {exc}") from exc
    if len(payload) > MAX_PROFILE_FILE_BYTES:
        raise ComfyError(f"本机档案序列化后超过体积上限 ({len(payload)} > {MAX_PROFILE_FILE_BYTES} bytes)。")

    path = get_profile_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if os.name != "nt":
            try:
                os.chmod(path.parent, 0o700)
            except OSError:
                pass
    except OSError as exc:
        raise ComfyError(f"无法创建本机档案目录 ({path.parent}): {exc}") from exc

    # 若原档案已损坏，覆盖前单份备份为 .json.corrupt.bak
    _, prev_status = _load_machine_profile_with_status()
    if prev_status["exists"] and prev_status["corrupted"]:
        bak = path.with_name(path.name + ".corrupt.bak")
        try:
            shutil.copy2(path, bak)
            if os.name != "nt":
                try:
                    os.chmod(bak, 0o600)
                except OSError:
                    pass
        except OSError:
            pass

    tmp = path.parent / f".{path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        if os.name != "nt":
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
        last_exc: OSError | None = None
        for attempt in range(5):
            try:
                os.replace(tmp, path)
                last_exc = None
                break
            except PermissionError as exc:
                last_exc = exc
                if attempt < 4:
                    time.sleep(0.02 * (attempt + 1))
            except OSError as exc:
                last_exc = exc
                break
        if last_exc is not None:
            raise last_exc
        if os.name != "nt":
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
    except OSError as exc:
        tmp.unlink(missing_ok=True)
        raise ComfyError(f"原子写入本机档案失败 ({path}): {exc}") from exc
    return path


def _require_clean_profile_text(value: str, field_label: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ComfyError(f"{field_label} 不能为空白字符串。")
    sec = _detect_secret_reason(cleaned)
    if sec:
        raise ComfyError(f"拒绝向本机档案写入敏感凭据（{field_label} 命中 {sec}），请改用环境变量或临时传参。")
    return cleaned


def cmd_profile(args: argparse.Namespace) -> dict[str, Any]:
    action = args.profile_cmd
    path = get_profile_path()

    if action == "show":
        prof, status_info = _load_machine_profile_with_status()
        return {
            "skill_version": SKILL_VERSION,
            "profile_path": str(path),
            "exists": status_info["exists"],
            "size_bytes": status_info["size_bytes"],
            "corrupted": status_info["corrupted"],
            "corrupted_reason": status_info["corrupted_reason"],
            "profile": prof,
        }

    if action == "reset":
        existed = True
        try:
            path.unlink()
        except FileNotFoundError:
            existed = False
        except OSError as exc:
            raise ComfyError(f"重置本机档案失败 ({path}): {exc}") from exc
        return {"profile_path": str(path), "reset": True, "existed": existed}

    prof = load_machine_profile()

    if action == "set":
        if args.note is not None and args.url is None:
            raise ComfyError("传入 --note 时必须同时指定 --url。")

        changed = False
        if args.url is not None:
            raw_url = _require_clean_profile_text(args.url, "--url")
            clean_u, issues = _inspect_endpoint_url(raw_url)
            if issues:
                raise ComfyError(
                    f"拒绝在 --url 中写入凭据、查询参数或片段（检测到: {', '.join(issues)}），"
                    "请只保留纯服务地址（如 http://127.0.0.1:8188）。"
                )
            note_val = _require_clean_profile_text(args.note, "--note") if args.note is not None else None
            old_ep = next(
                (ep for ep in (prof.get("endpoints") or []) if isinstance(ep, dict) and ep.get("url") == clean_u),
                None,
            )
            others = [
                ep for ep in (prof.get("endpoints") or []) if isinstance(ep, dict) and ep.get("url") != clean_u
            ]
            new_ep: dict[str, Any] = dict(old_ep) if old_ep else {}
            new_ep["url"] = clean_u
            new_ep["last_ok_at"] = utc_now_iso()
            if note_val is not None:
                new_ep["note"] = note_val[:MAX_ENDPOINT_NOTE_CHARS]
            prof["endpoints"] = [new_ep, *others]
            changed = True

        paths = dict(prof.get("paths") or {})
        if args.comfy_root is not None:
            paths["comfy_root"] = _require_clean_profile_text(args.comfy_root, "--comfy-root")[:MAX_PATH_CHARS]
            changed = True
        if args.models_dir is not None:
            paths["models_dir"] = _require_clean_profile_text(args.models_dir, "--models-dir")[:MAX_PATH_CHARS]
            changed = True
        if args.python_exe is not None:
            paths["python_exe"] = _require_clean_profile_text(args.python_exe, "--python-exe")[:MAX_PATH_CHARS]
            changed = True
        if args.extra_models_dir is not None:
            extras = list(paths.get("extra_model_dirs") or [])
            for d in args.extra_models_dir:
                cd = _require_clean_profile_text(d, "--extra-models-dir")[:MAX_PATH_CHARS]
                if cd not in extras:
                    extras.append(cd)
            paths["extra_model_dirs"] = extras[:MAX_EXTRA_MODEL_DIRS]
            changed = True
        if args.template_dir is not None:
            tdirs = list(paths.get("template_dirs") or [])
            for d in args.template_dir:
                cd = _require_clean_profile_text(d, "--template-dir")[:MAX_PATH_CHARS]
                if cd not in tdirs:
                    tdirs.append(cd)
            paths["template_dirs"] = tdirs[:MAX_TEMPLATE_DIRS]
            changed = True
        prof["paths"] = paths

        prefs = dict(prof.get("preferences") or {})
        if args.download_source is not None:
            prefs["download_source"] = args.download_source
            changed = True
        if args.preferred_quant is not None:
            prefs["preferred_quant"] = _require_clean_profile_text(args.preferred_quant, "--preferred-quant")[:64]
            changed = True
        if args.default_out_dir is not None:
            prefs["default_out_dir"] = _require_clean_profile_text(args.default_out_dir, "--default-out-dir")[:MAX_PATH_CHARS]
            changed = True
        if args.pip_mirror is not None:
            prefs["pip_mirror"] = args.pip_mirror
            changed = True
        if args.git_mirror is not None:
            if args.git_mirror == "":
                prefs.pop("git_mirror", None)
                changed = True
            else:
                raw_gm = _require_clean_profile_text(args.git_mirror, "--git-mirror")
                if any(c.isspace() or ord(c) < 32 for c in raw_gm):
                    raise ComfyError("--git-mirror 不能包含空白或控制字符。")
                if not re.match(r"(?i)^https?://", raw_gm):
                    raise ComfyError("--git-mirror 必须以 http:// 或 https:// 开头。")
                if len(raw_gm) > MAX_GIT_MIRROR_CHARS:
                    raise ComfyError(f"--git-mirror 长度不能超过 {MAX_GIT_MIRROR_CHARS} 字符。")
                clean_gm, gm_issues = _inspect_endpoint_url(raw_gm)
                if gm_issues:
                    raise ComfyError(
                        f"拒绝在 --git-mirror 中写入凭据、查询参数或片段（检测到: {', '.join(gm_issues)}），"
                        "请仅提供干净的镜像前缀（如 https://gh-proxy.org/）。"
                    )
                prefs["git_mirror"] = clean_gm[:MAX_GIT_MIRROR_CHARS]
                changed = True
        if args.relaunch_cmd is not None:
            if args.relaunch_cmd == "":
                prefs.pop("relaunch_cmd", None)
                changed = True
            else:
                raw_rc = _require_clean_profile_text(args.relaunch_cmd, "--relaunch-cmd")
                if any(ch in raw_rc for ch in ("\r", "\n", "\x00")):
                    raise ComfyError("--relaunch-cmd 不能包含换行或控制字符。")
                prefs["relaunch_cmd"] = raw_rc[:MAX_PATH_CHARS]
                changed = True
        prof["preferences"] = prefs

        if not changed:
            raise ComfyError("未提供任何有效更新字段，请至少指定一个选项（如 --url / --models-dir / --download-source 等）。")

        saved = save_machine_profile(prof)
        return {"profile_path": str(saved), "updated": True, "profile": load_machine_profile()}

    if action == "add-quirk":
        note = _require_clean_profile_text(args.note, "note")
        quirks = list(prof.get("quirks") or [])
        quirks.insert(0, note[:MAX_QUIRK_CHARS])
        prof["quirks"] = quirks
        saved = save_machine_profile(prof)
        return {"profile_path": str(saved), "quirks": load_machine_profile()["quirks"]}

    if action == "remove-quirk":
        quirks = list(prof.get("quirks") or [])
        if args.index < 0 or args.index >= len(quirks):
            raise ComfyError(f"quirk 索引越界：{args.index}（当前共 {len(quirks)} 条）")
        removed = quirks.pop(args.index)
        prof["quirks"] = quirks
        saved = save_machine_profile(prof)
        return {"profile_path": str(saved), "removed": removed, "quirks": load_machine_profile()["quirks"]}

    if action == "save-recipe":
        rid = _require_clean_profile_text(args.id, "--id")[:MAX_RECIPE_ID_CHARS]
        task = _require_clean_profile_text(args.task, "--task")[:MAX_RECIPE_TASK_CHARS]
        workflow_ref = _require_clean_profile_text(args.workflow, "--workflow")[:MAX_RECIPE_WORKFLOW_CHARS]
        notes_raw = args.notes or ""
        if notes_raw and not notes_raw.strip():
            raise ComfyError("--notes 不能为空白字符串。")
        if notes_raw.strip():
            notes = _require_clean_profile_text(notes_raw, "--notes")[:MAX_RECIPE_NOTES_CHARS]
        else:
            notes = ""
        recipes = [r for r in (prof.get("verified_recipes") or []) if isinstance(r, dict) and r.get("id") != rid]
        new_rec = {
            "id": rid,
            "task": task,
            "workflow": workflow_ref,
            "notes": notes,
            "updated_at": utc_now_iso(),
        }
        recipes.insert(0, new_rec)
        prof["verified_recipes"] = recipes
        saved = save_machine_profile(prof)
        return {
            "profile_path": str(saved),
            "saved_recipe": new_rec,
            "total_recipes": len(load_machine_profile()["verified_recipes"]),
        }

    raise ComfyError(f"未知 profile 子命令: {action}")
