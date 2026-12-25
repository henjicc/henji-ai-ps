import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Image as ImageIcon,
  Minus,
  Plus,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { t } from "../../i18n";
import { dismissToast, useHostBridge } from "../../webview-bridge/client";
import {
  clampLightboxPan,
  computeFitSize,
  LIGHTBOX_DOUBLE_CLICK_ZOOM,
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  resolveWheelZoom,
  zoomAroundPoint,
  type LightboxViewportState,
} from "../utils/lightboxTransform";
import {
  resolveScrubFactor,
  resolveScrubPixelsPerStep,
  SCRUB_START_THRESHOLD_PX,
} from "../utils/numberScrub";
import {
  collectOptionGroups,
  filterSelectOptions,
  optionGroupKey,
  packGroupPillsToRows,
  reconcileGroupFilterOnValueChange,
  resolveEffectiveGroupKey,
} from "../utils/selectFilter";
import { renderProviderIconSvg } from "../utils/providerIcon";

/** Release DOM button focus after mouse clicks so PS shortcuts stay responsive. */
function blurOnMouseClick(event: ReactMouseEvent<HTMLElement>): void {
  if (event.detail > 0) {
    event.currentTarget.blur();
  }
}

/* ==========================================================================
 * PsTooltip — Delayed, smooth-animated floating tooltip with warm-up group
 * ========================================================================== */
const TOOLTIP_OPEN_DELAY_MS = 450;
const TOOLTIP_WARM_DELAY_MS = 80;
const TOOLTIP_WARM_WINDOW_MS = 350;
const TOOLTIP_CLOSE_ANIM_MS = 120;

let lastTooltipClosedAt = 0;

