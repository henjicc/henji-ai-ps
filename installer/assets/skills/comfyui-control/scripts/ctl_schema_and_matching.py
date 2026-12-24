"""ComfyUI V1/V3 节点 schema 解析、模型同家族安全匹配与工作流静态预检。"""

from __future__ import annotations

import argparse
import copy
import difflib
import json
import math
import os
import re
import stat
import urllib.parse
from pathlib import Path
from typing import Any

from ctl_constants import (
    ComfyError,
    DISPLAY_ONLY_SOCKETLESS_TYPES,
    GENERIC_MODEL_TOKENS,
    HARD_MODE_DISCRIMINATORS,
    KIND_TO_MODEL_FOLDERS,
    MAX_NODE_MAP_BYTES,
    MODEL_FIELD_HINTS,
    MODEL_FILE_EXTS,
    MODEL_FOLDER_TO_KIND,
    MODEL_LOADER_MAP,
    OFFLINE_CORE_NODE_SCHEMAS,
    PROTECTED_COMPOUND_TOKENS,
    QUANT_NOISE_TOKENS,
    RES_P_DISCRIMINATOR_RE,
    RICH_WIDGET_TYPES,
    SEED_FIELD_NAMES,
    SIZE_DISCRIMINATOR_RE,
    STEP_DISCRIMINATOR_RE,
    VERSION_PAIR_RE,
    WIDGET_PRIMITIVE_TYPES,
    _ACCEL_HINT_RE,
    _GGUF_QUANT_RE,
    _PRECISION_QUANT_RE,
    _RANK_DIM_ALPHA_RE,
)
from ctl_profile import get_profile_home
from ctl_http_client import http_json, resolve_base_url


def flatten_combo_items(items: list[Any], prefix: str = "", *, preserve_types: bool = False) -> list[Any]:
    """展开标准列表与 ComfyUI V3 LoadImage 目录树字典 {'name': 'dir', 'files': [...]}。"""
    out: list[Any] = []
    for item in items:
        if isinstance(item, dict) and "name" in item:
            dir_name = str(item["name"]).rstrip("/\\")
            sub = f"{prefix}{dir_name}/" if dir_name else prefix
            files = item.get("files")
            if isinstance(files, list):
                out.extend(flatten_combo_items(files, prefix=sub, preserve_types=preserve_types))
            elif dir_name:
                out.append(f"{prefix}{dir_name}")
        elif preserve_types and not prefix and not isinstance(item, str):
            out.append(item)
        else:
            out.append(f"{prefix}{item}")
    return out


def extract_combo_raw_options(input_spec: Any) -> list[Any] | None:
    """提取 COMBO 原始选项列表（保留数值/布尔原始类型用于严格校验）。"""
    if not isinstance(input_spec, list) or not input_spec:
        return None
    first = input_spec[0]
    if isinstance(first, list):
        return flatten_combo_items(first, preserve_types=True)
    if first == "COMBO" and len(input_spec) >= 2 and isinstance(input_spec[1], dict):
        opts = input_spec[1].get("options")
        if isinstance(opts, list):
            return flatten_combo_items(opts, preserve_types=True)
    if first == "COMFY_DYNAMICCOMBO_V3" and len(input_spec) >= 2 and isinstance(input_spec[1], dict):
        opts = input_spec[1].get("options")
        if isinstance(opts, list):
            keys = [o["key"] for o in opts if isinstance(o, dict) and "key" in o]
            if keys:
                return keys
    return None


def extract_combo_options(input_spec: Any) -> list[str] | None:
    """兼容旧版 V1 [[opt1, opt2], cfg]、V3 ['COMBO', {'options': [...]}] 与 V3 DYNAMICCOMBO。"""
    raw = extract_combo_raw_options(input_spec)
    if raw is None:
        return None
    return [str(x) for x in raw]


def is_widget_type_name(type_name: Any) -> bool:
    """判断单个或逗号分隔类型名是否代表可消费 widget 的控件类型。"""
    if not isinstance(type_name, str) or not type_name.strip():
        return False
    all_widget_types = WIDGET_PRIMITIVE_TYPES | RICH_WIDGET_TYPES
    upper = type_name.strip().upper()
    if upper in all_widget_types:
        return True
    if "," in upper:
        parts = {p.strip() for p in upper.split(",") if p.strip()}
        return bool(parts) and parts <= all_widget_types
    return False


def is_widget_input_spec(input_spec: Any) -> bool:
    if not isinstance(input_spec, list) or not input_spec:
        return False
    first = input_spec[0]
    cfg = input_spec[1] if len(input_spec) >= 2 and isinstance(input_spec[1], dict) else {}
    if cfg.get("forceInput"):
        return False
    if isinstance(first, list):
        return True
    if not isinstance(first, str):
        return False
    all_widget_types = WIDGET_PRIMITIVE_TYPES | RICH_WIDGET_TYPES
    first_u = first.strip().upper()
    if first_u in all_widget_types:
        return True
    wt = cfg.get("widgetType")
    if isinstance(wt, str) and wt.strip().upper() in (all_widget_types | {"ARRAY"}):
        return True
    if "," in first_u:
        parts = {p.strip() for p in first_u.split(",") if p.strip()}
        if parts and (parts & all_widget_types):
            if parts <= all_widget_types or "default" in cfg or isinstance(wt, str):
                return True
    if cfg.get("socketless") and "default" in cfg:
        return True
    return False


def is_display_only_socketless_spec(input_spec: Any) -> bool:
    """判断是否为纯展示型无连线端口且无默认值的 V3 UI 占位字段（如 IMAGECOMPARE）。"""
    if not isinstance(input_spec, list) or not input_spec:
        return False
    first = input_spec[0]
    cfg = input_spec[1] if len(input_spec) >= 2 and isinstance(input_spec[1], dict) else {}
    if not cfg.get("socketless") or "default" in cfg:
        return False
    if isinstance(first, str) and first.strip().upper() in DISPLAY_ONLY_SOCKETLESS_TYPES:
        return True
    return False


def is_hidden_or_force_input(input_spec: Any) -> bool:
    # 仅跳过 forceInput: True；required 下带 hidden: True 的字段（如 Painter.width/height）仍占 widget 槽位
    if isinstance(input_spec, list) and len(input_spec) >= 2 and isinstance(input_spec[1], dict):
        if input_spec[1].get("forceInput"):
            return True
    return False


def has_control_after_generate(field_name: str, input_spec: Any) -> bool:
    if not isinstance(input_spec, list) or not input_spec:
        return False
    if input_spec[0] != "INT":
        return False
    if len(input_spec) >= 2 and isinstance(input_spec[1], dict):
        if "control_after_generate" in input_spec[1]:
            return bool(input_spec[1]["control_after_generate"])
    return field_name in SEED_FIELD_NAMES


def is_model_combo_field(field_name: str, value: str, options: list[str]) -> bool:
    """判断该 COMBO 字段是否为模型/权重文件选择框，避免对 sampler/scheduler/type 做模糊替换。"""
    fl = field_name.lower()
    if any(hint in fl for hint in MODEL_FIELD_HINTS):
        return True
    if value.lower().endswith(MODEL_FILE_EXTS):
        return True
    sample = options[:12]
    if sample and any(o.lower().endswith(MODEL_FILE_EXTS) for o in sample):
        return True
    return False


def _has_accel_hint(s: str) -> bool:
    return bool(_ACCEL_HINT_RE.search(s.lower()))


def _preprocess_model_stem(s: str) -> str:
    """剥离路径/扩展名/复合量化与 rank 修饰，并归一化常见别名以便精准提词与判冲突。"""
    base = s.replace("\\", "/").rsplit("/", 1)[-1].lower()
    for ext in MODEL_FILE_EXTS:
        if base.endswith(ext):
            base = base[: -len(ext)]
            break
    # 先归一化常见连写/缩写变体，防止被量化或分词规则拆坏
    base = re.sub(r"(?<![a-z0-9])umt5[_-]?xxl(?![a-z0-9])", " umt5xxl ", base)
    base = re.sub(r"(?<![a-z0-9])t5[_-]?xxl(?![a-z0-9])", " t5xxl ", base)
    base = re.sub(r"(?<![a-z0-9])sd[_-]?1\.?5(?![a-z0-9])", " sd_1.5 ", base)
    base = re.sub(r"(?<![a-z0-9])sd[_-]?2\.?1(?![a-z0-9])", " sd_2.1 ", base)
    # 用复合正则优先整段剥离 GGUF / 精度 / rank-dim-alpha，杜绝残余单字母 k/m/s
    base = _GGUF_QUANT_RE.sub(" ", base)
    base = _PRECISION_QUANT_RE.sub(" ", base)
    base = _RANK_DIM_ALPHA_RE.sub(" ", base)
    return base


