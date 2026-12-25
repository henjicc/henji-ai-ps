"""UI 工作流转 API JSON（含 Subgraph/无线节点/V3）、PNG 元数据流式反扒与模板/用户工作流读取。"""

from __future__ import annotations

import argparse
import copy
import json
import os
import re
import struct
import urllib.parse
import zlib
from pathlib import Path
from typing import Any

from ctl_constants import (
    CONTROL_AFTER_GENERATE_VALUES,
    ComfyError,
    MODEL_FOLDER_LOADER_FALLBACK,
    NON_EXECUTABLE_UI_TYPES,
    OFFLINE_CORE_NODE_SCHEMAS,
    SEED_FIELD_NAMES,
)
from ctl_http_client import http_json, http_request, resolve_base_url
from ctl_schema_and_matching import (
    _is_offline_fallback_error,
    extract_combo_options,
    fetch_schemas,
    has_control_after_generate,
    is_display_only_socketless_spec,
    is_hidden_or_force_input,
    is_link_value,
    is_ui_workflow_format,
    is_widget_input_spec,
    is_widget_type_name,
    resolve_schema_field_spec,
    types_are_compatible,
    validate_workflow_against_server,
    validate_workflow_offline,
)


def enrich_model_urls(model_entry: dict[str, Any]) -> dict[str, Any]:
    """为官方模板中的 HF 模型链接自动补充国内 ModelScope 建议与 HF-Mirror 直链。"""
    out = dict(model_entry)
    url = str(out.get("url") or "").strip()
    if not url:
        return out
    sp = urllib.parse.urlsplit(url)
    host = (sp.hostname or "").lower()
    if sp.scheme.lower() in ("http", "https") and host in ("huggingface.co", "www.huggingface.co"):
        m = re.match(r"^/([^/]+)/([^/]+)/(?:resolve|blob)/([^/]+)/(.+)$", sp.path)
        if m:
            owner = urllib.parse.unquote(m.group(1))
            rname = urllib.parse.unquote(m.group(2))
            rev = urllib.parse.unquote(m.group(3))
            raw_subpath = urllib.parse.unquote(m.group(4)).lstrip("/")
            enc_repo = f"{urllib.parse.quote(owner, safe='')}/{urllib.parse.quote(rname, safe='')}"
            enc_rev = urllib.parse.quote(rev, safe="")
            enc_subpath = urllib.parse.quote(raw_subpath, safe="/")
            out["hf_mirror_url"] = f"https://hf-mirror.com/{enc_repo}/resolve/{enc_rev}/{enc_subpath}"
            out["modelscope_repo_guess"] = f"https://www.modelscope.cn/models/{enc_repo}"
            out["modelscope_direct_guess"] = (
                f"https://www.modelscope.cn/api/v1/models/{enc_repo}/repo"
                f"?Revision=master&FilePath={enc_subpath}"
            )
    return out


def extract_models_from_ui_doc(ui_doc: dict[str, Any]) -> list[dict[str, Any]]:
    """收集顶层与全部 subgraph 节点中嵌入的 properties.models 下载清单。"""
    collected: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()

    def scan_nodes(nodes: list[Any]) -> None:
        for n in nodes:
            if not isinstance(n, dict):
                continue
            props = n.get("properties")
            if not isinstance(props, dict):
                continue
            models = props.get("models")
            if not isinstance(models, list):
                continue
            for m in models:
                if not isinstance(m, dict) or not m.get("name"):
                    continue
                key = (str(m.get("directory", "")), str(m.get("name", "")))
                if key in seen:
                    continue
                seen.add(key)
                collected.append(enrich_model_urls(m))

    scan_nodes(ui_doc.get("nodes", []))
    subgraphs = ui_doc.get("definitions", {}).get("subgraphs", [])
    if isinstance(subgraphs, list):
        for sg in subgraphs:
            if isinstance(sg, dict):
                scan_nodes(sg.get("nodes", []))
    return collected


def parse_links_table(
    raw_links: list[Any], warnings: list[str] | None = None
) -> dict[str, tuple[str, int, str, int, str | None]]:
    """统一解析顶层数组与 subgraph 对象格式 link -> {link_id_str: (orig_id_str, orig_slot, tgt_id_str, tgt_slot, link_type)}。"""
    table: dict[str, tuple[str, int, str, int, str | None]] = {}
    for lk in raw_links or []:
        try:
            if isinstance(lk, list) and len(lk) >= 5:
                lid = str(lk[0])
                orig_id = str(lk[1])
                orig_slot = int(lk[2])
                tgt_id = str(lk[3])
                tgt_slot = int(lk[4])
                ltype = str(lk[5]) if len(lk) >= 6 and lk[5] is not None else None
                table[lid] = (orig_id, orig_slot, tgt_id, tgt_slot, ltype)
            elif isinstance(lk, dict) and "id" in lk:
                lid = str(lk["id"])
                orig_id = str(lk["origin_id"])
                orig_slot = int(lk["origin_slot"])
                tgt_id = str(lk["target_id"])
                tgt_slot = int(lk["target_slot"])
                ltype = str(lk["type"]) if lk.get("type") is not None else None
                table[lid] = (orig_id, orig_slot, tgt_id, tgt_slot, ltype)
        except (TypeError, ValueError, KeyError) as exc:
            if warnings is not None:
                warnings.append(f"已跳过格式异常的连线记录 {lk!r}: {exc}")
    return table


def prune_unreachable_nodes(api_prompt: dict[str, Any], schemas: dict[str, Any]) -> int:
    """裁剪无法到达任何 output_node 的画布孤立草稿节点（与 ComfyUI 执行引擎语义一致）。"""
    output_ids = [
        nid
        for nid, node in api_prompt.items()
        if schemas.get(node.get("class_type", ""), {}).get("output_node")
    ]
    if not output_ids:
        return 0
    reachable: set[str] = set()
    stack = list(output_ids)
    while stack:
        cur = stack.pop()
        if cur in reachable or cur not in api_prompt:
            continue
        reachable.add(cur)
        inputs = api_prompt[cur].get("inputs", {})
        if isinstance(inputs, dict):
            for val in inputs.values():
                if is_link_value(val):
                    src_id = str(val[0])
                    if src_id in api_prompt and src_id not in reachable:
                        stack.append(src_id)
    dead = [nid for nid in list(api_prompt.keys()) if nid not in reachable]
    for nid in dead:
        del api_prompt[nid]
    return len(dead)


def _extract_wireless_var_name(node: dict[str, Any]) -> str | None:
    """提取 SetNode / GetNode / easy setNode / easy getNode 的无线信号变量名。"""
    wvals = node.get("widgets_values")
    if isinstance(wvals, list) and wvals:
        if isinstance(wvals[0], str) and wvals[0].strip():
            return wvals[0].strip()
    elif isinstance(wvals, dict):
        for k in ("name", "constant", "value"):
            v = wvals.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
    props = node.get("properties")
    if isinstance(props, dict):
        prev = props.get("previousName")
        if isinstance(prev, str) and prev.strip():
            return prev.strip()
    title = node.get("title")
    if isinstance(title, str) and title.strip():
        t = title.strip()
        for prefix in ("Set_", "Get_", "Set ", "Get "):
            if t.startswith(prefix) and len(t) > len(prefix):
                return t[len(prefix) :].strip()
        return t
    return None


