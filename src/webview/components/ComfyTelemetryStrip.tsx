import { useEffect, useState } from "react";
import type { ComfySystemTelemetry } from "../../core/types/comfyui";
import { t } from "../../i18n";
import { rpc } from "../../webview-bridge/client";
import type { ComfyTelemetryResult } from "../../webview-bridge/protocol";

const GIB = 1024 * 1024 * 1024;
const SHARED_VRAM_SPILL_WARN_BYTES = GIB;

function formatTotalGb(bytes: number): string {
  const gb = bytes / GIB;
  const rounded = Math.round(gb);
  if (Math.abs(gb - rounded) <= 0.18 && rounded >= 1) {
    return `${rounded}G`;
  }
  return `${gb.toFixed(1)}G`;
}

function formatUsedGb(bytes: number): string {
  const gb = bytes / GIB;
  if (gb >= 100) return String(Math.round(gb));
  return gb.toFixed(1);
}

export type TelemetryTone = "normal" | "warn" | "danger";

function resolveUsageTone(pct: number): TelemetryTone {
  if (pct >= 93) return "danger";
  if (pct >= 85) return "warn";
  return "normal";
}

function isPositiveFinite(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val > 0;
}

function isNonNegativeFinite(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

function isApproxEqualBytes(a: number, b: number, tolerance = 0.15): boolean {
  const maxVal = Math.max(a, b);
  if (maxVal <= 0) return false;
  return Math.abs(a - b) / maxVal <= tolerance;
}

function resolveVramTone(
  pct: number,
  vramSharedUsedBytes?: number,
  vramSharedTotalBytes?: number,
): TelemetryTone {
  const base = resolveUsageTone(pct);
  if (
    !isNonNegativeFinite(vramSharedUsedBytes) ||
    vramSharedUsedBytes < SHARED_VRAM_SPILL_WARN_BYTES
  ) {
    return base;
  }
  if (
    base === "danger" ||
    (isPositiveFinite(vramSharedTotalBytes) &&
      vramSharedUsedBytes / vramSharedTotalBytes >= 0.5)
  ) {
    return "danger";
  }
  return "warn";
}

export interface TelemetryCell {
  key: string;
  label: string;
  value: string;
  pct: number;
  tone: TelemetryTone;
}

/**
 * Formats ComfyUI hardware telemetry into compact cells across three memory layouts:
 * 1. Discrete GPU: GPU | VRAM | RAM
 * 2. Unified memory with dedicated VRAM carve-out: GPU | VRAM (dedicated only, warns on shared spill) | RAM
 * 3. Unified memory pure shared pool: GPU | Unified
 */
export function buildComfyTelemetryCells(
  data: ComfySystemTelemetry,
): TelemetryCell[] {
  const cells: TelemetryCell[] = [];

  if (typeof data.gpuUtil === "number" && Number.isFinite(data.gpuUtil)) {
    const pct = Math.max(0, Math.min(100, Math.round(data.gpuUtil)));
    cells.push({
      key: "gpu",
      label: t("comfy_telemetry_gpu"),
      value: `${pct}%`,
      pct,
      tone: resolveUsageTone(pct),
    });
  }

  const hasDedicatedPartition = isPositiveFinite(data.vramDedicatedTotalBytes);
  const hasRawVram =
    isPositiveFinite(data.vramTotalBytes) &&
    isNonNegativeFinite(data.vramUsedBytes);
  const hasRam =
    isPositiveFinite(data.ramTotalBytes) &&
    isNonNegativeFinite(data.ramUsedBytes);

  const isPureSharedUnified =
    !hasDedicatedPartition &&
    (data.unifiedMemory === true ||
      (data.unifiedMemory !== false &&
        data.vramDedicatedTotalBytes === 0 &&
        hasRawVram &&
        hasRam &&
        isApproxEqualBytes(data.vramTotalBytes!, data.ramTotalBytes!)));

  if (isPureSharedUnified) {
    const totalBytes = hasRam
      ? data.ramTotalBytes!
      : hasRawVram
        ? data.vramTotalBytes!
        : undefined;
    const usedBytes = hasRam
      ? data.ramUsedBytes!
      : hasRawVram
        ? data.vramUsedBytes!
        : undefined;
    if (totalBytes !== undefined && usedBytes !== undefined) {
      const pct = Math.max(
        0,
        Math.min(100, Math.round((usedBytes / totalBytes) * 100)),
      );
      cells.push({
        key: "unified",
        label: t("comfy_telemetry_unified_mem"),
        value: `${formatUsedGb(usedBytes)}/${formatTotalGb(totalBytes)}`,
        pct,
        tone: resolveUsageTone(pct),
      });
    }
    return cells;
  }

  const vramTotalBytes = hasDedicatedPartition
    ? data.vramDedicatedTotalBytes
    : isPositiveFinite(data.vramTotalBytes)
      ? data.vramTotalBytes
      : undefined;
  const vramUsedBytes = hasDedicatedPartition
    ? isNonNegativeFinite(data.vramDedicatedUsedBytes)
      ? data.vramDedicatedUsedBytes
      : isNonNegativeFinite(data.vramUsedBytes)
        ? data.vramUsedBytes
        : undefined
    : isNonNegativeFinite(data.vramUsedBytes)
      ? data.vramUsedBytes
      : undefined;

  if (vramTotalBytes !== undefined && vramUsedBytes !== undefined) {
    const pct = Math.max(
      0,
      Math.min(100, Math.round((vramUsedBytes / vramTotalBytes) * 100)),
    );
    cells.push({
      key: "vram",
      label: t("comfy_telemetry_vram"),
      value: `${formatUsedGb(vramUsedBytes)}/${formatTotalGb(vramTotalBytes)}`,
      pct,
      tone: resolveVramTone(
        pct,
        data.vramSharedUsedBytes,
        data.vramSharedTotalBytes,
      ),
    });
  }

  if (hasRam) {
    const pct = Math.max(
      0,
      Math.min(
        100,
        Math.round((data.ramUsedBytes! / data.ramTotalBytes!) * 100),
      ),
    );
    cells.push({
      key: "ram",
      label: t("comfy_telemetry_ram"),
      value: `${formatUsedGb(data.ramUsedBytes!)}/${formatTotalGb(data.ramTotalBytes!)}`,
      pct,
      tone: resolveUsageTone(pct),
    });
  }

  return cells;
}

/**
 * Compact Photoshop-native hardware telemetry strip (GPU / VRAM / RAM).
 * Only polls and renders while a ComfyUI workflow is selected or running.
 */
export function ComfyTelemetryStrip({
  active,
  fastPoll,
}: {
  active: boolean;
  fastPoll: boolean;
}) {
  const [data, setData] = useState<ComfyTelemetryResult>(null);

  useEffect(() => {
    if (!active) {
      setData(null);
      return;
    }

    let cancelled = false;
    let inFlight = false;
    let consecutiveFailures = 0;
    let timer: number | null = null;
    const baseIntervalMs = fastPoll ? 2_000 : 5_000;

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleNext = () => {
      if (cancelled) return;
      clearTimer();
      // Back off cleanly when ComfyUI is offline so idle panels do not hammer failed probes.
      const delayMs =
        consecutiveFailures === 0
          ? baseIntervalMs
          : Math.min(30_000, baseIntervalMs * Math.pow(2, Math.min(consecutiveFailures, 4)));
      timer = window.setTimeout(poll, delayMs);
    };

    const poll = () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      void rpc<ComfyTelemetryResult>("comfy.getTelemetry", undefined, 4_000)
        .then((res) => {
          if (cancelled) return;
          if (res) {
            consecutiveFailures = 0;
            setData(res);
          } else {
            consecutiveFailures += 1;
            setData(null);
          }
        })
        .catch(() => {
          if (cancelled) return;
          consecutiveFailures += 1;
          setData(null);
        })
        .finally(() => {
          inFlight = false;
          scheduleNext();
        });
    };

    poll();
    const onVisibility = () => {
      if (!document.hidden) {
        consecutiveFailures = 0;
        poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, fastPoll]);

  if (!active || !data) return null;

  const cells = buildComfyTelemetryCells(data);
  if (cells.length === 0) return null;

  return (
    <div className="ps-comfy-telemetry" role="status" aria-live="off">
      {cells.map((cell) => (
        <div className="ps-telemetry-cell" key={cell.key}>
          <div className="ps-telemetry-head">
            <span className="ps-telemetry-label">{cell.label}</span>
            <span className={`ps-telemetry-val ${cell.tone}`}>{cell.value}</span>
          </div>
          <div className="ps-telemetry-track">
            <div
              className={`ps-telemetry-fill ${cell.tone}`}
              style={{ width: `${cell.pct}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
