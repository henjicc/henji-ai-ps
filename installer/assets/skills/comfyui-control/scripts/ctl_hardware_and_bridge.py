"""本地磁盘/GPU/VRAM 归属探测、动态加载预算与可选 ComfyUI-Henjicc 桥接探测。"""

from __future__ import annotations

import argparse
import csv
import io
import json
import locale
import math
import os
import platform
import re
import shlex
import shutil
import socket
import struct
import subprocess
import sys
import urllib.parse
from pathlib import Path
from typing import Any

from ctl_constants import (
    ComfyError,
    MAX_PATH_CHARS,
    MODEL_FILE_EXTS,
    MODEL_FOLDER_TO_KIND,
    SKILL_VERSION,
    utc_now_iso,
)
from ctl_profile import (
    _detect_secret_reason,
    _inspect_endpoint_url,
    load_machine_profile,
    save_machine_profile,
)
from ctl_http_client import _is_loopback_host, http_json, http_request, resolve_base_url


def probe_local_disk_space(target_path: Path | None) -> dict[str, Any] | None:
    """探测本机路径所在分区的可用与总容量；显式传入无效盘符/无祖先路径时返回 None 而不静默回退 CWD。"""
    try:
        if target_path is None:
            candidate: Path | None = Path.cwd()
        else:
            candidate = target_path
            while candidate is not None and not candidate.exists():
                parent = candidate.parent
                if parent == candidate:
                    candidate = None
                    break
                candidate = parent
            if candidate is None:
                return None
        usage = shutil.disk_usage(candidate)
        return {
            "path": str(candidate.resolve()),
            "total_gib": round(usage.total / (1024**3), 2),
            "free_gib": round(usage.free / (1024**3), 2),
        }
    except (OSError, ValueError):
        return None


def extract_comfyui_vram_flags(argv: Any) -> list[str]:
    """从 /system_stats 的 system.argv 中提取 ComfyUI 真实显存/精度/缓存/卸载启动参数。"""
    if not isinstance(argv, list):
        return []
    flags: list[str] = []
    solo = {
        "--gpu-only",
        "--highvram",
        "--normalvram",
        "--lowvram",
        "--novram",
        "--cpu",
        "--disable-smart-memory",
        "--deterministic",
        "--force-fp32",
        "--force-fp16",
        "--fp32-unet",
        "--fp64-unet",
        "--bf16-unet",
        "--fp16-unet",
        "--fp8_e4m3fn-unet",
        "--fp8_e5m2-unet",
        "--fp8_e8m0fnu-unet",
        "--fp16-vae",
        "--fp32-vae",
        "--bf16-vae",
        "--cpu-vae",
        "--fp8_e4m3fn-text-enc",
        "--fp8_e5m2-text-enc",
        "--fp16-text-enc",
        "--fp32-text-enc",
        "--bf16-text-enc",
        "--force-upcast-attention",
        "--dont-upcast-attention",
        "--disable-async-offload",
        "--disable-pinned-memory",
        "--supports-fp8-compute",
        "--cache-classic",
        "--cache-none",
        "--mmap-torch-files",
        "--disable-mmap",
        "--use-pytorch-cross-attention",
        "--use-quad-cross-attention",
        "--use-split-cross-attention",
        "--use-sage-attention",
        "--use-flash-attention",
    }
    paired = {
        "--reserve-vram",
        "--vram-headroom",
        "--cuda-device",
        "--default-device",
        "--cache-lru",
    }
    optional_val = {
        "--async-offload",
        "--cache-ram",
        "--directml",
        "--fast",
    }
    all_valued = paired | optional_val
    i = 0
    while i < len(argv):
        tok = str(argv[i])
        if tok in solo:
            flags.append(tok)
        elif tok in paired:
            if i + 1 < len(argv) and not str(argv[i + 1]).startswith("-"):
                flags.append(f"{tok} {argv[i + 1]}")
                i += 1
            else:
                flags.append(tok)
        elif tok in optional_val:
            if i + 1 < len(argv) and not str(argv[i + 1]).startswith("-"):
                flags.append(f"{tok} {argv[i + 1]}")
                i += 1
            else:
                flags.append(tok)
        elif any(tok.startswith(p + "=") for p in all_valued):
            flags.append(tok)
        i += 1
    return flags


_PROXY_TUNNEL_PROC_NAMES = {
    "ssh",
    "sshd",
    "autossh",
    "plink",
    "docker-proxy",
    "com.docker.backend",
    "wslrelay",
    "vpnkit",
    "cloudflared",
    "ngrok",
    "frpc",
    "frps",
    "socat",
    "kubectl",
    "tailscaled",
    "chisel",
    "gost",
}


def _is_os_mismatch(server_os: Any) -> bool:
    """对比本机 OS 与 ComfyUI /system_stats 报告的 system.os（兼容 sys.platform 的 win32/linux/darwin 与 os.name 的 nt/posix）。"""
    srv = str(server_os or "").strip().lower()
    if not srv:
        return False
    client_os_name = os.name.lower()
    client_sys = platform.system().lower()
    if srv in ("nt", "posix"):
        return srv != client_os_name
    if srv in ("win32", "cygwin", "msys", "windows"):
        srv_norm = "windows"
    elif srv.startswith("linux"):
        srv_norm = "linux"
    elif srv == "darwin":
        srv_norm = "darwin"
    else:
        return False
    return srv_norm != client_sys


def _is_proxy_process_name(proc_name: str) -> bool:
    base = proc_name.replace("\\", "/").rsplit("/", 1)[-1].strip().lower()
    if base.endswith(".exe"):
        base = base[:-4]
    return base in _PROXY_TUNNEL_PROC_NAMES


def _win32_find_listening_pids_and_mem(port: int) -> tuple[list[int], dict[int, float], dict[int, str]]:
    """使用 Win32 ctypes (GetExtendedTcpTable AF_INET/AF_INET6 + K32GetProcessMemoryInfo) 毫秒级探测监听进程。"""
    import ctypes

    iphlpapi = ctypes.WinDLL("iphlpapi", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    get_tcp_table = iphlpapi.GetExtendedTcpTable
    get_tcp_table.argtypes = [
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_uint32),
        ctypes.c_int,
        ctypes.c_uint32,
        ctypes.c_uint32,
        ctypes.c_uint32,
    ]
    get_tcp_table.restype = ctypes.c_uint32

    TCP_TABLE_OWNER_PID_LISTENER = 3
    AF_INET = 2
    AF_INET6 = 23

    pids: list[int] = []
    seen: set[int] = set()
    for af, row_size, port_off, pid_off in (
        (AF_INET, 24, 8, 20),
        (AF_INET6, 56, 20, 52),
    ):
        size = ctypes.c_uint32(0)
        rc = get_tcp_table(None, ctypes.byref(size), 0, af, TCP_TABLE_OWNER_PID_LISTENER, 0)
        if rc not in (0, 122) or size.value < 4:
            continue
        alloc_size = size.value + row_size * 16
        buf = (ctypes.c_ubyte * alloc_size)()
        size.value = alloc_size
        rc = get_tcp_table(ctypes.byref(buf), ctypes.byref(size), 0, af, TCP_TABLE_OWNER_PID_LISTENER, 0)
        if rc != 0:
            continue
        raw_bytes = bytes(buf[: size.value])
        if len(raw_bytes) < 4:
            continue
        count = struct.unpack_from("<I", raw_bytes, 0)[0]
        offset = 4
        for _ in range(count):
            if offset + row_size > len(raw_bytes):
                break
            raw_port = struct.unpack_from("<I", raw_bytes, offset + port_off)[0]
            if socket.ntohs(raw_port & 0xFFFF) == port:
                pid_val = struct.unpack_from("<I", raw_bytes, offset + pid_off)[0]
                if pid_val > 0 and pid_val not in seen:
                    seen.add(pid_val)
                    pids.append(pid_val)
            offset += row_size

    class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.c_uint32),
            ("PageFaultCount", ctypes.c_uint32),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    open_proc = kernel32.OpenProcess
    open_proc.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    open_proc.restype = ctypes.c_void_p

    close_handle = kernel32.CloseHandle
    close_handle.argtypes = [ctypes.c_void_p]
    close_handle.restype = ctypes.c_int

    k32_mem = kernel32.K32GetProcessMemoryInfo
    k32_mem.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
    k32_mem.restype = ctypes.c_int

    query_name = kernel32.QueryFullProcessImageNameW
    query_name.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
    query_name.restype = ctypes.c_int

    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    PROCESS_VM_READ = 0x0010

    rss_by_pid: dict[int, float] = {}
    name_by_pid: dict[int, str] = {}
    for p in pids:
        h = open_proc(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, p)
        if not h:
            h = open_proc(PROCESS_QUERY_LIMITED_INFORMATION, 0, p)
        if not h:
            continue
        try:
            pmc = _PROCESS_MEMORY_COUNTERS()
            pmc.cb = ctypes.sizeof(pmc)
            if k32_mem(h, ctypes.byref(pmc), pmc.cb):
                rss_by_pid[p] = pmc.WorkingSetSize / (1024**3)
            nbuf = ctypes.create_unicode_buffer(1024)
            nlen = ctypes.c_uint32(1024)
            if query_name(h, 0, nbuf, ctypes.byref(nlen)) and nbuf.value:
                name_by_pid[p] = nbuf.value.replace("\\", "/").rsplit("/", 1)[-1]
        finally:
            close_handle(h)
    return pids, rss_by_pid, name_by_pid


def _linux_find_pids_from_proc(port: int) -> list[int]:
    """零子进程兜底：扫描 /proc/net/tcp{,6} 监听 inode 并反查 /proc/<pid>/fd。"""
    target_inodes: set[str] = set()
    for tcp_file in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(tcp_file, "r", encoding="ascii", errors="replace") as fh:
                next(fh, None)
                for line in fh:
                    cols = line.split()
                    if len(cols) < 10 or cols[3] != "0A":
                        continue
                    local_ep = cols[1]
                    if ":" not in local_ep:
                        continue
                    try:
                        lport = int(local_ep.rsplit(":", 1)[1], 16)
                    except ValueError:
                        continue
                    if lport == port and cols[9] != "0":
                        target_inodes.add(cols[9])
        except OSError:
            continue
    if not target_inodes:
        return []
    found: list[int] = []
    seen: set[int] = set()
    try:
        proc_entries = os.listdir("/proc")
    except OSError:
        return []
    for entry in proc_entries:
        if not entry.isdigit():
            continue
        fd_dir = f"/proc/{entry}/fd"
        try:
            fd_names = os.listdir(fd_dir)
        except OSError:
            continue
        for fdn in fd_names:
            try:
                target = os.readlink(f"{fd_dir}/{fdn}")
            except OSError:
                continue
            if target.startswith("socket:[") and target.endswith("]") and target[8:-1] in target_inodes:
                pid_val = int(entry)
                if pid_val not in seen:
                    seen.add(pid_val)
                    found.append(pid_val)
                break
    return found


