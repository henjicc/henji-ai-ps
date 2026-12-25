"""工作流参数覆写、随机种子、产物轮询下载、队列管理与三级原子取消执行引擎。"""

from __future__ import annotations

import argparse
import copy
import json
import random
import re
import time
import urllib.parse
import uuid
from pathlib import Path
from typing import Any

from ctl_constants import ComfyError, SEED_FIELD_NAMES
from ctl_http_client import http_json, http_request, resolve_base_url, upload_file
from ctl_schema_and_matching import (
    extract_combo_options,
    fetch_schemas,
    is_link_value,
    load_api_workflow,
    resolve_schema_field_spec,
    validate_workflow_against_server,
)
from ctl_hardware_and_bridge import _henjicc_http_json


def _reject_json_constant(val: str) -> Any:
    raise ValueError(f"不允许非标准 JSON 常量: {val}")


def parse_typed_value(raw: str) -> Any:
    try:
        return json.loads(raw, parse_constant=_reject_json_constant)
    except (json.JSONDecodeError, ValueError):
        return raw


def apply_patch(workflow: dict[str, Any], expr: str, *, force_str: bool = False) -> tuple[str, str]:
    if "=" not in expr or "." not in expr.split("=", 1)[0]:
        raise ComfyError(f"--set 格式错误 '{expr}'，应为 <节点ID>.<字段>=<值>。")
    left, raw_val = expr.split("=", 1)
    node_id, field = left.split(".", 1)
    if not node_id.strip() or not field.strip():
        raise ComfyError(f"--set 节点 ID 或字段名不能为空: '{expr}'。")
    if node_id not in workflow or not isinstance(workflow[node_id], dict):
        raise ComfyError(f"工作流中不存在节点 ID '{node_id}'。")
    if not isinstance(workflow[node_id].get("inputs"), dict):
        workflow[node_id]["inputs"] = {}
    workflow[node_id]["inputs"][field] = raw_val if force_str else parse_typed_value(raw_val)
    return node_id, field


def _is_seed_field_name(field_name: str) -> bool:
    return field_name in SEED_FIELD_NAMES or field_name.rsplit(".", 1)[-1] in SEED_FIELD_NAMES


def _random_seed_for_spec(spec: Any) -> int:
    lo, hi = 1, 2**31 - 1
    if isinstance(spec, list) and len(spec) >= 2 and isinstance(spec[1], dict):
        s_min = spec[1].get("min")
        s_max = spec[1].get("max")
        if isinstance(s_min, (int, float)) and not isinstance(s_min, bool):
            lo = max(lo, int(s_min)) if int(s_min) > 0 else max(0, int(s_min))
            if lo == 0 and (not isinstance(s_max, (int, float)) or int(s_max) >= 1):
                lo = 1
        if isinstance(s_max, (int, float)) and not isinstance(s_max, bool):
            hi = min(hi, int(s_max))
        if lo > hi and isinstance(s_min, (int, float)) and isinstance(s_max, (int, float)):
            lo, hi = int(s_min), int(s_max)
    if lo > hi:
        lo = hi
    return random.randint(lo, hi)