def extract_model_core_tokens(s: str, *, ignore_lightx2v: bool = False) -> list[str]:
    """提取模型核心语义词元：精准剥离量化/精度/rank，归一化版本与字母数字连写。"""
    cleaned = _preprocess_model_stem(s)
    raw_tokens = [t.strip(".") for t in re.split(r"[^a-z0-9.]+", cleaned) if t.strip(".")]
    tokens: list[str] = []
    for tok in raw_tokens:
        if tok in QUANT_NOISE_TOKENS:
            continue
        if ignore_lightx2v and tok == "lightx2v":
            continue
        if tok in PROTECTED_COMPOUND_TOKENS:
            tokens.append(tok)
            continue
        # 步数归一化：4steps / 8step -> 4step / 8step
        m_step = STEP_DISCRIMINATOR_RE.match(tok)
        if m_step:
            tokens.append(f"{m_step.group(1)}step")
            continue
        # 参数量归一化：a14b / 14b -> 14b
        m_size = SIZE_DISCRIMINATOR_RE.match(tok)
        if m_size:
            tokens.append(f"{m_size.group(1)}b")
            continue
        # 分辨率档位保护：480p / 720p / 1080p
        if RES_P_DISCRIMINATOR_RE.match(tok):
            tokens.append(tok)
            continue
        # 带小数点版本号归一化：v1.0 -> 1.0, v2.1 -> 2.1
        m_ver = re.match(r"^v(\d+\.\d+)$", tok)
        if m_ver:
            tokens.append(m_ver.group(1))
            continue
        # 保留纯主版本标记 v1 / v2 / v3 不拆分，避免与 flux1 的 1 混淆
        if re.match(r"^v\d+$", tok):
            tokens.append(tok)
            continue
        # 拆分字母数字连写：wan2.1 -> wan + 2.1, qwen3 -> qwen + 3, flux1 -> flux + 1, ltx2.3 -> ltx + 2.3
        sub_pieces = re.findall(r"[a-z]+|\d+(?:\.\d+)?", tok)
        for sp in sub_pieces:
            if not sp or sp in QUANT_NOISE_TOKENS:
                continue
            if ignore_lightx2v and sp == "lightx2v":
                continue
            tokens.append(sp)
    return tokens


def extract_hard_discriminators(s: str) -> dict[str, set[str]]:
    """提取不可跨界替换的硬区分特征集合，用于纵深拦截异构模型误替。"""
    cleaned = _preprocess_model_stem(s)
    core = extract_model_core_tokens(s, ignore_lightx2v=False)
    core_set = set(core)

    modes = core_set & HARD_MODE_DISCRIMINATORS
    media = core_set & {"video", "audio"}
    sizes = {t for t in core if SIZE_DISCRIMINATOR_RE.match(t)}
    steps = {t for t in core if STEP_DISCRIMINATOR_RE.match(t)}
    res_p = {t for t in core if RES_P_DISCRIMINATOR_RE.match(t)}

    clip_variants: set[str] = set()
    if "clip" in core_set:
        for idx, tok in enumerate(core):
            if tok == "clip" and idx + 1 < len(core) and core[idx + 1] in ("l", "g", "h"):
                clip_variants.add(f"clip_{core[idx + 1]}")
        # 兼容 clip_l / clip_g 在原文件名任意位置出现
        if re.search(r"(?<![a-z0-9])clip[_-]?l(?![a-z0-9])", cleaned):
            clip_variants.add("clip_l")
        if re.search(r"(?<![a-z0-9])clip[_-]?g(?![a-z0-9])", cleaned):
            clip_variants.add("clip_g")

    t5_variants: set[str] = set()
    if "umt5" in core_set or "umt5xxl" in core_set:
        t5_variants.add("umt5")
    if "t5" in core_set or "t5xxl" in core_set:
        t5_variants.add("t5")

    versions = set(VERSION_PAIR_RE.findall(cleaned))
    return {
        "modes": modes,
        "media": media,
        "sizes": sizes,
        "steps": steps,
        "res_p": res_p,
        "clip_variants": clip_variants,
        "t5_variants": t5_variants,
        "versions": versions,
    }


def has_hard_discriminator_conflict(val: str, opt: str) -> bool:
    vd = extract_hard_discriminators(val)
    od = extract_hard_discriminators(opt)
    for key in ("modes", "media", "sizes", "steps", "res_p", "clip_variants", "t5_variants", "versions"):
        if vd[key] ^ od[key]:
            return True
    return False


def score_variant_candidate(val: str, opt: str, *, ignore_lightx2v: bool = False) -> tuple[float, float, float]:
    """返回 (综合分, target_covered_ratio, jaccard)。"""
    v_set = set(extract_model_core_tokens(val, ignore_lightx2v=ignore_lightx2v))
    o_set = set(extract_model_core_tokens(opt, ignore_lightx2v=ignore_lightx2v))
    if not v_set or not o_set:
        ratio = difflib.SequenceMatcher(None, val.lower(), opt.lower()).ratio()
        return ratio * 0.5, 0.0, 0.0
    inter = v_set & o_set
    covered = len(inter) / len(v_set)
    jaccard = len(inter) / len(v_set | o_set)
    v_base = val.replace("\\", "/").rsplit("/", 1)[-1].lower()
    o_base = opt.replace("\\", "/").rsplit("/", 1)[-1].lower()
    seq = difflib.SequenceMatcher(None, v_base, o_base).ratio()
    score = covered * 0.55 + jaccard * 0.30 + seq * 0.15
    return score, covered, jaccard


def rank_similar_options(value: str, options: list[str], limit: int = 5) -> list[str]:
    """按模型家族核心词元重叠 + 字符相似度排序，返回最接近的候选项。"""
    scored: list[tuple[float, str]] = []
    for opt in options:
        both_accel = _has_accel_hint(value) and _has_accel_hint(opt)
        score, _, _ = score_variant_candidate(value, opt, ignore_lightx2v=both_accel)
        if score >= 0.30:
            scored.append((score, opt))
    scored.sort(key=lambda x: x[0], reverse=True)
    return [opt for _, opt in scored[:limit]]


def suggest_option_match(
    field_name: str, value: str, options: list[str]
) -> tuple[str | None, str | None, float]:
    """两级安全匹配，返回 (matched_option, match_type, confidence)：
    1. exact_path (1.0): 分隔符归一化、大小写无关精确路径；跨子目录唯一 basename 匹配仅限模型字段或原值不含 '/'；
    2. variant_match (0.85~0.99): 仅对模型文件字段启用，强制核心词元完全相等 (val_core == opt_core)
       并叠加硬区分词冲突纵深拦截，杜绝跨架构/跨版本/跨模式误替换。
    """
    norm_val = value.replace("\\", "/").strip()
    norm_lower = norm_val.lower()
    exact_slash = [o for o in options if o.replace("\\", "/") == norm_val]
    if len(exact_slash) == 1:
        return exact_slash[0], "exact_path", 1.0
    ci_slash = [o for o in options if o.replace("\\", "/").lower() == norm_lower]
    if len(ci_slash) == 1:
        return ci_slash[0], "exact_path", 1.0

    is_model_field = is_model_combo_field(field_name, value, options)
    # 跨子目录 basename 匹配仅限模型字段或原值本身不含子目录，防 LoadImage 错换不同子目录同名图
    if is_model_field or "/" not in norm_val:
        base_lower = norm_lower.rsplit("/", 1)[-1]
        base_matches = [o for o in options if o.replace("\\", "/").lower().rsplit("/", 1)[-1] == base_lower]
        if len(base_matches) == 1:
            return base_matches[0], "exact_path", 1.0

    # 第 2 级：仅针对模型/权重文件字段进行严格同核心词元的量化/精度/rank 变体匹配
    if not is_model_field:
        return None, None, 0.0

    ranked: list[tuple[float, set[str], str]] = []
    for opt in options:
        if has_hard_discriminator_conflict(value, opt):
            continue
        both_accel = _has_accel_hint(value) and _has_accel_hint(opt)
        val_core = set(extract_model_core_tokens(value, ignore_lightx2v=both_accel))
        if not val_core:
            continue
        # 拒绝仅剩单个泛用词或纯数字的模型匹配（但放行 t5xxl / umt5xxl / ae 等专有单核心词）
        if len(val_core) == 1:
            only_tok = next(iter(val_core))
            if only_tok in GENERIC_MODEL_TOKENS or only_tok.replace(".", "", 1).isdigit():
                continue
        opt_core = set(extract_model_core_tokens(opt, ignore_lightx2v=both_accel))
        if val_core != opt_core:
            continue
        score, _, _ = score_variant_candidate(value, opt, ignore_lightx2v=both_accel)
        ranked.append((score, opt_core, opt))

    if not ranked:
        return None, None, 0.0

    ranked.sort(key=lambda x: (x[0], x[2]), reverse=True)
    best_score, best_core, best_opt = ranked[0]
    if len(ranked) >= 2:
        second_score, second_core, _ = ranked[1]
        same_family_quants = best_core == second_core
        if (best_score - second_score) < 0.06 and not same_family_quants:
            return None, None, 0.0

    return best_opt, "variant_match", round(min(best_score, 0.99), 3)


