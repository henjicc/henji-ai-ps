import { useEffect, useRef } from "react";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Props {
  min: number;
  max: number;
  step?: number;
  value: number;
  label?: string;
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
  onChange,
  style,
}: Props) => {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = ref.current as any;
    if (!el) return;
    el.setAttribute("min", String(min));
    el.setAttribute("max", String(max));
    el.setAttribute("step", String(step));
  }, [min, max, step]);

  useEffect(() => {
    const el = ref.current as any;
    if (el && Number(el.value) !== value) el.setAttribute("value", String(value));
  }, [value]);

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

  return <sp-slider ref={ref} label={label} style={{ width: "100%", ...style }} />;
};