def randomize_seeds(
    workflow: dict[str, Any],
    explicit_fields: set[tuple[str, str]],
    *,
    schemas: dict[str, Any] | None = None,
) -> list[str]:
    touched: list[str] = []
    touched_set: set[tuple[str, str]] = set()
    schema_map = schemas or {}

    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        node_schema = schema_map.get(str(node.get("class_type", "")))

        for field, val in list(inputs.items()):
            if not _is_seed_field_name(field):
                continue
            if (node_id, field) in explicit_fields:
                continue

            # 1) 直接纯 int 种子字段（严格排除 bool 与 float）
            if isinstance(val, int) and not isinstance(val, bool):
                spec = resolve_schema_field_spec(node_schema, inputs, field) if node_schema else None
                inputs[field] = _random_seed_for_spec(spec)
                touched.append(f"{node_id}.{field}")
                touched_set.add((node_id, field))
                continue

            # 2) 通过 PrimitiveInt 间接供种
            if is_link_value(val):
                src_id = str(val[0])
                src_node = workflow.get(src_id)
                if (
                    isinstance(src_node, dict)
                    and src_node.get("class_type") == "PrimitiveInt"
                    and isinstance(src_node.get("inputs"), dict)
                    and (src_id, "value") not in explicit_fields
                    and (src_id, "value") not in touched_set
                ):
                    pv = src_node["inputs"].get("value")
                    if isinstance(pv, int) and not isinstance(pv, bool):
                        # 同时参考下游种子字段与 PrimitiveInt 自身 schema 范围
                        dst_spec = resolve_schema_field_spec(node_schema, inputs, field) if node_schema else None
                        src_schema = schema_map.get("PrimitiveInt")
                        src_spec = resolve_schema_field_spec(src_schema, src_node["inputs"], "value") if src_schema else None
                        src_node["inputs"]["value"] = _random_seed_for_spec(dst_spec or src_spec)
                        touched.append(f"{src_id}.value")
                        touched_set.add((src_id, "value"))
    return touched


def rewrite_save_to_preview(workflow: dict[str, Any]) -> int:
    count = 0
    for node in workflow.values():
        if node.get("class_type") == "SaveImage":
            node["class_type"] = "PreviewImage"
            inputs = node.get("inputs")
            if isinstance(inputs, dict):
                inputs.pop("filename_prefix", None)
            count += 1
    return count


def _classify_history_terminal(history_entry: dict[str, Any]) -> tuple[str, dict[str, Any] | None]:
    """判定 /history 条目状态，返回 (state, detail)：
    state 取值：'error' | 'interrupted' | 'incomplete' | 'success'。
    """
    status = history_entry.get("status")
    if not isinstance(status, dict):
        return "success", None
    messages = status.get("messages") if isinstance(status.get("messages"), list) else []

    if status.get("status_str") == "error":
        for msg in messages:
            if isinstance(msg, list) and len(msg) >= 2 and msg[0] == "execution_error":
                return "error", msg[1] if isinstance(msg[1], dict) else {"raw": msg[1]}
        return "error", {"status": status}

    for msg in messages:
        if isinstance(msg, list) and len(msg) >= 1 and msg[0] == "execution_error":
            return "error", msg[1] if len(msg) >= 2 and isinstance(msg[1], dict) else {"raw": msg[1] if len(msg) >= 2 else None}

    if status.get("status_str") == "interrupted":
        for msg in messages:
            if isinstance(msg, list) and len(msg) >= 2 and msg[0] == "execution_interrupted":
                return "interrupted", msg[1] if isinstance(msg[1], dict) else {"raw": msg[1]}
        return "interrupted", {"status": status}

    for msg in messages:
        if isinstance(msg, list) and len(msg) >= 1 and msg[0] == "execution_interrupted":
            return "interrupted", msg[1] if len(msg) >= 2 and isinstance(msg[1], dict) else {"status": status}

    if status.get("completed") is False:
        return "incomplete", {"status": status}

    return "success", None


def extract_execution_error(history_entry: dict[str, Any]) -> dict[str, Any] | None:
    state, detail = _classify_history_terminal(history_entry)
    return detail if state == "error" else None


_WINDOWS_RESERVED_STEMS = {
    "CON", "PRN", "AUX", "NUL",
    *{f"COM{i}" for i in range(1, 10)},
    *{f"LPT{i}" for i in range(1, 10)},
}


def _sanitize_output_filename(raw_filename: str) -> str:
    """防路径穿越并清理非法文件名字符，仅返回安全的单段文件名。"""
    if not isinstance(raw_filename, str) or not raw_filename.strip():
        raise ComfyError("产物文件名为空，拒绝写入。")
    parts = [p for p in re.split(r"[/\\]+", raw_filename.strip()) if p]
    if not parts or any(p == ".." for p in parts):
        raise ComfyError(f"非法产物文件名（拒绝路径穿越）: {raw_filename!r}")
    leaf = parts[-1]
    if leaf in ("", ".", ".."):
        raise ComfyError(f"非法产物文件名: {raw_filename!r}")
    safe = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", leaf).strip(" .")
    if safe in ("", ".", ".."):
        raise ComfyError(f"非法产物文件名（净化后为空）: {raw_filename!r}")
    stem = Path(safe).stem.upper()
    if stem in _WINDOWS_RESERVED_STEMS:
        safe = f"_{safe}"
    return safe


