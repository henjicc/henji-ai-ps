/* eslint-disable @typescript-eslint/no-explicit-any */

import type { PsThemeName, PsThemePayload } from "../protocol";

function parseRgbLuminance(color: string): number | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (hex) {
    const n = parseInt(hex[1], 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }
  const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color);
  if (rgb) {
    return (
      0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])
    );
  }
  return null;
}

function detectThemeName(bgColor: string): PsThemeName {
  try {
    const raw = (document as any).theme?.getCurrent?.();
    if (typeof raw === "string") {
      const lower = raw.toLowerCase();
      if (lower.includes("darkest")) return "darkest";
      if (lower.includes("dark")) return "dark";
      if (lower.includes("lightest") || lower.includes("light")) return "light";
      if (lower.includes("medium")) return "medium";
    }
  } catch {
    // Fall back to background luminance below.
  }
  const lum = parseRgbLuminance(bgColor);
  if (lum === null) return "dark";
  if (lum < 60) return "darkest";
  if (lum < 120) return "dark";
  if (lum < 210) return "medium";
  return "light";
}

export function readHostThemePayload(): PsThemePayload {
  const styles = getComputedStyle(document.documentElement);
  const bodyStyles = getComputedStyle(document.body);
  const readVar = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() ||
    bodyStyles.getPropertyValue(name).trim() ||
    fallback;

  const background = readVar("--uxp-host-background-color", "#535353");
  const theme = detectThemeName(background);
  return {
    theme,
    tokens: {
      background,
      backgroundHover: readVar("--uxp-host-background-color-hover", ""),
      backgroundGroup: readVar("--uxp-host-background-color-group", ""),
      widgetBackground: readVar("--uxp-host-widget-background-color", ""),
      text: readVar("--uxp-host-text-color", ""),
      textSecondary: readVar("--uxp-host-text-color-secondary", ""),
      border: readVar("--uxp-host-border-color", ""),
    },
  };
}
