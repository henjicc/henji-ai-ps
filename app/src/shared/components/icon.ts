/**
 * Resolve the host text color so lucide icons get an explicit stroke color.
 *
 * UXP does not reliably resolve `currentColor` on inline SVG, so lucide icons
 * rendered with the default `stroke="currentColor"` paint invisibly on the dark
 * panel. Passing this value as the lucide `color` prop sets a concrete stroke.
 */
export function getHostTextColor(): string {
  try {
    const probe = document.body || document.documentElement;
    const v = getComputedStyle(probe)
      .getPropertyValue("--uxp-host-text-color")
      .trim();
    return v || "#e0e0e0";
  } catch {
    return "#e0e0e0";
  }
}