def _parse_node_widgets(
    node: dict[str, Any],
    schema: dict[str, Any] | None,
    *,
    skip_keys: set[str] | None = None,
) -> dict[str, Any]:
    """将单个 UI 节点的 widgets_values 按 schema 解析为字段字典（支持 V3 DYNAMICCOMBO / DYNAMICGROUP / R9）。"""
    out: dict[str, Any] = {}
    blocked = skip_keys or set()
    wvals = node.get("widgets_values")

    if not schema:
        if isinstance(wvals, dict):
            for k, v in wvals.items():
                if k not in blocked:
                    out[k] = v
        return out

    inp_def = schema.get("input") or {}
    req_defs = inp_def.get("required") or {}
    opt_defs = inp_def.get("optional") or {}
    all_defs = {**opt_defs, **req_defs}

    if isinstance(wvals, dict):
        dynamic_parents = {
            k
            for k, sp in all_defs.items()
            if isinstance(sp, list) and sp and sp[0] in ("COMFY_DYNAMICCOMBO_V3", "COMFY_DYNAMICGROUP_V3")
        }
        for section in ("required", "optional"):
            sec_dict = inp_def.get(section) or {}
            if isinstance(sec_dict, dict):
                for k in sec_dict:
                    if k not in blocked and k in wvals:
                        out[k] = wvals[k]
        for k, v in wvals.items():
            if k not in blocked and k not in out and "." in k and k.split(".", 1)[0] in dynamic_parents:
                out[k] = v
        return out

    if not isinstance(wvals, list):
        return out

    # 检查是否存在 V3 嵌套动态控件；普通静态节点可在 schema 漂移时按 UI widget.name 安全对齐
    has_dynamic = any(
        isinstance(sp, list) and sp and sp[0] in ("COMFY_DYNAMICCOMBO_V3", "COMFY_DYNAMICGROUP_V3")
        for sp in all_defs.values()
    )
    if not has_dynamic:
        schema_widgets: list[tuple[str, str, Any]] = []
        for section in ("required", "optional"):
            sec_dict = inp_def.get(section) or {}
            if not isinstance(sec_dict, dict):
                continue
            for k, spec in sec_dict.items():
                if is_widget_input_spec(spec) and not is_hidden_or_force_input(spec):
                    schema_widgets.append((section, k, spec))

        ui_widget_names = [
            str(inp["widget"]["name"])
            for inp in (node.get("inputs") or [])
            if isinstance(inp, dict)
            and isinstance(inp.get("widget"), dict)
            and inp["widget"].get("name")
            and str(inp["widget"]["name"]) != "control_after_generate"
        ]
        schema_names = [k for _, k, _ in schema_widgets]
        def _names_fit_wvals(names_list: list[str], spec_lookup) -> bool:
            idx = 0
            for pos_i, wn in enumerate(names_list):
                if idx >= len(wvals):
                    return False
                idx += 1
                if has_control_after_generate(wn, spec_lookup(wn)) and idx < len(wvals):
                    rem_needed = len(names_list) - pos_i - 1
                    nxt = wvals[idx]
                    if (isinstance(nxt, str) and nxt in CONTROL_AFTER_GENERATE_VALUES) or (
                        nxt is None and (len(wvals) - idx - 1) >= rem_needed
                    ):
                        idx += 1
            return idx == len(wvals)

        schema_fits = _names_fit_wvals(schema_names, lambda k: all_defs.get(k))

        if ui_widget_names and ui_widget_names != schema_names:
            ui_fits = _names_fit_wvals(ui_widget_names, lambda k: all_defs.get(k))
            known_overlap = sum(1 for wn in ui_widget_names if wn in all_defs)
            reordered_same = set(ui_widget_names) == set(schema_names) and len(ui_widget_names) == len(schema_names)
            if (ui_fits and not schema_fits and known_overlap > 0) or (reordered_same and ui_fits):
                w_idx = 0
                for idx, wn in enumerate(ui_widget_names):
                    if w_idx >= len(wvals):
                        break
                    val = wvals[w_idx]
                    w_idx += 1
                    spec = all_defs.get(wn)
                    if wn in all_defs and wn not in blocked:
                        out[wn] = val
                    if has_control_after_generate(wn, spec) and w_idx < len(wvals):
                        rem_needed = len(ui_widget_names) - idx - 1
                        nxt = wvals[w_idx]
                        if (isinstance(nxt, str) and nxt in CONTROL_AFTER_GENERATE_VALUES) or (
                            nxt is None and (len(wvals) - w_idx - 1) >= rem_needed
                        ):
                            w_idx += 1
                return out

    w_idx = 0

    def consume_specs(spec_container: dict[str, Any], key_prefix: str = "", outer_rem_req: int = 0) -> None:
        nonlocal w_idx
        entries: list[tuple[str, str, Any]] = []
        for section in ("required", "optional"):
            sec_dict = spec_container.get(section) or {}
            if not isinstance(sec_dict, dict):
                continue
            for k, spec in sec_dict.items():
                if is_widget_input_spec(spec) and not is_hidden_or_force_input(spec):
                    entries.append((section, k, spec))

        for e_idx, (_, k, spec) in enumerate(entries):
            if w_idx >= len(wvals):
                return
            full_key = f"{key_prefix}{k}"
            rem_req = outer_rem_req + sum(
                1
                for s, _, sp in entries[e_idx + 1 :]
                if s == "required" and not is_display_only_socketless_spec(sp)
            )

            # V3 COMFY_DYNAMICGROUP_V3：先读行数 count，再循环展开 <field>.<i>.<subkey>
            if isinstance(spec, list) and spec and spec[0] == "COMFY_DYNAMICGROUP_V3":
                count_raw = wvals[w_idx]
                w_idx += 1
                row_count = (
                    int(count_raw)
                    if isinstance(count_raw, (int, float)) and not isinstance(count_raw, bool)
                    else 0
                )
                cfg = spec[1] if len(spec) >= 2 and isinstance(spec[1], dict) else {}
                tpl = cfg.get("template") if isinstance(cfg.get("template"), dict) else {}
                tpl_container = tpl.get("input") if isinstance(tpl.get("input"), dict) else tpl
                for row_i in range(max(0, row_count)):
                    consume_specs(tpl_container, key_prefix=f"{full_key}.{row_i}.", outer_rem_req=rem_req)
                continue

            val = wvals[w_idx]
            w_idx += 1
            if full_key not in blocked:
                out[full_key] = val

            # 递归解包 V3 COMFY_DYNAMICCOMBO_V3 选中分支的子控件（如 resize_type.multiple / format.codec）
            if isinstance(spec, list) and spec and spec[0] == "COMFY_DYNAMICCOMBO_V3":
                opts = spec[1].get("options", []) if len(spec) >= 2 and isinstance(spec[1], dict) else []
                matched_opt = next(
                    (o for o in opts if isinstance(o, dict) and o.get("key") == val),
                    None,
                )
                if matched_opt and isinstance(matched_opt.get("inputs"), dict):
                    consume_specs(matched_opt["inputs"], key_prefix=f"{full_key}.", outer_rem_req=rem_req)

            if has_control_after_generate(k, spec) and w_idx < len(wvals):
                nxt = wvals[w_idx]
                if (isinstance(nxt, str) and nxt in CONTROL_AFTER_GENERATE_VALUES) or (
                    nxt is None and (len(wvals) - w_idx - 1) >= rem_req
                ):
                    w_idx += 1

    consume_specs(inp_def)
    return out


def _is_cag_field_offline(field_name: str, core_schema: dict[str, Any] | None) -> bool:
    if field_name in SEED_FIELD_NAMES:
        return True
    fl = field_name.lower()
    if fl.endswith("_seed") or fl.startswith("seed_"):
        return True
    if core_schema:
        it = (core_schema.get("input_types") or {}).get(field_name)
        if it == "INT" and "seed" in fl:
            return True
    return False


def _consume_widget_list_offline(
    names_list: list[str],
    wvals: list[Any],
    core_schema: dict[str, Any] | None,
) -> tuple[dict[str, Any], int]:
    """按有序控件名消费 UI widgets_values，安全跳过紧跟在 seed 类字段后的 control_after_generate 占位项。"""
    mapped: dict[str, Any] = {}
    w_idx = 0
    for pos_i, wn in enumerate(names_list):
        if w_idx >= len(wvals):
            break
        val = wvals[w_idx]
        w_idx += 1
        mapped[wn] = val
        if w_idx < len(wvals):
            nxt = wvals[w_idx]
            rem_needed = len(names_list) - pos_i - 1
            if _is_cag_field_offline(wn, core_schema):
                if (isinstance(nxt, str) and nxt in CONTROL_AFTER_GENERATE_VALUES) or (
                    nxt is None and (len(wvals) - w_idx - 1) >= rem_needed
                ):
                    w_idx += 1
            elif (
                isinstance(val, int)
                and not isinstance(val, bool)
                and isinstance(nxt, str)
                and nxt in CONTROL_AFTER_GENERATE_VALUES
                and (len(wvals) - w_idx - 1) >= rem_needed
            ):
                w_idx += 1
    return mapped, w_idx


def _adjust_known_trailing_ui_tokens(cls_name: str, wvals: list[Any], consumed: int) -> int:
    """兼容 LoadImage / LoadImageMask 末尾常见的 UI 上传按钮占位值 'image'。"""
    if cls_name in ("LoadImage", "LoadImageMask") and len(wvals) - consumed == 1 and wvals[consumed] == "image":
        return len(wvals)
    return consumed


