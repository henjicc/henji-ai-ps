// Host module accessors. This is a Photoshop-only plugin, so only uxp / os /
// photoshop are exposed.
//
// Resolution is guarded so this module is import-safe everywhere:
//  - In the desktop companion runtime, `globalThis.__HENJI_DESKTOP_HOST__` provides
//    the MyGo/bridge-backed implementations before host modules evaluate.
//  - In the UXP runtime, `require("uxp")` / `require("photoshop")` work.
//  - In Vitest (node) or any non-UXP context, the host modules are absent;
//    we return empty stubs instead of throwing so pure logic stays testable.

interface DesktopHostBundle {
  uxp: typeof import("uxp");
  os: typeof import("os");
  photoshop: typeof import("photoshop");
}

const desktopHost = (
  globalThis as typeof globalThis & {
    __HENJI_DESKTOP_HOST__?: DesktopHostBundle;
  }
).__HENJI_DESKTOP_HOST__;

const hostRequire: (name: string) => unknown =
  typeof require !== "undefined" ? require : () => ({});

function loadHost<T>(name: string): T {
  try {
    return hostRequire(name) as T;
  } catch {
    return {} as T;
  }
}

export const uxp = desktopHost?.uxp ?? loadHost<typeof import("uxp")>("uxp");
export const os = desktopHost?.os ?? loadHost<typeof import("os")>("os");

const hostName = uxp?.host?.name?.toLowerCase?.();

export const photoshop = (
  desktopHost?.photoshop ??
  (hostName === "photoshop" ? loadHost("photoshop") : {})
) as typeof import("photoshop");