def summarize_input_spec(spec: Any) -> Any:
    opts = extract_combo_options(spec)
    if opts is not None:
        meta = spec[1] if len(spec) >= 2 and isinstance(spec[1], dict) else {}
        summary: dict[str, Any] = {
            "type": spec[0] if isinstance(spec[0], str) else "COMBO",
            "count": len(opts),
            "sample": opts[:12],
        }
        if "default" in meta:
            summary["default"] = meta["default"]
        return summary
    if isinstance(spec, list) and spec:
        summary = {"type": spec[0]}
        if len(spec) >= 2 and isinstance(spec[1], dict):
            for k in ("default", "min", "max", "step", "multiline", "tooltip"):
                if k in spec[1]:
                    summary[k] = spec[1][k]
        return summary
    return spec


def is_ui_workflow_format(doc: Any) -> bool:
    return (
        isinstance(doc, dict)
        and isinstance(doc.get("nodes"), list)
        and isinstance(doc.get("links"), list)
    )


def load_api_workflow(path: str) -> dict[str, Any]:
    try:
        raw_text = Path(path).read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise ComfyError(f"无法读取工作流文件 ({path}): {exc}") from exc
    try:
        doc = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise ComfyError(f"工作流文件不是合法 JSON ({path}): {exc}") from exc
    if is_ui_workflow_format(doc):
        raise ComfyError(
            "该文件是 ComfyUI 网页 UI 格式工作流（含 nodes/links），无法直接提交给 /prompt。"
            "请先执行 `comfy_ctl.py ui-to-api <文件> --out wf.api.json` 转换后再运行。"
        )
    if not isinstance(doc, dict) or not doc:
        raise ComfyError("API 工作流 JSON 必须是以节点 ID 为键的非空对象。")
    for node_id, node in doc.items():
        if not isinstance(node, dict) or "class_type" not in node:
            raise ComfyError(f"节点 '{node_id}' 格式非法：缺少 'class_type' 字段。")
    return doc


def fetch_schemas(base_url: str, classes: list[str]) -> dict[str, Any]:
    schemas: dict[str, Any] = {}
    unique = sorted(set(classes))
    if not unique:
        return schemas
    if len(unique) <= 18:
        for cls_name in unique:
            status, info = http_json(
                base_url,
                f"/object_info/{urllib.parse.quote(cls_name, safe='')}",
                timeout=15.0,
                allow_status=(200, 404),
            )
            if status == 200 and isinstance(info, dict) and cls_name in info:
                schemas[cls_name] = info[cls_name]
    else:
        _, all_info = http_json(base_url, "/object_info", timeout=30.0)
        if isinstance(all_info, dict):
            for cls_name in unique:
                if cls_name in all_info:
                    schemas[cls_name] = all_info[cls_name]
    return schemas


WILDCARD_COMFY_TYPES = {"*", "ANY", "IO.ANY", "COMFY_MATCHTYPE_V3", "COMFY_ANY_TYPE"}


def normalize_comfy_types(raw_type: Any, *, list_is_union: bool = False) -> set[str] | None:
    """将 ComfyUI 类型声明归一化为大写集合；通配符（*/ANY/COMFY_MATCHTYPE_V3/None）返回 None。"""
    if raw_type is None:
        return None
    if isinstance(raw_type, list):
        if list_is_union:
            out: set[str] = set()
            for item in raw_type:
                if item is None:
                    return None
                if isinstance(item, str):
                    sub = normalize_comfy_types(item, list_is_union=False)
                    if sub is None:
                        return None
                    out.update(sub)
            return out or None
        return {"COMBO", "STRING"}
    if not isinstance(raw_type, str):
        return None
    cleaned = raw_type.strip()
    if not cleaned or cleaned.upper() in WILDCARD_COMFY_TYPES:
        return None
    parts = {p.strip().upper() for p in cleaned.split(",") if p.strip()}
    if not parts or (parts & WILDCARD_COMFY_TYPES):
        return None
    return parts


def extract_expected_input_type(spec: Any) -> tuple[set[str] | None, str]:
    """从 /object_info 的输入 spec 提取期望类型集合及可读类型名。"""
    if not isinstance(spec, list) or not spec:
        return None, "*"
    first = spec[0]
    cfg = spec[1] if len(spec) >= 2 and isinstance(spec[1], dict) else {}

    if isinstance(first, list):
        return {"COMBO", "STRING"}, "COMBO"
    if first in ("COMBO", "COMFY_DYNAMICCOMBO_V3"):
        return {"COMBO", "STRING"}, str(first)
    if first == "COMFY_MATCHTYPE_V3":
        tpl = cfg.get("template") if isinstance(cfg.get("template"), dict) else {}
        allowed = tpl.get("allowed_types")
        # allowed_types 可能是逗号字符串或字符串列表（如 ["IMAGE", "LATENT"]），绝不能误判为 COMBO
        tset = normalize_comfy_types(allowed, list_is_union=True)
        label = ",".join(str(x) for x in allowed) if isinstance(allowed, list) else str(allowed or "*")
        return tset, label
    if first == "COMFY_AUTOGROW_V3":
        tpl = cfg.get("template") if isinstance(cfg.get("template"), dict) else {}
        tpl_inp = tpl.get("input") if isinstance(tpl.get("input"), dict) else {}
        for sec in ("required", "optional"):
            sec_d = tpl_inp.get(sec) or {}
            if isinstance(sec_d, dict) and sec_d:
                first_sub = next(iter(sec_d.values()))
                return extract_expected_input_type(first_sub)
        return None, "*"

    tset = normalize_comfy_types(first)
    return tset, str(first)


def types_are_compatible(actual_raw: Any, expected_raw: Any, *, expected_is_spec: bool = False) -> bool:
    """判定输出类型与目标输入类型在 ComfyUI 中是否兼容。"""
    actual_set = normalize_comfy_types(actual_raw)
    if expected_is_spec:
        expected_set, _ = extract_expected_input_type(expected_raw)
    else:
        expected_set = normalize_comfy_types(expected_raw)

    if actual_set is None or expected_set is None:
        return True
    if actual_set & expected_set:
        return True
    # ComfyUI 中 STRING 与 COMBO 允许互连
    if ("STRING" in actual_set and "COMBO" in expected_set) or ("COMBO" in actual_set and "STRING" in expected_set):
        return True
    # 仅保留 INT/FLOAT -> NUMBER（不宽化 INT -> 纯 FLOAT，避免漏检真实类型不匹配）
    if ("INT" in actual_set or "FLOAT" in actual_set) and "NUMBER" in expected_set:
        return True
    return False


def is_link_value(val: Any) -> bool:
    """严格判断 API 输入值是否为合法节点连线 [node_id, output_slot]（排除 bool）。"""
    return (
        isinstance(val, list)
        and len(val) == 2
        and isinstance(val[0], (str, int))
        and not isinstance(val[0], bool)
        and isinstance(val[1], int)
        and not isinstance(val[1], bool)
    )


def _extract_dynamic_combo_choice(inputs: dict[str, Any], key: str, opt_keys: set[str]) -> Any:
    """兼容扁平键 inputs[key]='mp4' 与嵌套字典 inputs[key]={'format':'mp4', ...} 两种写法。"""
    val = inputs.get(key)
    if isinstance(val, dict):
        leaf = key.rsplit(".", 1)[-1]
        for cand_k in (leaf, "key", "value", "type"):
            if cand_k in val and val[cand_k] in opt_keys:
                return val[cand_k]
        for v in val.values():
            if not isinstance(v, (dict, list)) and v in opt_keys:
                return v
        return None
    return val


