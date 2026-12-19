export interface CompactOptionLike {
  label: string;
}

/**
 * Estimates horizontal visual width in Latin character units (CJK ≈ 2, ASCII ≈ 1)
 * so segmented controls stay single-line and uncluttered on narrow PS panels.
 */
function visualLabelWidth(label: string): number {
  let width = 0;
  for (const ch of label.trim()) {
    width += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return width;
}

/**
 * Shared global rule for choosing `PsSegmented` pill buttons vs `PsSelect` dropdown:
 * compact 2–5 item option sets with concise labels use segmented buttons (matching
 * Edit/Generate resolution, variant, and mask-mode selectors); longer lists or
 * descriptive labels stay dropdown selects.
 */
export function shouldUseSegmentedControl(
  options: readonly CompactOptionLike[],
): boolean {
  if (options.length < 2 || options.length > 5) return false;
  let totalWidth = 0;
  for (const opt of options) {
    const w = visualLabelWidth(opt.label);
    if (w === 0 || w > 12) return false;
    totalWidth += w;
  }
  return totalWidth <= 32;
}