def _parse_node_widgets_offline(
    node: dict[str, Any],
    cls_name: str,
    *,
    fid: str = "",
    skip_keys: set[str] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    """无 /object_info 时的离线节点 widgets_values 解析：优先精确对齐 UI widget.name 与内置核心节点表，绝不静默错位。"""
    out: dict[str, Any] = {}
    node_warnings: list[str] = []
    blocked = skip_keys or set()
    wvals = node.get("widgets_values")
    label_id = fid or str(node.get("id", "?"))

    if isinstance(wvals, dict):
        for k, v in wvals.items():
            if k not in blocked and k != "control_after_generate":
                out[k] = v
        return out, node_warnings

    if not isinstance(wvals, list) or not wvals:
        return out, node_warnings

    core_schema = OFFLINE_CORE_NODE_SCHEMAS.get(cls_name)
    core_widgets = list(core_schema.get("widgets") or []) if core_schema else []

    ui_widget_entries: list[tuple[str, bool]] = []
    for inp in node.get("inputs") or []:
        if (
            isinstance(inp, dict)
            and isinstance(inp.get("widget"), dict)
            and inp["widget"].get("name")
        ):
            wn = str(inp["widget"]["name"])
            if wn != "control_after_generate":
                ui_widget_entries.append((wn, inp.get("link") is not None))
    ui_widget_names = [wn for wn, _ in ui_widget_entries]

    ui_mapped: dict[str, Any] = {}
    ui_consumed = 0
    if ui_widget_names:
        ui_mapped, ui_consumed = _consume_widget_list_offline(ui_widget_names, wvals, core_schema)
        ui_consumed = _adjust_known_trailing_ui_tokens(cls_name, wvals, ui_consumed)

    core_mapped: dict[str, Any] = {}
    core_consumed = 0
    if core_widgets:
        core_mapped, core_consumed = _consume_widget_list_offline(core_widgets, wvals, core_schema)
        core_consumed = _adjust_known_trailing_ui_tokens(cls_name, wvals, core_consumed)

    # 1) 若 UI widget.name 列表精确消费完所有 widgets_values，直接采用（兼容新版节点加字段/改序）
    if ui_widget_names and ui_consumed == len(wvals):
        for k, v in ui_mapped.items():
            if k not in blocked:
                out[k] = v
        return out, node_warnings

    # 2) 内置核心节点兜底（覆盖旧版 UI JSON 未把全部 widget 写入 inputs[] 的情况）
    if core_widgets:
        use_core = (
            core_consumed == len(wvals)
            or not ui_widget_names
            or len(core_widgets) > len(ui_widget_names)
        )
        chosen_mapped = core_mapped if use_core else ui_mapped
        chosen_consumed = core_consumed if use_core else ui_consumed
        for k, v in chosen_mapped.items():
            if k not in blocked:
                out[k] = v
        if chosen_consumed < len(wvals):
            leftover = len(wvals) - chosen_consumed
            node_warnings.append(
                f"离线模式：核心节点 {label_id} ({cls_name}) 存在 {leftover} 个额外未映射 widgets_values（已保留已对齐字段，建议在线复核）。"
            )
        return out, node_warnings

    # 3) 非核心节点：无 widget.name 或仅有旧版已连线转换端口时，绝不猜名错位，输出清晰警告
    if not ui_widget_names:
        node_warnings.append(
            f"离线模式：非核心节点 {label_id} ({cls_name}) 缺少 widget.name 元数据，"
            f"{len(wvals)} 个 widgets_values 未能映射（请启动 ComfyUI 在线转换或人工核对字段）。"
        )
        return out, node_warnings

    has_unlinked_ui_widgets = any(not is_linked for _, is_linked in ui_widget_entries)
    if has_unlinked_ui_widgets:
        for k, v in ui_mapped.items():
            if k not in blocked:
                out[k] = v
        if ui_consumed < len(wvals):
            leftover = len(wvals) - ui_consumed
            node_warnings.append(
                f"离线模式：非核心节点 {label_id} ({cls_name}) 仍有 {leftover} 个未映射 widgets_values（缺少完整 /object_info，建议启动 ComfyUI 在线复核）。"
            )
        return out, node_warnings

    node_warnings.append(
        f"离线模式：非核心节点 {label_id} ({cls_name}) 仅包含已连线控件元数据，"
        f"{len(wvals)} 个 widgets_values 无法安全对齐映射（为防错位已跳过，请启动 ComfyUI 在线转换）。"
    )
    return out, node_warnings


def _flatten_ui_workflow_graph(
    ui_doc: dict[str, Any],
    *,
    schemas: dict[str, Any],
    offline_core_schemas: dict[str, dict[str, Any]] | None = None,
    widget_parser_fn: Any = None,
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, tuple[str, int]]], list[str]]:
    """共享的 UI 工作流展平引擎（Subgraph / proxyWidgets / SetNode-GetNode / Reroute / PrimitiveNode / Mute / Bypass）。"""
    warnings: list[str] = []
    subgraphs_by_id: dict[str, dict[str, Any]] = {}
    for sg in (ui_doc.get("definitions") or {}).get("subgraphs") or []:
        if isinstance(sg, dict) and sg.get("id"):
            subgraphs_by_id[str(sg["id"])] = sg

    flat_nodes: dict[str, dict[str, Any]] = {}
    flat_edges: dict[str, dict[str, tuple[str, int]]] = {}

    def flatten_graph(
        nodes: list[dict[str, Any]],
        raw_links: list[Any],
        prefix: str,
        outer_input_sources: dict[int, tuple[str, int] | None],
        outer_input_widgets: dict[int, Any],
        outer_proxy_overrides: dict[tuple[str, str], Any],
        sg_link_to_in_slot: dict[str, int],
        sg_in_defs: list[dict[str, Any]],
    ) -> tuple[dict[int, tuple[str, int] | None], dict[int, Any]]:
        link_map = parse_links_table(raw_links, warnings)
        nodes_by_id: dict[str, dict[str, Any]] = {
            str(n["id"]): n for n in nodes if isinstance(n, dict) and n.get("id") is not None
        }
        subgraph_out_maps: dict[str, dict[int, tuple[str, int] | None]] = {}
        subgraph_out_scalars: dict[str, dict[int, Any]] = {}
        visiting_subgraphs: set[str] = set()

        # 构建本图 SetNode / easy setNode 无线变量索引
        set_node_map: dict[str, str] = {}
        for nid, n in nodes_by_id.items():
            ntype = str(n.get("type", ""))
            nmode = int(n.get("mode", 0) or 0)
            if nmode == 2:
                continue
            if ntype in ("SetNode", "easy setNode"):
                vname = _extract_wireless_var_name(n)
                if vname:
                    set_node_map[vname] = nid

        def first_connected_input(node_obj: dict[str, Any]) -> tuple[str, int, str, str | None] | None:
            for inp in node_obj.get("inputs") or []:
                if not isinstance(inp, dict):
                    continue
                lid = inp.get("link")
                if lid is not None and str(lid) in link_map:
                    lid_s = str(lid)
                    p_orig, p_slot, _, _, p_type = link_map[lid_s]
                    return p_orig, p_slot, lid_s, p_type
            return None

        def resolve_source_ex(
            orig_id: str,
            orig_slot: int,
            link_id: str | None = None,
            link_type: str | None = None,
            visited: set[tuple[str, int]] | None = None,
        ) -> tuple[tuple[str, int] | None, tuple[bool, Any]]:
            """解析连线源头，返回 (edge_source, (has_scalar, scalar_val))。"""
            seen = set(visited or ())
            if (orig_id, orig_slot) in seen:
                return None, (False, None)
            seen.add((orig_id, orig_slot))

            if orig_id == "-10":
                canon_slot = sg_link_to_in_slot.get(link_id, orig_slot) if link_id is not None else orig_slot
                if link_type and 0 <= canon_slot < len(sg_in_defs):
                    sg_decl_type = sg_in_defs[canon_slot].get("type")
                    if not types_are_compatible(sg_decl_type, link_type):
                        warnings.append(
                            f"Subgraph ({prefix or 'root'}) 输入槽位 {canon_slot} 声明类型 {sg_decl_type} "
                            f"与内部连线 {link_id} 类型 {link_type} 不一致，已拒绝静默错连。"
                        )
                        return None, (False, None)
                src_edge = outer_input_sources.get(canon_slot)
                if src_edge is not None:
                    return src_edge, (False, None)
                if canon_slot in outer_input_widgets:
                    return None, (True, outer_input_widgets[canon_slot])
                return None, (False, None)

            src_node = nodes_by_id.get(orig_id)
            if not src_node:
                return None, (False, None)

            src_type = str(src_node.get("type", ""))
            src_mode = int(src_node.get("mode", 0) or 0)

            # R5：先判 Mute / Bypass（含 Bypass Subgraph），再判可执行 Subgraph
            if src_mode == 2:
                return None, (False, None)
            if src_mode == 4:
                src_outputs = src_node.get("outputs") or []
                out_type = None
                if 0 <= orig_slot < len(src_outputs) and isinstance(src_outputs[orig_slot], dict):
                    out_type = src_outputs[orig_slot].get("type")
                if out_type is None:
                    out_type = link_type
                if out_type is None and src_type not in subgraphs_by_id:
                    s_outs = (schemas.get(src_type) or {}).get("output") or []
                    if not s_outs and offline_core_schemas:
                        s_outs = (offline_core_schemas.get(src_type) or {}).get("outputs") or []
                    if 0 <= orig_slot < len(s_outs):
                        out_type = s_outs[orig_slot]

                src_inputs = src_node.get("inputs") or []
                cand_indices: list[int] = []
                if 0 <= orig_slot < len(src_inputs):
                    cand_indices.append(orig_slot)
                cand_indices.extend(i for i in range(len(src_inputs)) if i != orig_slot)

                for idx in cand_indices:
                    inp = src_inputs[idx]
                    if not isinstance(inp, dict):
                        continue
                    lid = inp.get("link")
                    if lid is None or str(lid) not in link_map:
                        continue
                    lid_s = str(lid)
                    p_orig, p_slot, _, _, p_type = link_map[lid_s]
                    inp_type = inp.get("type") or p_type
                    if types_are_compatible(inp_type, out_type):
                        return resolve_source_ex(p_orig, p_slot, lid_s, p_type, seen)
                return None, (False, None)

            # R4：按需记忆化展平上游 Subgraph，消除 nodes 数组顺序依赖
            if src_type in subgraphs_by_id:
                out_edges, out_scalars = ensure_subgraph_flattened(orig_id)
                edge = out_edges.get(orig_slot)
                if edge is not None:
                    return edge, (False, None)
                if orig_slot in out_scalars:
                    return None, (True, out_scalars[orig_slot])
                return None, (False, None)

            # R8：Reroute / Reroute (rgthree) 与 SetNode 输出直连透传
            if src_type in ("Reroute", "Reroute (rgthree)", "SetNode", "easy setNode"):
                conn = first_connected_input(src_node)
                if conn is not None:
                    return resolve_source_ex(conn[0], conn[1], conn[2], conn[3], seen)
                return None, (False, None)

            # R8：GetNode / easy getNode 无线变量查表还原
            if src_type in ("GetNode", "easy getNode"):
                vname = _extract_wireless_var_name(src_node)
                set_nid = set_node_map.get(vname) if vname else None
                set_node = nodes_by_id.get(set_nid) if set_nid is not None else None
                if set_node is not None:
                    conn = first_connected_input(set_node)
                    if conn is not None:
                        return resolve_source_ex(conn[0], conn[1], conn[2], conn[3], seen)
                return None, (False, None)

            # R10：PrimitiveNode 标量值传递
            if src_type == "PrimitiveNode":
                pw = src_node.get("widgets_values")
                if isinstance(pw, list) and pw:
                    return None, (True, pw[0])
                return None, (False, None)

            if src_type in NON_EXECUTABLE_UI_TYPES:
                return None, (False, None)
            return (f"{prefix}{orig_id}", orig_slot), (False, None)

        def _match_outer_input_slot(
            inp: dict[str, Any],
            o_idx: int,
            outer_inputs_len: int,
            sg_inputs: list[dict[str, Any]],
            claimed: set[int],
            l_type: str | None = None,
            *,
            strict_warn: bool = False,
            sg_fid: str = "",
        ) -> int | None:
            outer_name = str(inp.get("name", ""))
            outer_type = inp.get("type") or l_type
            if not sg_inputs:
                return o_idx
            for s_idx, s_in in enumerate(sg_inputs):
                if s_idx in claimed:
                    continue
                if str(s_in.get("name", "")) == outer_name and types_are_compatible(
                    outer_type, s_in.get("type")
                ):
                    return s_idx
            same_name_slots = [
                s_idx
                for s_idx, s_in in enumerate(sg_inputs)
                if s_idx not in claimed and str(s_in.get("name", "")) == outer_name
            ]
            if same_name_slots:
                s_idx = same_name_slots[0]
                if strict_warn:
                    warnings.append(
                        f"Subgraph 节点 {sg_fid} 输入 '{outer_name}' 类型 {outer_type} 与子图定义 "
                        f"sg_in[{s_idx}] 类型 {sg_inputs[s_idx].get('type')} 不兼容，已拒绝连线。"
                    )
                return None
            if (
                outer_inputs_len == len(sg_inputs)
                and o_idx not in claimed
                and types_are_compatible(outer_type, sg_inputs[o_idx].get("type"))
            ):
                return o_idx
            if strict_warn:
                warnings.append(
                    f"Subgraph 节点 {sg_fid} 外层输入 '{outer_name}' (outer[{o_idx}], type={outer_type}) "
                    "未在 subgraph.inputs 中找到匹配槽位，已跳过以防错位。"
                )
            return None

        def ensure_subgraph_flattened(
            sg_nid: str,
        ) -> tuple[dict[int, tuple[str, int] | None], dict[int, Any]]:
            if sg_nid in subgraph_out_maps:
                return subgraph_out_maps[sg_nid], subgraph_out_scalars.get(sg_nid, {})
            n = nodes_by_id.get(sg_nid)
            if not n:
                return {}, {}
            ntype = str(n.get("type", ""))
            nmode = int(n.get("mode", 0) or 0)
            # R5：mode == 2 (Mute) 与 mode == 4 (Bypass) 的 Subgraph 绝不展平进执行图
            if nmode in (2, 4) or ntype not in subgraphs_by_id:
                subgraph_out_maps[sg_nid] = {}
                subgraph_out_scalars[sg_nid] = {}
                return {}, {}
            if sg_nid in visiting_subgraphs:
                warnings.append(f"检测到 Subgraph 节点 {prefix}{sg_nid} 循环依赖，已断开递归。")
                return {}, {}

            visiting_subgraphs.add(sg_nid)
            try:
                sg_def = subgraphs_by_id[ntype]
                sg_inputs = [x for x in (sg_def.get("inputs") or []) if isinstance(x, dict)]
                sg_outputs = [x for x in (sg_def.get("outputs") or []) if isinstance(x, dict)]
                sg_nodes = sg_def.get("nodes") or []
                sg_links_raw = sg_def.get("links") or []
                sg_link_map = parse_links_table(sg_links_raw)
                sg_nodes_by_id = {
                    str(sn["id"]): sn for sn in sg_nodes if isinstance(sn, dict) and sn.get("id") is not None
                }

                # 1) 按 name + type 将外层已连输入映射到 sg_def.inputs 的真实槽位
                sub_in_sources: dict[int, tuple[str, int] | None] = {}
                sub_in_widgets: dict[int, Any] = {}
                claimed_sg_slots: set[int] = set()
                outer_inputs = [x for x in (n.get("inputs") or []) if isinstance(x, dict)]

                for o_idx, inp in enumerate(outer_inputs):
                    lid = inp.get("link")
                    if lid is None or str(lid) not in link_map:
                        continue
                    lid_s = str(lid)
                    o_id, o_slot, _, _, l_type = link_map[lid_s]
                    src_resolved, (has_sc, sc_val) = resolve_source_ex(o_id, o_slot, lid_s, l_type)
                    if src_resolved is None and not has_sc:
                        continue
                    matched_slot = _match_outer_input_slot(
                        inp,
                        o_idx,
                        len(outer_inputs),
                        sg_inputs,
                        claimed_sg_slots,
                        l_type=l_type,
                        strict_warn=True,
                        sg_fid=f"{prefix}{sg_nid}",
                    )
                    if matched_slot is None:
                        continue
                    claimed_sg_slots.add(matched_slot)
                    if src_resolved is not None:
                        sub_in_sources[matched_slot] = src_resolved
                    elif has_sc:
                        sub_in_widgets[matched_slot] = sc_val

                # 辅助：查看某 sg_input 槽位在子图内连接的目标节点与字段
                def inspect_sg_slot_targets(s_in: dict[str, Any]) -> list[tuple[str, dict[str, Any], str, Any]]:
                    targets: list[tuple[str, dict[str, Any], str, Any]] = []
                    for lid in s_in.get("linkIds") or []:
                        lid_s = str(lid)
                        if lid_s not in sg_link_map:
                            continue
                        _, _, t_id, t_slot, _ = sg_link_map[lid_s]
                        t_node = sg_nodes_by_id.get(t_id)
                        if not t_node:
                            continue
                        t_inputs = t_node.get("inputs") or []
                        t_field = None
                        if 0 <= t_slot < len(t_inputs) and isinstance(t_inputs[t_slot], dict):
                            t_field = str(t_inputs[t_slot].get("name", ""))
                        if not t_field:
                            continue
                        t_schema = schemas.get(str(t_node.get("type", "")))
                        t_spec = resolve_schema_field_spec(t_schema, {}, t_field) if t_schema else None
                        targets.append((t_id, t_node, t_field, t_spec))
                    return targets

                # 2) 解析外层 Subgraph 节点自带的 widgets_values / proxyWidgets
                sub_overrides: dict[tuple[str, str], Any] = {}
                proxy_widgets = (n.get("properties") or {}).get("proxyWidgets")
                outer_wvals = n.get("widgets_values")

                if isinstance(proxy_widgets, list) and isinstance(outer_wvals, list) and outer_wvals:
                    for idx, pw in enumerate(proxy_widgets):
                        if idx < len(outer_wvals) and isinstance(pw, list) and len(pw) == 2:
                            sub_overrides[(str(pw[0]), str(pw[1]))] = outer_wvals[idx]
                    # 同步将 proxyWidgets 值广播到对应 sg_input 槽位，惠及同一 linkIds 下的多扇出节点
                    for s_idx, s_in in enumerate(sg_inputs):
                        if s_idx in sub_in_sources or s_idx in sub_in_widgets:
                            continue
                        for t_id, _, t_field, _ in inspect_sg_slot_targets(s_in):
                            if (t_id, t_field) in sub_overrides:
                                sub_in_widgets[s_idx] = sub_overrides[(t_id, t_field)]
                                break
                elif isinstance(proxy_widgets, list) and not outer_wvals and sg_inputs:
                    # R10：proxyWidgets 且 outer_wvals 为空时，从主目标内部节点读取 widget 值并广播到同 linkIds 下的无 widget 节点
                    proxy_set = {
                        (str(pw[0]), str(pw[1]))
                        for pw in proxy_widgets
                        if isinstance(pw, list) and len(pw) == 2
                    }
                    parsed_cache: dict[str, dict[str, Any]] = {}
                    for s_idx, s_in in enumerate(sg_inputs):
                        if s_idx in sub_in_sources or s_idx in sub_in_widgets:
                            continue
                        targets = inspect_sg_slot_targets(s_in)
                        if len(targets) < 2 and not any((tid, tf) in proxy_set for tid, _, tf, _ in targets):
                            continue
                        ordered_targets = sorted(
                            targets,
                            key=lambda item: 0 if (item[0], item[2]) in proxy_set else 1,
                        )
                        for t_id, t_node, t_field, _ in ordered_targets:
                            if t_id not in parsed_cache:
                                if widget_parser_fn is not None:
                                    parsed_cache[t_id] = widget_parser_fn(t_node)
                                else:
                                    parsed_cache[t_id] = _parse_node_widgets(
                                        t_node, schemas.get(str(t_node.get("type", "")))
                                    )
                            if t_field in parsed_cache[t_id]:
                                sub_in_widgets[s_idx] = parsed_cache[t_id][t_field]
                                break
                elif isinstance(outer_wvals, list) and outer_wvals and sg_inputs:
                    # R3：无 proxyWidgets 时优先按外层带 "widget" 键的条目对齐；兜底排除纯连线与内部 forceInput 槽位
                    outer_widget_slots: list[tuple[int, dict[str, Any]]] = []
                    outer_pure_socket_slots: set[int] = set()
                    tmp_claimed: set[int] = set()
                    for o_idx, inp in enumerate(outer_inputs):
                        ms = _match_outer_input_slot(
                            inp, o_idx, len(outer_inputs), sg_inputs, tmp_claimed
                        )
                        if ms is None:
                            continue
                        tmp_claimed.add(ms)
                        if isinstance(inp.get("widget"), dict):
                            outer_widget_slots.append((ms, sg_inputs[ms]))
                        else:
                            outer_pure_socket_slots.add(ms)

                    def slot_may_have_cag(s_in: dict[str, Any]) -> bool:
                        if str(s_in.get("type", "")).upper() != "INT":
                            return False
                        if str(s_in.get("name", "")) in SEED_FIELD_NAMES:
                            return True
                        for _, _, tf, ts in inspect_sg_slot_targets(s_in):
                            if has_control_after_generate(tf, ts):
                                return True
                        return False

                    def _sg_slots_fit_wvals(slots: list[tuple[int, dict[str, Any]]]) -> bool:
                        idx = 0
                        for pos_i, (_, s_in) in enumerate(slots):
                            if idx >= len(outer_wvals):
                                return False
                            idx += 1
                            if slot_may_have_cag(s_in) and idx < len(outer_wvals):
                                rem_slots = len(slots) - pos_i - 1
                                nxt = outer_wvals[idx]
                                if (isinstance(nxt, str) and nxt in CONTROL_AFTER_GENERATE_VALUES) or (
                                    nxt is None and (len(outer_wvals) - idx - 1) >= rem_slots
                                ):
                                    idx += 1
                        return idx == len(outer_wvals)

                    if outer_widget_slots and _sg_slots_fit_wvals(outer_widget_slots):
                        sg_widget_slots = outer_widget_slots
                    else:
                        sg_widget_slots = []
                        for s_idx, s_in in enumerate(sg_inputs):
                            if s_idx in outer_pure_socket_slots:
                                continue
                            if not is_widget_type_name(s_in.get("type")):
                                continue
                            targets = inspect_sg_slot_targets(s_in)
                            target_specs = [ts for _, _, _, ts in targets if ts is not None]
                            if target_specs and all(is_hidden_or_force_input(ts) for ts in target_specs):
                                continue
                            sg_widget_slots.append((s_idx, s_in))

                    has_extra_cag = len(outer_wvals) > len(sg_widget_slots)
                    w_idx = 0
                    for pos_i, (s_idx, s_in) in enumerate(sg_widget_slots):
                        if w_idx >= len(outer_wvals):
                            break
                        val = outer_wvals[w_idx]
                        w_idx += 1
                        if s_idx not in sub_in_widgets:
                            sub_in_widgets[s_idx] = val
                        if has_extra_cag and slot_may_have_cag(s_in) and w_idx < len(outer_wvals):
                            rem_slots = len(sg_widget_slots) - pos_i - 1
                            nxt = outer_wvals[w_idx]
                            if (isinstance(nxt, str) and nxt in CONTROL_AFTER_GENERATE_VALUES) or (
                                nxt is None and (len(outer_wvals) - w_idx - 1) >= rem_slots
                            ):
                                w_idx += 1

                child_link_to_slot: dict[str, int] = {}
                for s_idx, s_in in enumerate(sg_inputs):
                    for lid in s_in.get("linkIds") or []:
                        child_link_to_slot[str(lid)] = s_idx

                raw_sg_out_map, raw_sg_out_scalars = flatten_graph(
                    sg_nodes,
                    sg_links_raw,
                    f"{prefix}{sg_nid}:",
                    sub_in_sources,
                    sub_in_widgets,
                    sub_overrides,
                    child_link_to_slot,
                    sg_inputs,
                )

                # 3) 将子图内部输出槽位映射回外层节点的 outputs 下标（按 name + type 匹配）
                outer_outputs = [x for x in (n.get("outputs") or []) if isinstance(x, dict)]
                if outer_outputs and sg_outputs:
                    mapped_out: dict[int, tuple[str, int] | None] = {}
                    mapped_scalars: dict[int, Any] = {}
                    claimed_out: set[int] = set()
                    for oo_idx, oo in enumerate(outer_outputs):
                        oo_name = str(oo.get("name", ""))
                        oo_type = oo.get("type")
                        found_so: int | None = None
                        for so_idx, so in enumerate(sg_outputs):
                            if so_idx in claimed_out:
                                continue
                            if str(so.get("name", "")) == oo_name and types_are_compatible(
                                so.get("type"), oo_type
                            ):
                                found_so = so_idx
                                break
                        if (
                            found_so is None
                            and len(outer_outputs) == len(sg_outputs)
                            and oo_idx not in claimed_out
                            and types_are_compatible(sg_outputs[oo_idx].get("type"), oo_type)
                        ):
                            found_so = oo_idx
                        if found_so is not None:
                            claimed_out.add(found_so)
                            mapped_out[oo_idx] = raw_sg_out_map.get(found_so)
                            if found_so in raw_sg_out_scalars:
                                mapped_scalars[oo_idx] = raw_sg_out_scalars[found_so]
                        else:
                            warnings.append(
                                f"Subgraph 节点 {prefix}{sg_nid} 输出 '{oo_name}' (outer[{oo_idx}]) 未匹配到 subgraph.outputs。"
                            )
                    subgraph_out_maps[sg_nid] = mapped_out
                    subgraph_out_scalars[sg_nid] = mapped_scalars
                else:
                    subgraph_out_maps[sg_nid] = raw_sg_out_map
                    subgraph_out_scalars[sg_nid] = raw_sg_out_scalars

                return subgraph_out_maps[sg_nid], subgraph_out_scalars[sg_nid]
            finally:
                visiting_subgraphs.discard(sg_nid)

        # 确保本图所有非静音/非绕过 Subgraph 均被展平（含内部自带终端输出的 Subgraph）
        for n in nodes:
            if not isinstance(n, dict) or n.get("id") is None:
                continue
            nid = str(n["id"])
            ntype = str(n.get("type", ""))
            nmode = int(n.get("mode", 0) or 0)
            if nmode not in (2, 4) and ntype in subgraphs_by_id:
                ensure_subgraph_flattened(nid)

        for n in nodes:
            if not isinstance(n, dict) or n.get("id") is None:
                continue
            nid = str(n["id"])
            ntype = str(n.get("type", ""))
            nmode = int(n.get("mode", 0) or 0)
            if nmode in (2, 4) or ntype in NON_EXECUTABLE_UI_TYPES or ntype in subgraphs_by_id:
                continue
            fid = f"{prefix}{nid}"
            node_overrides = {
                field: val
                for (target_local, field), val in outer_proxy_overrides.items()
                if target_local == nid
            }
            edges: dict[str, tuple[str, int]] = {}
            for inp in n.get("inputs") or []:
                if not isinstance(inp, dict):
                    continue
                lid = inp.get("link")
                if lid is None or str(lid) not in link_map:
                    continue
                lid_s = str(lid)
                o_id, o_slot, _, _, l_type = link_map[lid_s]
                inp_name = str(inp.get("name", ""))
                if not inp_name:
                    continue
                resolved, (has_sc, sc_val) = resolve_source_ex(o_id, o_slot, lid_s, l_type)
                if resolved is not None:
                    edges[inp_name] = resolved
                elif has_sc and inp_name not in node_overrides:
                    node_overrides[inp_name] = sc_val
            flat_nodes[fid] = {
                "raw": n,
                "local_id": nid,
                "overrides": node_overrides,
            }
            flat_edges[fid] = edges

        out_map: dict[int, tuple[str, int] | None] = {}
        out_scalars: dict[int, Any] = {}
        for lid_s, (o_id, o_slot, t_id, t_slot, l_type) in link_map.items():
            if t_id == "-20":
                edge, (has_sc, sc_val) = resolve_source_ex(o_id, o_slot, lid_s, l_type)
                out_map[t_slot] = edge
                if edge is None and has_sc:
                    out_scalars[t_slot] = sc_val
        return out_map, out_scalars

    flatten_graph(ui_doc.get("nodes") or [], ui_doc.get("links") or [], "", {}, {}, {}, {}, [])
    return flat_nodes, flat_edges, warnings