def resolve_schema_field_spec(schema: dict[str, Any], inputs: dict[str, Any], field_name: str) -> Any:
    """查找普通字段及 V3 点分字段（DYNAMICCOMBO / AUTOGROW / DYNAMICGROUP）对应的具体 schema spec。"""
    inp_def = schema.get("input") or {}
    req_defs = inp_def.get("required") or {}
    opt_defs = inp_def.get("optional") or {}
    all_defs = {**opt_defs, **req_defs}
    if field_name in all_defs:
        return all_defs[field_name]

    if "." not in field_name:
        return None

    parts = field_name.split(".")
    parent_key = parts[0]
    parent_spec = all_defs.get(parent_key)
    if not isinstance(parent_spec, list) or not parent_spec:
        return None

    # V3 AUTOGROW 槽位（如 images.image_1 / values.a）：返回具体子输入 spec
    if parent_spec[0] == "COMFY_AUTOGROW_V3":
        cfg = parent_spec[1] if len(parent_spec) >= 2 and isinstance(parent_spec[1], dict) else {}
        tpl = cfg.get("template") if isinstance(cfg.get("template"), dict) else {}
        tpl_inp = tpl.get("input") if isinstance(tpl.get("input"), dict) else {}
        sub_req = tpl_inp.get("required") or {}
        sub_opt = tpl_inp.get("optional") or {}
        sub_all = {**sub_opt, **sub_req}
        sub_key = parts[1]
        if sub_key in sub_all:
            return sub_all[sub_key]
        if sub_req:
            return next(iter(sub_req.values()))
        if sub_opt:
            return next(iter(sub_opt.values()))
        return parent_spec

    # V3 DYNAMICGROUP 行槽位（如 loras.0.lora_name / loras.0.strength）
    if parent_spec[0] == "COMFY_DYNAMICGROUP_V3":
        if len(parts) < 3 or not parts[1].isdigit():
            return None
        cfg = parent_spec[1] if len(parent_spec) >= 2 and isinstance(parent_spec[1], dict) else {}
        tpl = cfg.get("template") if isinstance(cfg.get("template"), dict) else {}
        tpl_container = tpl.get("input") if isinstance(tpl.get("input"), dict) else tpl
        sub_req = tpl_container.get("required") or {}
        sub_opt = tpl_container.get("optional") or {}
        sub_all = {**sub_opt, **sub_req}
        sub_spec = sub_all.get(parts[2])
        if sub_spec is None or len(parts) == 3:
            return sub_spec
        cur_spec = sub_spec
        cur_prefix = ".".join(parts[:3])
        rest_parts = parts[3:]
    else:
        cur_spec = parent_spec
        cur_prefix = parent_key
        rest_parts = parts[1:]

    # V3 DYNAMICCOMBO 递归子字段（如 format.codec / resize_type.multiple）
    for sub in rest_parts:
        if not (isinstance(cur_spec, list) and cur_spec and cur_spec[0] == "COMFY_DYNAMICCOMBO_V3"):
            return None
        opts = cur_spec[1].get("options", []) if len(cur_spec) >= 2 and isinstance(cur_spec[1], dict) else []
        opt_keys = {o.get("key") for o in opts if isinstance(o, dict) and "key" in o}
        chosen = _extract_dynamic_combo_choice(inputs, cur_prefix, opt_keys)
        matched_opt = next((o for o in opts if isinstance(o, dict) and o.get("key") == chosen), None)
        if not matched_opt or not isinstance(matched_opt.get("inputs"), dict):
            return None
        sub_req = matched_opt["inputs"].get("required") or {}
        sub_opt = matched_opt["inputs"].get("optional") or {}
        sub_all = {**sub_opt, **sub_req}
        if sub not in sub_all:
            return None
        cur_spec = sub_all[sub]
        cur_prefix = f"{cur_prefix}.{sub}"
    return cur_spec


def _is_offline_fallback_error(exc: ComfyError) -> bool:
    """判断 ComfyError 是否源于服务端不可达/未发现/HTTP 5xx，适合安全降级至离线模式。"""
    msg = str(exc)
    if "未发现可用 ComfyUI 服务" in msg or "连接失败" in msg:
        return True
    if re.search(r"\bHTTP\s+5\d\d\b", msg):
        return True
    low = msg.lower()
    if any(
        tok in low
        for tok in (
            "timed out",
            "timeout",
            "connection refused",
            "unreachable",
            "bad gateway",
            "service unavailable",
            "gateway timeout",
        )
    ):
        return True
    return False


def _normalize_bare_node_name(name: str) -> str:
    """剥离命名空间前缀（Pack/Foo）、竖线后缀（Foo | Pack）与尾部括号（Foo (rgthree)）以支持裸名匹配。"""
    s = str(name or "").strip()
    if "/" in s:
        s = s.rsplit("/", 1)[-1].strip()
    if "|" in s:
        s = s.split("|", 1)[0].strip()
    s = re.sub(r"\s*\([^)]*\)\s*$", "", s).strip()
    return s.lower()


def _read_local_extension_node_map_readonly() -> dict[str, Any] | None:
    """纯只读加载本地缓存的 ~/.comfyui-control/cache/extension-node-map.json（绝不联网、绝不写盘）。"""
    try:
        cache_path = get_profile_home() / "cache" / "extension-node-map.json"
        with open(cache_path, "rb") as fh:
            st = os.fstat(fh.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > MAX_NODE_MAP_BYTES:
                return None
            raw = fh.read(MAX_NODE_MAP_BYTES + 1)
        if len(raw) > MAX_NODE_MAP_BYTES:
            return None
        doc = json.loads(raw.decode("utf-8-sig"))
        return doc if isinstance(doc, dict) and doc else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, ComfyError):
        return None


def _lookup_cached_extension_node_map(
    class_types: list[str],
    *,
    limit_per_node: int = 5,
) -> tuple[dict[str, list[dict[str, Any]]], bool]:
    """在本地已缓存的 extension-node-map.json 中只读反查扩展包提示（支持精确名、大小写/裸名与 nodename_pattern）。"""
    unique_queries = [c for c in dict.fromkeys(str(x).strip() for x in class_types if str(x).strip())]
    if not unique_queries:
        return {}, False
    node_map = _read_local_extension_node_map_readonly()
    if node_map is None:
        return {}, False

    exact_idx: dict[str, list[tuple[str, str]]] = {}
    ci_idx: dict[str, list[tuple[str, str, str]]] = {}
    bare_idx: dict[str, list[tuple[str, str, str]]] = {}
    patterns: list[tuple[str, str, re.Pattern[str]]] = []

    for repo_url, val in node_map.items():
        if not isinstance(val, list) or not val:
            continue
        r_url = str(repo_url).strip()
        if not r_url:
            continue
        node_list = val[0] if isinstance(val[0], list) else []
        meta = val[1] if len(val) >= 2 and isinstance(val[1], dict) else {}
        title = str(meta.get("title_aux") or r_url.rstrip("/").rsplit("/", 1)[-1])
        for n in node_list:
            if not isinstance(n, str) or not n.strip():
                continue
            ns = n.strip()
            exact_idx.setdefault(ns, []).append((r_url, title))
            ci_idx.setdefault(ns.lower(), []).append((r_url, title, ns))
            bn = _normalize_bare_node_name(ns)
            if bn:
                bare_idx.setdefault(bn, []).append((r_url, title, ns))
        pat_str = meta.get("nodename_pattern")
        if isinstance(pat_str, str) and pat_str.strip() and len(pat_str) <= 256:
            try:
                patterns.append((r_url, title, re.compile(pat_str)))
            except re.error:
                pass

    results: dict[str, list[dict[str, Any]]] = {}
    for cls_name in unique_queries:
        scored: list[tuple[tuple[int, int, int, str], dict[str, Any]]] = []
        seen_repos: set[str] = set()

        def _append_hit(
            r_url: str,
            title: str,
            match_type: str,
            rank: int,
            matched_node: str | None = None,
        ) -> None:
            if r_url in seen_repos:
                return
            seen_repos.add(r_url)
            host = (urllib.parse.urlsplit(r_url).hostname or "").lower()
            is_gist = 1 if "gist." in host else 0
            is_github = 0 if host == "github.com" else 1
            entry: dict[str, Any] = {
                "repo_url": r_url,
                "title": title,
                "match_type": match_type,
                "source": "local_cache",
            }
            if matched_node and matched_node != cls_name:
                entry["matched_node"] = matched_node
            scored.append(((rank, is_gist, is_github, r_url.lower()), entry))

        for r_url, title in exact_idx.get(cls_name, []):
            _append_hit(r_url, title, "exact", 1)
        for r_url, title, orig_n in ci_idx.get(cls_name.lower(), []):
            _append_hit(r_url, title, "case_insensitive", 2, orig_n)
        bare_q = _normalize_bare_node_name(cls_name)
        if bare_q:
            for r_url, title, orig_n in bare_idx.get(bare_q, []):
                _append_hit(r_url, title, "bare_name", 3, orig_n)
        if not scored:
            for r_url, title, rx in patterns:
                if rx.search(cls_name):
                    _append_hit(r_url, title, "pattern", 4)

        scored.sort(key=lambda x: x[0])
        results[cls_name] = [item for _, item in scored[: max(1, limit_per_node)]]

    return results, True


