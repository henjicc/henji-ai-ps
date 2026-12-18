import {
  useEffect,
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
  Search,
  X,
} from "lucide-react";
import { t } from "../../i18n";
import { dismissToast, useHostBridge } from "../../webview-bridge/client";
import {
  resolveScrubFactor,
  resolveScrubPixelsPerStep,
  SCRUB_START_THRESHOLD_PX,
} from "../utils/numberScrub";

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
}: {
  content?: string;
  children: ReactNode;
  fullWidth?: boolean;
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
}

export function PsSelect({
  value,
  options,
  onChange,
  disabled,
  placeholder,
  searchable,
  searchPlaceholder,
}: {
  value: string;
  options: PsSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});

  const selected = options.find((o) => o.value === value);
  const showSearch = searchable ?? options.length >= 10;

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.triggerLabel?.toLowerCase().includes(q) ?? false) ||
        (o.group?.toLowerCase().includes(q) ?? false),
    );
  }, [options, query]);

  const groupedSections = useMemo(() => {
    const hasGroups = filteredOptions.some((o) => Boolean(o.group));
    if (!hasGroups) {
      return [{ group: "", items: filteredOptions }];
    }
    const order: string[] = [];
    const map = new Map<string, PsSelectOption[]>();
    for (const opt of filteredOptions) {
      const key = opt.group || "";
      if (!map.has(key)) {
        map.set(key, []);
        order.push(key);
      }
      map.get(key)!.push(opt);
    }
    return order.map((group) => ({ group, items: map.get(group)! }));
  }, [filteredOptions]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const maxMenuHeight = showSearch ? 300 : 240;
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const openUpward = spaceBelow < 160 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(
      110,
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
  }, [open, options.length, showSearch]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    if (showSearch) {
      window.requestAnimationFrame(() => searchRef.current?.focus());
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

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={`ps-select-trigger${open ? " open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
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
            <div className="ps-select-list">
              {filteredOptions.length === 0 ? (
                <div className="ps-select-empty">{t("empty_search_results")}</div>
              ) : (
                groupedSections.map((section) => (
                  <div key={section.group || "__default__"}>
                    {section.group && (
                      <div className="ps-select-group-label">{section.group}</div>
                    )}
                    {section.items.map((opt) => {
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
                          {isSelected && <Check size={13} />}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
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
  onChange,
  onBlur,
  onKeyDown,
}: {
  value: string;
  placeholder?: string;
  password?: boolean;
  showToggle?: boolean;
  onChange: (value: string) => void;
  onBlur?: () => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  const [visible, setVisible] = useState(false);
  const inputType = password && !visible ? "password" : "text";

  return (
    <div className="ps-input-wrap">
      <input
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
}: {
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  rows?: number;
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
  className = "",
  onClick,
  children,
}: {
  variant?: "primary" | "secondary" | "quiet";
  size?: "sm" | "md" | "lg";
  fullWidth?: boolean;
  disabled?: boolean;
  title?: string;
  className?: string;
  onClick?: () => void;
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

  return (
    <button
      type="button"
      className={classes}
      disabled={disabled}
      title={title}
      onClick={(e) => {
        blurOnMouseClick(e);
        onClick?.();
      }}
    >
      {children}
    </button>
  );
}

/* ==========================================================================
 * PsSegmented & PsToggleButton
 * ========================================================================== */
export interface PsSegmentedOption {
  value: string;
  label: string;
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
            disabled={disabled}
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
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label
      className={`ps-checkbox${checked ? " checked" : ""}`}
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
    <div className="ps-field">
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
 * PsLightbox — Full-panel image preview with prev/next & optional actions
 * ========================================================================== */
export function PsLightbox({
  images,
  index,
  onIndexChange,
  onClose,
  renderActions,
}: {
  images: string[];
  index: number;
  onIndexChange: (nextIndex: number) => void;
  onClose: () => void;
  renderActions?: (currentIndex: number) => ReactNode;
}) {
  const safeIndex = Math.max(0, Math.min(images.length - 1, index));
  const currentUrl = images[safeIndex];

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && images.length > 1) {
        e.preventDefault();
        onIndexChange((safeIndex - 1 + images.length) % images.length);
      } else if (e.key === "ArrowRight" && images.length > 1) {
        e.preventDefault();
        onIndexChange((safeIndex + 1) % images.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [images.length, onClose, onIndexChange, safeIndex]);

  if (!currentUrl) return null;

  return createPortal(
    <div
      className="ps-lightbox-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ps-lightbox-header">
        <span>
          {safeIndex + 1} / {images.length}
        </span>
        <PsButton variant="quiet" title={t("btn_close")} onClick={onClose}>
          <X size={15} color="#ffffff" />
        </PsButton>
      </div>

      <div
        className="ps-lightbox-stage"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {images.length > 1 && (
          <button
            type="button"
            className="ps-lightbox-nav prev"
            onClick={() =>
              onIndexChange((safeIndex - 1 + images.length) % images.length)
            }
          >
            <ChevronLeft size={16} />
          </button>
        )}
        <img src={currentUrl} alt="" className="ps-lightbox-img" />
        {images.length > 1 && (
          <button
            type="button"
            className="ps-lightbox-nav next"
            onClick={() => onIndexChange((safeIndex + 1) % images.length)}
          >
            <ChevronRight size={16} />
          </button>
        )}
      </div>

      {renderActions && (
        <div className="ps-lightbox-footer">{renderActions(safeIndex)}</div>
      )}
    </div>,
    document.body,
  );
}
