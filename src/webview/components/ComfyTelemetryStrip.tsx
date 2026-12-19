import { useEffect, useState } from "react";
import { t } from "../../i18n";
import { rpc } from "../../webview-bridge/client";
import type { ComfyTelemetryResult } from "../../webview-bridge/protocol";

const GIB = 1024 * 1024 * 1024;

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

function resolveUsageTone(pct: number): "normal" | "warn" | "danger" {
  if (pct >= 93) return "danger";
  if (pct >= 85) return "warn";
  return "normal";
}

interface TelemetryCell {
  key: string;
  label: string;
  value: string;
  pct: number;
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

    const poll = () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      void rpc<ComfyTelemetryResult>("comfy.getTelemetry", undefined, 4_000)
        .then((res) => {
          if (!cancelled) setData(res ?? null);
        })
        .catch(() => {
          if (!cancelled) setData(null);
        })
        .finally(() => {
          inFlight = false;
        });
    };

    poll();
    const intervalMs = fastPoll ? 2_000 : 5_000;
    const timer = window.setInterval(poll, intervalMs);
    const onVisibility = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, fastPoll]);

  if (!active || !data) return null;

  const cells: TelemetryCell[] = [];
  if (typeof data.gpuUtil === "number" && Number.isFinite(data.gpuUtil)) {
    const pct = Math.max(0, Math.min(100, Math.round(data.gpuUtil)));
    cells.push({
      key: "gpu",
      label: t("comfy_telemetry_gpu"),
      value: `${pct}%`,
      pct,
    });
  }
  if (
    typeof data.vramTotalBytes === "number" &&
    data.vramTotalBytes > 0 &&
    typeof data.vramUsedBytes === "number"
  ) {
    const pct = Math.max(
      0,
      Math.min(100, Math.round((data.vramUsedBytes / data.vramTotalBytes) * 100)),
    );
    cells.push({
      key: "vram",
      label: t("comfy_telemetry_vram"),
      value: `${formatUsedGb(data.vramUsedBytes)}/${formatTotalGb(data.vramTotalBytes)}`,
      pct,
    });
  }
  if (
    typeof data.ramTotalBytes === "number" &&
    data.ramTotalBytes > 0 &&
    typeof data.ramUsedBytes === "number"
  ) {
    const pct = Math.max(
      0,
      Math.min(100, Math.round((data.ramUsedBytes / data.ramTotalBytes) * 100)),
    );
    cells.push({
      key: "ram",
      label: t("comfy_telemetry_ram"),
      value: `${formatUsedGb(data.ramUsedBytes)}/${formatTotalGb(data.ramTotalBytes)}`,
      pct,
    });
  }

  if (cells.length === 0) return null;

  return (
    <div className="ps-comfy-telemetry" role="status" aria-live="off">
      {cells.map((cell) => {
        const tone = resolveUsageTone(cell.pct);
        return (
          <div className="ps-telemetry-cell" key={cell.key}>
            <div className="ps-telemetry-head">
              <span className="ps-telemetry-label">{cell.label}</span>
              <span className={`ps-telemetry-val ${tone}`}>{cell.value}</span>
            </div>
            <div className="ps-telemetry-track">
              <div
                className={`ps-telemetry-fill ${tone}`}
                style={{ width: `${cell.pct}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