def _infer_model_folder_from_field(field_name: str) -> str | None:
    fl = field_name.lower().strip()
    if "ckpt" in fl or "checkpoint" in fl:
        return "checkpoints"
    if "unet" in fl or "diffusion_model" in fl:
        return "diffusion_models"
    if "clip_vision" in fl:
        return "clip_vision"
    if "audio_encoder" in fl:
        return "audio_encoders"
    if "clip" in fl or "text_encoder" in fl:
        return "text_encoders"
    if "vae" in fl:
        return "vae"
    if "lora" in fl:
        return "loras"
    if "control_net" in fl or "controlnet" in fl:
        return "controlnet"
    if "upscale" in fl:
        return "upscale_models"
    if "style_model" in fl:
        return "style_models"
    if "patch" in fl:
        return "model_patches"
    return None


def _cmd_models_offline(
    *,
    kind_arg: str,
    keyword: str,
    models_dir: str | None = None,
    comfy_root: str | None = None,
    online_error: str | None = None,
) -> dict[str, Any]:
    from ctl_hardware_and_bridge import scan_local_models_dirs

    folder_to_files, scanned_roots = scan_local_models_dirs(
        models_dir=models_dir,
        comfy_root=comfy_root,
    )
    if kind_arg == "all":
        kinds = list(MODEL_LOADER_MAP.keys())
        if folder_to_files.get("model_patches"):
            kinds.append("model_patches")
    else:
        kinds = [kind_arg]

    result: dict[str, list[str]] = {}
    for kind in kinds:
        folders = KIND_TO_MODEL_FOLDERS.get(kind, (kind,))
        found: list[str] = []
        seen: set[str] = set()
        for folder in folders:
            for item in folder_to_files.get(folder, []):
                if keyword and keyword not in item.lower():
                    continue
                low_key = item.lower()
                if low_key not in seen:
                    seen.add(low_key)
                    found.append(item)
        found.sort(key=lambda s: s.lower())
        result[kind] = found

    disk_found = bool(scanned_roots)
    out: dict[str, Any] = {
        "mode": "offline_disk",
        "online": False,
        "scanned_roots": scanned_roots,
        "disk_models_found": disk_found,
        "models": result,
        "hint": (
            "已通过离线磁盘扫描列举本地模型；若模型位于额外目录，可传 --models-dir / --comfy-root 或在 extra_model_paths.yaml 中配置。"
            if disk_found
            else "未在本机发现 ComfyUI 模型目录；请传入 --models-dir <路径> / --comfy-root <路径>，或启动 ComfyUI 后在线查询。"
        ),
    }
    if online_error:
        out["online_error"] = online_error
    return out


def cmd_models(args: argparse.Namespace) -> dict[str, Any]:
    offline = bool(getattr(args, "offline", False))
    models_dir = getattr(args, "models_dir", None)
    comfy_root = getattr(args, "comfy_root", None)
    kind_arg = getattr(args, "kind", "all") or "all"
    keyword = (getattr(args, "filter", None) or "").lower().strip()

    if offline:
        return _cmd_models_offline(
            kind_arg=kind_arg,
            keyword=keyword,
            models_dir=models_dir,
            comfy_root=comfy_root,
        )

    try:
        base_url = resolve_base_url(args.url)
        kinds = list(MODEL_LOADER_MAP.keys()) if kind_arg == "all" else [kind_arg]
        result: dict[str, list[str]] = {}

        for kind in kinds:
            found: list[str] = []
            seen: set[str] = set()
            loaders = MODEL_LOADER_MAP.get(kind) or (
                [("ModelPatchLoader", "name")] if kind == "model_patches" else []
            )
            for cls_name, field_name in loaders:
                status, info = http_json(
                    base_url,
                    f"/object_info/{urllib.parse.quote(cls_name, safe='')}",
                    timeout=15.0,
                    allow_status=(200, 404),
                )
                if status != 200 or not isinstance(info, dict) or cls_name not in info:
                    continue
                node_def = info[cls_name]
                inp = node_def.get("input") or {}
                spec = (inp.get("required") or {}).get(field_name) or (inp.get("optional") or {}).get(field_name)
                opts = extract_combo_options(spec) or []
                for item in opts:
                    if keyword and keyword not in item.lower():
                        continue
                    if item not in seen:
                        seen.add(item)
                        found.append(item)
            result[kind] = found

        return {"url": base_url, "models": result}
    except ComfyError as exc:
        if _is_offline_fallback_error(exc):
            return _cmd_models_offline(
                kind_arg=kind_arg,
                keyword=keyword,
                models_dir=models_dir,
                comfy_root=comfy_root,
                online_error=str(exc),
            )
        raise