export function PsTooltip({
  content,
  children,
  fullWidth,
  style,
}: {
  content?: string;
  children: ReactNode;
  fullWidth?: boolean;
  style?: CSSProperties;
}) {
  const triggerRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  const [mounted, setMounted] = useState(false);
  const [phase, setPhase] = useState<"entering" | "open" | "closing">("entering");
  const [pos, setPos] = useState<{
    top: number;
    left: number;
    arrowLeft: number;
    placement: "top" | "bottom";
  }>({
    top: 0,
    left: 0,
    arrowLeft: 16,
    placement: "top",
  });

  const clearTimers = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  useEffect(() => () => clearTimers(), []);

  useLayoutEffect(() => {
    if (!mounted || !content || !triggerRef.current || !bubbleRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const bubbleWidth = bubbleRef.current.offsetWidth;
    const bubbleHeight = bubbleRef.current.offsetHeight;
    const margin = 8;
    const gap = 8;

    const triggerCenterX = rect.left + rect.width / 2;
    let left = triggerCenterX - bubbleWidth / 2;
    left = Math.max(margin, Math.min(window.innerWidth - bubbleWidth - margin, left));

    let placement: "top" | "bottom" = "top";
    let top = rect.top - bubbleHeight - gap;
    if (top < margin) {
      placement = "bottom";
      top = Math.min(window.innerHeight - bubbleHeight - margin, rect.bottom + gap);
    }

    const arrowLeft = Math.max(
      12,
      Math.min(bubbleWidth - 12, triggerCenterX - left),
    );
    setPos({ top, left, arrowLeft, placement });

    if (phase === "entering") {
      rafRef.current = window.requestAnimationFrame(() => {
        setPhase("open");
      });
    }
  }, [mounted, phase, content]);

  const handleOpen = () => {
    if (!content) return;
    clearTimers();
    if (mounted) {
      setPhase("open");
      return;
    }
    const isWarm = Date.now() - lastTooltipClosedAt < TOOLTIP_WARM_WINDOW_MS;
    const delay = isWarm ? TOOLTIP_WARM_DELAY_MS : TOOLTIP_OPEN_DELAY_MS;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setPhase("entering");
      setMounted(true);
    }, delay);
  };

  const handleClose = (immediate = false) => {
    clearTimers();
    if (!mounted) return;
    lastTooltipClosedAt = Date.now();
    if (immediate) {
      setMounted(false);
      return;
    }
    setPhase("closing");
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setMounted(false);
    }, TOOLTIP_CLOSE_ANIM_MS);
  };

  useEffect(() => {
    if (!mounted) return;
    const dismissNow = () => handleClose(true);
    window.addEventListener("scroll", dismissNow, true);
    return () => window.removeEventListener("scroll", dismissNow, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted]);

  if (!content) return <>{children}</>;

  return (
    <div
      ref={triggerRef}
      className={`ps-tooltip-wrap${fullWidth ? " full" : ""}`}
      style={style}
      onMouseEnter={handleOpen}
      onMouseLeave={() => handleClose(false)}
      onPointerDown={() => handleClose(true)}
    >
      {children}
      {mounted &&
        createPortal(
          <div
            ref={bubbleRef}
            className="ps-tooltip-bubble"
            data-placement={pos.placement}
            data-state={phase}
            style={{
              top: pos.top,
              left: pos.left,
            }}
          >
            {content}
            <span
              className="ps-tooltip-arrow"
              style={{ left: pos.arrowLeft }}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}

export function PsProviderIcon({
  providerId,
  size = 14,
}: {
  providerId?: string;
  size?: number;
}) {
  const idPrefix = useId();
  const psTheme = useHostBridge((s) => s.theme?.theme);
  const svg = useMemo(
    () =>
      providerId
        ? renderProviderIconSvg(providerId, { psTheme, size, idPrefix })
        : null,
    [providerId, psTheme, size, idPrefix],
  );
  if (!svg) return null;
  return (
    <span
      className="ps-provider-icon"
      style={{ width: size, height: size }}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

/* ==========================================================================
 * PsSelect — Authentic Photoshop dropdown with grouping & quick search
 * ========================================================================== */
export interface PsSelectOption {
  value: string;
  label: string;
  /** Optional display text for the closed trigger button (defaults to label). */
  triggerLabel?: string;
  /** Optional section group header inside the dropdown list. */
  group?: string;
  /** Optional stable group key (e.g. providerId) so filter persists across locales. */
  groupKey?: string;
  /** Shows an image icon for language models that accept images. */
  supportsVision?: boolean;
}

export function PsSelect({
  value,
  options,
  onChange,
  disabled,
  placeholder,
  searchable,
  searchPlaceholder,
  groupFilterable,
  renderGroupIcon,
  tourTarget,
}: {
  value: string;
  options: PsSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  /** Show top provider/group quick-filter pills when >1 groups exist. */
  groupFilterable?: boolean;
  /** Optional icon renderer for dropdown group headers. */
  renderGroupIcon?: (groupKey: string) => ReactNode;
  tourTarget?: string;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const groupBarRef = useRef<HTMLDivElement>(null);
  const allPillRef = useRef<HTMLButtonElement>(null);
  const groupPillRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const prevValueRef = useRef(value);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState("");
  const [packedGroupKeys, setPackedGroupKeys] = useState<string[] | null>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});

  const selected = options.find((o) => o.value === value);
  const showSearch = searchable ?? options.length >= 10;

  const availableGroups = useMemo(
    () => collectOptionGroups(options),
    [options],
  );
  const availableGroupsSig = useMemo(
    () => availableGroups.map((g) => `${g.key}:${g.label}`).join("|"),
    [availableGroups],
  );

  const orderedGroups = useMemo(() => {
    if (!packedGroupKeys || packedGroupKeys.length !== availableGroups.length) {
      return availableGroups;
    }
    const byKey = new Map(availableGroups.map((g) => [g.key, g]));
    const mapped = packedGroupKeys
      .map((key) => byKey.get(key))
      .filter((g): g is (typeof availableGroups)[number] => Boolean(g));
    return mapped.length === availableGroups.length ? mapped : availableGroups;
  }, [availableGroups, packedGroupKeys]);

  const allLabel = t("option_all");
  const showGroupFilter = Boolean(groupFilterable && availableGroups.length > 1);
  const effectiveGroup = resolveEffectiveGroupKey(activeGroup, availableGroups);

  // If the selected value changes externally (e.g. Task Center apply) to an
  // option outside the active group filter, align the filter so it stays visible.
  useEffect(() => {
    if (prevValueRef.current === value) return;
    prevValueRef.current = value;
    setActiveGroup((prev) => reconcileGroupFilterOnValueChange(prev, selected));
  }, [value, selected]);

  const filteredOptions = useMemo(
    () => filterSelectOptions(options, effectiveGroup, query),
    [options, effectiveGroup, query],
  );

  const groupedSections = useMemo(() => {
    if (effectiveGroup) {
      return [{ groupKey: effectiveGroup, group: "", items: filteredOptions }];
    }
    const hasGroups = filteredOptions.some((o) => Boolean(optionGroupKey(o)));
    if (!hasGroups) {
      return [{ groupKey: "", group: "", items: filteredOptions }];
    }
    const order: string[] = [];
    const map = new Map<string, { label: string; items: PsSelectOption[] }>();
    for (const opt of filteredOptions) {
      const key = optionGroupKey(opt);
      if (!map.has(key)) {
        map.set(key, { label: opt.group || key, items: [] });
        order.push(key);
      }
      map.get(key)!.items.push(opt);
    }
    return order.map((key) => ({
      groupKey: key,
      group: map.get(key)!.label,
      items: map.get(key)!.items,
    }));
  }, [filteredOptions, effectiveGroup]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const maxMenuHeight = showGroupFilter ? 360 : showSearch ? 300 : 240;
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const openUpward = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(
      120,
      Math.min(maxMenuHeight, openUpward ? spaceAbove : spaceBelow),
    );
    setMenuStyle({
      left: rect.left,
      width: rect.width,
      maxHeight,
      ...(openUpward
        ? { bottom: window.innerHeight - rect.top + 4 }
        : { top: rect.bottom + 4 }),
    });
  }, [open, options.length, showSearch, showGroupFilter]);

  useLayoutEffect(() => {
    if (!open || !showGroupFilter || typeof menuStyle.width !== "number") {
      return;
    }
    const bar = groupBarRef.current;
    const allBtn = allPillRef.current;
    if (!bar || !allBtn) return;

    const styles = window.getComputedStyle(bar);
    const padLeft = parseFloat(styles.paddingLeft) || 0;
    const padRight = parseFloat(styles.paddingRight) || 0;
    const gap = parseFloat(styles.columnGap || styles.gap) || 4;
    // Leave a 1px safety margin so Windows fractional DPI scaling cannot wrap a packed pill.
    const innerWidth = Math.floor(bar.clientWidth - padLeft - padRight) - 1;
    if (innerWidth <= 0) return;

    const allWidth = Math.ceil(allBtn.getBoundingClientRect().width);
    const measured = availableGroups.map((group) => {
      const el = groupPillRefs.current.get(group.key);
      return {
        key: group.key,
        width: el ? Math.ceil(el.getBoundingClientRect().width) : 0,
      };
    });
    if (measured.some((item) => item.width <= 0)) return;

    const nextKeys = packGroupPillsToRows(allWidth, measured, innerWidth, gap);
    setPackedGroupKeys((prev) =>
      prev && prev.join("|") === nextKeys.join("|") ? prev : nextKeys,
    );
  }, [
    open,
    showGroupFilter,
    menuStyle.width,
    availableGroups,
    availableGroupsSig,
    allLabel,
  ]);

  // Center the currently selected option inside the dropdown list on open or
  // group switch so its highlight & checkmark are immediately visible; reset
  // to top when typing a search query or when selected item isn't in this filter.
  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (!list) return;
    if (query.trim()) {
      list.scrollTop = 0;
      return;
    }
    const selectedEl = list.querySelector<HTMLElement>(
      '.ps-select-option[aria-selected="true"]',
    );
    if (selectedEl) {
      const listRect = list.getBoundingClientRect();
      const itemRect = selectedEl.getBoundingClientRect();
      const offsetTop = itemRect.top - listRect.top + list.scrollTop;
      list.scrollTop = Math.max(
        0,
        offsetTop - (list.clientHeight - itemRect.height) / 2,
      );
    } else {
      list.scrollTop = 0;
    }
  }, [open, effectiveGroup, query, menuStyle.maxHeight, packedGroupKeys]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (showSearch) {
      window.requestAnimationFrame(() =>
        searchRef.current?.focus({ preventScroll: true }),
      );
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.blur();
      }
    };
    const onScrollOrResize = (event: Event) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        menuRef.current.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, showSearch]);

  const hasGroupHeaders =
    filteredOptions.length > 0 &&
    groupedSections.some((section) => Boolean(section.group));

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={`ps-select-trigger${open ? " open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-tour-target={tourTarget}
        onClick={(e) => {
          blurOnMouseClick(e);
          setOpen((o) => !o);
        }}
      >
        <span className="ps-select-value">
          {selected?.triggerLabel ?? selected?.label ?? placeholder ?? value ?? ""}
        </span>
        <ChevronDown size={14} className="ps-select-chevron" />
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="ps-select-menu"
            role="listbox"
            style={menuStyle}
          >
            {showGroupFilter && (
              <div
                ref={groupBarRef}
                className="ps-select-group-bar"
                role="tablist"
              >
                <button
                  ref={allPillRef}
                  type="button"
                  role="tab"
                  aria-selected={effectiveGroup === ""}
                  className={`ps-select-group-pill${effectiveGroup === "" ? " active" : ""}`}
                  onClick={(e) => {
                    blurOnMouseClick(e);
                    setActiveGroup("");
                  }}
                >
                  {allLabel}
                </button>
                {orderedGroups.map((group) => (
                  <button
                    key={group.key}
                    ref={(el) => {
                      if (el) groupPillRefs.current.set(group.key, el);
                      else groupPillRefs.current.delete(group.key);
                    }}
                    type="button"
                    role="tab"
                    aria-selected={effectiveGroup === group.key}
                    className={`ps-select-group-pill${effectiveGroup === group.key ? " active" : ""}`}
                    onClick={(e) => {
                      blurOnMouseClick(e);
                      setActiveGroup(group.key);
                    }}
                  >
                    {group.label}
                  </button>
                ))}
              </div>
            )}
            {showSearch && (
              <div className="ps-select-search-wrap">
                <Search size={12} color="var(--ps-text-subtle)" />
                <input
                  ref={searchRef}
                  type="text"
                  className="ps-select-search-input"
                  value={query}
                  placeholder={searchPlaceholder ?? t("placeholder_search_model")}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter" && filteredOptions.length > 0) {
                      e.preventDefault();
                      onChange(filteredOptions[0].value);
                      setOpen(false);
                    }
                  }}
                />
                {query && (
                  <button
                    type="button"
                    className="ps-chip-x"
                    onClick={() => setQuery("")}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            )}
            <div
              ref={listRef}
              className={`ps-select-list${hasGroupHeaders ? " has-groups" : ""}`}
            >
              {filteredOptions.length === 0 ? (
                <div className="ps-select-empty">{t("empty_search_results")}</div>
              ) : (
                groupedSections.map((section) => {
                  const optionButtons = section.items.map((opt) => {
                    const isSelected = opt.value === value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`ps-select-option${isSelected ? " selected" : ""}`}
                        onClick={() => {
                          onChange(opt.value);
                          setOpen(false);
                        }}
                      >
                        <span className="ps-select-option-label">
                          {opt.label}
                        </span>
                        {opt.supportsVision && (
                          <ImageIcon
                            size={12}
                            className="ps-select-option-vision"
                            role="img"
                            aria-label={t("settings_cap_vision")}
                          />
                        )}
                        {isSelected && (
                          <Check size={13} className="ps-select-option-check" />
                        )}
                      </button>
                    );
                  });

                  if (!section.group) {
                    return (
                      <div
                        key={section.groupKey || "__default__"}
                        className={
                          hasGroupHeaders ? "ps-select-group-items" : undefined
                        }
                      >
                        {optionButtons}
                      </div>
                    );
                  }

                  return (
                    <div
                      key={section.groupKey || "__default__"}
                      className="ps-select-group"
                    >
                      <div className="ps-select-group-header">
                        {renderGroupIcon?.(section.groupKey)}
                        <span className="ps-select-group-name">
                          {section.group}
                        </span>
                      </div>
                      <div className="ps-select-group-items">
                        {optionButtons}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

export interface PsModelSelectItem {
  id: string;
  name: string;
  provider: string;
  providerId: string;
}

export function renderModelProviderIcon(providerId: string): ReactNode {
  return <PsProviderIcon providerId={providerId} size={14} />;
}

/**
 * Unified model picker shared by Edit, Generate, Tools (Layer Decomposition,
 * Upscale, Erase), and Settings so provider filtering, search, and section
 * grouping stay consistent across the entire plugin.
 */
export function PsModelSelect({
  value,
  models,
  onChange,
  disabled,
  placeholder,
  tourTarget,
}: {
  value: string;
  models: readonly PsModelSelectItem[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  tourTarget?: string;
}) {
  const options = useMemo<PsSelectOption[]>(
    () =>
      models.map((m) => ({
        value: m.id,
        label: m.name,
        triggerLabel: `${m.provider} - ${m.name}`,
        group: m.provider,
        groupKey: m.providerId,
      })),
    [models],
  );

  return (
    <PsSelect
      value={value}
      options={options}
      searchable
      groupFilterable
      renderGroupIcon={renderModelProviderIcon}
      disabled={disabled ?? models.length === 0}
      placeholder={placeholder}
      tourTarget={tourTarget}
      onChange={onChange}
    />
  );
}

/* ==========================================================================
 * PsInput / PsPasswordInput — Clean recessed box with true inline eye toggle
 * ========================================================================== */
export function PsInput({
  value,
  placeholder,
  password,
  showToggle,
  inputRef,
  onChange,
  onBlur,
  onKeyDown,
}: {
  value: string;
  placeholder?: string;
  password?: boolean;
  showToggle?: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onChange: (value: string) => void;
  onBlur?: () => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  const [visible, setVisible] = useState(false);
  const inputType = password && !visible ? "password" : "text";

  return (
    <div className="ps-input-wrap">
      <input
        ref={inputRef}
        type={inputType}
        className="ps-input"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
        spellCheck={false}
        autoComplete="off"
      />
      {password && showToggle && (
        <button
          type="button"
          className="ps-input-eye"
          onClick={() => setVisible((v) => !v)}
          tabIndex={-1}
          aria-label={visible ? "Hide" : "Show"}
        >
          {visible ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
      )}
    </div>
  );
}

export function PsTextarea({
  value,
  placeholder,
  onChange,
  onSubmit,
  rows = 3,
  maxLength,
}: {
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  rows?: number;
  maxLength?: number;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const minH = rows <= 2 ? 54 : 74;
    const maxH = 180;
    el.style.height = `${Math.max(minH, Math.min(maxH, el.scrollHeight + 2))}px`;
  }, [value, rows]);

  return (
    <textarea
      ref={ref}
      className="ps-textarea"
      value={value}
      placeholder={placeholder}
      rows={rows}
      maxLength={maxLength}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (onSubmit && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          onSubmit();
        }
      }}
      spellCheck={false}
    />
  );
}

/* ==========================================================================
 * PsButton
 * ========================================================================== */
export function PsButton({
  variant = "secondary",
  size = "md",
  fullWidth,
  disabled,
  title,
  tooltip,
  tourTarget,
  className = "",
  onClick,
  onContextMenu,
  children,
}: {
  variant?: "primary" | "secondary" | "quiet" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  fullWidth?: boolean;
  disabled?: boolean;
  title?: string;
  tooltip?: string;
  tourTarget?: string;
  className?: string;
  onClick?: () => void;
  onContextMenu?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}) {
  const classes = [
    "ps-btn",
    `ps-btn-${variant}`,
    variant !== "quiet" ? `ps-btn-${size}` : "",
    fullWidth ? "ps-btn-full" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const button = (
    <button
      type="button"
      className={classes}
      disabled={disabled}
      aria-label={title ?? tooltip}
      data-tour-target={tourTarget}
      onClick={(e) => {
        blurOnMouseClick(e);
        onClick?.();
      }}
      onContextMenu={onContextMenu}
    >
      {children}
    </button>
  );

  if (tooltip) {
    return (
      <PsTooltip content={tooltip} fullWidth={fullWidth}>
        {button}
      </PsTooltip>
    );
  }
  return button;
}

/* ==========================================================================
 * PsSegmented & PsToggleButton
 * ========================================================================== */
export interface PsSegmentedOption {
  value: string;
  label: string;
  disabled?: boolean;
  tooltip?: string;
}

export function PsSegmented({
  value,
  options,
  onChange,
  disabled,
}: {
  value: string;
  options: PsSegmentedOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="ps-segmented">
      {options.map((opt) => (
        <PsTooltip key={opt.value} content={opt.tooltip}>
          <button
            type="button"
            disabled={disabled || opt.disabled}
            aria-pressed={opt.value === value}
            className={`ps-seg-btn${opt.value === value ? " selected" : ""}`}
            onClick={(e) => {
              blurOnMouseClick(e);
              onChange(opt.value);
            }}
          >
            {opt.label}
          </button>
        </PsTooltip>
      ))}
    </div>
  );
}

export function PsToggleButton({
  selected,
  onChange,
  disabled,
  children,
}: {
  selected: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      className={`ps-seg-btn${selected ? " selected" : ""}`}
      onClick={(e) => {
        blurOnMouseClick(e);
        onChange(!selected);
      }}
    >
      {children}
    </button>
  );
}

/* ==========================================================================
 * PsCheckbox & PsSwitch
 * ========================================================================== */
export function PsCheckbox({
  checked,
  className = "",
  onChange,
  children,
}: {
  checked: boolean;
  className?: string;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label
      className={`ps-checkbox${checked ? " checked" : ""}${className ? ` ${className}` : ""}`}
      onClick={(e) => {
        e.preventDefault();
        onChange(!checked);
      }}
    >
      <span className="ps-checkbox-box" role="checkbox" aria-checked={checked}>
        {checked && <Check size={11} strokeWidth={3} />}
      </span>
      <span>{children}</span>
    </label>
  );
}

export function PsSwitch({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={`ps-switch${checked ? " checked" : ""}`}
      onClick={(e) => {
        blurOnMouseClick(e);
        onChange(!checked);
      }}
    >
      <span className="ps-switch-thumb" />
    </button>
  );
}

/* ==========================================================================
 * PsSlider & PsSliderField — Continuous Photoshop slider with editable readout
 * ========================================================================== */
function roundToStep(value: number, step: number): number {
  if (!Number.isFinite(step) || step <= 0) return value;
  const decimals = (String(step).split(".")[1] || "").length;
  return Number((Math.round(value / step) * step).toFixed(decimals));
}

export function PsSlider({
  min = 0,
  max = 100,
  step = 1,
  value,
  defaultValue,
  disabled,
  onChange,
}: {
  min?: number;
  max?: number;
  step?: number;
  value: number;
  defaultValue?: number;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  const pct =
    max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;

  return (
    <input
      type="range"
      className="ps-slider"
      min={min}
      max={max}
      step={step}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(Number(e.target.value))}
      onDoubleClick={() => {
        if (!disabled && defaultValue !== undefined) {
          onChange(defaultValue);
        }
      }}
      style={{
        background: `linear-gradient(to right, var(--ps-slider-fill) 0%, var(--ps-slider-fill) ${pct}%, var(--ps-slider-track) ${pct}%, var(--ps-slider-track) 100%)`,
      }}
    />
  );
}

export function PsSliderField({
  label,
  min = 0,
  max = 100,
  step = 1,
  value,
  defaultValue,
  disabled,
  formatValue,
  inline,
  onChange,
}: {
  label: string;
  min?: number;
  max?: number;
  step?: number;
  value: number;
  defaultValue?: number;
  disabled?: boolean;
  formatValue?: (v: number) => string;
  inline?: boolean;
  onChange: (value: number) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const scrubRef = useRef<{
    pointerId: number;
    startX: number;
    lastX: number;
    accumulated: number;
    moved: boolean;
  } | null>(null);

  const clampAndCommit = (raw: number) => {
    const clamped = Math.max(min, Math.min(max, roundToStep(raw, step)));
    if (clamped !== value) onChange(clamped);
  };

  const commitDraft = () => {
    const parsed = Number(draft.trim());
    if (Number.isFinite(parsed)) {
      clampAndCommit(parsed);
    }
    setEditing(false);
  };

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  return (
    <div className={`ps-field${inline ? " ps-field-inline" : ""}`}>
      <div className="ps-field-header">
        <span className="ps-label">{label}</span>
        {editing ? (
          <input
            ref={inputRef}
            type="text"
            className="ps-slider-num-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                commitDraft();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            disabled={disabled}
            className={`ps-slider-num-btn${scrubbing ? " scrubbing" : ""}`}
            onPointerDown={(e) => {
              if (disabled || e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              scrubRef.current = {
                pointerId: e.pointerId,
                startX: e.clientX,
                lastX: e.clientX,
                accumulated: value,
                moved: false,
              };
            }}
            onPointerMove={(e) => {
              const s = scrubRef.current;
              if (!s || s.pointerId !== e.pointerId) return;
              if (!s.moved) {
                if (Math.abs(e.clientX - s.startX) < SCRUB_START_THRESHOLD_PX) {
                  return;
                }
                s.moved = true;
                s.lastX = e.clientX;
                setScrubbing(true);
                return;
              }
              const dx = e.clientX - s.lastX;
              s.lastX = e.clientX;
              const pxPerStep = resolveScrubPixelsPerStep({ min, max, step });
              const factor = resolveScrubFactor({
                shiftKey: e.shiftKey,
                altKey: e.altKey,
              });
              const nextRaw = s.accumulated + (dx / pxPerStep) * step * factor;
              s.accumulated = Math.max(min, Math.min(max, nextRaw));
              clampAndCommit(s.accumulated);
            }}
            onPointerUp={(e) => {
              const s = scrubRef.current;
              if (!s || s.pointerId !== e.pointerId) return;
              scrubRef.current = null;
              setScrubbing(false);
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
              if (!s.moved) {
                setDraft(String(value));
                setEditing(true);
              } else {
                e.currentTarget.blur();
              }
            }}
            onPointerCancel={(e) => {
              const s = scrubRef.current;
              if (!s || s.pointerId !== e.pointerId) return;
              scrubRef.current = null;
              setScrubbing(false);
            }}
            onWheel={(e) => {
              if (disabled) return;
              e.preventDefault();
              const delta = e.deltaY < 0 ? step : -step;
              clampAndCommit(value + delta);
            }}
          >
            {formatValue ? formatValue(value) : String(value)}
          </button>
        )}
      </div>
      <PsSlider
        min={min}
        max={max}
        step={step}
        value={value}
        defaultValue={defaultValue}
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  );
}

export function PsDivider() {
  return <div className="ps-divider" />;
}

/* ==========================================================================
 * PsToastHost — Non-blocking floating notification banner
 * ========================================================================== */
export function PsToastHost() {
  const toast = useHostBridge((s) => s.toast);
  if (!toast) return null;
  return createPortal(
    <div className="ps-toast-host" role="status" aria-live="polite">
      <div className={`ps-toast ${toast.tone}`}>
        <span className="ps-toast-dot" />
        <span className="ps-toast-text">{toast.message}</span>
        <button
          type="button"
          className="ps-chip-x"
          onClick={dismissToast}
          aria-label={t("btn_close")}
        >
          <X size={12} />
        </button>
      </div>
    </div>,
    document.body,
  );
}

/* ==========================================================================
 * PsLightbox — Interactive image viewer with wheel zoom, left-drag pan & HD
 * ========================================================================== */
const INITIAL_VIEWPORT: LightboxViewportState = { zoom: 1, tx: 0, ty: 0 };

export function PsLightbox({
  images,
  index,
  onIndexChange,
  onClose,
  loading = false,
  renderActions,
}: {
  images: string[];
  index: number;
  onIndexChange: (nextIndex: number) => void;
  onClose: () => void;
  loading?: boolean;
  renderActions?: (currentIndex: number) => ReactNode;
}) {
  const safeIndex = Math.max(0, Math.min(images.length - 1, index));
  const currentUrl = images[safeIndex];
  const hasCurrentUrl = Boolean(currentUrl);

  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [viewport, setViewport] =
    useState<LightboxViewportState>(INITIAL_VIEWPORT);
  const [dragging, setDragging] = useState(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originTx: number;
    originTy: number;
    moved: boolean;
  } | null>(null);
  const suppressCloseRef = useRef(false);

  // Reset zoom/pan and stale natural dimensions when switching slides (NOT when HD URL upgrades same slide).
  useEffect(() => {
    setViewport(INITIAL_VIEWPORT);
    setNaturalSize({ width: 0, height: 0 });
  }, [safeIndex]);

  useLayoutEffect(() => {
    if (!hasCurrentUrl) return;
    const stage = stageRef.current;
    if (!stage) return;
    const updateSize = () => {
      setStageSize({
        width: stage.clientWidth,
        height: stage.clientHeight,
      });
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [hasCurrentUrl]);

  // Re-read natural dimensions immediately if cached image loads synchronously.
  useEffect(() => {
    if (!hasCurrentUrl) return;
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }, [currentUrl, hasCurrentUrl, safeIndex]);

  const fitSize = useMemo(
    () =>
      computeFitSize(
        naturalSize.width,
        naturalSize.height,
        stageSize.width,
        stageSize.height,
        10,
      ),
    [naturalSize.width, naturalSize.height, stageSize.width, stageSize.height],
  );

  // Re-clamp pan offsets if the lightbox stage is resized while zoomed.
  useEffect(() => {
    if (!hasCurrentUrl || stageSize.width <= 0 || stageSize.height <= 0) return;
    setViewport((prev) => {
      if (prev.tx === 0 && prev.ty === 0) return prev;
      const clamped = clampLightboxPan(
        prev.tx,
        prev.ty,
        fitSize.width,
        fitSize.height,
        stageSize.width,
        stageSize.height,
        prev.zoom,
      );
      if (clamped.tx === prev.tx && clamped.ty === prev.ty) return prev;
      return { ...prev, tx: clamped.tx, ty: clamped.ty };
    });
  }, [hasCurrentUrl, fitSize.width, fitSize.height, stageSize.width, stageSize.height]);

  const canPan =
    fitSize.width * viewport.zoom > stageSize.width + 1 ||
    fitSize.height * viewport.zoom > stageSize.height + 1;

  // Keep latest geometry in ref for non-passive native wheel listener.
  const geoRef = useRef({ fitSize, stageSize });
  geoRef.current = { fitSize, stageSize };

  useEffect(() => {
    if (!hasCurrentUrl) return;
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const cursorRelX = e.clientX - (rect.left + rect.width / 2);
      const cursorRelY = e.clientY - (rect.top + rect.height / 2);
      const { fitSize: fit } = geoRef.current;
      setViewport((prev) =>
        zoomAroundPoint(
          prev,
          resolveWheelZoom(prev.zoom, e.deltaY),
          cursorRelX,
          cursorRelY,
          fit.width,
          fit.height,
          rect.width,
          rect.height,
        ),
      );
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [hasCurrentUrl]);

  const stepZoom = useCallback((factor: number) => {
    const { fitSize: fit, stageSize: stage } = geoRef.current;
    setViewport((prev) =>
      zoomAroundPoint(
        prev,
        prev.zoom * factor,
        0,
        0,
        fit.width,
        fit.height,
        stage.width,
        stage.height,
      ),
    );
  }, []);

  const resetViewport = useCallback(() => setViewport(INITIAL_VIEWPORT), []);

  useEffect(() => {
    if (!hasCurrentUrl) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && images.length > 1) {
        e.preventDefault();
        onIndexChange((safeIndex - 1 + images.length) % images.length);
      } else if (e.key === "ArrowRight" && images.length > 1) {
        e.preventDefault();
        onIndexChange((safeIndex + 1) % images.length);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        stepZoom(1.35);
      } else if (e.key === "-") {
        e.preventDefault();
        stepZoom(1 / 1.35);
      } else if (e.key === "0") {
        e.preventDefault();
        resetViewport();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasCurrentUrl, images.length, onClose, onIndexChange, resetViewport, safeIndex, stepZoom]);

  if (!currentUrl) return null;

  const isTransformed =
    Math.abs(viewport.zoom - 1) > 0.01 ||
    Math.abs(viewport.tx) > 0.5 ||
    Math.abs(viewport.ty) > 0.5;
  const zoomPct = Math.round(viewport.zoom * 100);

  return createPortal(
    <div
      className="ps-lightbox-backdrop"
      onClick={(e) => {
        if (suppressCloseRef.current) return;
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ps-lightbox-header">
        <span className="ps-lightbox-counter">
          {safeIndex + 1} / {images.length}
          {loading && <span className="ps-lightbox-loading-dot" />}
        </span>

        <div className="ps-lightbox-zoom-bar">
          <button
            type="button"
            className="ps-lightbox-tool-btn"
            aria-label={t("lightbox_zoom_out")}
            disabled={viewport.zoom <= LIGHTBOX_MIN_ZOOM + 0.01}
            onClick={(e) => {
              blurOnMouseClick(e);
              stepZoom(1 / 1.35);
            }}
          >
            <Minus size={12} />
          </button>
          <button
            type="button"
            className="ps-lightbox-zoom-readout"
            aria-label={t("lightbox_zoom_reset")}
            onClick={(e) => {
              blurOnMouseClick(e);
              resetViewport();
            }}
          >
            {zoomPct}%
          </button>
          <button
            type="button"
            className="ps-lightbox-tool-btn"
            aria-label={t("lightbox_zoom_in")}
            disabled={viewport.zoom >= LIGHTBOX_MAX_ZOOM - 0.01}
            onClick={(e) => {
              blurOnMouseClick(e);
              stepZoom(1.35);
            }}
          >
            <Plus size={12} />
          </button>
          {isTransformed && (
            <button
              type="button"
              className="ps-lightbox-tool-btn"
              aria-label={t("lightbox_zoom_reset")}
              onClick={(e) => {
                blurOnMouseClick(e);
                resetViewport();
              }}
            >
              <RotateCcw size={11} />
            </button>
          )}
        </div>

        <PsButton variant="quiet" title={t("btn_close")} onClick={onClose}>
          <X size={15} color="#ffffff" />
        </PsButton>
      </div>

      <div
        ref={stageRef}
        className={`ps-lightbox-stage${canPan ? (dragging ? " grabbing" : " grabbable") : ""}`}
        onPointerDown={(e) => {
          if (e.button !== 0 || !canPan) return;
          if ((e.target as HTMLElement).closest("button")) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            originTx: viewport.tx,
            originTy: viewport.ty,
            moved: false,
          };
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          const dx = e.clientX - d.startX;
          const dy = e.clientY - d.startY;
          if (!d.moved && Math.hypot(dx, dy) < 3) return;
          if (!d.moved) {
            d.moved = true;
            setDragging(true);
          }
          const clamped = clampLightboxPan(
            d.originTx + dx,
            d.originTy + dy,
            fitSize.width,
            fitSize.height,
            stageSize.width,
            stageSize.height,
            viewport.zoom,
          );
          setViewport((prev) => ({
            ...prev,
            tx: clamped.tx,
            ty: clamped.ty,
          }));
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          dragRef.current = null;
          setDragging(false);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          if (d.moved) {
            suppressCloseRef.current = true;
            window.requestAnimationFrame(() => {
              suppressCloseRef.current = false;
            });
          }
        }}
        onPointerCancel={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          dragRef.current = null;
          setDragging(false);
        }}
        onClick={(e) => {
          if (suppressCloseRef.current) return;
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {images.length > 1 && (
          <button
            type="button"
            className="ps-lightbox-nav prev"
            onClick={(e) => {
              e.stopPropagation();
              onIndexChange((safeIndex - 1 + images.length) % images.length);
            }}
          >
            <ChevronLeft size={16} />
          </button>
        )}
        <img
          ref={imgRef}
          src={currentUrl}
          alt=""
          draggable={false}
          className="ps-lightbox-img"
          style={{
            width: stageSize.width > 0 ? `${fitSize.width}px` : undefined,
            height: stageSize.height > 0 ? `${fitSize.height}px` : undefined,
            transform: `translate3d(${viewport.tx}px, ${viewport.ty}px, 0) scale(${viewport.zoom})`,
          }}
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setNaturalSize({
                width: img.naturalWidth,
                height: img.naturalHeight,
              });
            }
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (viewport.zoom > 1.05) {
              resetViewport();
              return;
            }
            const stage = stageRef.current;
            if (!stage) return;
            const rect = stage.getBoundingClientRect();
            const cursorRelX = e.clientX - (rect.left + rect.width / 2);
            const cursorRelY = e.clientY - (rect.top + rect.height / 2);
            setViewport((prev) =>
              zoomAroundPoint(
                prev,
                LIGHTBOX_DOUBLE_CLICK_ZOOM,
                cursorRelX,
                cursorRelY,
                fitSize.width,
                fitSize.height,
                rect.width,
                rect.height,
              ),
            );
          }}
        />
        {images.length > 1 && (
          <button
            type="button"
            className="ps-lightbox-nav next"
            onClick={(e) => {
              e.stopPropagation();
              onIndexChange((safeIndex + 1) % images.length);
            }}
          >
            <ChevronRight size={16} />
          </button>
        )}
      </div>

      {(() => {
        const actions = renderActions?.(safeIndex);
        return actions ? (
          <div className="ps-lightbox-footer">{actions}</div>
        ) : null;
      })()}
    </div>,
    document.body,
  );
}

/* ==========================================================================
 * PsSpinner — Drift-free even-pixel SVG ring spinner
 * ========================================================================== */
export function PsSpinner({
  size = 12,
  strokeWidth = 1.5,
  className = "",
}: {
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const center = size / 2;
  const radius = center - strokeWidth;
  const circumference = 2 * Math.PI * radius;
  const arcLength = Number((circumference * 0.28).toFixed(2));
  const gapLength = Number((circumference - arcLength).toFixed(2));
  return (
    <svg
      className={`ps-spinner${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
    >
      <circle
        className="ps-spinner-track"
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        strokeWidth={strokeWidth}
      />
      <circle
        className="ps-spinner-arc"
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={`${arcLength} ${gapLength}`}
      />
    </svg>
  );
}