def _collect_output_artifacts(node_out: Any) -> list[dict[str, str]]:
    """递归扫描节点 outputs（含 node_out['ui'] 及任意列表字段）中含非空 filename 的产物项。"""
    found: list[dict[str, str]] = []

    def walk(obj: Any) -> None:
        if isinstance(obj, dict):
            fn = obj.get("filename")
            if isinstance(fn, str) and fn.strip():
                found.append(
                    {
                        "filename": fn.strip(),
                        "subfolder": str(obj.get("subfolder") or ""),
                        "type": str(obj.get("type") or "output"),
                    }
                )
            for v in obj.values():
                if isinstance(v, (dict, list)):
                    walk(v)
        elif isinstance(obj, list):
            for elem in obj:
                if isinstance(elem, (dict, list)):
                    walk(elem)

    walk(node_out)
    return found


def _prompt_in_queue(queue_obj: Any, prompt_id: str) -> bool:
    if not isinstance(queue_obj, dict):
        return False
    for key in ("queue_running", "queue_pending"):
        items = queue_obj.get(key)
        if isinstance(items, list):
            for item in items:
                if isinstance(item, list) and len(item) >= 2 and str(item[1]) == prompt_id:
                    return True
    return False


def wait_and_download(
    base_url: str,
    prompt_id: str,
    out_dir_str: str,
    *,
    poll_interval: float = 1.5,
    timeout: float = 600.0,
) -> dict[str, Any]:
    started = time.monotonic()
    deadline = started + max(0.0, timeout)
    entry: dict[str, Any] | None = None
    missing_from_server_count = 0
    transient_err_count = 0
    max_transient_retries = 5

    while True:
        try:
            st_h, hist = http_json(
                base_url,
                f"/history/{urllib.parse.quote(prompt_id, safe='')}",
                timeout=15.0,
                allow_status=(200, 502, 503, 504),
            )
            if st_h in (502, 503, 504):
                raise ComfyError(f"HTTP {st_h} 瞬时网关错误")
            if not isinstance(hist, dict):
                raise ComfyError(f"/history 返回格式异常: {str(hist)[:200]}")
            transient_err_count = 0
        except ComfyError:
            transient_err_count += 1
            if transient_err_count > max_transient_retries or time.monotonic() >= deadline:
                raise
            time.sleep(min(poll_interval, max(0.2, deadline - time.monotonic())))
            continue

        if prompt_id in hist:
            cand = hist[prompt_id]
            if not isinstance(cand, dict):
                raise ComfyError(f"/history[{prompt_id}] 返回格式异常: {cand!r}")
            state, detail = _classify_history_terminal(cand)
            if state == "incomplete":
                # completed == False 且无明确中断/错误事件时，先核查队列是否仍在执行
                st_q, q_obj = http_json(
                    base_url, "/queue", timeout=10.0, allow_status=(200, 502, 503, 504)
                )
                if st_q == 200 and isinstance(q_obj, dict) and _prompt_in_queue(q_obj, prompt_id):
                    if time.monotonic() >= deadline:
                        break
                    time.sleep(min(poll_interval, max(0.0, deadline - time.monotonic())))
                    continue
                return {
                    "url": base_url,
                    "status": "interrupted",
                    "prompt_id": prompt_id,
                    "elapsed_s": round(time.monotonic() - started, 2),
                    "reason": "completed_false",
                    "detail": detail,
                }
            entry = cand
            break

        # 未出现在 /history：复核 /queue，连续 3 次双无则提前报错退出
        try:
            st_q, q_obj = http_json(
                base_url, "/queue", timeout=10.0, allow_status=(200, 502, 503, 504)
            )
            if st_q == 200:
                if not isinstance(q_obj, dict):
                    raise ComfyError(f"/queue 返回格式异常: {str(q_obj)[:200]}")
                if _prompt_in_queue(q_obj, prompt_id):
                    missing_from_server_count = 0
                else:
                    missing_from_server_count += 1
                    if missing_from_server_count >= 3:
                        raise ComfyError(
                            f"任务 {prompt_id} 连续 {missing_from_server_count} 次既不在 /history 也不在 /queue 中，可能已被取消或服务已重启。"
                        )
        except ComfyError as exc:
            if "既不在 /history 也不在 /queue" in str(exc):
                raise

        if time.monotonic() >= deadline:
            break
        time.sleep(min(poll_interval, max(0.0, deadline - time.monotonic())))

    if entry is None:
        raise ComfyError(f"等待任务超时 ({timeout}s): prompt_id={prompt_id}")

    state, detail = _classify_history_terminal(entry)
    if state == "error":
        return {
            "url": base_url,
            "status": "error",
            "prompt_id": prompt_id,
            "elapsed_s": round(time.monotonic() - started, 2),
            "error": detail,
        }
    if state == "interrupted":
        return {
            "url": base_url,
            "status": "interrupted",
            "prompt_id": prompt_id,
            "elapsed_s": round(time.monotonic() - started, 2),
            "detail": detail,
        }

    out_dir = Path(out_dir_str)
    out_dir.mkdir(parents=True, exist_ok=True)
    out_root = out_dir.resolve()
    saved_files: list[str] = []
    seen_artifacts: set[tuple[str, str, str]] = set()
    outputs = entry.get("outputs", {})
    if isinstance(outputs, dict):
        for node_id, node_out in outputs.items():
            if not isinstance(node_out, dict):
                continue
            artifacts = _collect_output_artifacts(node_out)
            safe_nid = re.sub(r"[^a-zA-Z0-9_-]", "_", str(node_id)) or "node"
            for item in artifacts:
                dedup_key = (item["type"], item["subfolder"], item["filename"])
                if dedup_key in seen_artifacts:
                    continue
                seen_artifacts.add(dedup_key)

                safe_name = _sanitize_output_filename(item["filename"])
                qs = urllib.parse.urlencode(
                    {
                        "filename": item["filename"],
                        "subfolder": item["subfolder"],
                        "type": item["type"],
                    }
                )
                dl_status, _, raw = http_request(base_url, f"/view?{qs}", timeout=180.0)
                if dl_status != 200:
                    raise ComfyError(f"下载结果文件失败 {item['filename']} (HTTP {dl_status})")

                target = out_root / safe_name
                stem = target.stem
                suffix = target.suffix
                seq = 1
                while target.exists():
                    target = out_root / f"{stem}_{safe_nid}_{seq}{suffix}"
                    seq += 1

                if not target.resolve().is_relative_to(out_root):
                    raise ComfyError(f"目标落盘路径越界，已拦截: {target}")

                tmp_file = out_root / f".{target.name}.{uuid.uuid4().hex[:8]}.tmp"
                if not tmp_file.resolve().is_relative_to(out_root):
                    raise ComfyError(f"临时落盘路径越界，已拦截: {tmp_file}")
                try:
                    tmp_file.write_bytes(raw)
                    tmp_file.replace(target)
                except OSError as exc:
                    tmp_file.unlink(missing_ok=True)
                    raise ComfyError(f"写入产物文件失败 ({target}): {exc}") from exc
                saved_files.append(str(target.resolve()))

    return {
        "url": base_url,
        "status": "success",
        "prompt_id": prompt_id,
        "elapsed_s": round(time.monotonic() - started, 2),
        "saved_files": saved_files,
    }