def cmd_search_nodes(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    _, all_info = http_json(base_url, "/object_info", timeout=30.0)
    if not isinstance(all_info, dict):
        raise ComfyError("/object_info 返回格式异常。")
    kw = args.keyword.lower().strip()
    matches = []
    for cls_name, node_def in all_info.items():
        display = str(node_def.get("display_name", "")) if isinstance(node_def, dict) else ""
        category = str(node_def.get("category", "")) if isinstance(node_def, dict) else ""
        if not kw or kw in cls_name.lower() or kw in display.lower() or kw in category.lower():
            matches.append({"class_type": cls_name, "display_name": display, "category": category})
    matches.sort(key=lambda x: x["class_type"].lower())
    return {
        "url": base_url,
        "total_matches": len(matches),
        "returned": min(len(matches), args.limit),
        "nodes": matches[: args.limit],
    }


def _cmd_node_offline(cls_name: str, *, online_error: str | None = None) -> dict[str, Any]:
    core = OFFLINE_CORE_NODE_SCHEMAS.get(cls_name)
    if core is not None:
        out: dict[str, Any] = {
            "mode": "offline_builtin",
            "online": False,
            "class_type": cls_name,
            "found_in_builtin": True,
            "output_node": bool(core.get("output_node")),
            "schema": {
                "widgets": list(core.get("widgets") or []),
                "required": list(core.get("required") or []),
                "input_types": dict(core.get("input_types") or {}),
                "outputs": list(core.get("outputs") or []),
                "output_node": bool(core.get("output_node")),
                "model_fields": dict(core.get("model_fields") or {}),
            },
            "note": "当前返回内置离线核心节点 schema（不含运行时 COMBO 动态选项）；启动 ComfyUI 后可查询完整 /object_info。",
        }
        if online_error:
            out["online_error"] = online_error
        return out

    hints_map, cache_available = _lookup_cached_extension_node_map([cls_name], limit_per_node=5)
    out = {
        "mode": "offline_static",
        "online": False,
        "class_type": cls_name,
        "found_in_builtin": False,
        "node_map_cache_available": cache_available,
        "custom_node_hints": hints_map.get(cls_name, []),
        "note": "离线模式无服务端 /object_info，可用 custom-nodes lookup 查节点包或启动 ComfyUI 后复核完整 schema。",
    }
    if online_error:
        out["online_error"] = online_error
    return out


def cmd_node(args: argparse.Namespace) -> dict[str, Any]:
    cls_name = args.class_type
    if getattr(args, "offline", False):
        return _cmd_node_offline(cls_name)

    try:
        base_url = resolve_base_url(args.url)
        status, info = http_json(
            base_url,
            f"/object_info/{urllib.parse.quote(cls_name, safe='')}",
            timeout=15.0,
            allow_status=(200, 404),
        )
    except ComfyError as exc:
        if _is_offline_fallback_error(exc):
            return _cmd_node_offline(cls_name, online_error=str(exc))
        raise

    if status != 200 or not isinstance(info, dict) or cls_name not in info:
        raise ComfyError(f"服务端未找到节点类: {cls_name}")
    node_def = info[cls_name]
    inp = node_def.get("input") or {}
    return {
        "url": base_url,
        "class_type": cls_name,
        "display_name": node_def.get("display_name"),
        "category": node_def.get("category"),
        "output_node": bool(node_def.get("output_node")),
        "required": {k: summarize_input_spec(v) for k, v in (inp.get("required") or {}).items()},
        "optional": {k: summarize_input_spec(v) for k, v in (inp.get("optional") or {}).items()},
        "outputs": list(
            zip(
                node_def.get("output_name", node_def.get("output", [])),
                node_def.get("output", []),
            )
        ),
    }


def _check_combo_membership(val: Any, raw_opts: list[Any]) -> bool:
    for o in raw_opts:
        if isinstance(val, bool) or isinstance(o, bool):
            if type(val) is type(o) and val == o:
                return True
        elif isinstance(val, str) and isinstance(o, str):
            if val == o:
                return True
        elif isinstance(val, (int, float)) and isinstance(o, (int, float)):
            if val == o:
                return True
    return False


def _validate_scalar_against_spec(
    *,
    node_id: str,
    cls_name: str,
    field_name: str,
    val: Any,
    spec: Any,
    inputs_container: dict[str, Any],
    store_key: str,
    auto_fix_paths: bool,
    invalid_combos: list[dict[str, Any]],
    invalid_values: list[dict[str, Any]],
    auto_fixed: list[dict[str, Any]],
) -> None:
    if not isinstance(spec, list) or not spec:
        return
    first = spec[0]
    cfg = spec[1] if len(spec) >= 2 and isinstance(spec[1], dict) else {}

    # 嵌套 dict 形式的 V3 COMFY_DYNAMICCOMBO_V3 校验
    if first == "COMFY_DYNAMICCOMBO_V3" and isinstance(val, dict):
        opts = cfg.get("options") if isinstance(cfg.get("options"), list) else []
        opt_keys = {o.get("key") for o in opts if isinstance(o, dict) and "key" in o}
        chosen = _extract_dynamic_combo_choice({store_key: val}, store_key, opt_keys)
        if chosen is None:
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "invalid_dynamic_combo_dict",
                }
            )
            return
        matched_opt = next((o for o in opts if isinstance(o, dict) and o.get("key") == chosen), None)
        if matched_opt and isinstance(matched_opt.get("inputs"), dict):
            sub_req = matched_opt["inputs"].get("required") or {}
            sub_opt = matched_opt["inputs"].get("optional") or {}
            sub_all = {**sub_opt, **sub_req}
            for sk, sv in list(val.items()):
                if sk in sub_all and not is_link_value(sv):
                    _validate_scalar_against_spec(
                        node_id=node_id,
                        cls_name=cls_name,
                        field_name=f"{field_name}.{sk}",
                        val=sv,
                        spec=sub_all[sk],
                        inputs_container=val,
                        store_key=sk,
                        auto_fix_paths=auto_fix_paths,
                        invalid_combos=invalid_combos,
                        invalid_values=invalid_values,
                        auto_fixed=auto_fixed,
                    )
        return

    # 1) 非 widget 端口或 forceInput 传入标量值直接报错（通配符与纯展示型 socketless 除外）
    if not is_widget_input_spec(spec):
        if is_display_only_socketless_spec(spec):
            return
        if isinstance(first, str):
            fu = first.strip().upper()
            if fu == "COMFY_MATCHTYPE_V3":
                allowed_set, _ = extract_expected_input_type(spec)
                if allowed_set is None or (allowed_set & (WIDGET_PRIMITIVE_TYPES | RICH_WIDGET_TYPES | {"NUMBER"})):
                    return
            elif fu in WILDCARD_COMFY_TYPES:
                return
        invalid_values.append(
            {
                "node_id": node_id,
                "class_type": cls_name,
                "field": field_name,
                "value": val,
                "reason": "socket_requires_link",
                "expected_type": str(first),
            }
        )
        return

    # 2) COMBO / COMFY_DYNAMICCOMBO_V3 校验（支持数值/布尔原始选项与 CustomCombo / 空 options 豁免）
    raw_opts = extract_combo_raw_options(spec)
    if raw_opts is not None:
        str_opts = [str(x) for x in raw_opts]
        if cls_name == "CustomCombo" or (
            len(raw_opts) == 0 and not is_model_combo_field(field_name, str(val) if isinstance(val, str) else "", str_opts)
        ):
            return
        if val is None or isinstance(val, (list, dict)):
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "invalid_combo_value_type",
                }
            )
            return
        if _check_combo_membership(val, raw_opts):
            return
        if isinstance(val, str):
            suggested, match_type, confidence = suggest_option_match(field_name, val, str_opts)
            if auto_fix_paths and suggested is not None:
                inputs_container[store_key] = suggested
                auto_fixed.append(
                    {
                        "target": f"{node_id}.{field_name}",
                        "from": val,
                        "to": suggested,
                        "match_type": match_type,
                        "confidence": confidence,
                    }
                )
                return
            similar = rank_similar_options(val, str_opts, limit=5)
            item: dict[str, Any] = {
                "node_id": node_id,
                "class_type": cls_name,
                "field": field_name,
                "value": val,
                "similar_options": similar,
                "sample_options": str_opts[:8],
            }
            if suggested is not None:
                item["suggested_fix"] = suggested
                item["suggested_match_type"] = match_type
                item["suggested_confidence"] = confidence
            invalid_combos.append(item)
            return
        # 非字符串 COMBO 值（int/float/bool）未命中选项
        has_matching_type = any(
            (type(val) is bool and type(o) is bool)
            or (not isinstance(val, bool) and isinstance(val, (int, float)) and not isinstance(o, bool) and isinstance(o, (int, float)))
            for o in raw_opts
        )
        if has_matching_type:
            invalid_combos.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "similar_options": [],
                    "sample_options": raw_opts[:8],
                }
            )
        else:
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "invalid_combo_value_type",
                }
            )
        return

    # 3) 基础标量类型与 min/max 边界校验
    if not isinstance(first, str):
        return
    parts = {p.strip().upper() for p in first.split(",") if p.strip()}
    if parts == {"INT"}:
        if not (isinstance(val, int) and not isinstance(val, bool)):
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "invalid_type",
                    "expected_type": "INT",
                }
            )
            return
    elif parts <= {"FLOAT", "INT", "NUMBER"} and parts:
        if (
            not isinstance(val, (int, float))
            or isinstance(val, bool)
            or math.isnan(val)
            or math.isinf(val)
        ):
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "invalid_type",
                    "expected_type": first,
                }
            )
            return
    elif parts == {"BOOLEAN"}:
        if not isinstance(val, bool):
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "invalid_type",
                    "expected_type": "BOOLEAN",
                }
            )
            return
    elif parts == {"STRING"} or parts == {"COMBO", "STRING"}:
        if not isinstance(val, str):
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "invalid_type",
                    "expected_type": first,
                }
            )
            return
    else:
        return

    if parts <= {"FLOAT", "INT", "NUMBER"}:
        min_v = cfg.get("min")
        max_v = cfg.get("max")
        if isinstance(min_v, (int, float)) and not isinstance(min_v, bool) and val < min_v:
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "below_min",
                    "min": min_v,
                }
            )
        elif isinstance(max_v, (int, float)) and not isinstance(max_v, bool) and val > max_v:
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "reason": "above_max",
                    "max": max_v,
                }
            )


