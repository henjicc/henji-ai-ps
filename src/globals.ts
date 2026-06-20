// Host module accessors. This is a Photoshop-only plugin, so only uxp / os /
// photoshop are exposed.
//
// Resolution is guarded so this module is import-safe everywhere:
//  - In the UXP runtime, `require("uxp")` / `require("photoshop")` work.
//  - In Vitest (node) or any non-UXP context, the host modules are absent;
//    we return empty stubs instead of throwing so pure logic stays testable.

const hostRequire: (name: string) => unknown =
  typeof require !== "undefined" ? require : () => ({});

function loadHost<T>(name: string): T {
  try {
    return hostRequire(name) as T;
  } catch {
    return {} as T;
  }
}

export const uxp = loadHost<typeof import("uxp")>("uxp");
export const os = loadHost<typeof import("os")>("os");

const hostName = uxp?.host?.name?.toLowerCase?.();

export const photoshop = (
  hostName === "photoshop" ? loadHost("photoshop") : {}
) as typeof import("photoshop");
