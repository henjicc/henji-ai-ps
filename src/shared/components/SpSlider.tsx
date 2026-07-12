import { useEffect, useRef } from "react";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Props {
  min: number;
  max: number;
  step?: number;
  value: number;
  label?: string;
  disabled?: boolean;
  onChange: (value: number) => void;
  style?: React.CSSProperties;
}

/**
 * Wrapper over UXP `sp-slider`. min/max/step/value are set via attributes and
 * the value is read back through the native `input` event.
 */
export const SpSlider = ({
  min,
  max,
  step = 1,
  value,
  label,
  disabled = false,
  onChange,
  style,
}: Props) => {
  const ref = useRef<HTMLElement>(null);
  // Tracks whether the value effect has run at least once, so the very first
  // application is never skipped (see below).
  const mountedRef = useRef(false);

  useEffect(() => {
    const el = ref.current as any;
    if (!el) return;
    el.setAttribute("min", String(min));
    el.setAttribute("max", String(max));
    el.setAttribute("step", String(step));
  }, [min, max, step]);

  useEffect(() => {
    const el = ref.current as any;
    if (!el) return;
    // Before this runs once, the freshly-created native element's own
    // `.value` reads as "" (uninitialized) — `Number("")` coerces to `0`,
    // which spuriously equals a desired `value` of `0` and would skip the
    // explicit write below, leaving the widget to render its own default
    // thumb position (typically the middle of the range) instead of 0. Force
    // the write on the first run regardless of that coincidence; afterward,
    // skip redundant writes (e.g. while the user is actively dragging) as before.
    if (!mountedRef.current || Number(el.value) !== value) {
      el.setAttribute("value", String(value));
    }
    mountedRef.current = true;
  }, [value]);

  useEffect(() => {
    const el = ref.current as any;
    if (!el) return;
    if (disabled) el.setAttribute("disabled", "");
    else el.removeAttribute("disabled");
  }, [disabled]);

  useEffect(() => {
    const el = ref.current as any;
    if (!el) return;
    const handler = () => onChange(Number(el.value));
    el.addEventListener("input", handler);
    el.addEventListener("change", handler);
    return () => {
      el.removeEventListener("input", handler);
      el.removeEventListener("change", handler);
    };
  }, [onChange]);

  return (
    <sp-slider ref={ref} label={label} style={{ width: "100%", ...style }} />
  );
};