def validate_workflow_against_server(
    base_url: str,
    workflow: dict[str, Any],
    *,
    auto_fix_paths: bool = False,
) -> dict[str, Any]:
    if not isinstance(workflow, dict) or not workflow:
        return {
            "valid": False,
            "node_count": 0,
            "missing_nodes": [],
            "missing_required": [],
            "invalid_combos": [],
            "invalid_values": [
                {"node_id": "", "class_type": "", "field": "", "value": None, "reason": "empty_workflow"}
            ],
            "broken_links": [],
            "type_mismatches": [],
            "auto_fixed": [],
        }

    classes = sorted({node["class_type"] for node in workflow.values() if isinstance(node, dict) and node.get("class_type")})
    schemas = fetch_schemas(base_url, classes)

    missing_nodes = [c for c in classes if c not in schemas]
    invalid_combos: list[dict[str, Any]] = []
    invalid_values: list[dict[str, Any]] = []
    broken_links: list[dict[str, Any]] = []
    type_mismatches: list[dict[str, Any]] = []
    missing_required: list[dict[str, Any]] = []
    auto_fixed: list[dict[str, Any]] = []

    for node_id, node in workflow.items():
        if not isinstance(node, dict) or not node.get("class_type"):
            invalid_values.append(
                {"node_id": str(node_id), "class_type": "", "field": "", "value": node, "reason": "invalid_node_object"}
            )
            continue
        cls_name = node["class_type"]
        inputs = node.get("inputs")
        if inputs is None:
            inputs = {}
        if not isinstance(inputs, dict):
            invalid_values.append(
                {"node_id": node_id, "class_type": cls_name, "field": "inputs", "value": inputs, "reason": "inputs_not_dict"}
            )
            continue
        schema = schemas.get(cls_name)
        if not schema:
            continue
        inp_def = schema.get("input") or {}
        req_defs = inp_def.get("required") or {}
        opt_defs = inp_def.get("optional") or {}

        # 按点分深度升序遍历，确保父动态字段（如 format）先于子字段（format.codec）修正与校验
        ordered_fields = sorted(inputs.items(), key=lambda kv: (kv[0].count("."), kv[0]))
        for field_name, val in ordered_fields:
            if is_link_value(val):
                src_id = str(val[0])
                src_slot = val[1]
                if src_id not in workflow:
                    broken_links.append(
                        {"node_id": node_id, "field": field_name, "missing_source": src_id}
                    )
                    continue
                src_cls = workflow[src_id].get("class_type", "")
                src_schema = schemas.get(src_cls)
                if src_schema:
                    src_outputs = src_schema.get("output") or []
                    if src_slot < 0 or src_slot >= len(src_outputs):
                        broken_links.append(
                            {
                                "node_id": node_id,
                                "field": field_name,
                                "source_node_id": src_id,
                                "source_class_type": src_cls,
                                "source_slot": src_slot,
                                "reason": f"output_slot_out_of_range (max={len(src_outputs) - 1})",
                            }
                        )
                        continue
                    actual_type = src_outputs[src_slot]
                    target_spec = resolve_schema_field_spec(schema, inputs, field_name)
                    if target_spec is not None and not types_are_compatible(
                        actual_type, target_spec, expected_is_spec=True
                    ):
                        _, exp_label = extract_expected_input_type(target_spec)
                        type_mismatches.append(
                            {
                                "node_id": node_id,
                                "class_type": cls_name,
                                "field": field_name,
                                "expected_type": exp_label,
                                "source_node_id": src_id,
                                "source_class_type": src_cls,
                                "source_slot": src_slot,
                                "actual_type": actual_type,
                            }
                        )
                continue

            spec = resolve_schema_field_spec(schema, inputs, field_name)
            if spec is not None:
                _validate_scalar_against_spec(
                    node_id=node_id,
                    cls_name=cls_name,
                    field_name=field_name,
                    val=val,
                    spec=spec,
                    inputs_container=inputs,
                    store_key=field_name,
                    auto_fix_paths=auto_fix_paths,
                    invalid_combos=invalid_combos,
                    invalid_values=invalid_values,
                    auto_fixed=auto_fixed,
                )

        # 必填项与 V3 COMFY_DYNAMICCOMBO_V3 选中分支必填项递归检查（放在 auto_fix 之后确保分支键已修正）
        def check_required_map(
            req_map: dict[str, Any],
            key_prefix: str = "",
            nested_dict: dict[str, Any] | None = None,
            *,
            only_dynamic_branch: bool = False,
        ) -> None:
            for req_field, req_spec in req_map.items():
                fk = f"{key_prefix}{req_field}"
                if is_display_only_socketless_spec(req_spec):
                    continue
                if isinstance(req_spec, list) and req_spec and req_spec[0] == "COMFY_AUTOGROW_V3":
                    cfg = req_spec[1] if len(req_spec) >= 2 and isinstance(req_spec[1], dict) else {}
                    tpl = cfg.get("template") if isinstance(cfg.get("template"), dict) else {}
                    tpl_min = tpl.get("min") if "min" in tpl else cfg.get("min")
                    tpl_req = (tpl.get("input") or {}).get("required") or {}
                    src_keys = nested_dict.keys() if nested_dict is not None else inputs.keys()
                    match_prefix = f"{req_field}." if nested_dict is not None else f"{fk}."
                    match_exact = req_field if nested_dict is not None else fk
                    has_prefixed = any(k == match_exact or k.startswith(match_prefix) for k in src_keys)
                    if tpl_min == 0 or has_prefixed or not tpl_req:
                        continue
                if isinstance(req_spec, list) and req_spec and req_spec[0] == "COMFY_DYNAMICGROUP_V3":
                    cfg = req_spec[1] if len(req_spec) >= 2 and isinstance(req_spec[1], dict) else {}
                    min_rows = cfg.get("min")
                    src_keys = nested_dict.keys() if nested_dict is not None else inputs.keys()
                    match_prefix = f"{req_field}." if nested_dict is not None else f"{fk}."
                    match_exact = req_field if nested_dict is not None else fk
                    has_prefixed = any(k == match_exact or k.startswith(match_prefix) for k in src_keys)
                    if min_rows == 0 or has_prefixed:
                        continue

                present = (req_field in nested_dict) if nested_dict is not None else (fk in inputs)
                if not present:
                    if not only_dynamic_branch:
                        missing_required.append(
                            {"node_id": node_id, "class_type": cls_name, "field": fk}
                        )
                    continue

                if isinstance(req_spec, list) and req_spec and req_spec[0] == "COMFY_DYNAMICCOMBO_V3":
                    cur_val = nested_dict[req_field] if nested_dict is not None else inputs[fk]
                    if is_link_value(cur_val):
                        continue
                    opts = (
                        req_spec[1].get("options", [])
                        if len(req_spec) >= 2 and isinstance(req_spec[1], dict)
                        else []
                    )
                    opt_keys = {o.get("key") for o in opts if isinstance(o, dict) and "key" in o}
                    if isinstance(cur_val, dict):
                        chosen_key = _extract_dynamic_combo_choice({fk: cur_val}, fk, opt_keys)
                        sub_nested: dict[str, Any] | None = cur_val
                    else:
                        chosen_key = cur_val
                        sub_nested = None
                    matched_opt = next(
                        (o for o in opts if isinstance(o, dict) and o.get("key") == chosen_key),
                        None,
                    )
                    if matched_opt and isinstance(matched_opt.get("inputs"), dict):
                        sub_req = matched_opt["inputs"].get("required") or {}
                        sub_opt = matched_opt["inputs"].get("optional") or {}
                        check_required_map(sub_req, key_prefix=f"{fk}.", nested_dict=sub_nested)
                        check_required_map(
                            sub_opt, key_prefix=f"{fk}.", nested_dict=sub_nested, only_dynamic_branch=True
                        )

        check_required_map(req_defs)
        check_required_map(opt_defs, only_dynamic_branch=True)

    ok = not (
        missing_nodes
        or invalid_combos
        or invalid_values
        or broken_links
        or missing_required
        or type_mismatches
    )
    return {
        "valid": ok,
        "node_count": len(workflow),
        "missing_nodes": missing_nodes,
        "missing_required": missing_required,
        "invalid_combos": invalid_combos,
        "invalid_values": invalid_values,
        "broken_links": broken_links,
        "type_mismatches": type_mismatches,
        "auto_fixed": auto_fixed,
    }