def cmd_upload(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    res = upload_file(base_url, args.file, subfolder=args.subfolder, overwrite=not args.no_overwrite)
    return {"url": base_url, **res}


def cmd_queue(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    _, queue = http_json(base_url, "/queue", timeout=10.0)
    if not isinstance(queue, dict):
        raise ComfyError(f"/queue 返回格式异常: {str(queue)[:200]}")
    running = [item[1] for item in queue.get("queue_running", []) if isinstance(item, list) and len(item) >= 2]
    pending = [item[1] for item in queue.get("queue_pending", []) if isinstance(item, list) and len(item) >= 2]
    return {
        "url": base_url,
        "running_count": len(running),
        "pending_count": len(pending),
        "running_ids": running,
        "pending_ids": pending,
    }


def cmd_free(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    http_json(
        base_url,
        "/free",
        method="POST",
        json_body={"unload_models": not args.keep_models, "free_memory": True},
        timeout=30.0,
    )
    return {"url": base_url, "freed": True, "unloaded_models": not args.keep_models}


def cancel_prompt_safely(base_url: str, prompt_id: str) -> dict[str, Any]:
    # Tier 0: 可选 ComfyUI-Henjicc Bridge 原子取消（未安装时 404 静默降级到原生接口）
    try:
        h_status, h_body = _henjicc_http_json(
            base_url,
            f"/henjicc/ps/jobs/{urllib.parse.quote(prompt_id, safe='')}/cancel",
            method="POST",
            json_body={},
            timeout=5.0,
            allow_status=(200, 204, 400, 401, 403, 404, 405, 409, 500, 501),
        )
        if h_status == 204:
            return {"cancelled": True, "method": "henjicc_atomic_cancel", "prompt_id": prompt_id}
        if h_status == 200:
            if h_body is None or (
                isinstance(h_body, dict)
                and h_body.get("cancelled") is not False
                and "error" not in h_body
            ):
                return {"cancelled": True, "method": "henjicc_atomic_cancel", "prompt_id": prompt_id}
    except ComfyError:
        pass

    # Tier 1: 新版 ComfyUI 原生 Jobs API
    status, body = http_json(
        base_url,
        f"/api/jobs/{urllib.parse.quote(prompt_id, safe='')}/cancel",
        method="POST",
        json_body={},
        timeout=8.0,
        allow_status=(200, 204, 400, 404, 405, 409, 500, 501),
    )
    if status == 204:
        return {"cancelled": True, "method": "jobs_api", "prompt_id": prompt_id}
    if status == 200:
        if not (isinstance(body, dict) and body.get("cancelled") is False):
            return {"cancelled": True, "method": "jobs_api", "prompt_id": prompt_id}

    # Tier 2: 原生 /queue 删除 + TOCTOU 二次复核 + 定向 /interrupt
    _, q = http_json(base_url, "/queue", timeout=8.0)
    if not isinstance(q, dict):
        raise ComfyError(f"/queue 返回格式异常: {str(q)[:200]}")
    running = {item[1] for item in q.get("queue_running", []) if isinstance(item, list) and len(item) >= 2}
    pending = {item[1] for item in q.get("queue_pending", []) if isinstance(item, list) and len(item) >= 2}

    if prompt_id in pending:
        http_json(base_url, "/queue", method="POST", json_body={"delete": [prompt_id]}, timeout=8.0)
        _, q2 = http_json(base_url, "/queue", timeout=8.0)
        if not isinstance(q2, dict):
            raise ComfyError(f"/queue 复核返回格式异常: {str(q2)[:200]}")
        running2 = {item[1] for item in q2.get("queue_running", []) if isinstance(item, list) and len(item) >= 2}
        if prompt_id in running2:
            http_json(base_url, "/interrupt", method="POST", json_body={"prompt_id": prompt_id}, timeout=8.0)
            return {"cancelled": True, "method": "queue_delete_then_interrupt", "prompt_id": prompt_id}
        return {"cancelled": True, "method": "queue_delete", "prompt_id": prompt_id}

    if prompt_id in running:
        http_json(base_url, "/interrupt", method="POST", json_body={"prompt_id": prompt_id}, timeout=8.0)
        return {"cancelled": True, "method": "targeted_interrupt", "prompt_id": prompt_id}

    return {"cancelled": False, "method": "not_found", "prompt_id": prompt_id}


def cmd_cancel(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    res = cancel_prompt_safely(base_url, args.prompt_id)
    res["url"] = base_url
    return res


def cmd_wait(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    return wait_and_download(
        base_url,
        args.prompt_id,
        args.out_dir,
        poll_interval=args.poll_interval,
        timeout=args.timeout,
    )


def _align_uploaded_separator(
    base_url: str,
    workflow: dict[str, Any],
    uploaded_records: list[dict[str, str]],
) -> None:
    """对齐 --upload 注入路径与服务端 COMBO 列表（如 LoadImage 在 Windows 下返回反斜杠子目录）。"""
    if not uploaded_records:
        return
    target_classes = sorted(
        {
            str(workflow[rec["node_id"]].get("class_type", ""))
            for rec in uploaded_records
            if rec.get("node_id") in workflow and workflow[rec["node_id"]].get("class_type")
        }
    )
    if not target_classes:
        return
    try:
        schemas = fetch_schemas(base_url, target_classes)
    except ComfyError:
        return
    for rec in uploaded_records:
        nid = rec["node_id"]
        field = rec["field"]
        spath = rec["server_path"]
        node = workflow.get(nid)
        if not isinstance(node, dict) or not isinstance(node.get("inputs"), dict):
            continue
        schema = schemas.get(str(node.get("class_type", "")))
        if not schema:
            continue
        spec = resolve_schema_field_spec(schema, node["inputs"], field)
        opts = extract_combo_options(spec)
        if not opts or spath in opts:
            continue
        norm_sp = spath.replace("\\", "/")
        exact_sep_matches = [o for o in opts if o.replace("\\", "/") == norm_sp]
        if len(exact_sep_matches) == 1:
            node["inputs"][field] = exact_sep_matches[0]
            rec["server_path"] = exact_sep_matches[0]


def cmd_run(args: argparse.Namespace) -> dict[str, Any]:
    base_url = resolve_base_url(args.url)
    workflow = copy.deepcopy(load_api_workflow(args.workflow))

    explicit_fields: set[tuple[str, str]] = set()
    ordered_patches = getattr(args, "patches", None)
    if ordered_patches:
        for force_str, expr in ordered_patches:
            n, f = apply_patch(workflow, expr, force_str=force_str)
            explicit_fields.add((n, f))
    else:
        for expr in getattr(args, "set", None) or []:
            n, f = apply_patch(workflow, expr, force_str=False)
            explicit_fields.add((n, f))
        for expr in getattr(args, "set_str", None) or []:
            n, f = apply_patch(workflow, expr, force_str=True)
            explicit_fields.add((n, f))

    uploaded: list[dict[str, str]] = []
    upload_cache: dict[str, str] = {}
    for expr in args.upload or []:
        if "=" not in expr or "." not in expr.split("=", 1)[0]:
            raise ComfyError(f"--upload 格式错误 '{expr}'，应为 <节点ID>.<字段>=<本地文件>。")
        left, local_path = expr.split("=", 1)
        node_id, field = left.split(".", 1)
        if not node_id.strip() or not field.strip():
            raise ComfyError(f"--upload 节点 ID 或字段名不能为空: '{expr}'。")
        if node_id not in workflow or not isinstance(workflow[node_id], dict):
            raise ComfyError(f"工作流中不存在节点 ID '{node_id}'。")
        if not isinstance(workflow[node_id].get("inputs"), dict):
            workflow[node_id]["inputs"] = {}

        abs_key = str(Path(local_path).resolve())
        if abs_key in upload_cache:
            server_path = upload_cache[abs_key]
        else:
            # 多图上传禁用 overwrite，防不同目录同名文件（如 shotA/frame.png 与 shotB/frame.png）互相覆盖
            up = upload_file(base_url, local_path, overwrite=False)
            server_path = up["server_path"]
            upload_cache[abs_key] = server_path
        workflow[node_id]["inputs"][field] = server_path
        uploaded.append(
            {"target": left, "node_id": node_id, "field": field, "local": local_path, "server_path": server_path}
        )

    if uploaded:
        _align_uploaded_separator(base_url, workflow, uploaded)

    randomized: list[str] = []
    if args.random_seed:
        seed_classes = sorted(
            {
                str(n.get("class_type", ""))
                for n in workflow.values()
                if isinstance(n, dict)
                and n.get("class_type")
                and (
                    n.get("class_type") == "PrimitiveInt"
                    or (
                        isinstance(n.get("inputs"), dict)
                        and any(_is_seed_field_name(k) for k in n["inputs"])
                    )
                )
            }
        )
        seed_schemas = fetch_schemas(base_url, seed_classes) if seed_classes else {}
        randomized = randomize_seeds(workflow, explicit_fields, schemas=seed_schemas)

    rewritten_saves = rewrite_save_to_preview(workflow) if args.no_save else 0

    auto_fixed: list[dict[str, Any]] = []
    if not args.skip_validate:
        report = validate_workflow_against_server(
            base_url, workflow, auto_fix_paths=args.auto_fix_paths
        )
        auto_fixed = report.get("auto_fixed", [])
        if not report["valid"]:
            raise ComfyError(f"预检未通过: {json.dumps(report, ensure_ascii=False)}")

    if args.free_before:
        _, q = http_json(base_url, "/queue", timeout=8.0)
        if not isinstance(q, dict):
            raise ComfyError(f"/queue 返回格式异常: {str(q)[:200]}")
        if not q.get("queue_running") and not q.get("queue_pending"):
            http_json(
                base_url,
                "/free",
                method="POST",
                json_body={"unload_models": True, "free_memory": True},
                timeout=20.0,
            )

    requested_prompt_id = str(uuid.uuid4())
    client_id = f"comfy-ctl-{uuid.uuid4().hex[:8]}"
    try:
        status, res = http_json(
            base_url,
            "/prompt",
            method="POST",
            json_body={
                "prompt": workflow,
                "client_id": client_id,
                "prompt_id": requested_prompt_id,
            },
            timeout=30.0,
            allow_status=(200, 400),
        )
    except ComfyError as exc:
        raise ComfyError(f"提交 /prompt 失败 (requested_prompt_id={requested_prompt_id}): {exc}") from exc

    if not isinstance(res, dict):
        raise ComfyError(
            f"提交 /prompt 返回格式异常 (HTTP {status}, requested_prompt_id={requested_prompt_id}): {res!r}"
        )

    returned_pid = res.get("prompt_id")
    if status == 200 and res.get("node_errors"):
        if isinstance(returned_pid, str) and returned_pid.strip():
            try:
                cancel_prompt_safely(base_url, returned_pid)
            except ComfyError:
                pass
        raise ComfyError(
            f"提交 /prompt 存在节点错误并已尝试撤销 (requested_prompt_id={requested_prompt_id}, "
            f"prompt_id={returned_pid}): {json.dumps(res, ensure_ascii=False)}"
        )

    if status != 200:
        raise ComfyError(
            f"提交 /prompt 被拒绝 (HTTP {status}, requested_prompt_id={requested_prompt_id}): "
            f"{json.dumps(res, ensure_ascii=False)}"
        )

    if not isinstance(returned_pid, str) or not returned_pid.strip():
        raise ComfyError(
            f"提交 /prompt 返回缺少合法 prompt_id (requested_prompt_id={requested_prompt_id}): "
            f"{json.dumps(res, ensure_ascii=False)}"
        )

    prompt_id = returned_pid.strip()
    uploaded_out = [
        {"target": rec["target"], "local": rec["local"], "server_path": rec["server_path"]}
        for rec in uploaded
    ]
    if args.async_mode:
        return {
            "url": base_url,
            "status": "queued",
            "prompt_id": prompt_id,
            "number": res.get("number"),
            "uploaded": uploaded_out,
            "auto_fixed": auto_fixed,
            "randomized_seeds": randomized,
            "rewritten_saves": rewritten_saves,
        }

    result = wait_and_download(
        base_url,
        prompt_id,
        args.out_dir,
        poll_interval=args.poll_interval,
        timeout=args.timeout,
    )
    result["uploaded"] = uploaded_out
    result["auto_fixed"] = auto_fixed
    result["randomized_seeds"] = randomized
    result["rewritten_saves"] = rewritten_saves
    return result
