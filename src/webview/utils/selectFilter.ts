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