def inspect_local_comfyui_process(
    port: int,
    *,
    server_os: Any = None,
) -> dict[str, Any]:
    """跨平台轻量只读探测本机监听 PID、进程名、自身系统内存 RSS，并识别跨 OS / 隧道 / 容器端口转发。"""
    if _is_os_mismatch(server_os):
        return {
            "pid": None,
            "listener_pids": [],
            "listener_names": [],
            "ram_rss_gib": None,
            "is_proxy_forward": True,
            "attribution": "proxy_or_container_port_forward",
            "other_gpu_processes": [],
        }

    listener_pids: list[int] = []
    rss_by_pid: dict[int, float] = {}
    name_by_pid: dict[int, str] = {}
    pref_enc = locale.getpreferredencoding(False) or "utf-8"

    try:
        if os.name == "nt":
            try:
                listener_pids, rss_by_pid, name_by_pid = _win32_find_listening_pids_and_mem(port)
            except Exception:
                listener_pids, rss_by_pid, name_by_pid = [], {}, {}

            # Win32 失败或权限不足时兜底 netstat -ano（跨语言判断 0.0.0.0:0 / [::]:0 / *:*）
            if not listener_pids:
                ns = subprocess.run(["netstat", "-ano"], capture_output=True, timeout=3)
                seen_ns: set[int] = set()
                for line in ns.stdout.decode(pref_enc, errors="replace").splitlines():
                    parts = line.split()
                    if (
                        len(parts) >= 5
                        and parts[0].upper() in ("TCP", "TCPV6")
                        and parts[2] in ("0.0.0.0:0", "[::]:0", "*:*")
                        and parts[1].endswith(f":{port}")
                        and parts[-1].isdigit()
                    ):
                        p = int(parts[-1])
                        if p > 0 and p not in seen_ns:
                            seen_ns.add(p)
                            listener_pids.append(p)

            # 对 Win32 拒绝访问的 PID 兜底 tasklist CSV
            for p in listener_pids:
                if p in rss_by_pid and p in name_by_pid:
                    continue
                try:
                    tl = subprocess.run(
                        ["tasklist", "/FI", f"PID eq {p}", "/FO", "CSV", "/NH"],
                        capture_output=True,
                        timeout=3,
                    )
                    txt = tl.stdout.decode(pref_enc, errors="replace").strip()
                    for row in csv.reader(io.StringIO(txt)):
                        if len(row) >= 5 and row[1].strip() == str(p):
                            if p not in name_by_pid and row[0].strip():
                                name_by_pid[p] = row[0].strip()
                            if p not in rss_by_pid:
                                digits = re.sub(r"[^0-9]", "", row[4])
                                if digits:
                                    rss_by_pid[p] = int(digits) / (1024 * 1024)
                            break
                except Exception:
                    continue
        elif sys.platform.startswith("linux"):
            # Linux 顺序：ss -ltnp -> /proc/net/tcp{,6} + /proc/<pid>/fd -> lsof
            if shutil.which("ss"):
                try:
                    sr = subprocess.run(["ss", "-ltnp"], capture_output=True, timeout=3)
                    seen_ss: set[int] = set()
                    for line in sr.stdout.decode("utf-8", errors="replace").splitlines():
                        cols = line.split()
                        if len(cols) >= 4 and cols[0] == "LISTEN" and cols[3].endswith(f":{port}"):
                            for m_u in re.finditer(r'\("([^"]+)",pid=(\d+)', line):
                                p = int(m_u.group(2))
                                if p > 0:
                                    if p not in seen_ss:
                                        seen_ss.add(p)
                                        listener_pids.append(p)
                                    name_by_pid.setdefault(p, m_u.group(1))
                            for m_p in re.finditer(r"pid=(\d+)", line):
                                p = int(m_p.group(1))
                                if p > 0 and p not in seen_ss:
                                    seen_ss.add(p)
                                    listener_pids.append(p)
                except Exception:
                    pass
            if not listener_pids:
                listener_pids = _linux_find_pids_from_proc(port)
            if not listener_pids and shutil.which("lsof"):
                try:
                    lr = subprocess.run(
                        ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
                        capture_output=True,
                        timeout=3,
                    )
                    seen_lf: set[int] = set()
                    for x in lr.stdout.decode("utf-8", errors="replace").splitlines():
                        xs = x.strip()
                        if xs.isdigit():
                            p = int(xs)
                            if p > 0 and p not in seen_lf:
                                seen_lf.add(p)
                                listener_pids.append(p)
                except Exception:
                    pass
            # Linux RSS 优先 /proc/{pid}/status VmRSS，回退 ps
            for p in listener_pids:
                try:
                    with open(f"/proc/{p}/comm", "r", encoding="utf-8", errors="replace") as fh:
                        comm = fh.read().strip()
                        if comm:
                            name_by_pid.setdefault(p, comm)
                except OSError:
                    pass
                try:
                    with open(f"/proc/{p}/status", "r", encoding="utf-8", errors="replace") as fh:
                        for line in fh:
                            if line.startswith("VmRSS:"):
                                m = re.search(r"(\d+)", line)
                                if m:
                                    rss_by_pid[p] = int(m.group(1)) / (1024 * 1024)
                                break
                except OSError:
                    pass
                if p not in rss_by_pid or p not in name_by_pid:
                    try:
                        pr = subprocess.run(["ps", "-o", "rss=,comm=", "-p", str(p)], capture_output=True, timeout=3)
                        out_txt = pr.stdout.decode("utf-8", errors="replace").strip()
                        if out_txt:
                            ps_parts = out_txt.split(None, 1)
                            if ps_parts[0].isdigit() and p not in rss_by_pid:
                                rss_by_pid[p] = int(ps_parts[0]) / (1024 * 1024)
                            if len(ps_parts) >= 2 and p not in name_by_pid:
                                name_by_pid[p] = ps_parts[1].strip()
                    except Exception:
                        pass
        else:
            # macOS / 其他 POSIX
            if shutil.which("lsof"):
                r = subprocess.run(
                    ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
                    capture_output=True,
                    timeout=3,
                )
                seen_m: set[int] = set()
                for x in r.stdout.decode("utf-8", errors="replace").splitlines():
                    xs = x.strip()
                    if xs.isdigit():
                        p = int(xs)
                        if p > 0 and p not in seen_m:
                            seen_m.add(p)
                            listener_pids.append(p)
            for p in listener_pids:
                try:
                    pr = subprocess.run(["ps", "-o", "rss=,comm=", "-p", str(p)], capture_output=True, timeout=3)
                    out_txt = pr.stdout.decode("utf-8", errors="replace").strip()
                    if out_txt:
                        ps_parts = out_txt.split(None, 1)
                        if ps_parts[0].isdigit():
                            rss_by_pid[p] = int(ps_parts[0]) / (1024 * 1024)
                        if len(ps_parts) >= 2:
                            name_by_pid[p] = ps_parts[1].strip().rsplit("/", 1)[-1]
                except Exception:
                    pass
    except Exception:
        pass

    listener_names = [name_by_pid[p] for p in listener_pids if p in name_by_pid]
    if any(_is_proxy_process_name(n) for n in listener_names):
        return {
            "pid": listener_pids[0] if listener_pids else None,
            "listener_pids": listener_pids,
            "listener_names": listener_names,
            "ram_rss_gib": None,
            "is_proxy_forward": True,
            "attribution": "proxy_or_container_port_forward",
            "other_gpu_processes": [],
        }

    ram_rss_gib = round(sum(rss_by_pid.values()), 2) if rss_by_pid else None
    return {
        "pid": listener_pids[0] if listener_pids else None,
        "listener_pids": listener_pids,
        "listener_names": listener_names,
        "ram_rss_gib": ram_rss_gib,
        "is_proxy_forward": False,
        "attribution": "local_pid" if ram_rss_gib is not None else "unavailable_remote_or_unmatched",
        "other_gpu_processes": [],
    }


