import { describe, expect, it } from "vitest";
import {
  renderProviderIconSvg,
  resolveBrandIconTheme,
} from "./providerIcon";

const PLUGIN_PROVIDERS = [
  "apimart",
  "kie",
  "volcengine",
  "bailian",
  "fal",
  "grsai",
  "modelscope",
  "comfyui",
] as const;

describe("providerIcon", () => {
  it("maps Photoshop 4-step themes to dark/light brand icon variants", () => {
    expect(resolveBrandIconTheme(undefined)).toBe("dark");
    expect(resolveBrandIconTheme("darkest")).toBe("dark");
    expect(resolveBrandIconTheme("dark")).toBe("dark");
    expect(resolveBrandIconTheme("medium")).toBe("light");
    expect(resolveBrandIconTheme("light")).toBe("light");
  });

  it("renders valid vector SVG for every plugin provider", () => {
    for (const providerId of PLUGIN_PROVIDERS) {
      const darkSvg = renderProviderIconSvg(providerId, {
        psTheme: "dark",
        size: 14,
        idPrefix: `dark_${providerId}`,
      });
      const lightSvg = renderProviderIconSvg(providerId, {
        psTheme: "light",
        size: 14,
        idPrefix: `light_${providerId}`,
      });
      expect(darkSvg).toContain('<svg width="14" height="14"');
      expect(lightSvg).toContain('<svg width="14" height="14"');
    }
  });

  it("adapts theme-aware brand icons between dark and light PS themes", () => {
    const darkComfy = renderProviderIconSvg("comfyui", {
      psTheme: "darkest",
      idPrefix: "c1",
    });
    const lightComfy = renderProviderIconSvg("comfyui", {
      psTheme: "light",
      idPrefix: "c2",
    });
    expect(darkComfy).not.toBeNull();
    expect(lightComfy).not.toBeNull();
    expect(darkComfy).not.toBe(lightComfy);
  });

  it("isolates gradient defs IDs across multiple instances of the same provider", () => {
    const first = renderProviderIconSvg("kie", {
      psTheme: "dark",
      idPrefix: "inst_a",
    });
    const second = renderProviderIconSvg("kie", {
      psTheme: "dark",
      idPrefix: "inst_b",
    });
    expect(first).toContain('id="inst_a-hi-');
    expect(first).toContain("url(#inst_a-hi-");
    expect(second).toContain('id="inst_b-hi-');
    expect(second).toContain("url(#inst_b-hi-");
  });

  it("returns null gracefully for unknown or empty provider IDs", () => {
    expect(
      renderProviderIconSvg("", { psTheme: "dark", idPrefix: "empty" }),
    ).toBeNull();
    expect(
      renderProviderIconSvg("unknown-provider", {
        psTheme: "dark",
        idPrefix: "unk",
      }),
    ).toBeNull();
  });
});