def convert_ui_workflow_to_api(
    base_url: str, ui_doc: dict[str, Any]
) -> tuple[dict[str, Any], list[str]]:
    """将 ComfyUI UI Workflow JSON（含 2025–2026 Subgraph、V3 DYNAMICCOMBO/DYNAMICGROUP、无线节点）展平并转为可执行 API JSON。"""
    if not is_ui_workflow_format(ui_doc):
        raise ComfyError("输入文件不是 ComfyUI UI 格式 JSON（缺少 nodes/links）。")

    subgraphs_by_id: dict[str, dict[str, Any]] = {}
    for sg in (ui_doc.get("definitions") or {}).get("subgraphs") or []:
        if isinstance(sg, dict) and sg.get("id"):
            subgraphs_by_id[str(sg["id"])] = sg

    # 预先拉取顶层与所有 subgraph 内涉及的节点 schema，便于展平时做 forceInput / Bypass / proxyWidgets 广播判断
    pre_classes: list[str] = []
    for n in ui_doc.get("nodes") or []:
        if isinstance(n, dict) and n.get("type"):
            nt = str(n["type"])
            if nt not in subgraphs_by_id and nt not in NON_EXECUTABLE_UI_TYPES:
                pre_classes.append(nt)
    for sg in subgraphs_by_id.values():
        for n in sg.get("nodes") or []:
            if isinstance(n, dict) and n.get("type"):
                nt = str(n["type"])
                if nt not in subgraphs_by_id and nt not in NON_EXECUTABLE_UI_TYPES:
                    pre_classes.append(nt)
    schemas = fetch_schemas(base_url, pre_classes)

    flat_nodes, flat_edges, warnings = _flatten_ui_workflow_graph(
        ui_doc,
        schemas=schemas,
        offline_core_schemas=None,
        widget_parser_fn=lambda n: _parse_node_widgets(n, schemas.get(str(n.get("type", "")))),
    )

    # 若动态展平中存在预拉取未覆盖的类名，再补充拉取
    missing_pre = [
        str(info["raw"]["type"])
        for info in flat_nodes.values()
        if str(info["raw"]["type"]) not in schemas
    ]
    if missing_pre:
        schemas.update(fetch_schemas(base_url, missing_pre))

    api_prompt: dict[str, Any] = {}
    for fid, info in flat_nodes.items():
        node = info["raw"]
        cls_name = str(node["type"])
        schema = schemas.get(cls_name)
        edges = flat_edges.get(fid, {})
        inputs_out: dict[str, Any] = {}

        for field_name, (src_fid, src_slot) in edges.items():
            inputs_out[field_name] = [src_fid, src_slot]

        if not schema:
            warnings.append(f"节点 {fid} ({cls_name}) 未在服务端 /object_info 中找到，控件值可能不完整。")
            parsed_w = _parse_node_widgets(node, None, skip_keys=set(inputs_out.keys()))
            inputs_out.update(parsed_w)
            api_prompt[fid] = {"class_type": cls_name, "inputs": inputs_out}
            continue

        parsed_w = _parse_node_widgets(node, schema, skip_keys=set(inputs_out.keys()))
        inputs_out.update(parsed_w)

        for field_name, override_val in info["overrides"].items():
            if field_name == "control_after_generate":
                continue
            if field_name not in edges:
                inputs_out[field_name] = override_val

        # R9：消费结束后对仍缺失的 required widget 字段按 schema default 自动补全
        req_defs = (schema.get("input") or {}).get("required") or {}
        if isinstance(req_defs, dict):
            for k, spec in req_defs.items():
                if k in inputs_out:
                    continue
                if isinstance(spec, list) and spec and spec[0] in ("COMFY_AUTOGROW_V3", "COMFY_DYNAMICGROUP_V3"):
                    continue
                if is_display_only_socketless_spec(spec):
                    continue
                if is_widget_input_spec(spec) and not is_hidden_or_force_input(spec):
                    cfg = spec[1] if len(spec) >= 2 and isinstance(spec[1], dict) else {}
                    if "default" in cfg:
                        inputs_out[k] = cfg["default"]
                        warnings.append(f"节点 {fid} ({cls_name}) 缺失必填控件 '{k}'，已按 schema 默认值补全。")

        api_prompt[fid] = {
            "class_type": cls_name,
            "inputs": inputs_out,
        }
        title = node.get("title")
        if title:
            api_prompt[fid]["_meta"] = {"title": title}

    pruned = prune_unreachable_nodes(api_prompt, schemas)
    if pruned > 0:
        warnings.append(f"已自动裁剪 {pruned} 个未连向终端输出节点的画布孤立草稿节点。")

    return api_prompt, warnings