def inspect_nvidia_other_processes(
    listener_pids: list[int],
    *,
    device_index: int | None = None,
) -> list[dict[str, Any]]:
    """按 listener_pids 所在 gpu_uuid（或 device_index）过滤单卡外部显存占用进程；无 listener_pids 时拒绝无保护输出。"""
    if not listener_pids or not shutil.which("nvidia-smi"):
        return []
    exclude_set = set(listener_pids)
    pref_enc = locale.getpreferredencoding(False) or "utf-8"
    try:
        nv = subprocess.run(
            [
                "nvidia-smi",
                "--query-compute-apps=gpu_uuid,pid,used_gpu_memory,process_name",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            timeout=3,
        )
        if nv.returncode != 0 or not nv.stdout:
            return []
        rows: list[tuple[str, int, float, str]] = []
        for line in nv.stdout.decode(pref_enc, errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            parts = [p.strip() for p in line.split(",", 3)]
            if len(parts) < 4 or not parts[1].isdigit():
                continue
            gpu_uuid = parts[0]
            apid = int(parts[1])
            try:
                mib = float(parts[2])
            except ValueError:
                continue
            pname = parts[3].replace("\\", "/").rsplit("/", 1)[-1] or f"pid-{apid}"
            rows.append((gpu_uuid, apid, mib, pname))

        target_uuids = {gu for gu, apid, _, _ in rows if apid in exclude_set and gu}
        if not target_uuids and device_index is not None:
            try:
                uq = subprocess.run(
                    ["nvidia-smi", "-i", str(device_index), "--query-gpu=uuid", "--format=csv,noheader"],
                    capture_output=True,
                    timeout=2,
                )
                if uq.returncode == 0 and uq.stdout:
                    target_uuids = {
                        u.strip()
                        for u in uq.stdout.decode(pref_enc, errors="replace").splitlines()
                        if u.strip()
                    }
            except Exception:
                pass

        agg: dict[str, float] = {}
        for gu, apid, mib, pname in rows:
            if apid in exclude_set:
                continue
            if target_uuids and gu not in target_uuids:
                continue
            if mib < 256:
                continue
            agg[pname] = agg.get(pname, 0.0) + mib
        return [
            {"name": k, "vram_gib": round(v / 1024.0, 2)}
            for k, v in sorted(agg.items(), key=lambda kv: kv[1], reverse=True)[:5]
        ]
    except Exception:
        return []


_UNIFIED_MEMORY_DEVICE_RE = re.compile(
    r"gb10|grace|jetson|orin|tegra|dgx spark|strix halo|gfx1151|"
    r"radeon 80[56]0s|radeon\(tm\) graphics|iris xe|uhd graphics|adreno",
    re.IGNORECASE,
)


def estimate_hardware_budget(
    *,
    vram_total: float | None,
    vram_free: float | None,
    vram_comfyui_held: float | None,
    vram_other_apps: float | None,
    vram_effective_available: float | None,
    ram_total: float | None,
    ram_free: float | None,
    ram_comfyui_held: float | None,
    ram_other_apps: float | None,
    ram_effective_available: float | None,
    device_type: str | None,
    queue_running: int | None,
    other_gpu_processes: list[dict[str, Any]] | None = None,
    device_name: str | None = None,
    vram_flags: list[str] | None = None,
    unified_memory_override: bool | None = None,
) -> dict[str, Any]:
    """结合显存/内存归属拆分、统一内存架构识别、队列忙碌保护与 ComfyUI 动态加载/RAM Offload 特性给出默认参数参考。"""
    dev_t = (device_type or "").strip().lower()
    dev_n = (device_name or "").strip()
    flags_list = [str(f).strip() for f in (vram_flags or []) if str(f).strip()]
    flags_lower = {f.lower() for f in flags_list}

    is_cpu = dev_t == "cpu" or "--cpu" in flags_lower
    is_mps = dev_t == "mps"
    same_pool = (
        vram_total is not None
        and ram_total is not None
        and vram_free is not None
        and ram_free is not None
        and abs(vram_total - ram_total) <= 0.05
        and abs(vram_free - ram_free) <= 0.05
    )
    if unified_memory_override is True:
        is_unified = True
    elif unified_memory_override is False and not is_cpu and not is_mps:
        is_unified = False
    else:
        is_unified = is_mps or is_cpu or bool(_UNIFIED_MEMORY_DEVICE_RE.search(dev_n)) or same_pool

    busy = bool(queue_running and queue_running > 0)
    v_eff = vram_effective_available if vram_effective_available is not None else (vram_total or 0.0)
    # 队列忙碌时保留瞬时 vram_effective_available_gib，同时按空闲后真实容量评估硬件档位与默认参数
    if busy:
        if vram_total is not None and vram_other_apps is not None:
            v_budget = round(max(0.0, vram_total - vram_other_apps), 2)
        elif vram_total is not None:
            v_budget = vram_total
        else:
            v_budget = v_eff
    else:
        v_budget = v_eff

    r_tot = ram_total or 0.0
    has_r_eff = ram_effective_available is not None or ram_free is not None
    r_eff = ram_effective_available if ram_effective_available is not None else (ram_free or 0.0)
    can_offload = (not is_unified) and (not is_cpu) and (r_eff >= 12.0 if has_r_eff else r_tot >= 24.0)

    if is_cpu:
        tier = "cpu_only"
        quant = "轻量模型 / GGUF Q4（纯 CPU 推理极慢，仅适合轻量图像或极简验证）"
        img_default = "512x512 ~ 768x768（低步数轻量模型）"
        vid_default = "不建议视频生成（纯 CPU 耗时极长）"
    elif is_mps:
        tier = "unified_memory" if max(v_budget, r_eff) >= 16.0 else "low_vram_or_cpu"
        quant = "bf16 / fp16（Apple Silicon MPS 注意规避 CUDA 专属 FP8 算子）"
        if max(v_budget, r_eff) >= 24.0:
            img_default = "1024x1024 (留足统一内存余量)"
            vid_default = "480p (832x480), 49 frames + VAEDecodeTiled"
        else:
            img_default = "768x768 ~ 1024x1024 (注意避免统一内存换页)"
            vid_default = "480p 以下低帧数预览 + VAEDecodeTiled"
    elif v_budget >= 20.0:
        tier = "high_vram_24g_plus"
        quant = "fp8 / bf16"
        img_default = "1024x1024 ~ 1536x1536 (1K-1.5K)"
        vid_default = "720p (832x480 ~ 1280x720), 49-81 frames (3-5s)"
    elif v_budget >= 10.0:
        tier = "mid_vram_12_16g"
        quant = "fp8 / int8 (大模型配合 ComfyUI 动态加载与 RAM Offload)" if can_offload else "fp8 / gguf-q4 (注意系统内存余量)"
        img_default = "1024x1024 (1K，大图建议先 1K 再超分)"
        vid_default = "480p (832x480), 49-81 frames (3-5s) + VAEDecodeTiled"
    elif v_budget >= 5.5:
        tier = "entry_vram_6_8g"
        quant = "gguf-q4 / int4 / fp8 + RAM Offload" if can_offload else "gguf-q4 / int4 轻模型"
        img_default = "768x768 ~ 1024x1024 (优先轻量模型或 GGUF)"
        vid_default = "480p 以下 (640x384 ~ 832x480), 33-49 frames (2-3s) + 轻模型/加速LoRA + VAEDecodeTiled"
    else:
        tier = "low_vram_or_cpu"
        quant = "轻量模型 / GGUF Q4"
        img_default = "512x512 ~ 768x768"
        vid_default = "不建议高分长视频，仅适合极短低分预览"

    diagnoses: list[str] = []
    if is_unified:
        diagnoses.append(
            "检测到统一/共享内存架构：VRAM 与系统 RAM 共享同一物理池，切勿相加计算总容量，也不适用独立显存到 RAM 的 Offload。"
        )
    if busy:
        diagnoses.append(
            f"ComfyUI 当前有 {queue_running} 个任务正在执行，瞬时显存/内存含运行中任务；档位已按空闲后预估容量（约 {v_budget} GiB）评估，请勿误判为外部占用。"
        )
    elif (vram_comfyui_held or 0.0) >= 2.0:
        diagnoses.append(
            f"当前约 {vram_comfyui_held} GiB 显存为 ComfyUI 自身已加载/缓存的模型所占："
            "继续跑同模型可直接复用零加载开销；切换大模型前调用 `free`（或 `--free-before`）即可释放，切勿误判为外部程序占用。"
        )
    if (ram_comfyui_held or 0.0) >= 4.0 and not busy and not is_unified:
        diagnoses.append(
            f"ComfyUI 自身进程当前占用约 {ram_comfyui_held} GiB 系统内存（通常为动态加载/Offload 权重缓存），换模型时随 `free` 可回收。"
        )
    if (vram_other_apps or 0.0) >= 3.0:
        proc_hint = ""
        if other_gpu_processes:
            top = ", ".join(f"{p['name']}({p['vram_gib']}GiB)" for p in other_gpu_processes[:3])
            proc_hint = f"（检测到外部进程：{top}）"
        diagnoses.append(
            f"非 ComfyUI 外部程序约占用 {vram_other_apps} GiB 显存{proc_hint}，实际可供 ComfyUI 调度的有效显存约 {v_budget} GiB；"
            "若需高分辨率/长视频，可提醒用户先关闭其他占显存程序或按当前有效显存降配。"
        )
    if not is_unified and has_r_eff and r_eff < 6.0:
        diagnoses.append(
            f"当前系统可用内存偏低（约 {r_eff} GiB），加载大权重或启用 RAM Offload 存在 OOM/换页风险，建议优先轻量/量化模型。"
        )
    key_flags = [
        f
        for f in flags_list
        if f.split()[0].split("=")[0].lower()
        in {"--cpu", "--novram", "--lowvram", "--highvram", "--gpu-only", "--disable-smart-memory", "--reserve-vram", "--vram-headroom", "--cache-none"}
    ]
    if key_flags:
        diagnoses.append(f"检测到显存/运行调度启动参数: {', '.join(key_flags)}。")
    if not diagnoses:
        diagnoses.append("当前显存与内存充裕，未见显著外部程序争抢。")

    return {
        "tier": tier,
        "unified_memory_hint": is_unified,
        "ram_offload_available": can_offload,
        "vram_effective_available_gib": vram_effective_available,
        "ram_effective_available_gib": ram_effective_available,
        "occupancy_diagnosis": diagnoses,
        "note": "ComfyUI 支持动态模型加载与 RAM Offload；以下仅为用户未指定参数时的自动默认参考，用户有明确要求时优先尽力满足。",
        "suggested_defaults": {
            "quant": quant,
            "image": img_default,
            "video": vid_default,
        },
    }


def _get_process_exe_path(pid: int) -> str | None:
    """跨平台轻量获取指定本机进程的完整可执行文件路径（绝不阻塞）。"""
    if pid <= 0:
        return None
    try:
        if os.name == "nt":
            import ctypes

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            open_proc = kernel32.OpenProcess
            open_proc.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
            open_proc.restype = ctypes.c_void_p

            close_handle = kernel32.CloseHandle
            close_handle.argtypes = [ctypes.c_void_p]
            close_handle.restype = ctypes.c_int

            query_name = kernel32.QueryFullProcessImageNameW
            query_name.argtypes = [
                ctypes.c_void_p,
                ctypes.c_uint32,
                ctypes.c_wchar_p,
                ctypes.POINTER(ctypes.c_uint32),
            ]
            query_name.restype = ctypes.c_int

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            h = open_proc(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
            if not h:
                return None
            try:
                buf = ctypes.create_unicode_buffer(2048)
                nlen = ctypes.c_uint32(2048)
                if query_name(h, 0, buf, ctypes.byref(nlen)) and buf.value:
                    return buf.value
            finally:
                close_handle(h)
            return None

        if sys.platform.startswith("linux"):
            exe = os.readlink(f"/proc/{pid}/exe")
            if exe.endswith(" (deleted)"):
                exe = exe[: -len(" (deleted)")]
            return exe or None

        # macOS / 其他 POSIX
        try:
            pr = subprocess.run(["ps", "-o", "args=", "-p", str(pid)], capture_output=True, timeout=2)
            out_txt = pr.stdout.decode("utf-8", errors="replace").strip()
            if out_txt:
                try:
                    toks = shlex.split(out_txt)
                except ValueError:
                    toks = out_txt.split()
                if toks:
                    cand = toks[0]
                    if Path(cand).is_file():
                        return str(Path(cand).resolve())
                    resolved_w = shutil.which(cand)
                    if resolved_w and Path(resolved_w).is_file():
                        return str(Path(resolved_w).resolve())
        except Exception:
            pass
        if shutil.which("lsof"):
            try:
                lr = subprocess.run(
                    ["lsof", "-a", "-p", str(pid), "-d", "txt", "-Fn"],
                    capture_output=True,
                    timeout=2,
                )
                for line in lr.stdout.decode("utf-8", errors="replace").splitlines():
                    if line.startswith("n/") and Path(line[1:]).is_file():
                        return line[1:]
            except Exception:
                pass
    except Exception:
        return None
    return None


def _get_process_cwd(pid: int) -> str | None:
    """跨平台轻量获取指定本机进程的当前工作目录（Linux /proc、macOS lsof；Windows 返回 None 走安全启发式）。"""
    if pid <= 0:
        return None
    try:
        if sys.platform.startswith("linux"):
            return os.readlink(f"/proc/{pid}/cwd") or None
        if sys.platform == "darwin" and shutil.which("lsof"):
            lr = subprocess.run(
                ["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
                capture_output=True,
                timeout=2,
            )
            for line in lr.stdout.decode("utf-8", errors="replace").splitlines():
                if line.startswith("n/") and Path(line[1:]).is_dir():
                    return line[1:]
    except Exception:
        return None
    return None


def _is_valid_comfy_root(path: Path | None) -> bool:
    if path is None:
        return False
    try:
        return (path / "main.py").is_file() and (path / "custom_nodes").is_dir()
    except OSError:
        return False


_STANDARD_MODEL_SCAN_SUBDIRS: tuple[str, ...] = tuple(MODEL_FOLDER_TO_KIND.keys()) + ("style_models",)
_MAX_EXTRA_YAML_BYTES = 1024 * 1024
_MAX_DESKTOP_JSON_BYTES = 2 * 1024 * 1024
_MAX_SCANNED_MODEL_FILES = 5000
_MAX_MODEL_WALK_DEPTH = 4


def _strip_yaml_comment(line: str) -> str:
    """去除 YAML 行内注释（仅在引号外且位于行首或空白之后的 # 处截断，避免误伤含 # 的路径）。"""
    in_single = False
    in_double = False
    for idx, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx]
    return line


def _unquote_yaml_scalar(raw: str) -> str:
    s = raw.strip()
    if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
        return s[1:-1].strip()
    return s


def _resolve_yaml_dir_path(raw_path: str, base_dir: Path) -> Path | None:
    cleaned = _unquote_yaml_scalar(raw_path)
    if not cleaned:
        return None
    try:
        cand = Path(cleaned).expanduser()
        if not cand.is_absolute():
            cand = base_dir / cand
        return cand.resolve()
    except (OSError, ValueError):
        return None


def parse_extra_model_paths_yaml(yaml_path: Path) -> dict[str, list[str]]:
    """纯标准库轻量解析 ComfyUI extra_model_paths.yaml / extra_models_config.yaml，返回 {folder_key: [已存在目录]}。"""
    try:
        if not yaml_path.is_file():
            return {}
        if yaml_path.stat().st_size > _MAX_EXTRA_YAML_BYTES:
            return {}
        raw_text = yaml_path.read_text(encoding="utf-8-sig", errors="replace")
    except OSError:
        return {}

    yaml_dir = yaml_path.parent
    sections: list[dict[str, Any]] = []
    cur_section: dict[str, Any] | None = None
    block_key: str | None = None
    block_indent = -1
    block_mode: str | None = None

    for raw_line in raw_text.splitlines():
        no_comment = _strip_yaml_comment(raw_line).rstrip()
        if not no_comment.strip():
            continue
        expanded = no_comment.replace("\t", "  ")
        indent = len(expanded) - len(expanded.lstrip(" "))
        stripped = expanded.strip()

        if block_key is not None and indent > block_indent and cur_section is not None:
            if block_mode == "seq":
                if stripped.startswith("- "):
                    item = stripped[2:].strip()
                    if item:
                        cur_section["entries"].append((block_key, item))
                elif stripped != "-":
                    cur_section["entries"].append((block_key, stripped))
            else:
                cur_section["entries"].append((block_key, stripped))
            continue

        block_key = None
        block_indent = -1
        block_mode = None

        if indent == 0:
            sec_m = re.match(r"^([^:#\s][^:]*?)\s*:\s*$", stripped)
            if sec_m:
                cur_section = {"name": sec_m.group(1).strip(), "base_path": None, "entries": []}
                sections.append(cur_section)
            else:
                cur_section = None
            continue

        if cur_section is None:
            continue

        kv_m = re.match(r"^([A-Za-z0-9_.-]+)\s*:\s*(.*)$", stripped)
        if not kv_m:
            continue
        key = kv_m.group(1).strip().lower()
        val = kv_m.group(2).strip()
        if key == "is_default":
            continue
        if key == "base_path":
            cur_section["base_path"] = _unquote_yaml_scalar(val)
            continue
        if val in ("|", "|-", "|+", ">", ">-", ">+"):
            block_key = key
            block_indent = indent
            block_mode = "literal"
            continue
        if val == "":
            block_key = key
            block_indent = indent
            block_mode = "seq"
            continue
        if val.startswith("[") and val.endswith("]"):
            inner = val[1:-1].strip()
            if inner:
                for part in inner.split(","):
                    cleaned_part = _unquote_yaml_scalar(part)
                    if cleaned_part:
                        cur_section["entries"].append((key, cleaned_part))
            continue
        cur_section["entries"].append((key, val))

    result: dict[str, list[str]] = {}
    seen_per_key: dict[str, set[str]] = {}
    for sec in sections:
        sec_base = yaml_dir
        raw_base = sec.get("base_path")
        if isinstance(raw_base, str) and raw_base.strip():
            resolved_base = _resolve_yaml_dir_path(raw_base, yaml_dir)
            if resolved_base is not None:
                sec_base = resolved_base
        for key, raw_val in sec.get("entries") or []:
            resolved_dir = _resolve_yaml_dir_path(raw_val, sec_base)
            if resolved_dir is None:
                continue
            try:
                if not resolved_dir.is_dir():
                    continue
            except OSError:
                continue
            dir_str = str(resolved_dir)
            norm_k = os.path.normcase(dir_str)
            bucket = seen_per_key.setdefault(key, set())
            if norm_k not in bucket:
                bucket.add(norm_k)
                result.setdefault(key, []).append(dir_str)
    return result


def _merge_extra_model_dirs(dst: dict[str, list[str]], src: dict[str, list[str]]) -> None:
    for key, dirs in src.items():
        existing = dst.setdefault(key, [])
        seen = {os.path.normcase(d) for d in existing}
        for d in dirs:
            nk = os.path.normcase(d)
            if nk not in seen:
                seen.add(nk)
                existing.append(d)


def _desktop_config_dirs() -> list[Path]:
    """按各操作系统标准约定返回 Comfy Desktop / ComfyUI Desktop 常见配置目录（绝不硬编码个人路径）。"""
    dirs: list[Path] = []
    seen: set[str] = set()

    def _add(p: Path | None) -> None:
        if p is None:
            return
        try:
            key = os.path.normcase(str(p))
        except (OSError, ValueError):
            return
        if key not in seen:
            seen.add(key)
            dirs.append(p)

    if os.name == "nt":
        for env_name in ("APPDATA", "LOCALAPPDATA"):
            base = (os.environ.get(env_name) or "").strip()
            if not base:
                continue
            bp = Path(base)
            for name in ("Comfy Desktop", "ComfyUI Desktop 2.0", "ComfyUI"):
                _add(bp / name)
    elif sys.platform == "darwin":
        app_sup = Path.home() / "Library" / "Application Support"
        for name in ("ComfyUI", "Comfy Desktop", "ComfyUI Desktop 2.0"):
            _add(app_sup / name)
    else:
        xdg = (os.environ.get("XDG_CONFIG_HOME") or "").strip()
        cfg_root = Path(xdg).expanduser() if xdg else (Path.home() / ".config")
        for name in ("ComfyUI", "Comfy Desktop", "ComfyUI Desktop 2.0"):
            _add(cfg_root / name)
    return dirs


def _read_json_file_bounded(path: Path, max_bytes: int = _MAX_DESKTOP_JSON_BYTES) -> Any:
    try:
        if not path.is_file() or path.stat().st_size > max_bytes:
            return None
        return json.loads(path.read_text(encoding="utf-8-sig", errors="replace"))
    except (OSError, ValueError, json.JSONDecodeError):
        return None


def _collect_desktop_config_hints() -> tuple[list[tuple[Path, str]], list[Path], dict[str, list[str]]]:
    """只读读取 Comfy Desktop 配置文件，提取候选安装根目录、共享模型目录与 extra_models_config.yaml。"""
    root_candidates: list[tuple[Path, str]] = []
    shared_model_dirs: list[Path] = []
    desktop_yaml_dirs: dict[str, list[str]] = {}

    root_keys = {
        "basepath",
        "adoptedbasedir",
        "installpath",
        "comfypath",
        "comfyroot",
        "installdir",
        "path",
        "base_path",
        "root",
    }
    model_keys = {"modelsdir", "modelspath", "sharedmodelsdir", "models_dir"}

    def _walk_json(obj: Any, cfg_label: str, depth: int = 0) -> None:
        if depth > 6:
            return
        if isinstance(obj, dict):
            for k, v in obj.items():
                kl = str(k).strip().lower()
                if isinstance(v, str) and v.strip():
                    s = v.strip()
                    if kl in root_keys:
                        try:
                            p = Path(s).expanduser()
                            root_candidates.append((p, cfg_label))
                            root_candidates.append((p / "ComfyUI", cfg_label))
                            shared_model_dirs.append(p / "ComfyUI-Shared" / "models")
                            shared_model_dirs.append(p.parent / "ComfyUI-Shared" / "models")
                        except (OSError, ValueError):
                            pass
                    elif kl in model_keys:
                        try:
                            shared_model_dirs.append(Path(s).expanduser())
                        except (OSError, ValueError):
                            pass
                elif isinstance(v, (dict, list)):
                    _walk_json(v, cfg_label, depth + 1)
        elif isinstance(obj, list):
            for item in obj[:64]:
                if isinstance(item, (dict, list)):
                    _walk_json(item, cfg_label, depth + 1)

    for cfg_dir in _desktop_config_dirs():
        try:
            if not cfg_dir.is_dir():
                continue
        except OSError:
            continue
        for fname in ("installations.json", "settings.json", "data-location.json"):
            doc = _read_json_file_bounded(cfg_dir / fname)
            if doc is not None:
                _walk_json(doc, f"comfy_desktop:{fname}")
        for yname in ("extra_models_config.yaml", "extra_model_paths.yaml"):
            parsed = parse_extra_model_paths_yaml(cfg_dir / yname)
            if parsed:
                _merge_extra_model_dirs(desktop_yaml_dirs, parsed)

    return root_candidates, shared_model_dirs, desktop_yaml_dirs


def _detect_python_for_comfy_root(
    root: Path,
    *,
    profile_python: str | None = None,
    allow_profile_fallback: bool = False,
) -> str | None:
    candidates: list[Path] = [
        root.parent / "python_embeded" / "python.exe",
        root.parent / "python_embedded" / "python.exe",
        root / ".venv" / "Scripts" / "python.exe",
        root / ".venv" / "bin" / "python",
        root / "venv" / "Scripts" / "python.exe",
        root / "venv" / "bin" / "python",
        root.parent / ".venv" / "Scripts" / "python.exe",
        root.parent / ".venv" / "bin" / "python",
        root.parent / "venv" / "Scripts" / "python.exe",
        root.parent / "venv" / "bin" / "python",
    ]
    for cand in candidates:
        try:
            if cand.is_file():
                return str(cand.resolve())
        except OSError:
            continue
    if allow_profile_fallback and isinstance(profile_python, str) and profile_python.strip():
        try:
            pp = Path(profile_python).expanduser()
            if pp.is_file():
                return str(pp.resolve())
        except OSError:
            pass
    return None


def discover_local_comfyui_installations() -> list[dict[str, Any]]:
    """按优先级只读发现本机 ComfyUI 安装目录（profile -> Comfy Desktop 配置 -> 标准用户目录），按规范路径去重。"""
    prof = load_machine_profile()
    prof_paths = prof.get("paths") or {}
    prof_root_raw = prof_paths.get("comfy_root")
    prof_python_raw = prof_paths.get("python_exe")

    candidates: list[tuple[Path, str]] = []
    if isinstance(prof_root_raw, str) and prof_root_raw.strip():
        try:
            candidates.append((Path(prof_root_raw).expanduser(), "profile"))
        except (OSError, ValueError):
            pass

    desktop_roots, _, desktop_yaml_dirs = _collect_desktop_config_hints()
    candidates.extend(desktop_roots)

    home = Path.home()
    candidates.append((home / "ComfyUI", "standard_user_dir"))
    candidates.append((home / "Documents" / "ComfyUI", "standard_user_dir"))

    if os.name == "nt":
        local_app = (os.environ.get("LOCALAPPDATA") or "").strip()
        if local_app:
            installs_base = Path(local_app) / "Comfy-Desktop" / "ComfyUI-Installs"
            try:
                if installs_base.is_dir():
                    for child in sorted(installs_base.iterdir(), key=lambda p: p.name.lower())[:32]:
                        if child.is_dir():
                            candidates.append((child / "ComfyUI", "comfy_desktop_installs"))
                            candidates.append((child, "comfy_desktop_installs"))
            except OSError:
                pass
            candidates.append(
                (
                    Path(local_app) / "Programs" / "@comfyorgcomfyui-electron" / "resources" / "ComfyUI",
                    "comfy_desktop_installs",
                )
            )

    prof_root_norm: str | None = None
    if isinstance(prof_root_raw, str) and prof_root_raw.strip():
        try:
            prof_root_norm = os.path.normcase(str(Path(prof_root_raw).expanduser().resolve()))
        except (OSError, ValueError):
            prof_root_norm = None

    found: list[dict[str, Any]] = []
    seen_roots: set[str] = set()
    for cand_path, source in candidates:
        if not _is_valid_comfy_root(cand_path):
            continue
        try:
            resolved = cand_path.resolve()
        except OSError:
            continue
        norm_key = os.path.normcase(str(resolved))
        if norm_key in seen_roots:
            continue
        seen_roots.add(norm_key)

        models_cand = resolved / "models"
        models_dir_str: str | None = None
        try:
            if models_cand.is_dir():
                models_dir_str = str(models_cand.resolve())
        except OSError:
            models_dir_str = None

        allow_prof_py = (prof_root_norm == norm_key) or (prof_root_norm is None)
        py_exe = _detect_python_for_comfy_root(
            resolved,
            profile_python=prof_python_raw if isinstance(prof_python_raw, str) else None,
            allow_profile_fallback=allow_prof_py,
        )

        extra_dirs: dict[str, list[str]] = {}
        for yname in ("extra_model_paths.yaml", "extra_models_config.yaml"):
            parsed = parse_extra_model_paths_yaml(resolved / yname)
            if parsed:
                _merge_extra_model_dirs(extra_dirs, parsed)
        if source.startswith("comfy_desktop") and desktop_yaml_dirs:
            _merge_extra_model_dirs(extra_dirs, desktop_yaml_dirs)

        main_py = resolved / "main.py"
        launch_hint: str | None = None
        try:
            if main_py.is_file():
                launch_hint = f'"{py_exe}" "{main_py}"' if py_exe else f'python "{main_py}"'
        except OSError:
            launch_hint = None

        found.append(
            {
                "comfy_root": str(resolved),
                "source": source,
                "models_dir": models_dir_str,
                "python_exe": py_exe,
                "extra_model_dirs": extra_dirs,
                "launch_hint": launch_hint,
            }
        )

    return found


def scan_local_models_dirs(
    *,
    models_dir: str | None = None,
    comfy_root: str | None = None,
) -> tuple[dict[str, list[str]], list[str]]:
    """只读扫描本地模型目录（支持显式目录、extra_model_paths.yaml、本机档案与自动发现的安装目录）。"""
    model_roots: list[Path] = []
    yaml_folder_dirs: dict[str, list[str]] = {}

    def _add_root(cand: Path | None) -> None:
        if cand is None:
            return
        try:
            resolved = cand.expanduser().resolve()
            if resolved.is_dir():
                model_roots.append(resolved)
        except (OSError, ValueError):
            pass

    def _add_comfy_root(root_cand: Path | None) -> None:
        if root_cand is None:
            return
        try:
            resolved = root_cand.expanduser().resolve()
            if not resolved.is_dir():
                return
        except (OSError, ValueError):
            return
        _add_root(resolved / "models")
        for yname in ("extra_model_paths.yaml", "extra_models_config.yaml"):
            parsed = parse_extra_model_paths_yaml(resolved / yname)
            if parsed:
                _merge_extra_model_dirs(yaml_folder_dirs, parsed)

    explicit_mode = bool((models_dir and models_dir.strip()) or (comfy_root and comfy_root.strip()))
    if models_dir and models_dir.strip():
        _add_root(Path(models_dir.strip()))
    if comfy_root and comfy_root.strip():
        _add_comfy_root(Path(comfy_root.strip()))

    if not explicit_mode:
        prof = load_machine_profile()
        prof_paths = prof.get("paths") or {}
        if isinstance(prof_paths.get("models_dir"), str) and prof_paths["models_dir"].strip():
            _add_root(Path(prof_paths["models_dir"].strip()))
        for extra_d in prof_paths.get("extra_model_dirs") or []:
            if isinstance(extra_d, str) and extra_d.strip():
                _add_root(Path(extra_d.strip()))
        if isinstance(prof_paths.get("comfy_root"), str) and prof_paths["comfy_root"].strip():
            _add_comfy_root(Path(prof_paths["comfy_root"].strip()))

        for inst in discover_local_comfyui_installations():
            if isinstance(inst.get("models_dir"), str) and inst["models_dir"]:
                _add_root(Path(inst["models_dir"]))
            inst_extra = inst.get("extra_model_dirs")
            if isinstance(inst_extra, dict):
                _merge_extra_model_dirs(yaml_folder_dirs, inst_extra)

        _, shared_dirs, desktop_yaml_dirs = _collect_desktop_config_hints()
        for sd in shared_dirs:
            _add_root(sd)
        _add_root(Path.home() / "Documents" / "ComfyUI-Shared" / "models")
        if desktop_yaml_dirs:
            _merge_extra_model_dirs(yaml_folder_dirs, desktop_yaml_dirs)

    # 去重 model_roots
    dedup_roots: list[Path] = []
    seen_root_keys: set[str] = set()
    for r in model_roots:
        nk = os.path.normcase(str(r))
        if nk not in seen_root_keys:
            seen_root_keys.add(nk)
            dedup_roots.append(r)

    scanned_roots: list[str] = []
    seen_scanned: set[str] = set()

    def _record_scanned_root(p: Path) -> None:
        s = str(p)
        nk = os.path.normcase(s)
        if nk not in seen_scanned:
            seen_scanned.add(nk)
            scanned_roots.append(s)

    folder_dirs_to_walk: dict[str, list[Path]] = {}
    seen_folder_dir: dict[str, set[str]] = {}

    def _queue_folder_dir(folder_key: str, dir_path: Path) -> None:
        fk = folder_key.lower().strip()
        if fk not in _STANDARD_MODEL_SCAN_SUBDIRS:
            return
        try:
            resolved = dir_path.resolve()
            if not resolved.is_dir():
                return
        except OSError:
            return
        nk = os.path.normcase(str(resolved))
        bucket = seen_folder_dir.setdefault(fk, set())
        if nk not in bucket:
            bucket.add(nk)
            folder_dirs_to_walk.setdefault(fk, []).append(resolved)

    for root in dedup_roots:
        _record_scanned_root(root)
        matched_any_sub = False
        for sub in _STANDARD_MODEL_SCAN_SUBDIRS:
            sub_dir = root / sub
            try:
                if sub_dir.is_dir():
                    matched_any_sub = True
                    _queue_folder_dir(sub, sub_dir)
            except OSError:
                continue
        if not matched_any_sub and root.name.lower() in _STANDARD_MODEL_SCAN_SUBDIRS:
            _queue_folder_dir(root.name.lower(), root)

    for fk, dirs in yaml_folder_dirs.items():
        fl = fk.lower().strip()
        if fl not in _STANDARD_MODEL_SCAN_SUBDIRS:
            continue
        for d in dirs:
            dp = Path(d)
            try:
                if dp.is_dir():
                    resolved_dp = dp.resolve()
                    _record_scanned_root(resolved_dp)
                    _queue_folder_dir(fl, resolved_dp)
            except OSError:
                continue

    folder_to_files: dict[str, list[str]] = {}
    total_files = 0

    for fk in _STANDARD_MODEL_SCAN_SUBDIRS:
        dirs = folder_dirs_to_walk.get(fk)
        if not dirs:
            continue
        seen_rel: set[str] = set()
        found_files: list[str] = []
        for base_dir in dirs:
            if total_files >= _MAX_SCANNED_MODEL_FILES:
                break
            base_str = str(base_dir)
            base_depth = len(base_dir.parts)
            try:
                for cur_root, dirnames, filenames in os.walk(base_str, followlinks=False):
                    cur_path = Path(cur_root)
                    rel_depth = len(cur_path.parts) - base_depth
                    if rel_depth >= _MAX_MODEL_WALK_DEPTH:
                        dirnames[:] = []
                    else:
                        dirnames[:] = sorted(
                            d for d in dirnames if not d.startswith(".") and d != "__pycache__"
                        )
                    for fname in sorted(filenames):
                        if total_files >= _MAX_SCANNED_MODEL_FILES:
                            break
                        if fname.startswith("."):
                            continue
                        fl_name = fname.lower()
                        if fl_name.endswith(".part") or fl_name.endswith(".tmp"):
                            continue
                        if not fl_name.endswith(MODEL_FILE_EXTS):
                            continue
                        try:
                            rel_posix = (cur_path / fname).relative_to(base_dir).as_posix()
                        except ValueError:
                            continue
                        rel_key = rel_posix.lower()
                        if rel_key not in seen_rel:
                            seen_rel.add(rel_key)
                            found_files.append(rel_posix)
                            total_files += 1
                    if total_files >= _MAX_SCANNED_MODEL_FILES:
                        break
            except OSError:
                continue
        if found_files:
            found_files.sort(key=lambda s: s.lower())
            folder_to_files[fk] = found_files

    return folder_to_files, scanned_roots


def _henjicc_auth_headers() -> dict[str, str] | None:
    tok = (os.environ.get("HENJICC_PS_TOKEN") or "").strip()
    if tok:
        return {"Authorization": f"Bearer {tok}"}
    return None


def _henjicc_http_json(
    base_url: str,
    path: str,
    *,
    method: str = "GET",
    json_body: Any = None,
    timeout: float = 3.0,
    allow_status: tuple[int, ...] = (200, 401, 403, 404, 405),
) -> tuple[int, Any]:
    status, _, raw = http_request(
        base_url,
        path,
        method=method,
        json_body=json_body,
        headers=_henjicc_auth_headers(),
        timeout=timeout,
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


def _summarize_henjicc_telemetry(raw: dict[str, Any]) -> dict[str, Any]:
    """防御性解析 /henjicc/ps/telemetry（兼容扁平 camelCase 与嵌套字典结构，精确换算 Bytes/MiB/GiB）。"""
    gpu_d = raw.get("gpu") if isinstance(raw.get("gpu"), dict) else {}
    vram_d = raw.get("vram") if isinstance(raw.get("vram"), dict) else {}
    ram_d = raw.get("ram") if isinstance(raw.get("ram"), dict) else {}
    cpu_d = raw.get("cpu") if isinstance(raw.get("cpu"), dict) else {}
    queue_d = raw.get("queue") if isinstance(raw.get("queue"), dict) else {}

    def _is_num(val: Any) -> bool:
        return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)

    def _first_val(sources: tuple[tuple[dict[str, Any], str], ...]) -> Any:
        for obj, key in sources:
            if key in obj and obj[key] is not None:
                return obj[key]
        return None

    def _first_str(sources: tuple[tuple[dict[str, Any], str], ...]) -> str | None:
        v = _first_val(sources)
        if isinstance(v, str) and v.strip():
            return v.strip()
        return None

    def _first_num(sources: tuple[tuple[dict[str, Any], str], ...]) -> float | int | None:
        v = _first_val(sources)
        return v if _is_num(v) else None

    def _first_int(sources: tuple[tuple[dict[str, Any], str], ...]) -> int | None:
        v = _first_num(sources)
        return int(round(v)) if v is not None else None

    def _extract_gib(
        *,
        bytes_sources: tuple[tuple[dict[str, Any], str], ...] = (),
        mib_sources: tuple[tuple[dict[str, Any], str], ...] = (),
        gib_sources: tuple[tuple[dict[str, Any], str], ...] = (),
        auto_sources: tuple[tuple[dict[str, Any], str], ...] = (),
        ref_auto_val: float | int | None = None,
    ) -> float | None:
        b = _first_num(bytes_sources)
        if b is not None and b >= 0:
            return round(float(b) / (1024**3), 2)
        g = _first_num(gib_sources)
        if g is not None and g >= 0:
            return round(float(g), 2)
        m = _first_num(mib_sources)
        if m is not None and m >= 0:
            return round(float(m) / 1024.0, 2)
        a = _first_num(auto_sources)
        if a is not None and a >= 0:
            scale_ref = max(float(a), float(ref_auto_val) if _is_num(ref_auto_val) else 0.0)
            if scale_ref >= 1024 * 1024:
                return round(float(a) / (1024**3), 2)
            if scale_ref > 2048:
                return round(float(a) / 1024.0, 2)
            return round(float(a), 2)
        return None

    ded_total_auto_ref = _first_num(
        (
            (raw, "vramDedicatedTotal"),
            (raw, "vramTotal"),
            (vram_d, "dedicatedTotal"),
            (vram_d, "total"),
        )
    )
    shr_total_auto_ref = _first_num(
        (
            (raw, "vramSharedTotal"),
            (vram_d, "sharedTotal"),
        )
    )
    ram_total_auto_ref = _first_num(
        (
            (raw, "ramTotal"),
            (ram_d, "total"),
        )
    )

    vram_ded_total = _extract_gib(
        bytes_sources=(
            (raw, "vramDedicatedTotalBytes"),
            (vram_d, "dedicatedTotalBytes"),
            (raw, "vramTotalBytes"),
            (vram_d, "totalBytes"),
        ),
        gib_sources=(
            (raw, "vramDedicatedTotalGib"),
            (vram_d, "dedicatedTotalGib"),
            (raw, "vramTotalGib"),
            (vram_d, "totalGib"),
        ),
        mib_sources=(
            (raw, "vramDedicatedTotalMib"),
            (vram_d, "dedicatedTotalMib"),
            (raw, "vramTotalMib"),
            (vram_d, "totalMib"),
        ),
        auto_sources=(
            (raw, "vramDedicatedTotal"),
            (vram_d, "dedicatedTotal"),
            (raw, "vramTotal"),
            (vram_d, "total"),
        ),
        ref_auto_val=ded_total_auto_ref,
    )
    vram_ded_used = _extract_gib(
        bytes_sources=(
            (raw, "vramDedicatedUsedBytes"),
            (vram_d, "dedicatedUsedBytes"),
            (raw, "vramUsedBytes"),
            (vram_d, "usedBytes"),
        ),
        gib_sources=(
            (raw, "vramDedicatedUsedGib"),
            (vram_d, "dedicatedUsedGib"),
            (raw, "vramUsedGib"),
            (vram_d, "usedGib"),
        ),
        mib_sources=(
            (raw, "vramDedicatedUsedMib"),
            (vram_d, "dedicatedUsedMib"),
            (raw, "vramUsedMib"),
            (vram_d, "usedMib"),
        ),
        auto_sources=(
            (raw, "vramDedicatedUsed"),
            (vram_d, "dedicatedUsed"),
            (raw, "vramUsed"),
            (vram_d, "used"),
        ),
        ref_auto_val=ded_total_auto_ref,
    )
    vram_shr_total = _extract_gib(
        bytes_sources=((raw, "vramSharedTotalBytes"), (vram_d, "sharedTotalBytes")),
        gib_sources=((raw, "vramSharedTotalGib"), (vram_d, "sharedTotalGib")),
        mib_sources=((raw, "vramSharedTotalMib"), (vram_d, "sharedTotalMib")),
        auto_sources=((raw, "vramSharedTotal"), (vram_d, "sharedTotal")),
        ref_auto_val=shr_total_auto_ref,
    )
    vram_shr_used = _extract_gib(
        bytes_sources=((raw, "vramSharedUsedBytes"), (vram_d, "sharedUsedBytes")),
        gib_sources=((raw, "vramSharedUsedGib"), (vram_d, "sharedUsedGib")),
        mib_sources=((raw, "vramSharedUsedMib"), (vram_d, "sharedUsedMib")),
        auto_sources=((raw, "vramSharedUsed"), (vram_d, "sharedUsed")),
        ref_auto_val=shr_total_auto_ref,
    )
    ram_total = _extract_gib(
        bytes_sources=((raw, "ramTotalBytes"), (ram_d, "totalBytes")),
        gib_sources=((raw, "ramTotalGib"), (ram_d, "totalGib")),
        mib_sources=((raw, "ramTotalMib"), (ram_d, "totalMib")),
        auto_sources=((raw, "ramTotal"), (ram_d, "total")),
        ref_auto_val=ram_total_auto_ref,
    )
    ram_used = _extract_gib(
        bytes_sources=((raw, "ramUsedBytes"), (ram_d, "usedBytes")),
        gib_sources=((raw, "ramUsedGib"), (ram_d, "usedGib")),
        mib_sources=((raw, "ramUsedMib"), (ram_d, "usedMib")),
        auto_sources=((raw, "ramUsed"), (ram_d, "used")),
        ref_auto_val=ram_total_auto_ref,
    )

    unified_raw = _first_val(
        (
            (raw, "unifiedMemory"),
            (raw, "unified_memory"),
            (vram_d, "unifiedMemory"),
            (gpu_d, "unifiedMemory"),
        )
    )
    unified_mem = unified_raw if isinstance(unified_raw, bool) else None

    return {
        "gpu_name": _first_str(((raw, "gpuName"), (gpu_d, "name"), (raw, "gpu_name"))),
        "source": _first_str(((raw, "telemetrySource"), (raw, "source"), (gpu_d, "source"))),
        "unified_memory": unified_mem,
        "gpu_util_pct": _first_int(
            ((raw, "gpuUtil"), (raw, "gpuUtilPct"), (gpu_d, "util"), (gpu_d, "utilPct"), (raw, "gpu_util_pct"))
        ),
        "gpu_temp_c": _first_int(
            ((raw, "gpuTemp"), (raw, "gpuTempC"), (gpu_d, "temp"), (gpu_d, "tempC"), (raw, "gpu_temp_c"))
        ),
        "vram_dedicated_used_gib": vram_ded_used,
        "vram_dedicated_total_gib": vram_ded_total,
        "vram_shared_used_gib": vram_shr_used,
        "vram_shared_total_gib": vram_shr_total,
        "ram_used_gib": ram_used,
        "ram_total_gib": ram_total,
        "cpu_util_pct": _first_int(
            ((raw, "cpuUtil"), (raw, "cpuUtilPct"), (cpu_d, "util"), (cpu_d, "utilPct"), (raw, "cpu_util_pct"))
        ),
        "queue_running": _first_int(((raw, "queueRunning"), (queue_d, "running"), (raw, "queue_running"))),
        "queue_pending": _first_int(((raw, "queuePending"), (queue_d, "pending"), (raw, "queue_pending"))),
    }


def _probe_henjicc_bridge(
    base_url: str,
    *,
    include_telemetry: bool = False,
    include_runtime: bool = False,
) -> dict[str, Any]:
    """可选探测 ComfyUI-Henjicc Bridge（零强制依赖，未安装时静默降级返回 {'installed': False}）。"""
    try:
        st, cap = _henjicc_http_json(
            base_url,
            "/henjicc/ps/capabilities",
            timeout=2.5,
            allow_status=(200, 401, 403, 404, 405),
        )
    except ComfyError:
        return {"installed": False}

    if st != 200 or not isinstance(cap, dict):
        return {"installed": False}
    if cap.get("bridgeAvailable") is False:
        return {"installed": False}
    if not any(k in cap for k in ("nodeVersion", "bridgeProtocol", "protocolVersion", "features", "bridgeAvailable")):
        return {"installed": False}

    raw_features = cap.get("features") if isinstance(cap.get("features"), dict) else {}
    features: dict[str, bool] = {}
    for fk in (
        "telemetry",
        "runtimeInspect",
        "jobCancel",
        "jobsApi",
        "preflight",
        "rawBlobTransfer",
        "rawOutputTransfer",
        "workflowSync",
        "svgOutput",
    ):
        if fk in raw_features:
            features[fk] = bool(raw_features[fk])
        elif fk in cap:
            features[fk] = bool(cap[fk])
    for fk, fv in raw_features.items():
        if fk not in features and isinstance(fv, bool):
            features[fk] = fv

    out: dict[str, Any] = {
        "installed": True,
        "node_version": cap.get("nodeVersion"),
        "bridge_protocol": cap.get("bridgeProtocol") if "bridgeProtocol" in cap else cap.get("protocolVersion"),
        "features": features,
    }

    if include_telemetry and features.get("telemetry"):
        try:
            t_st, t_raw = _henjicc_http_json(
                base_url,
                "/henjicc/ps/telemetry",
                timeout=3.0,
                allow_status=(200, 401, 403, 404, 405, 500),
            )
            if t_st == 200 and isinstance(t_raw, dict):
                out["telemetry"] = _summarize_henjicc_telemetry(t_raw)
        except ComfyError:
            pass

    if include_runtime and features.get("runtimeInspect"):
        try:
            r_st, r_raw = _henjicc_http_json(
                base_url,
                "/henjicc/ps/runtime",
                timeout=3.0,
                allow_status=(200, 401, 403, 404, 405),
            )
            if r_st == 200 and isinstance(r_raw, dict):
                rt_summary: dict[str, Any] = {}
                for rk in (
                    "basePath",
                    "modelsRoot",
                    "inputDir",
                    "outputDir",
                    "customNodesDirs",
                    "modelSearchPaths",
                    "pythonExecutable",
                    "installedCustomNodes",
                    "hasComfyManager",
                    "importFailures",
                ):
                    if rk in r_raw:
                        rt_summary[rk] = r_raw[rk]
                out["runtime"] = rt_summary
        except ComfyError:
            pass

    return out


def _collect_hardware_state(
    base_url: str,
    *,
    check_nvidia: bool = True,
    fetch_queue: bool = True,
    probe_bridge: bool = True,
    include_bridge_runtime: bool = False,
) -> dict[str, Any]:
    """统一采集 /system_stats、队列状态、可选 ComfyUI-Henjicc 遥测、本机进程归属与硬件预算，供 probe 与 recommend 共享。"""
    _, stats = http_json(base_url, "/system_stats", timeout=5.0)
    if not isinstance(stats, dict) or not isinstance(stats.get("system"), dict) or not isinstance(stats.get("devices"), list):
        raise ComfyError(f"/system_stats 返回格式异常（目标服务可能不是 ComfyUI）: {str(stats)[:200]}")

    queue: dict[str, Any] | None = None
    if fetch_queue:
        _, queue_raw = http_json(base_url, "/queue", timeout=5.0)
        if not isinstance(queue_raw, dict):
            raise ComfyError(f"/queue 返回格式异常: {str(queue_raw)[:200]}")
        queue = queue_raw

    henjicc_bridge: dict[str, Any] = (
        _probe_henjicc_bridge(
            base_url,
            include_telemetry=True,
            include_runtime=include_bridge_runtime,
        )
        if probe_bridge
        else {"installed": False}
    )
    bridge_telemetry = (
        henjicc_bridge.get("telemetry")
        if henjicc_bridge.get("installed") and isinstance(henjicc_bridge.get("telemetry"), dict)
        else None
    )

    sys_info = stats.get("system", {})
    devices = [d for d in stats.get("devices", []) if isinstance(d, dict)]
    dev0 = devices[0] if devices else {}

    def to_gib(val: Any) -> float | None:
        return round(val / (1024**3), 2) if isinstance(val, (int, float)) and not isinstance(val, bool) else None

    ram_total = to_gib(sys_info.get("ram_total"))
    ram_free = to_gib(sys_info.get("ram_free"))
    vram_total = to_gib(dev0.get("vram_total"))
    vram_free = to_gib(dev0.get("vram_free"))
    torch_vram_total = to_gib(dev0.get("torch_vram_total"))
    torch_vram_free = to_gib(dev0.get("torch_vram_free"))
    dev_type = dev0.get("type")
    dev_t = str(dev_type or "").lower()
    dev_index = dev0.get("index") if isinstance(dev0.get("index"), int) else None
    q_running = len(queue.get("queue_running", [])) if isinstance(queue, dict) else None
    q_pending = len(queue.get("queue_pending", [])) if isinstance(queue, dict) else None

    # 若安装 ComfyUI-Henjicc 且返回精准遥测，补齐缺失显存/内存项并获取统一内存判定
    bridge_unified: bool | None = None
    if bridge_telemetry is not None:
        if isinstance(bridge_telemetry.get("unified_memory"), bool):
            bridge_unified = bridge_telemetry["unified_memory"]
        if vram_total is None and bridge_telemetry.get("vram_dedicated_total_gib") is not None:
            vram_total = bridge_telemetry["vram_dedicated_total_gib"]
        if (
            vram_free is None
            and vram_total is not None
            and bridge_telemetry.get("vram_dedicated_used_gib") is not None
        ):
            vram_free = round(max(0.0, vram_total - bridge_telemetry["vram_dedicated_used_gib"]), 2)
        if ram_total is None and bridge_telemetry.get("ram_total_gib") is not None:
            ram_total = bridge_telemetry["ram_total_gib"]
        if (
            ram_free is None
            and ram_total is not None
            and bridge_telemetry.get("ram_used_gib") is not None
        ):
            ram_free = round(max(0.0, ram_total - bridge_telemetry["ram_used_gib"]), 2)

    # 1) 先探测本机进程与 RAM 归属（含跨 OS / 隧道 / 容器端口转发识别）
    parsed_url = urllib.parse.urlparse(base_url)
    is_local_host = _is_loopback_host(parsed_url.hostname)
    try:
        port = parsed_url.port
    except ValueError:
        port = None
    if port is None:
        port = 443 if parsed_url.scheme == "https" else 80

    if is_local_host:
        local_proc = inspect_local_comfyui_process(port, server_os=sys_info.get("os"))
    else:
        local_proc = {
            "pid": None,
            "listener_pids": [],
            "listener_names": [],
            "ram_rss_gib": None,
            "is_proxy_forward": False,
            "attribution": "unavailable_remote_or_unmatched",
            "other_gpu_processes": [],
        }

    is_proxy_forward = bool(local_proc.get("is_proxy_forward"))
    ram_used_total = (
        round(max(0.0, ram_total - ram_free), 2)
        if (ram_total is not None and ram_free is not None)
        else None
    )
    ram_comfyui_held = local_proc["ram_rss_gib"]
    ram_other_apps = (
        round(max(0.0, ram_used_total - ram_comfyui_held), 2)
        if (ram_used_total is not None and ram_comfyui_held is not None)
        else None
    )
    if ram_total is not None and ram_free is not None:
        if (q_running or 0) == 0 and ram_comfyui_held is not None:
            ram_effective_available = round(min(ram_total, ram_free + ram_comfyui_held), 2)
        else:
            ram_effective_available = ram_free
    else:
        ram_effective_available = None

    # 2) 显存归属拆分：区分镜像/统一后端 vs 离散后端（扣除 torch_vram_free 防止重复计入）
    vram_used_total = (
        round(max(0.0, vram_total - vram_free), 2)
        if (vram_total is not None and vram_free is not None)
        else None
    )
    is_mirrored = (
        dev_t in ("mps", "cpu", "privateuseone")
        or (
            vram_total is not None
            and torch_vram_total is not None
            and torch_vram_total == vram_total
            and vram_free is not None
            and torch_vram_free is not None
            and torch_vram_free == vram_free
        )
    )
    vram_comfyui_reserved: float | None = None
    if is_mirrored:
        if ram_comfyui_held is not None and vram_used_total is not None:
            vram_comfyui_held = round(min(vram_used_total, ram_comfyui_held), 2)
            vram_other_apps = round(max(0.0, vram_used_total - vram_comfyui_held), 2)
            if vram_total is not None and vram_free is not None:
                if (q_running or 0) == 0:
                    vram_effective_available = round(min(vram_total, vram_free + vram_comfyui_held), 2)
                else:
                    vram_effective_available = vram_free
            else:
                vram_effective_available = None
        else:
            vram_comfyui_held = None
            vram_other_apps = None
            vram_effective_available = vram_free
    else:
        vram_comfyui_reserved = torch_vram_total
        if torch_vram_total is not None:
            if torch_vram_free is not None:
                vram_comfyui_held = round(max(0.0, torch_vram_total - torch_vram_free), 2)
            else:
                vram_comfyui_held = torch_vram_total
        else:
            vram_comfyui_held = None
        vram_other_apps = (
            round(max(0.0, vram_used_total - vram_comfyui_held), 2)
            if (vram_used_total is not None and vram_comfyui_held is not None)
            else None
        )
        if vram_total is not None and vram_free is not None:
            if (q_running or 0) == 0 and vram_comfyui_held is not None:
                vram_effective_available = round(min(vram_total, vram_free + vram_comfyui_held), 2)
            else:
                vram_effective_available = vram_free
        else:
            vram_effective_available = None

    # 3) 仅本机非代理 CUDA 且存在潜在外部占用 (>=0.25 GiB) 且拿到 listener_pids 时才调用 nvidia-smi
    other_gpu_procs: list[dict[str, Any]] = []
    if (
        check_nvidia
        and is_local_host
        and not is_proxy_forward
        and dev_t == "cuda"
        and local_proc.get("listener_pids")
        and (vram_other_apps is None or vram_other_apps >= 0.25)
    ):
        other_gpu_procs = inspect_nvidia_other_processes(
            local_proc["listener_pids"],
            device_index=dev_index,
        )

    dev_name_eff = dev0.get("name") or (bridge_telemetry.get("gpu_name") if bridge_telemetry else None)
    vram_flags = extract_comfyui_vram_flags(sys_info.get("argv"))
    hardware_budget = estimate_hardware_budget(
        vram_total=vram_total,
        vram_free=vram_free,
        vram_comfyui_held=vram_comfyui_held,
        vram_other_apps=vram_other_apps,
        vram_effective_available=vram_effective_available,
        ram_total=ram_total,
        ram_free=ram_free,
        ram_comfyui_held=ram_comfyui_held,
        ram_other_apps=ram_other_apps,
        ram_effective_available=ram_effective_available,
        device_type=dev_type,
        queue_running=q_running,
        other_gpu_processes=other_gpu_procs,
        device_name=dev_name_eff,
        vram_flags=vram_flags,
        unified_memory_override=bridge_unified,
    )

    device_out: dict[str, Any] = {
        "index": dev_index,
        "name": dev_name_eff,
        "type": dev_type,
        "vram_total_gib": vram_total,
        "vram_free_gib": vram_free,
        "vram_comfyui_held_gib": vram_comfyui_held,
        "vram_comfyui_reserved_gib": vram_comfyui_reserved,
        "vram_comfyui_pool_free_gib": torch_vram_free,
        "vram_other_apps_gib": vram_other_apps,
        "vram_effective_available_gib": vram_effective_available,
        "other_gpu_processes": other_gpu_procs,
    }
    if bridge_telemetry is not None:
        for b_key, out_key in (
            ("vram_dedicated_total_gib", "vram_dedicated_total_gib"),
            ("vram_dedicated_used_gib", "vram_dedicated_used_gib"),
            ("vram_shared_total_gib", "vram_shared_total_gib"),
            ("vram_shared_used_gib", "vram_shared_used_gib"),
            ("gpu_util_pct", "gpu_util_pct"),
            ("gpu_temp_c", "gpu_temp_c"),
            ("source", "telemetry_source"),
        ):
            if bridge_telemetry.get(b_key) is not None:
                device_out[out_key] = bridge_telemetry[b_key]

    busy = bool(q_running and q_running > 0)
    if busy:
        if vram_total is not None and vram_other_apps is not None:
            effective_vram_for_planning: float | None = round(max(0.0, vram_total - vram_other_apps), 2)
        elif vram_total is not None:
            effective_vram_for_planning = vram_total
        else:
            effective_vram_for_planning = vram_effective_available
    else:
        effective_vram_for_planning = (
            vram_effective_available if vram_effective_available is not None else vram_total
        )
    if hardware_budget.get("unified_memory_hint"):
        cand_vals = [v for v in (effective_vram_for_planning, ram_effective_available, ram_total) if v is not None]
        if cand_vals:
            effective_vram_for_planning = round(max(cand_vals), 2)

    return {
        "stats": stats,
        "sys_info": sys_info,
        "devices": devices,
        "device_out": device_out,
        "ram_total": ram_total,
        "ram_free": ram_free,
        "ram_comfyui_held": ram_comfyui_held,
        "ram_other_apps": ram_other_apps,
        "ram_effective_available": ram_effective_available,
        "vram_flags": vram_flags,
        "hardware_budget": hardware_budget,
        "effective_vram_for_planning": effective_vram_for_planning,
        "queue_running": q_running,
        "queue_pending": q_pending,
        "is_local_host": is_local_host,
        "is_proxy_forward": is_proxy_forward,
        "local_proc": local_proc,
        "henjicc_bridge": henjicc_bridge,
        "to_gib": to_gib,
    }


def cmd_probe(args: argparse.Namespace) -> dict[str, Any]:
    if getattr(args, "discover_local", False):
        prof = load_machine_profile()
        installs = discover_local_comfyui_installations()
        return {
            "skill_version": SKILL_VERSION,
            "mode": "offline_local_discovery",
            "online": False,
            "discovered_installations": installs,
            "profile_endpoints": prof.get("endpoints") or [],
            "profile_paths": prof.get("paths") or {},
            "hint": (
                "已只读发现本机 ComfyUI 安装目录；若服务尚未启动，可按 launch_hint 启动 ComfyUI，"
                "或直接使用离线命令：`models --offline`、`ui-to-api --offline`、`validate --offline`、`node --offline`、`custom-nodes env --offline`。"
                if installs
                else "未在本机常见目录发现 ComfyUI 安装；若已装在自定义路径，可用 `profile set --comfy-root <路径>` 记录，或直接启动 ComfyUI 并传入 `--url`。"
            ),
        }

    try:
        base_url = resolve_base_url(args.url)
        hw = _collect_hardware_state(
            base_url,
            check_nvidia=True,
            fetch_queue=True,
            probe_bridge=True,
            include_bridge_runtime=True,
        )
    except ComfyError as exc:
        discovered_note = ""
        try:
            installs = discover_local_comfyui_installations()
            if installs:
                roots_preview = ", ".join(item["comfy_root"] for item in installs[:3])
                discovered_note = f"；已在本机发现 ComfyUI 安装目录: {roots_preview}"
        except Exception:
            pass
        raise ComfyError(
            f"{exc}{discovered_note}。"
            "若 ComfyUI 尚未启动，可先启动服务，或改用离线命令："
            "`probe --discover-local`、`models --offline`、`ui-to-api --offline`、`validate --offline`、`custom-nodes env --offline`。"
        ) from exc
    sys_info = hw["sys_info"]
    devices = hw["devices"]
    local_proc = hw["local_proc"]
    henjicc_bridge = hw["henjicc_bridge"]
    bridge_rt = henjicc_bridge.get("runtime") if isinstance(henjicc_bridge.get("runtime"), dict) else None
    to_gib = hw["to_gib"]

    # 3 项可选特性探测各自容错，模板探测改用 HEAD（405 再 GET 且不解析 1MB JSON）
    jobs_supported = False
    try:
        jobs_status, _ = http_json(
            base_url, "/api/jobs?limit=1", timeout=3.0, allow_status=(200, 400, 404, 405, 500)
        )
        jobs_supported = jobs_status == 200
    except ComfyError:
        pass

    tpl_supported = False
    try:
        tpl_status, _, _ = http_request(base_url, "/templates/index.json", method="HEAD", timeout=3.0)
        if tpl_status == 405:
            tpl_status, _, _ = http_request(base_url, "/templates/index.json", method="GET", timeout=3.0)
        tpl_supported = tpl_status == 200
    except ComfyError:
        pass

    ud_supported = False
    try:
        ud_status, _ = http_json(
            base_url,
            "/api/userdata?dir=workflows&recurse=false",
            timeout=3.0,
            allow_status=(200, 404, 405),
        )
        if ud_status != 200:
            ud_status, _ = http_json(
                base_url,
                "/userdata?dir=workflows&recurse=false",
                timeout=3.0,
                allow_status=(200, 404, 405),
            )
        ud_supported = ud_status == 200
    except ComfyError:
        pass

    # 磁盘余量（代理/容器转发不混用本机默认盘；显式 --disk-path 照常探测）
    disk_info = None
    if args.disk_path:
        disk_info = probe_local_disk_space(Path(args.disk_path).expanduser())
    elif hw["is_local_host"] and not hw["is_proxy_forward"]:
        prof_paths = load_machine_profile().get("paths") or {}
        hint = (
            prof_paths.get("models_dir")
            or prof_paths.get("comfy_root")
            or (bridge_rt.get("modelsRoot") if bridge_rt else None)
            or (bridge_rt.get("basePath") if bridge_rt else None)
        )
        disk_info = probe_local_disk_space(Path(hint).expanduser() if hint else None)
        if disk_info is None and hint:
            disk_info = probe_local_disk_space(None)

    result: dict[str, Any] = {
        "skill_version": SKILL_VERSION,
        "url": base_url,
        "comfyui_version": sys_info.get("comfyui_version"),
        "python_version": sys_info.get("python_version"),
        "os": sys_info.get("os"),
        "vram_flags": hw["vram_flags"],
        "devices_count": len(devices),
        "ram": {
            "total_gib": hw["ram_total"],
            "free_gib": hw["ram_free"],
            "comfyui_held_gib": hw["ram_comfyui_held"],
            "other_apps_gib": hw["ram_other_apps"],
            "effective_available_gib": hw["ram_effective_available"],
            "attribution": local_proc["attribution"],
        },
        "ram_total_gib": hw["ram_total"],
        "ram_free_gib": hw["ram_free"],
        "device": hw["device_out"],
        "local_disk": disk_info,
        "hardware_budget": hw["hardware_budget"],
        "queue_running": hw["queue_running"],
        "queue_pending": hw["queue_pending"],
        "features": {
            "jobs_api": jobs_supported,
            "official_templates": tpl_supported,
            "userdata_workflows": ud_supported,
            "henjicc_bridge": bool(henjicc_bridge.get("installed")),
        },
        "henjicc_bridge": henjicc_bridge,
    }
    if len(devices) > 1:
        result["all_devices"] = [
            {
                "index": d.get("index"),
                "name": d.get("name"),
                "type": d.get("type"),
                "vram_total_gib": to_gib(d.get("vram_total")),
                "vram_free_gib": to_gib(d.get("vram_free")),
                "torch_vram_total_gib": to_gib(d.get("torch_vram_total")),
                "torch_vram_free_gib": to_gib(d.get("torch_vram_free")),
            }
            for d in devices
        ]

    if args.save_profile:
        prof = load_machine_profile()
        clean_ep_url, _ = _inspect_endpoint_url(base_url)
        old_ep = next(
            (ep for ep in (prof.get("endpoints") or []) if isinstance(ep, dict) and ep.get("url") == clean_ep_url),
            None,
        )
        existing_eps = [
            ep for ep in (prof.get("endpoints") or []) if isinstance(ep, dict) and ep.get("url") != clean_ep_url
        ]
        new_ep: dict[str, Any] = {
            "url": clean_ep_url,
            "comfyui_version": result["comfyui_version"],
            "last_ok_at": utc_now_iso(),
        }
        if old_ep and old_ep.get("note"):
            new_ep["note"] = old_ep["note"]
        prof["endpoints"] = [new_ep, *existing_eps]
        prof["hardware"] = {
            "os": result["os"],
            "device_name": result["device"]["name"],
            "device_type": result["device"]["type"],
            "vram_total_gib": result["device"]["vram_total_gib"],
            "ram_total_gib": result["ram_total_gib"],
            "comfyui_version": result["comfyui_version"],
        }
        if hw["is_local_host"] and not hw["is_proxy_forward"] and bridge_rt:
            paths = dict(prof.get("paths") or {})
            bp = bridge_rt.get("basePath")
            if (
                not paths.get("comfy_root")
                and isinstance(bp, str)
                and bp.strip()
                and not _detect_secret_reason(bp)
                and _is_valid_comfy_root(Path(bp.strip()))
            ):
                paths["comfy_root"] = str(Path(bp.strip()).resolve())[:MAX_PATH_CHARS]
            mr = bridge_rt.get("modelsRoot")
            if (
                not paths.get("models_dir")
                and isinstance(mr, str)
                and mr.strip()
                and not _detect_secret_reason(mr)
                and Path(mr.strip()).is_dir()
            ):
                paths["models_dir"] = str(Path(mr.strip()).resolve())[:MAX_PATH_CHARS]
            pe = bridge_rt.get("pythonExecutable")
            if (
                not paths.get("python_exe")
                and isinstance(pe, str)
                and pe.strip()
                and not _detect_secret_reason(pe)
                and Path(pe.strip()).is_file()
            ):
                paths["python_exe"] = str(Path(pe.strip()).resolve())[:MAX_PATH_CHARS]
            prof["paths"] = paths
        saved_path = save_machine_profile(prof)
        result["profile_saved"] = str(saved_path)

    return result
