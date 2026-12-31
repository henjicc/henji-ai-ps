// Preload module imported FIRST by headless-entry.ts so global polyfills and
// `__HENJI_DESKTOP_HOST__` are synchronously hydrated BEFORE `src/globals.ts`
// and downstream host modules evaluate inside the single-file IIFE bundle.

import {
  installHeadlessPolyfills,
  type HeadlessRuntimeEnv,
} from "./headless-polyfills";
import { setNativeHistoryAssetMode } from "./net-proxy";
import {
  createDesktopPhotoshop,
  type DesktopPhotoshopController,
} from "./ps-shim";
import type {
  DesktopBridgeStatus,
  DesktopInitInfo,
  DesktopPsEventPayload,
  MyGoBridge,
} from "./types";
import {
  createDesktopUxpAndOs,
  installDesktopClipboard,
  type DesktopUxpController,
} from "./uxp-shim";

export interface HeadlessPreloadContext {
  env: HeadlessRuntimeEnv;
  bridge: MyGoBridge;
  uxpCtrl: DesktopUxpController;
  psCtrl: DesktopPhotoshopController;
  initInfo: DesktopInitInfo;
}

const env = installHeadlessPolyfills();
setNativeHistoryAssetMode(true);

const statusListeners = new Set<(s: DesktopBridgeStatus) => void>();
const psEventListeners = new Set<(ev: DesktopPsEventPayload) => void>();

env.setPsStatusHandler((s) => {
  for (const fn of statusListeners) fn(s as DesktopBridgeStatus);
});
env.setPsEventHandler((ev) => {
  for (const fn of psEventListeners) fn(ev as DesktopPsEventPayload);
});

const bridge: MyGoBridge = {
  call: <T = unknown>(method: string, ...args: unknown[]) =>
    env.dispatchDesktopCall<T>(method, ...args),
  on: <T = unknown>(event: string, listener: (payload: T) => void) => {
    if (event === "ps:status") {
      const fn = listener as (p: DesktopBridgeStatus) => void;
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    }
    if (event === "ps:event") {
      const fn = listener as (p: DesktopPsEventPayload) => void;
      psEventListeners.add(fn);
      return () => psEventListeners.delete(fn);
    }
    return () => {};
  },
};

const rawInit = (globalThis as Record<string, unknown>).__HENJI_INIT_JSON__;
const initInfo: DesktopInitInfo =
  typeof rawInit === "string" && rawInit.trim()
    ? (JSON.parse(rawInit) as DesktopInitInfo)
    : {
        platform: "win32",
        arch: "x64",
        locale: "zh-CN",
        homeDir: "",
        dataDir: "",
        tempDir: "",
        sharedInstallerDir: "",
        prefs: {},
        proxyBaseUrl: "",
        proxyToken: "",
        bridgeStatus: { connected: false, theme: "dark" },
      };

env.setTheme(initInfo.bridgeStatus?.theme || initInfo.psState?.theme || "dark");
installDesktopClipboard(bridge);

const uxpCtrl = createDesktopUxpAndOs(bridge, initInfo);
const psCtrl = createDesktopPhotoshop(bridge, initInfo.psState);

(
  globalThis as typeof globalThis & { __HENJI_DESKTOP_HOST__?: unknown }
).__HENJI_DESKTOP_HOST__ = {
  uxp: uxpCtrl.uxp,
  os: uxpCtrl.os,
  photoshop: psCtrl.photoshop,
  flushPrefs: uxpCtrl.flushPrefs,
  syncExternalPrefs: uxpCtrl.syncExternalPrefs,
};

export const headlessPreload: HeadlessPreloadContext = {
  env,
  bridge,
  uxpCtrl,
  psCtrl,
  initInfo,
};