def _prune_unreachable_nodes_offline(api_prompt: dict[str, Any]) -> int:
    """离线裁剪明显不可达的核心草稿节点（保守保留全部无出边的非核心自定义节点，防止误删自定义输出节点）。"""
    core_output_ids = [
        nid
        for nid, node in api_prompt.items()
        if OFFLINE_CORE_NODE_SCHEMAS.get(node.get("class_type", ""), {}).get("output_node")
    ]
    if not core_output_ids:
        return 0

    referenced_sources: set[str] = set()
    for node in api_prompt.values():
        inputs = node.get("inputs", {})
        if isinstance(inputs, dict):
            for val in inputs.values():
                if is_link_value(val):
                    referenced_sources.add(str(val[0]))

    roots = list(core_output_ids)
    for nid, node in api_prompt.items():
        cls_name = node.get("class_type", "")
        if cls_name not in OFFLINE_CORE_NODE_SCHEMAS and nid not in referenced_sources:
            roots.append(nid)

    reachable: set[str] = set()
    stack = list(roots)
    while stack:
        cur = stack.pop()
        if cur in reachable or cur not in api_prompt:
            continue
        reachable.add(cur)
        inputs = api_prompt[cur].get("inputs", {})
        if isinstance(inputs, dict):
            for val in inputs.values():
                if is_link_value(val):
                    src_id = str(val[0])
                    if src_id in api_prompt and src_id not in reachable:
                        stack.append(src_id)

    dead = [nid for nid in list(api_prompt.keys()) if nid not in reachable]
    for nid in dead:
        del api_prompt[nid]
    return len(dead)


