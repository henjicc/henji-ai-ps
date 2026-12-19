import { config } from "../../uxp.config";
import { photoshop, uxp } from "../globals";
import { polyFillGlobalErrorHandler } from "./errors";

export const getUXPInfo = async () => {
  const info = {
    version: uxp.versions.uxp as string,
    hostName: uxp.host.name.toLowerCase() as string,
    hostVersion: uxp.host.version as string,
    pluginId: uxp.entrypoints._pluginInfo.id as string,
    pluginVersion: uxp.entrypoints._pluginInfo.version as string,
  };
  return info;
};

export const openURL = async (url: string) => {
  const trimmed = typeof url === "string" ? url.trim() : "";
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return;
  }
  uxp.shell.openExternal(parsed.toString(), "");
};

/** Hide the resize gripper on every panel entrypoint (Photoshop only). */
export const psHideResizeHandle = async () => {
  const info = await getUXPInfo();
  if (info.hostName === "photoshop") {
    try {
      config.manifest.entrypoints.forEach((entry) => {
        photoshop.core.suppressResizeGripper({
          type: "panel",
          target: entry.id,
          value: true,
        });
      });
    } catch (e) {
      console.warn("Error hiding resize handle", e);
    }
  }
};

export const initUXP = () => {
  psHideResizeHandle();
  polyFillGlobalErrorHandler();
};
