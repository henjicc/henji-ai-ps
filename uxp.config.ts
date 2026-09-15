import { UXP_Manifest, UXP_Config, UXP_Config_Extra } from "vite-uxp-plugin";
import { version } from "./package.json";

const extraPrefs: UXP_Config_Extra = {
  hotReloadPort: 8032,
  // WebView UI is not used (native UXP React only).
  webviewUi: false,
  webviewReloadPort: 8033,
  copyZipAssets: ["public-zip/*"],
  // Keep a stable plugin id across host apps (single host: Photoshop).
  uniqueIds: false,
  debugger: "udt",
};

export const id = "com.henjicc.henji-ai-ps";
const name = "痕迹AI";

const manifest: UXP_Manifest = {
  id,
  name,
  version,
  main: "index.html",
  manifestVersion: 5,
  host: [
    {
      app: "PS",
      minVersion: "23.0.0",
      // @ts-ignore - apiVersion is valid for manifest v5 host entries
      apiVersion: 2,
    },
  ],
  entrypoints: [
    {
      type: "panel",
      id: "ai-gen-panel",
      label: {
        default: "痕迹AI",
      },
      minimumSize: { width: 280, height: 500 },
      maximumSize: { width: 500, height: 1200 },
      preferredDockedSize: { width: 320, height: 600 },
      preferredFloatingSize: { width: 320, height: 600 },
      icons: [
        {
          width: 23,
          height: 23,
          path: "icons/dark.png",
          scale: [1, 2],
          theme: ["darkest", "dark", "medium"],
        },
        {
          width: 23,
          height: 23,
          path: "icons/light.png",
          scale: [1, 2],
          theme: ["lightest", "light"],
        },
      ],
    },
    {
      type: "panel",
      id: "task-center-panel",
      label: {
        default: "痕迹AI - 任务中心",
      },
      minimumSize: { width: 280, height: 300 },
      maximumSize: { width: 600, height: 1200 },
      preferredDockedSize: { width: 340, height: 520 },
      preferredFloatingSize: { width: 380, height: 600 },
      icons: [
        {
          width: 23,
          height: 23,
          path: "icons/dark.png",
          scale: [1, 2],
          theme: ["darkest", "dark", "medium"],
        },
        {
          width: 23,
          height: 23,
          path: "icons/light.png",
          scale: [1, 2],
          theme: ["lightest", "light"],
        },
      ],
    },
  ],
  icons: [
    {
      width: 48,
      height: 48,
      path: "icons/plugin-icon.png",
      scale: [1, 2],
      theme: ["all"],
      species: ["pluginList"],
    },
  ],
  requiredPermissions: {
    clipboard: "readAndWrite",
    network: {
      // AI providers + arbitrary result image CDNs require open network access.
      // UXP accepts the literal "all"; the plugin types only model string[].
      domains: "all" as unknown as string[],
    },
    localFileSystem: "fullAccess",
    launchProcess: {
      schemes: ["https"],
      extensions: [],
    },
    ipc: {
      // Required by UXP's Plugin Manager API, including opening our own panel.
      enablePluginCommunication: true,
    },
  },
};

export const config: UXP_Config = {
  manifest,
  ...extraPrefs,
};