def convert_ui_workflow_to_api_offline(
    ui_doc: dict[str, Any],
) -> tuple[dict[str, Any], list[str]]:
    """零 HTTP 离线结构化 UI->API 转换器（支持 Subgraph、无线节点、Reroute、PrimitiveNode、Mute/Bypass 与核心节点控件映射）。"""
    if not is_ui_workflow_format(ui_doc):
        raise ComfyError("输入文件不是 ComfyUI UI 格式 JSON（缺少 nodes/links）。")

    flat_nodes, flat_edges, warnings = _flatten_ui_workflow_graph(
        ui_doc,
        schemas={},
        offline_core_schemas=OFFLINE_CORE_NODE_SCHEMAS,
        widget_parser_fn=lambda n: _parse_node_widgets_offline(n, str(n.get("type", "")))[0],
    )

    api_prompt: dict[str, Any] = {}
    for fid, info in flat_nodes.items():
        node = info["raw"]
        cls_name = str(node["type"])
        edges = flat_edges.get(fid, {})
        inputs_out: dict[str, Any] = {}

        for field_name, (src_fid, src_slot) in edges.items():
            inputs_out[field_name] = [src_fid, src_slot]

        parsed_w, node_warns = _parse_node_widgets_offline(
            node, cls_name, fid=fid, skip_keys=set(inputs_out.keys())
        )
        warnings.extend(node_warns)
        inputs_out.update(parsed_w)

        for field_name, override_val in info["overrides"].items():
            if field_name == "control_after_generate":
                continue
            if field_name not in edges:
                inputs_out[field_name] = override_val

        api_prompt[fid] = {
            "class_type": cls_name,
            "inputs": inputs_out,
        }
        title = node.get("title")
        if title:
            api_prompt[fid]["_meta"] = {"title": title}

    pruned = _prune_unreachable_nodes_offline(api_prompt)
    if pruned > 0:
        warnings.append(f"已自动裁剪 {pruned} 个未连向终端输出节点的画布孤立草稿节点。")

    return api_prompt, warnings


_PNG_MAX_TEXT_CHUNK_BYTES = 64 * 1024 * 1024


def _sniff_non_png_format(sig: bytes) -> str | None:
    if sig[:3] == b"\xff\xd8\xff":
        return "JPEG（JPEG 通常不包含 ComfyUI PNG 文本块元数据，请使用原始 PNG 输出或检查 Exif/工作流 JSON）"
    if sig[:4] == b"RIFF" and len(sig) >= 12 and sig[8:12] == b"WEBP":
        return "WebP（该文件实为 WebP 格式而非 PNG，请使用 ComfyUI 原始 PNG 输出或从 WebP Exif/XMP 中单独提取）"
    if sig[:6] in (b"GIF87a", b"GIF89a"):
        return "GIF（GIF 不支持 ComfyUI PNG prompt/workflow 文本块）"
    if len(sig) >= 12 and sig[4:8] == b"ftyp":
        brand = sig[8:12].decode("ascii", errors="replace").strip()
        if brand in ("avif", "avis"):
            return f"AVIF (ftyp={brand}，非 PNG 格式，不包含 PNG 文本块)"
        if brand in ("heic", "heix", "hevc", "mif1", "msf1"):
            return f"HEIF/HEIC (ftyp={brand}，非 PNG 格式，不包含 PNG 文本块)"
        return f"MP4/ISO-BMFF (ftyp={brand}，非 PNG 图片；若是视频请使用 `ffmpeg info` / `ffmpeg extract-frames`)"
    return None


def _safe_zlib_decompress(buf: bytes, limit: int = _PNG_MAX_TEXT_CHUNK_BYTES) -> bytes:
    decomp = zlib.decompressobj()
    out = decomp.decompress(buf, limit + 1)
    if len(out) > limit or decomp.unconsumed_tail:
        raise ComfyError(f"PNG 压缩文本块解压后超过 {limit // (1024 * 1024)} MiB 安全上限。")
    tail = decomp.flush()
    if len(out) + len(tail) > limit:
        raise ComfyError(f"PNG 压缩文本块解压后超过 {limit // (1024 * 1024)} MiB 安全上限。")
    return out + tail


def extract_png_text_chunks(png_path: str) -> dict[str, str]:
    """零依赖流式解析 PNG tEXt / zTXt / iTXt 块（跳过 IDAT 像素块零内存占用），提取 ComfyUI 嵌入的 prompt 与 workflow。"""
    chunks: dict[str, str] = {}
    try:
        with open(png_path, "rb") as fh:
            file_size = os.fstat(fh.fileno()).st_size
            sig = fh.read(16)
            if len(sig) < 8 or sig[:8] != b"\x89PNG\r\n\x1a\n":
                detected = _sniff_non_png_format(sig)
                if detected:
                    raise ComfyError(f"文件不是 PNG，检测到实际格式为 {detected}: {png_path}")
                raise ComfyError(f"不是合法 PNG 文件: {png_path}")

            fh.seek(8)
            while True:
                hdr = fh.read(8)
                if len(hdr) < 8:
                    break
                length, ctype = struct.unpack(">I4s", hdr)
                remaining = file_size - fh.tell()
                if length > 0x7FFFFFFF or length + 4 > remaining:
                    raise ComfyError(
                        f"PNG 文件结构异常或已截断（块 {ctype.decode('latin-1', errors='replace')} "
                        f"声明长度 {length} 越界，剩余 {remaining} bytes）: {png_path}"
                    )
                if ctype == b"IEND":
                    break
                if ctype not in (b"tEXt", b"zTXt", b"iTXt"):
                    fh.seek(length + 4, os.SEEK_CUR)
                    continue
                if length > _PNG_MAX_TEXT_CHUNK_BYTES:
                    raise ComfyError(
                        f"PNG 文本块 {ctype.decode('ascii', errors='replace')} 超过 "
                        f"{_PNG_MAX_TEXT_CHUNK_BYTES // (1024 * 1024)} MiB 安全上限 ({length} bytes)。"
                    )
                payload = fh.read(length)
                fh.seek(4, os.SEEK_CUR)

                if ctype == b"tEXt":
                    sep = payload.find(b"\x00")
                    if sep > 0:
                        key = payload[:sep].decode("latin-1", errors="replace")
                        val = payload[sep + 1 :].decode("utf-8", errors="replace")
                        chunks[key] = val
                elif ctype == b"zTXt":
                    sep = payload.find(b"\x00")
                    if sep > 0 and sep + 2 <= len(payload) and payload[sep + 1] == 0:
                        key = payload[:sep].decode("latin-1", errors="replace")
                        try:
                            chunks[key] = _safe_zlib_decompress(payload[sep + 2 :]).decode("utf-8", errors="replace")
                        except zlib.error:
                            pass
                elif ctype == b"iTXt":
                    sep = payload.find(b"\x00")
                    if sep > 0 and sep + 3 <= len(payload):
                        key = payload[:sep].decode("utf-8", errors="replace")
                        comp_flag = payload[sep + 1]
                        comp_method = payload[sep + 2]
                        rest = payload[sep + 3 :]
                        lang_end = rest.find(b"\x00")
                        if lang_end >= 0:
                            rest = rest[lang_end + 1 :]
                            trans_end = rest.find(b"\x00")
                            if trans_end >= 0:
                                text_bytes = rest[trans_end + 1 :]
                                if comp_flag == 1:
                                    if comp_method != 0:
                                        continue
                                    try:
                                        text_bytes = _safe_zlib_decompress(text_bytes)
                                    except zlib.error:
                                        continue
                                chunks[key] = text_bytes.decode("utf-8", errors="replace")
    except OSError as exc:
        raise ComfyError(f"无法读取 PNG 文件 ({png_path}): {exc}") from exc
    return chunks