def validate_workflow_offline(
    workflow: dict[str, Any],
    *,
    models_dir: str | None = None,
    comfy_root: str | None = None,
    auto_fix_paths: bool = False,
) -> dict[str, Any]:
    """无服务端时的离线静态结构校验 + 本地磁盘模型核验与安全路径/变体修正（绝不截断或剥离非模型字段路径）。"""
    if not isinstance(workflow, dict) or not workflow:
        return {
            "mode": "offline_static",
            "online_verified": False,
            "valid": False,
            "node_count": 0,
            "missing_nodes": [],
            "missing_required": [],
            "invalid_combos": [],
            "invalid_values": [
                {"node_id": "", "class_type": "", "field": "", "value": None, "reason": "empty_workflow"}
            ],
            "broken_links": [],
            "type_mismatches": [],
            "auto_fixed": [],
            "disk_models_scanned": False,
            "scanned_roots": [],
            "unchecked_model_refs": [],
            "unverified_non_core_nodes": [],
            "unverified_online_checks": [
                "live /object_info full schema",
                "runtime node import check",
            ],
        }

    from ctl_hardware_and_bridge import scan_local_models_dirs

    folder_to_files, scanned_roots = scan_local_models_dirs(
        models_dir=models_dir,
        comfy_root=comfy_root,
    )

    def _local_options_for_folder(folder_name: str | None) -> list[str]:
        if not folder_name:
            return []
        fl = folder_name.lower().strip()
        kind = MODEL_FOLDER_TO_KIND.get(fl)
        target_folders = KIND_TO_MODEL_FOLDERS.get(kind, (fl,)) if kind else (fl,)
        merged: list[str] = []
        seen: set[str] = set()
        for tf in target_folders:
            for rel in folder_to_files.get(tf, []):
                lk = rel.lower()
                if lk not in seen:
                    seen.add(lk)
                    merged.append(rel)
        merged.sort(key=lambda s: s.lower())
        return merged

    invalid_combos: list[dict[str, Any]] = []
    invalid_values: list[dict[str, Any]] = []
    broken_links: list[dict[str, Any]] = []
    type_mismatches: list[dict[str, Any]] = []
    missing_required: list[dict[str, Any]] = []
    auto_fixed: list[dict[str, Any]] = []
    unchecked_model_refs: list[dict[str, Any]] = []
    non_core_classes: set[str] = set()

    workflow_ids = {str(k) for k in workflow.keys()}

    for raw_node_id, node in workflow.items():
        node_id = str(raw_node_id)
        if not isinstance(node, dict) or not isinstance(node.get("class_type"), str) or not node["class_type"].strip():
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": "",
                    "field": "",
                    "value": node,
                    "reason": "invalid_node_object",
                }
            )
            continue

        cls_name = node["class_type"]
        inputs = node.get("inputs")
        if inputs is None:
            inputs = {}
        if not isinstance(inputs, dict):
            invalid_values.append(
                {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": "inputs",
                    "value": inputs,
                    "reason": "inputs_not_dict",
                }
            )
            continue

        core_schema = OFFLINE_CORE_NODE_SCHEMAS.get(cls_name)
        if core_schema is None:
            non_core_classes.add(cls_name)
        core_widgets = set(core_schema.get("widgets") or []) if core_schema else set()
        core_input_types = (core_schema.get("input_types") or {}) if core_schema else {}
        core_model_fields = (core_schema.get("model_fields") or {}) if core_schema else {}

        for field_name, val in list(inputs.items()):
            # 1) 连线结构与类型检查
            if isinstance(val, list):
                if is_link_value(val):
                    src_id = str(val[0])
                    src_slot = val[1]
                    if src_id == node_id:
                        broken_links.append(
                            {
                                "node_id": node_id,
                                "field": field_name,
                                "source_node_id": src_id,
                                "source_slot": src_slot,
                                "reason": "self_link",
                            }
                        )
                        continue
                    if src_slot < 0:
                        broken_links.append(
                            {
                                "node_id": node_id,
                                "field": field_name,
                                "source_node_id": src_id,
                                "source_slot": src_slot,
                                "reason": "negative_output_slot",
                            }
                        )
                        continue
                    if src_id not in workflow:
                        broken_links.append(
                            {
                                "node_id": node_id,
                                "field": field_name,
                                "missing_source": src_id,
                            }
                        )
                        continue
                    src_node = workflow.get(src_id)
                    if isinstance(src_node, dict) and isinstance(src_node.get("class_type"), str):
                        src_cls = src_node["class_type"]
                        src_core = OFFLINE_CORE_NODE_SCHEMAS.get(src_cls)
                        if src_core is not None:
                            src_outputs = src_core.get("outputs") or []
                            if src_slot >= len(src_outputs):
                                broken_links.append(
                                    {
                                        "node_id": node_id,
                                        "field": field_name,
                                        "source_node_id": src_id,
                                        "source_class_type": src_cls,
                                        "source_slot": src_slot,
                                        "reason": f"output_slot_out_of_range (max={len(src_outputs) - 1})",
                                    }
                                )
                                continue
                            actual_type = src_outputs[src_slot]
                            if core_schema is not None:
                                exp_type = core_input_types.get(field_name)
                                if exp_type and not types_are_compatible(actual_type, exp_type):
                                    type_mismatches.append(
                                        {
                                            "node_id": node_id,
                                            "class_type": cls_name,
                                            "field": field_name,
                                            "expected_type": exp_type,
                                            "source_node_id": src_id,
                                            "source_class_type": src_cls,
                                            "source_slot": src_slot,
                                            "actual_type": actual_type,
                                        }
                                    )
                    continue

                # 非合法 2 元连线数组：核心节点或疑似坏连线格式直接报 invalid_link_format
                looks_like_bad_link = (
                    core_schema is not None
                    or len(val) == 0
                    or (
                        len(val) == 2
                        and (
                            val[0] is None
                            or isinstance(val[0], bool)
                            or isinstance(val[1], bool)
                            or str(val[0]) in workflow_ids
                            or (isinstance(val[1], str) and val[1].lstrip("-").isdigit())
                        )
                    )
                )
                if looks_like_bad_link:
                    broken_links.append(
                        {
                            "node_id": node_id,
                            "field": field_name,
                            "value": val,
                            "reason": "invalid_link_format",
                        }
                    )
                continue

            # 2) 核心节点纯连线端口拒绝传入标量值
            if core_schema is not None and field_name in core_input_types and field_name not in core_widgets:
                invalid_values.append(
                    {
                        "node_id": node_id,
                        "class_type": cls_name,
                        "field": field_name,
                        "value": val,
                        "reason": "socket_requires_link",
                        "expected_type": str(core_input_types[field_name]),
                    }
                )
                continue

            # 3) 模型路径校验与 --auto-fix-paths（严格仅限模型字段；绝不改写非模型路径如 LoadImage.image / filename_prefix）
            if isinstance(val, str) and val.strip():
                if core_schema is not None:
                    model_folder = core_model_fields.get(field_name)
                    if not model_folder:
                        continue
                else:
                    if not is_model_combo_field(field_name, val, []):
                        continue
                    model_folder = _infer_model_folder_from_field(field_name)

                if not scanned_roots or not model_folder:
                    unchecked_model_refs.append(
                        {
                            "node_id": node_id,
                            "class_type": cls_name,
                            "field": field_name,
                            "value": val,
                            "folder": model_folder,
                            "reason": (
                                "no_local_models_dir_found"
                                if not scanned_roots
                                else "unknown_model_folder_for_non_core_node"
                            ),
                        }
                    )
                    continue

                local_opts = _local_options_for_folder(model_folder)
                if not local_opts:
                    unchecked_model_refs.append(
                        {
                            "node_id": node_id,
                            "class_type": cls_name,
                            "field": field_name,
                            "value": val,
                            "folder": model_folder,
                            "reason": "no_local_files_in_folder",
                        }
                    )
                    continue

                if not is_model_combo_field(field_name, val, local_opts):
                    continue

                if val in local_opts:
                    continue

                suggested, match_type, confidence = suggest_option_match(field_name, val, local_opts)
                if auto_fix_paths and suggested is not None:
                    inputs[field_name] = suggested
                    auto_fixed.append(
                        {
                            "target": f"{node_id}.{field_name}",
                            "from": val,
                            "to": suggested,
                            "match_type": match_type,
                            "confidence": confidence,
                        }
                    )
                    continue

                similar = rank_similar_options(val, local_opts, limit=5)
                item: dict[str, Any] = {
                    "node_id": node_id,
                    "class_type": cls_name,
                    "field": field_name,
                    "value": val,
                    "folder": model_folder,
                    "similar_options": similar,
                    "sample_options": local_opts[:8],
                }
                if suggested is not None:
                    item["suggested_fix"] = suggested
                    item["suggested_match_type"] = match_type
                    item["suggested_confidence"] = confidence
                invalid_combos.append(item)

        # 4) 核心节点必填字段检查
        if core_schema is not None:
            for req_field in core_schema.get("required") or []:
                if req_field not in inputs:
                    missing_required.append(
                        {"node_id": node_id, "class_type": cls_name, "field": req_field}
                    )

    # 5) 非核心节点来源提示（纯只读本地缓存，绝不发网络请求）
    sorted_non_core = sorted(non_core_classes)
    hints_map, _ = _lookup_cached_extension_node_map(sorted_non_core, limit_per_node=3)
    unverified_non_core_nodes: list[dict[str, Any]] = []
    for cls_name in sorted_non_core:
        entry: dict[str, Any] = {"class_type": cls_name}
        hints = hints_map.get(cls_name)
        if hints:
            entry["custom_node_hints"] = hints
        unverified_non_core_nodes.append(entry)

    ok = not (
        broken_links
        or missing_required
        or invalid_values
        or invalid_combos
        or type_mismatches
    )
    return {
        "mode": "offline_static",
        "online_verified": False,
        "valid": ok,
        "node_count": len(workflow),
        "missing_nodes": [],
        "missing_required": missing_required,
        "invalid_combos": invalid_combos,
        "invalid_values": invalid_values,
        "broken_links": broken_links,
        "type_mismatches": type_mismatches,
        "auto_fixed": auto_fixed,
        "disk_models_scanned": bool(scanned_roots),
        "scanned_roots": scanned_roots,
        "unchecked_model_refs": unchecked_model_refs,
        "unverified_non_core_nodes": unverified_non_core_nodes,
        "unverified_online_checks": [
            "live /object_info full schema",
            "runtime node import check",
        ],
    }


def cmd_validate(args: argparse.Namespace) -> dict[str, Any]:
    workflow = copy.deepcopy(load_api_workflow(args.workflow))
    offline = bool(getattr(args, "offline", False))
    models_dir = getattr(args, "models_dir", None)
    comfy_root = getattr(args, "comfy_root", None)

    if offline:
        report = validate_workflow_offline(
            workflow,
            models_dir=models_dir,
            comfy_root=comfy_root,
            auto_fix_paths=args.auto_fix_paths,
        )
    else:
        try:
            base_url = resolve_base_url(args.url)
            report = validate_workflow_against_server(
                base_url, workflow, auto_fix_paths=args.auto_fix_paths
            )
            report["url"] = base_url
        except ComfyError as exc:
            if _is_offline_fallback_error(exc):
                report = validate_workflow_offline(
                    workflow,
                    models_dir=models_dir,
                    comfy_root=comfy_root,
                    auto_fix_paths=args.auto_fix_paths,
                )
                report["online_error"] = str(exc)
            else:
                raise

    if args.write_fixed:
        out = Path(args.write_fixed)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(workflow, ensure_ascii=False, indent=2), encoding="utf-8")
        report["written_fixed"] = str(out.resolve())
    return report
