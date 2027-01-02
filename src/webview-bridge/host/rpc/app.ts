/* eslint-disable @typescript-eslint/no-explicit-any */

import { getProviderIconSvg } from "@henjicc/ai-sdk/icons";
import { version as PLUGIN_VERSION } from "../../../../package.json";
import { os, uxp } from "../../../globals";
import { type LangCode, translations } from "../../../i18n";
import { getPromptOptimizationProviderPresets } from "../../../infrastructure/ai-sdk/llm-prompt-optimizer";
import { copyText } from "../../../infrastructure/clipboard";
import { fetchComfyUiTelemetry } from "../../../infrastructure/comfyui";
import { getLastComfyTelemetrySnapshot } from "../../../infrastructure/comfyui/runtime";
import {
  type DiagnosticDocumentSummary,
  formatDiagnosticReport,
  getDiagnosticCount,
} from "../../../infrastructure/diagnostics/ring-buffer";
import {
  getAutoAlignmentEnabled,
  getColorCorrectionEnabled,
  getLastUpdateCheckAt,
  getMaskMode,
  getProviders,
  isAdjustRatioEnabled,
  setIgnoredUpdateVersion,
  setLastUpdateCheckAt,
  setOnboardingDismissed,
  setSavedLanguage,
} from "../../../infrastructure/storage";
import {
  SILENT_CHECK_INTERVAL_MS,
  checkForPluginAndNodeUpdates,
} from "../../../infrastructure/updater";
import { app } from "../../../photoshop/host";
import { queryArtboardContext } from "../../../photoshop/queries/artboards";
import { captureActiveCanvasThumbnail } from "../../../photoshop/queries/thumbnails";
import { useAppStore } from "../../../store/app-store";
import { hostSession } from "../session";
import { scheduleSnapshotBroadcast } from "../snapshot";
import type { RpcHandlers } from "./types";

const STATIC_ALLOWED_EXTERNAL_HOSTS = new Set([
  "henjihenji.com",
  "www.henjihenji.com",
  "henjicc.com",
  "www.henjicc.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "cnb.cool",
  "space.bilibili.com",
  "www.runninghub.cn",
  "www.runninghub.ai",
]);

export function isAllowedExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    STATIC_ALLOWED_EXTERNAL_HOSTS.has(host) ||
    host.endsWith(".henjihenji.com") ||
    host.endsWith(".henjicc.com") ||
    host.endsWith(".github.com") ||
    host.endsWith(".cnb.cool")
  ) {
    return parsed.toString();
  }
  // Allow HTTPS console/API-key URLs declared by registered image & LLM providers.
  const allowedHosts = new Set<string>();
  for (const p of getProviders()) {
    if (p.apiKeyUrl) {
      try {
        allowedHosts.add(new URL(p.apiKeyUrl).hostname.toLowerCase());
      } catch {
        // ignore invalid provider metadata
      }
    }
  }
  for (const llm of getPromptOptimizationProviderPresets()) {
    if (llm.apiKeyUrl) {
      try {
        allowedHosts.add(new URL(llm.apiKeyUrl).hostname.toLowerCase());
      } catch {
        // ignore
      }
    }
  }
  return allowedHosts.has(host) ? parsed.toString() : null;
}