def _list_user_workflows(base_url: str) -> tuple[bool, list[str]]:
    """枚举服务端已存用户工作流列表，/api/userdata 不可用时自动降级到旧版 /userdata。"""
    for ep in ("/api/userdata?dir=workflows&recurse=true", "/userdata?dir=workflows&recurse=true"):
        st, data = http_json(base_url, ep, timeout=10.0, allow_status=(200, 404, 405))
        if st == 200 and isinstance(data, list):
            return True, [str(w) for w in data]
    return False, []


def fetch_user_workflow_raw(base_url: str, name: str) -> tuple[str, dict[str, Any]]:
    """读取服务端已存工作流（正确使用 %2F 编码路径，归一化 Windows 反斜杠，支持 BOM 与旧版路径降级）。"""
    cleaned = name.strip().replace("\\", "/").lstrip("/")
    if cleaned.lower().startswith("workflows/"):
        cleaned = cleaned[len("workflows/") :]

    candidates = [cleaned]
    if not cleaned.lower().endswith(".json"):
        candidates.append(cleaned + ".json")

    def try_fetch(rel_name: str) -> dict[str, Any] | None:
        norm_rel = rel_name.replace("\\", "/").lstrip("/")
        encoded = urllib.parse.quote(f"workflows/{norm_rel}", safe="")
        for prefix in ("/api/userdata/", "/userdata/"):
            status, _, raw = http_request(base_url, f"{prefix}{encoded}", timeout=15.0)
            if status == 200:
                if not raw:
                    raise ComfyError(f"工作流文件 '{norm_rel}' 内容为空 (HTTP 200)。")
                try:
                    text = raw.decode("utf-8-sig")
                except UnicodeDecodeError as exc:
                    raise ComfyError(f"工作流文件 '{norm_rel}' 编码损坏，无法按 UTF-8 解码: {exc}") from exc
                try:
                    doc = json.loads(text)
                except json.JSONDecodeError as exc:
                    raise ComfyError(f"工作流文件 '{norm_rel}' JSON 损坏 (HTTP 200): {exc}") from exc
                if not isinstance(doc, dict):
                    raise ComfyError(f"工作流文件 '{norm_rel}' 内容不是合法 JSON 对象 (HTTP 200)。")
                return doc
        return None

    for cand in candidates:
        doc = try_fetch(cand)
        if doc is not None:
            return cand, doc

    # 若直接名未命中，拉取列表做精确 basename / 大小写不敏感匹配（兼容 /userdata 降级与反斜杠归一化）
    supported, wf_list = _list_user_workflows(base_url)
    if supported and wf_list:
        norm_items = [str(w).replace("\\", "/").lstrip("/") for w in wf_list]
        target_lowers = {c.lower() for c in candidates}
        exact_ci = [w for w in norm_items if w.lower() in target_lowers]
        if len(exact_ci) == 1:
            doc = try_fetch(exact_ci[0])
            if doc is not None:
                return exact_ci[0], doc
        base_matches = [w for w in norm_items if w.rsplit("/", 1)[-1].lower() in target_lowers]
        if len(base_matches) == 1:
            doc = try_fetch(base_matches[0])
            if doc is not None:
                return base_matches[0], doc
        if len(base_matches) > 1:
            raise ComfyError(f"工作流名 '{name}' 命中多个文件，请指定完整相对路径: {base_matches[:8]}")
        # 提供模糊建议（先归一化反斜杠）
        cleaned_low = cleaned.lower()
        fuzzy = [w for w in norm_items if cleaned_low in w.lower()][:6]
        if fuzzy:
            raise ComfyError(f"未找到工作流 '{name}'，可能是以下文件之一: {fuzzy}")

    raise ComfyError(f"未在服务端读取到工作流 '{name}'，请先用 `workflows --url {base_url}` 查看准确名称。")


def process_read_workflow(
    base_url: str,
    name: str,
    *,
    out: str | None = None,
    to_api: str | None = None,
    auto_fix_paths: bool = False,
    show: bool = False,
) -> dict[str, Any]:
    resolved_name, doc = fetch_user_workflow_raw(base_url, name)
    is_ui = is_ui_workflow_format(doc)

    saved_raw = None
    if out:
        p = Path(out)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
        saved_raw = str(p.resolve())

    result: dict[str, Any] = {
        "url": base_url,
        "workflow_name": resolved_name,
        "format": "ui" if is_ui else "api",
        "saved_raw": saved_raw,
    }
    if is_ui:
        result["ui_node_count"] = len(doc.get("nodes", []))
        result["embedded_models"] = extract_models_from_ui_doc(doc)
    else:
        result["api_node_count"] = len(doc)

    if to_api:
        if is_ui:
            api_prompt, warnings = convert_ui_workflow_to_api(base_url, doc)
        else:
            api_prompt, warnings = copy.deepcopy(doc), []
        validation = validate_workflow_against_server(
            base_url, api_prompt, auto_fix_paths=auto_fix_paths
        )
        api_path = Path(to_api)
        api_path.parent.mkdir(parents=True, exist_ok=True)
        api_path.write_text(json.dumps(api_prompt, ensure_ascii=False, indent=2), encoding="utf-8")
        result["saved_api"] = str(api_path.resolve())
        result["api_node_count"] = len(api_prompt)
        result["convert_warnings"] = warnings
        result["validation"] = validation

    if show:
        result["content"] = doc

    return result


