export interface SelectFilterOption {
  value: string;
  label: string;
  triggerLabel?: string;
  group?: string;
  groupKey?: string;
}

export interface SelectFilterGroup {
  key: string;
  label: string;
}

export function optionGroupKey(opt: SelectFilterOption): string {
  return opt.groupKey ?? opt.group ?? "";
}

/** Collect unique option groups in first-seen order using canonical groupKey. */
export function collectOptionGroups(
  options: readonly SelectFilterOption[],
): SelectFilterGroup[] {
  const seen = new Set<string>();
  const groups: SelectFilterGroup[] = [];
  for (const opt of options) {
    const key = optionGroupKey(opt);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    groups.push({ key, label: opt.group ?? key });
  }
  return groups;
}

/**
 * Resolve the effective active group key. Keeps the user's chosen filter as
 * long as that group still exists; falls back to "" (All) if removed/disabled.
 */
export function resolveEffectiveGroupKey(
  activeGroupKey: string,
  groups: readonly SelectFilterGroup[],
): string {
  if (!activeGroupKey) return "";
  return groups.some((g) => g.key === activeGroupKey) ? activeGroupKey : "";
}

/**
 * When `value` changes externally (e.g. applying a task from Task Center) to an
 * option outside the currently active group filter, align the filter so the
 * newly active option stays visible and highlighted on next open.
 */
export function reconcileGroupFilterOnValueChange(
  currentGroupKey: string,
  nextSelected: SelectFilterOption | undefined,
): string {
  if (!currentGroupKey || !nextSelected) return currentGroupKey;
  const selectedKey = optionGroupKey(nextSelected);
  if (!selectedKey || selectedKey === currentGroupKey) return currentGroupKey;
  return selectedKey;
}

export function filterSelectOptions<T extends SelectFilterOption>(
  options: readonly T[],
  activeGroupKey: string,
  query: string,
): T[] {
  const byGroup = activeGroupKey
    ? options.filter((o) => optionGroupKey(o) === activeGroupKey)
    : [...options];
  const q = query.trim().toLowerCase();
  if (!q) return byGroup;
  return byGroup.filter(
    (o) =>
      o.label.toLowerCase().includes(q) ||
      (o.triggerLabel?.toLowerCase().includes(q) ?? false) ||
      (o.group?.toLowerCase().includes(q) ?? false),
  );
}

/**
 * Greedily pack provider filter pills into rows after the pinned "All" pill so
 * a single wide label (e.g. "阿里云百炼") does not leave an awkward trailing gap
 * on the first row when a shorter subsequent pill fits cleanly. Preserves
 * canonical order whenever the next item already fits.
 */
export function packGroupPillsToRows(
  allPillWidth: number,
  groups: ReadonlyArray<{ key: string; width: number }>,
  containerWidth: number,
  gap: number,
): string[] {
  if (groups.length <= 1 || containerWidth <= 0) {
    return groups.map((g) => g.key);
  }
  const remaining = [...groups];
  const result: string[] = [];
  let rowUsed = Math.max(0, allPillWidth);
  let rowHasItem = allPillWidth > 0;

  while (remaining.length > 0) {
    const fitIndex = remaining.findIndex((item) => {
      const needed = (rowHasItem ? gap : 0) + item.width;
      return rowUsed + needed <= containerWidth;
    });
    if (fitIndex !== -1) {
      const [picked] = remaining.splice(fitIndex, 1);
      rowUsed += (rowHasItem ? gap : 0) + picked.width;
      rowHasItem = true;
      result.push(picked.key);
    } else if (rowHasItem) {
      rowUsed = 0;
      rowHasItem = false;
    } else {
      const [picked] = remaining.splice(0, 1);
      result.push(picked.key);
      rowUsed = 0;
      rowHasItem = false;
    }
  }
  return result;
}