export const appRpcHandlers: RpcHandlers = {
  "app.openExternal": async (args) => {
    if (typeof args?.url === "string" && args.url) {
      const safeUrl = isAllowedExternalUrl(args.url);
      if (safeUrl) {
        uxp.shell.openExternal(safeUrl, "");
      } else {
        console.warn("[WebViewBridge] Blocked disallowed external URL");
      }
    }
    return null;
  },
  "app.showAlert": async (args) => {
    await app.showAlert(String(args?.message ?? ""));
    return null;
  },
  "app.setLanguage": async (args) => {
    const lang = args?.lang as LangCode;
    useAppStore.getState().setLanguage(lang);
    setSavedLanguage(lang);
    return null;
  },
  "i18n.getCatalog": async () => translations,
  "icons.getProviderSvgs": async () => {
    const ids = new Set<string>(["comfyui"]);
    for (const p of getProviders()) ids.add(p.id.toLowerCase());
    for (const llm of getPromptOptimizationProviderPresets()) {
      ids.add(llm.id.toLowerCase());
    }
    const dark: Record<string, string> = {};
    const light: Record<string, string> = {};
    for (const id of ids) {
      const d = getProviderIconSvg(id, {
        variant: "color",
        theme: "dark",
        size: 16,
        idPrefix: `p-d-${id}`,
      });
      if (d) dark[id] = d;
      const l = getProviderIconSvg(id, {
        variant: "color",
        theme: "light",
        size: 16,
        idPrefix: `p-l-${id}`,
      });
      if (l) light[id] = l;
    }
    return { dark, light };
  },
  "update.check": async (args) => {
    const silent = Boolean(args?.silent);
    const force = Boolean(args?.force);
    const now = Date.now();
    if (silent && !force) {
      const lastAt = getLastUpdateCheckAt();
      if (
        hostSession.latestUpdateResult !== null &&
        lastAt > 0 &&
        now - lastAt < SILENT_CHECK_INTERVAL_MS
      ) {
        return hostSession.latestUpdateResult;
      }
    }
    try {
      const res = await checkForPluginAndNodeUpdates({
        currentVersion: PLUGIN_VERSION,
        installedNodeVersion: hostSession.lastKnownComfyNodeVersion,
      });
      hostSession.latestUpdateResult = res;
      setLastUpdateCheckAt(res.checkedAt);
      scheduleSnapshotBroadcast();
      return res;
    } catch (error) {
      if (silent) return null;
      throw error;
    }
  },
  "onboarding.dismiss": async () => {
    setOnboardingDismissed(true);
    scheduleSnapshotBroadcast();
    return null;
  },
  "onboarding.reset": async () => {
    setOnboardingDismissed(false);
    scheduleSnapshotBroadcast();
    return null;
  },
  "canvas.getArtboardContext": async () => {
    return queryArtboardContext().catch(() => ({
      isArtboardDocument: false,
      artboards: [],
      activeArtboard: null,
    }));
  },
  "update.ignoreVersion": async (args) => {
    const ver =
      typeof args?.version === "string" && args.version.trim()
        ? args.version.trim()
        : null;
    setIgnoredUpdateVersion(ver);
    scheduleSnapshotBroadcast();
    return null;
  },
  "canvas.getPreview": async (args) => {
    if (!app.activeDocument) return null;
    const requested = Number(args?.maxEdge);
    const maxEdge = Number.isFinite(requested)
      ? Math.max(64, Math.min(1600, Math.round(requested)))
      : 160;
    const includeFullCanvasPreview = Boolean(args?.includeFullCanvasPreview);
    const fullCanvasOnly = Boolean(args?.fullCanvasOnly);
    return captureActiveCanvasThumbnail(maxEdge, {
      includeFullCanvasPreview,
      fullCanvasOnly,
    });
  },
  "diagnostics.copyLog": async () => {
    const safeRead = (fn: () => unknown): string => {
      try {
        const val = fn();
        return val != null && String(val).trim()
          ? String(val).trim()
          : "unknown";
      } catch {
        return "unknown";
      }
    };
    const psVersion = safeRead(() => uxp?.host?.version);
    const uxpVersion = safeRead(() => uxp?.versions?.uxp);
    const platform = safeRead(() =>
      typeof os?.platform === "function" ? os.platform() : undefined,
    );
    const arch = safeRead(() =>
      typeof os?.arch === "function" ? os.arch() : undefined,
    );
    const activeDoc = app?.activeDocument ?? null;
    let docSummary: DiagnosticDocumentSummary = { open: false };
    if (activeDoc) {
      const abCtx = await queryArtboardContext(activeDoc.id).catch(() => null);
      docSummary = {
        open: true,
        width:
          typeof activeDoc.width === "number" ? activeDoc.width : undefined,
        height:
          typeof activeDoc.height === "number" ? activeDoc.height : undefined,
        mode:
          (activeDoc as any).mode != null
            ? String((activeDoc as any).mode)
            : undefined,
        bitsPerChannel:
          (activeDoc as any).bitsPerChannel != null
            ? String((activeDoc as any).bitsPerChannel)
            : undefined,
        isArtboard: Boolean(abCtx?.isArtboardDocument),
        artboardCount: abCtx?.artboards?.length ?? 0,
      };
    }
    const maskMode = getMaskMode();
    let comfySnapshot = getLastComfyTelemetrySnapshot();
    if (comfySnapshot.enabled && !comfySnapshot.telemetry) {
      let probeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          fetchComfyUiTelemetry(undefined, { timeoutMs: 1_200 }).catch(
            () => null,
          ),
          new Promise<null>((resolve) => {
            probeTimer = setTimeout(() => resolve(null), 1_200);
          }),
        ]);
        comfySnapshot = getLastComfyTelemetrySnapshot();
      } catch {
        // Best-effort short probe; never block or fail diagnostic log copy.
      } finally {
        if (probeTimer !== undefined) clearTimeout(probeTimer);
      }
    }
    const count = getDiagnosticCount();
    const report = formatDiagnosticReport({
      pluginVersion: PLUGIN_VERSION,
      psVersion,
      uxpVersion,
      platform,
      arch,
      settings: {
        autoAlignment: getAutoAlignmentEnabled(),
        colorCorrection: getColorCorrectionEnabled(),
        editMaskMode: maskMode,
        adjustRatio: isAdjustRatioEnabled(),
      },
      document: docSummary,
      comfyui: comfySnapshot,
    });
    await copyText(report);
    return { count };
  },
};