def cmd_workflows(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    if args.read:
        return process_read_workflow(
            base_url,
            args.read,
            out=args.out,
            to_api=args.to_api,
            auto_fix_paths=args.auto_fix_paths,
            show=args.show or (not args.out and not args.to_api),
        )

    supported, items = _list_user_workflows(base_url)
    if not supported:
        return {
            "url": base_url,
            "supported": False,
            "note": "当前 ComfyUI 版本不支持 /api/userdata 与 /userdata 枚举接口，请直接读取本地磁盘工作流文件。",
            "workflows": [],
        }
    kw = (args.filter or "").replace("\\", "/").lower().strip()
    if kw:
        items = [x for x in items if kw in str(x).replace("\\", "/").lower()]
    return {
        "url": base_url,
        "supported": True,
        "total": len(items),
        "workflows": items[: max(1, int(args.limit))],
    }


def cmd_read_workflow(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    return process_read_workflow(
        base_url,
        args.name,
        out=args.out,
        to_api=args.to_api,
        auto_fix_paths=args.auto_fix_paths,
        show=args.show or (not args.out and not args.to_api),
    )


def cmd_templates(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    status, idx = http_json(
        base_url, "/templates/index.json", timeout=15.0, allow_status=(200, 404, 405)
    )
    if status != 200 or not isinstance(idx, list):
        st2, custom = http_json(
            base_url, "/api/workflow_templates", timeout=10.0, allow_status=(200, 404, 405)
        )
        return {
            "url": base_url,
            "official_supported": False,
            "note": (
                f"当前 ComfyUI 服务未提供官方模板索引 (/templates/index.json 返回 HTTP {status})，"
                "可能是旧版前端或精简部署；可查看 custom_node_templates、本地工作流 (`workflows`) 或社区 UI JSON (`ui-to-api`)。"
            ),
            "custom_node_templates": custom if st2 == 200 else {},
        }

    kw_tokens = [t for t in re.split(r"\s+", (args.filter or "").lower().strip()) if t]
    cat_kw = (args.category or "").lower().strip()
    categories_summary: list[dict[str, Any]] = []
    matches: list[dict[str, Any]] = []

    for cat in idx:
        if not isinstance(cat, dict):
            continue
        cat_title = str(cat.get("title", ""))
        cat_type = str(cat.get("type", ""))
        tpls = cat.get("templates", [])
        if not isinstance(tpls, list):
            continue
        categories_summary.append({"title": cat_title, "type": cat_type, "count": len(tpls)})
        if cat_kw and cat_kw not in cat_title.lower() and cat_kw not in cat_type.lower():
            continue
        for t in tpls:
            if not isinstance(t, dict) or not t.get("name"):
                continue
            tname = str(t.get("name", ""))
            tags = t.get("tags") or []
            is_cloud_api = tname.startswith("api_") or any(str(x).upper() == "API" for x in tags)
            if args.local_only and is_cloud_api:
                continue
            haystack = " ".join(
                [
                    tname,
                    str(t.get("title", "")),
                    str(t.get("description", "")),
                    " ".join(str(x) for x in (t.get("models") or [])),
                    " ".join(str(x) for x in tags),
                    cat_title,
                ]
            ).lower()
            if kw_tokens and not all(tok in haystack for tok in kw_tokens):
                continue
            matches.append(
                {
                    "name": tname,
                    "title": t.get("title"),
                    "category": cat_title,
                    "media_type": t.get("mediaType") or cat_type,
                    "is_cloud_api": is_cloud_api,
                    "models": t.get("models") or [],
                    "tags": tags,
                    "vram_gb": round(t["vram"] / (1024**3), 1)
                    if isinstance(t.get("vram"), (int, float)) and t["vram"] > 0
                    else None,
                    "description": str(t.get("description", ""))[:160],
                }
            )

    return {
        "url": base_url,
        "official_supported": True,
        "categories": categories_summary,
        "total_matches": len(matches),
        "returned": min(len(matches), args.limit),
        "templates": matches[: args.limit],
    }


def cmd_fetch_template(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    name = args.name.removesuffix(".json")
    status, ui_doc = http_json(
        base_url,
        f"/templates/{urllib.parse.quote(name, safe='')}.json",
        timeout=15.0,
        allow_status=(200, 404, 405),
    )
    if status in (404, 405) or not isinstance(ui_doc, dict):
        idx_st = 0
        try:
            idx_st, _, _ = http_request(base_url, "/templates/index.json", method="HEAD", timeout=5.0)
            if idx_st == 405:
                idx_st, _, _ = http_request(base_url, "/templates/index.json", method="GET", timeout=5.0)
        except ComfyError:
            idx_st = 0
        if idx_st != 200:
            raise ComfyError(
                f"当前 ComfyUI 服务不支持官方模板接口 (/templates/index.json 返回 HTTP {idx_st or 'N/A'})，"
                f"无法拉取模板 '{name}'；请改用本地工作流 (`workflows`) 或外部 UI JSON (`ui-to-api`)。"
            )
        raise ComfyError(f"未找到官方模板 '{name}'，请先用 `templates --filter <词>` 查询准确模板名。")

    saved_ui = None
    if args.out:
        p = Path(args.out)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(ui_doc, ensure_ascii=False, indent=2), encoding="utf-8")
        saved_ui = str(p.resolve())

    embedded_models = extract_models_from_ui_doc(ui_doc)

    # 按目录检查本地已安装模型，/api/models/{folder} 不可用时降级到对应 Loader 的 /object_info/{cls}
    installed_by_dir: dict[str, set[str]] = {}
    for folder in {str(m.get("directory", "")).strip() for m in embedded_models if m.get("directory")}:
        folder_set: set[str] = set()
        st, flist = http_json(
            base_url,
            f"/api/models/{urllib.parse.quote(folder, safe='')}",
            timeout=10.0,
            allow_status=(200, 404, 405),
        )
        if st == 200 and isinstance(flist, list):
            for fn in flist:
                folder_set.add(str(fn).replace("\\", "/").rsplit("/", 1)[-1].lower())
        elif st in (404, 405):
            for cls_name, field_name in MODEL_FOLDER_LOADER_FALLBACK.get(folder.lower(), []):
                lst, linfo = http_json(
                    base_url,
                    f"/object_info/{urllib.parse.quote(cls_name, safe='')}",
                    timeout=10.0,
                    allow_status=(200, 404, 405),
                )
                if lst == 200 and isinstance(linfo, dict) and cls_name in linfo:
                    inp = linfo[cls_name].get("input") or {}
                    spec = (inp.get("required") or {}).get(field_name) or (inp.get("optional") or {}).get(field_name)
                    for fn in extract_combo_options(spec) or []:
                        folder_set.add(str(fn).replace("\\", "/").rsplit("/", 1)[-1].lower())
        installed_by_dir[folder] = folder_set

    for m in embedded_models:
        folder = str(m.get("directory", "")).strip()
        base_name = str(m.get("name", "")).replace("\\", "/").rsplit("/", 1)[-1].lower()
        if folder:
            m["installed_locally"] = base_name in installed_by_dir.get(folder, set())
        else:
            m["installed_locally"] = any(base_name in s for s in installed_by_dir.values())

    result: dict[str, Any] = {
        "url": base_url,
        "template": name,
        "saved_ui": saved_ui,
        "required_models": embedded_models,
    }

    if args.to_api:
        api_prompt, warnings = convert_ui_workflow_to_api(base_url, ui_doc)
        validation = validate_workflow_against_server(
            base_url, api_prompt, auto_fix_paths=args.auto_fix_paths
        )
        api_path = Path(args.to_api)
        api_path.parent.mkdir(parents=True, exist_ok=True)
        api_path.write_text(json.dumps(api_prompt, ensure_ascii=False, indent=2), encoding="utf-8")
        result["saved_api"] = str(api_path.resolve())
        result["api_node_count"] = len(api_prompt)
        result["convert_warnings"] = warnings
        result["validation"] = validation

    return result


def cmd_ui_to_api(args: argparse.Namespace) -> dict[str, Any]:
    try:
        raw_text = Path(args.ui_workflow).read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise ComfyError(f"无法读取 UI 工作流文件 ({args.ui_workflow}): {exc}") from exc
    try:
        ui_doc = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise ComfyError(f"UI 工作流文件不是合法 JSON ({args.ui_workflow}): {exc}") from exc

    offline = bool(getattr(args, "offline", False))
    models_dir = getattr(args, "models_dir", None)
    comfy_root = getattr(args, "comfy_root", None)
    online_error: str | None = None

    if not offline:
        try:
            base_url = resolve_base_url(args.url)
            api_prompt, warnings = convert_ui_workflow_to_api(base_url, ui_doc)
            validation = validate_workflow_against_server(
                base_url, api_prompt, auto_fix_paths=args.auto_fix_paths
            )
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(api_prompt, ensure_ascii=False, indent=2), encoding="utf-8")
            return {
                "url": base_url,
                "saved_api": str(out_path.resolve()),
                "api_node_count": len(api_prompt),
                "embedded_models": extract_models_from_ui_doc(ui_doc),
                "convert_warnings": warnings,
                "validation": validation,
            }
        except ComfyError as exc:
            if _is_offline_fallback_error(exc):
                online_error = str(exc)
            else:
                raise

    api_prompt, warnings = convert_ui_workflow_to_api_offline(ui_doc)
    validation = validate_workflow_offline(
        api_prompt,
        models_dir=models_dir,
        comfy_root=comfy_root,
        auto_fix_paths=args.auto_fix_paths,
    )
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(api_prompt, ensure_ascii=False, indent=2), encoding="utf-8")
    out_dict: dict[str, Any] = {
        "mode": "offline_structural",
        "online": False,
        "saved_api": str(out_path.resolve()),
        "api_node_count": len(api_prompt),
        "embedded_models": extract_models_from_ui_doc(ui_doc),
        "convert_warnings": warnings,
        "validation": validation,
    }
    if online_error:
        out_dict["online_error"] = online_error
    return out_dict


def cmd_extract_png(args: argparse.Namespace) -> dict[str, Any]:
    chunks = extract_png_text_chunks(args.png)
    has_prompt = "prompt" in chunks
    has_workflow = "workflow" in chunks

    prompt_obj: dict[str, Any] | None = None
    prompt_err: str | None = None
    if has_prompt:
        try:
            cand = json.loads(chunks["prompt"])
            if isinstance(cand, dict) and cand:
                prompt_obj = cand
            else:
                prompt_err = "prompt 块不是非空 JSON 对象"
        except json.JSONDecodeError as exc:
            prompt_err = f"prompt 块 JSON 解析失败: {exc}"

    if prompt_obj is not None:
        saved_to = None
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(prompt_obj, ensure_ascii=False, indent=2), encoding="utf-8")
            saved_to = str(out_path.resolve())
        node_summary = [
            {"id": nid, "class_type": n.get("class_type")}
            for nid, n in prompt_obj.items()
            if isinstance(n, dict)
        ]
        return {
            "ok": True,
            "file": str(Path(args.png).resolve()),
            "format": "api",
            "extracted_chunk": "prompt",
            "has_prompt": True,
            "has_workflow": has_workflow,
            "node_count": len(node_summary),
            "nodes": node_summary,
            "saved_to": saved_to,
        }

    # 无有效 API prompt 时，尝试回退提取有效 JSON dict 的 UI workflow 块
    workflow_obj: dict[str, Any] | None = None
    if has_workflow:
        try:
            cand_wf = json.loads(chunks["workflow"])
            if isinstance(cand_wf, dict) and cand_wf:
                workflow_obj = cand_wf
        except json.JSONDecodeError:
            pass

    if workflow_obj is not None:
        saved_to = None
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(workflow_obj, ensure_ascii=False, indent=2), encoding="utf-8")
            saved_to = str(out_path.resolve())
        ui_nodes = workflow_obj.get("nodes")
        note = "该 PNG 不包含有效 API prompt 块，已提取 UI 格式 workflow 块；请用 `comfy_ctl.py ui-to-api <文件> --out wf.api.json` 转换后再执行。"
        if prompt_err:
            note += f"（原 prompt 块无效：{prompt_err}）"
        return {
            "ok": True,
            "file": str(Path(args.png).resolve()),
            "format": "ui",
            "extracted_chunk": "workflow",
            "has_prompt": has_prompt,
            "has_workflow": True,
            "ui_node_count": len(ui_nodes) if isinstance(ui_nodes, list) else None,
            "saved_to": saved_to,
            "note": note,
        }

    note = "该 PNG 不包含有效 ComfyUI prompt 或 workflow 元数据（可能经过二次压缩或非 ComfyUI 直接输出）。"
    if prompt_err:
        note += f"（{prompt_err}）"
    return {
        "ok": False,
        "file": str(Path(args.png).resolve()),
        "has_prompt": has_prompt,
        "has_workflow": has_workflow,
        "available_chunks": sorted(chunks.keys()),
        "note": note,
    }
