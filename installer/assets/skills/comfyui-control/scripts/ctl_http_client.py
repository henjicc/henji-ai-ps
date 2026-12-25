"""HTTP 客户端、URL 安全规范化、重定向防护、服务地址自动发现与文件上传。"""

from __future__ import annotations

import ipaddress
import json
import mimetypes
import os
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from ctl_constants import (
    ComfyError,
    DEFAULT_PROBE_PORTS,
    NETWORK_EXCEPTIONS,
    USER_AGENT,
    normalize_url,
)
from ctl_profile import load_machine_profile


def _quote_preserving_pct(text: str, safe: str) -> str:
    """对 URL 片段做安全百分号编码，保留合法已编码的 %XX 避免双重编码。"""
    parts = re.split(r"(%[0-9A-Fa-f]{2})", text)
    out: list[str] = []
    for idx, part in enumerate(parts):
        if idx % 2 == 1:
            out.append(part)
        elif part:
            out.append(urllib.parse.quote(part, safe=safe))
    return "".join(out)


def _sanitize_http_url(url: str) -> str:
    """强制白名单校验 http/https 协议，并对含空格/中文/非 ASCII 的 path 与 query 做安全转义。"""
    cleaned = (url or "").strip()
    if not cleaned:
        raise ComfyError("请求 URL 不能为空。")
    if any(ch in cleaned for ch in ("\r", "\n", "\x00")):
        raise ComfyError("请求 URL 包含非法控制字符。")
    sp = urllib.parse.urlsplit(cleaned)
    scheme = (sp.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ComfyError(f"仅允许 http/https 协议，已拒绝: {scheme or '(缺失协议)'} ({cleaned[:120]})")
    host = sp.hostname
    if not host:
        raise ComfyError(f"请求 URL 缺少有效主机名: {cleaned[:120]}")
    try:
        port = sp.port
    except ValueError as exc:
        raise ComfyError(f"请求 URL 端口非法: {cleaned[:120]}") from exc
    try:
        host_ascii = host.encode("ascii").decode("ascii")
    except UnicodeEncodeError:
        try:
            host_ascii = host.encode("idna").decode("ascii")
        except UnicodeError as exc:
            raise ComfyError(f"请求 URL 主机名编码无效: {host}") from exc
    host_part = f"[{host_ascii}]" if ":" in host_ascii else host_ascii
    auth_part = ""
    if sp.username is not None:
        u_enc = _quote_preserving_pct(sp.username, safe="")
        if sp.password is not None:
            p_enc = _quote_preserving_pct(sp.password, safe="")
            auth_part = f"{u_enc}:{p_enc}@"
        else:
            auth_part = f"{u_enc}@"
    netloc = f"{auth_part}{host_part}:{port}" if port is not None else f"{auth_part}{host_part}"
    safe_path = _quote_preserving_pct(sp.path, safe="/:@!$&'()*+,;=-._~")
    safe_query = _quote_preserving_pct(sp.query, safe="/?:@!$&'()*+,;=-._~")
    return urllib.parse.urlunsplit((scheme, netloc, safe_path, safe_query, ""))


def _is_loopback_host(host: str | None) -> bool:
    """精准判定主机名或 IP 是否为本机环回地址（含 IPv4 127.0.0.0/8、::1、localhost、localhost.）。"""
    if not host:
        return False
    h = host.strip().lower().rstrip(".")
    if h == "localhost":
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def _url_origin_key(url: str) -> tuple[str, str, int]:
    parsed = urllib.parse.urlparse(url)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    try:
        port = parsed.port
    except ValueError:
        port = None
    if port is None:
        port = 443 if scheme == "https" else 80
    return (scheme, host, port)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """安全重定向处理器：校验重定向协议与 URL 转义，跨源/降级剥离凭据头，禁止非 GET/HEAD 静默降级为 GET。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        newurl = _sanitize_http_url(newurl)
        method = req.get_method().upper()
        old_origin = _url_origin_key(req.full_url)
        new_origin = _url_origin_key(newurl)
        cross_origin = old_origin != new_origin
        downgrade = old_origin[0] == "https" and new_origin[0] != "https"

        if method not in ("GET", "HEAD"):
            if code in (307, 308) and not cross_origin and not downgrade:
                kept_headers = {
                    k: v
                    for k, v in req.header_items()
                    if k.lower() not in ("host",)
                }
                return urllib.request.Request(
                    newurl,
                    data=req.data,
                    headers=kept_headers,
                    origin_req_host=req.origin_req_host,
                    unverifiable=True,
                    method=method,
                )
            raise ComfyError(
                f"拒绝非幂等请求重定向 (HTTP {code} {method} -> Location={newurl})，"
                "请直接使用最终目标地址以避免方法降级或凭据泄露。"
            )

        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        if method == "HEAD":
            new_req.method = "HEAD"
        if cross_origin or downgrade:
            for hdr_dict in (new_req.headers, new_req.unredirected_hdrs):
                for key in list(hdr_dict.keys()):
                    if key.lower() in ("authorization", "cookie"):
                        del hdr_dict[key]
        return new_req

    # 兼容未内建 http_error_308 的 Python 标准库版本
    http_error_308 = urllib.request.HTTPRedirectHandler.http_error_302


_SAFE_OPENER = urllib.request.build_opener(_SafeRedirectHandler())


def is_tcp_port_open(host: str, port: int, timeout: float = 0.25) -> bool:
    """快速探测本机端口是否开放，规避 Windows TCP 拒绝连接时的 2s 重试等待。"""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def external_request(
    url: str,
    *,
    method: str = "GET",
    json_body: Any = None,
    headers: dict[str, str] | None = None,
    timeout: float = 20.0,
) -> tuple[int, dict[str, str], bytes]:
    safe_url = _sanitize_http_url(url)
    req_headers = {"User-Agent": USER_AGENT, **(headers or {})}
    data = None
    if json_body is not None:
        try:
            data = json.dumps(json_body, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except ValueError as exc:
            raise ComfyError(f"请求 JSON 包含非法数值（如 NaN/Infinity）: {exc}") from exc
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(safe_url, data=data, headers=req_headers, method=method)
    try:
        with _SAFE_OPENER.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as exc:
        body = exc.read() if exc.fp else b""
        return exc.code, dict(exc.headers.items()) if exc.headers else {}, body
    except NETWORK_EXCEPTIONS as exc:
        reason = getattr(exc, "reason", None) or str(exc)
        raise ComfyError(f"外部请求失败 ({safe_url}): {reason}") from exc


def http_request(
    base_url: str,
    path: str,
    *,
    method: str = "GET",
    json_body: Any = None,
    raw_body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 30.0,
) -> tuple[int, dict[str, str], bytes]:
    url = f"{normalize_url(base_url)}{path}"
    req_headers = dict(headers or {})
    data = raw_body
    if json_body is not None:
        try:
            data = json.dumps(json_body, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except ValueError as exc:
            raise ComfyError(f"请求 JSON 包含非法数值（如 NaN/Infinity）: {exc}") from exc
        req_headers.setdefault("Content-Type", "application/json")
        if method == "GET":
            method = "POST"

    token = os.environ.get("COMFYUI_TOKEN") or os.environ.get("COMFYUI_API_KEY")
    if token and not any(k.lower() == "authorization" for k in req_headers):
        req_headers["Authorization"] = f"Bearer {token}"

    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with _SAFE_OPENER.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as exc:
        body = exc.read() if exc.fp else b""
        return exc.code, dict(exc.headers.items()) if exc.headers else {}, body
    except NETWORK_EXCEPTIONS as exc:
        reason = getattr(exc, "reason", None) or str(exc)
        raise ComfyError(f"连接失败 ({url}): {reason}") from exc


def http_json(
    base_url: str,
    path: str,
    *,
    method: str = "GET",
    json_body: Any = None,
    timeout: float = 30.0,
    allow_status: tuple[int, ...] = (200,),
) -> tuple[int, Any]:
    status, _, raw = http_request(
        base_url, path, method=method, json_body=json_body, timeout=timeout
    )
    parsed: Any = None
    if raw:
        try:
            parsed = json.loads(raw.decode("utf-8", errors="replace"))
        except json.JSONDecodeError:
            parsed = raw.decode("utf-8", errors="replace")
    if status not in allow_status:
        raise ComfyError(f"HTTP {status} ({method} {path}): {parsed}")
    return status, parsed


def resolve_base_url(explicit_url: str | None) -> str:
    """解析优先级：--url -> $COMFYUI_URL -> 本机档案已存端点 -> 常用本机端口探测。"""
    if explicit_url:
        return normalize_url(explicit_url)
    env_url = os.environ.get("COMFYUI_URL")
    if env_url:
        return normalize_url(env_url)

    candidates: list[str] = []
    profile = load_machine_profile()
    for ep in profile.get("endpoints") or []:
        if isinstance(ep, dict) and ep.get("url"):
            try:
                u = normalize_url(str(ep["url"]))
            except ComfyError:
                continue
            if u not in candidates:
                candidates.append(u)
    for port in DEFAULT_PROBE_PORTS:
        u = f"http://127.0.0.1:{port}"
        if u not in candidates:
            candidates.append(u)

    for candidate in candidates:
        parsed = urllib.parse.urlparse(candidate)
        host = (parsed.hostname or "").lower()
        if not host:
            continue
        try:
            port = parsed.port
        except ValueError:
            continue
        if port is None:
            port = 443 if parsed.scheme == "https" else 80
        # 仅对 loopback 做 0.25s TCP 快探，避免局域网/公网远端端点因高延迟被误跳过
        if _is_loopback_host(host):
            if not is_tcp_port_open(host, port, timeout=0.25):
                continue
        try:
            status, stats = http_json(candidate, "/system_stats", timeout=1.5)
            if (
                status == 200
                and isinstance(stats, dict)
                and isinstance(stats.get("system"), dict)
                and isinstance(stats.get("devices"), list)
            ):
                return candidate
        except ComfyError:
            continue

    raise ComfyError(
        f"未发现可用 ComfyUI 服务（已尝试本机档案端点与常用端口 {DEFAULT_PROBE_PORTS}）。"
        "请传入 --url http://<host>:<port> 或设置环境变量 COMFYUI_URL。"
    )


def upload_file(base_url: str, file_path: str, subfolder: str = "", overwrite: bool = True) -> dict[str, Any]:
    path = Path(file_path)
    if not path.is_file():
        raise ComfyError(f"待上传文件不存在: {file_path}")
    boundary = f"----ComfyCtl{uuid.uuid4().hex}"
    mime = (mimetypes.guess_type(path.name)[0] or "application/octet-stream").replace("\r", "").replace("\n", "")

    chunks: list[bytes] = []

    def add_field(name: str, value: str) -> None:
        safe_name = name.replace("\r", "").replace("\n", "").replace('"', '\\"')
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{safe_name}"\r\n\r\n{value}\r\n'.encode(
                "utf-8"
            )
        )

    add_field("type", "input")
    add_field("overwrite", "true" if overwrite else "false")
    if subfolder:
        add_field("subfolder", subfolder)

    raw_name = path.name.replace("\r", "").replace("\n", "")
    escaped_name = raw_name.replace("\\", "\\\\").replace('"', '\\"')
    disp = f'Content-Disposition: form-data; name="image"; filename="{escaped_name}"'
    try:
        raw_name.encode("ascii")
    except UnicodeEncodeError:
        disp += f"; filename*=UTF-8''{urllib.parse.quote(raw_name, safe='')}"

    chunks.append(
        (
            f'--{boundary}\r\n'
            f'{disp}\r\n'
            f'Content-Type: {mime}\r\n\r\n'
        ).encode("utf-8")
    )
    try:
        chunks.append(path.read_bytes())
    except OSError as exc:
        raise ComfyError(f"读取待上传文件失败 ({file_path}): {exc}") from exc
    chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))

    status, _, raw = http_request(
        base_url,
        "/upload/image",
        method="POST",
        raw_body=b"".join(chunks),
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        timeout=120.0,
    )
    if status != 200:
        raise ComfyError(f"上传失败 (HTTP {status}): {raw.decode('utf-8', errors='replace')}")
    try:
        info = json.loads(raw.decode("utf-8", errors="replace"))
    except json.JSONDecodeError as exc:
        raise ComfyError(f"上传响应非合法 JSON: {raw.decode('utf-8', errors='replace')[:200]}") from exc
    if not isinstance(info, dict) or not isinstance(info.get("name"), str) or not info["name"].strip():
        raise ComfyError(f"上传响应缺少有效文件名字段 name: {info}")
    sub = str(info.get("subfolder") or "").strip().strip("/\\")
    rel = f"{sub}/{info['name']}" if sub else info["name"]
    return {"server_path": rel, "raw": info}


def _fetch_bounded_bytes(url: str, *, max_bytes: int, timeout: float = 25.0) -> bytes:
    safe_url = _sanitize_http_url(url)
    req = urllib.request.Request(safe_url, headers={"User-Agent": USER_AGENT}, method="GET")
    try:
        with _SAFE_OPENER.open(req, timeout=timeout) as resp:
            if resp.status != 200:
                raise ComfyError(f"HTTP {resp.status} ({safe_url})")
            chunks: list[bytes] = []
            total = 0
            while True:
                buf = resp.read(256 * 1024)
                if not buf:
                    break
                total += len(buf)
                if total > max_bytes:
                    raise ComfyError(f"响应体积超过安全上限 ({max_bytes // (1024 * 1024)} MiB): {safe_url}")
                chunks.append(buf)
            return b"".join(chunks)
    except urllib.error.HTTPError as exc:
        raise ComfyError(f"HTTP {exc.code} ({safe_url})") from exc
    except NETWORK_EXCEPTIONS as exc:
        reason = getattr(exc, "reason", None) or str(exc)
        raise ComfyError(f"请求失败 ({safe_url}): {reason}") from exc
