import { useEffect, useRef } from "react";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface PickerOption {
  value: string;
  label: string;
}

interface Props {
  value?: string;
  options: PickerOption[];
  onChange?: (value: string) => void;
  style?: React.CSSProperties;
}

/**
 * Wrapper over UXP `sp-picker`.
 *
 * UXP requirements that this encapsulates:
 *  - the menu must use `slot="options"`;
 *  - the displayed selection follows the `selected` attribute on the matching
 *    `sp-menu-item` (set per-item below) and the picker's `value` (set
 *    imperatively, since passing it as a React-controlled prop can hit a
 *    getter-only property write on custom elements).
 * Changes are read back through the native `change` event.
 */
export const SpPicker = ({ value, options, onChange, style }: Props) => {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = ref.current as any;
    if (!el || value === undefined) return;
    try {
      el.value = value;
    } catch {
      // Display still driven by the per-item `selected` attribute below.
    }
  }, [value, options]);

  useEffect(() => {
    const el = ref.current as any;
    if (!el || !onChange) return;
    const handler = () => onChange(el.value);
    el.addEventListener("change", handler);
    return () => el.removeEventListener("change", handler);
  }, [onChange]);

  return (
    <sp-picker ref={ref} style={{ width: "100%", ...style }}>
      <sp-menu slot="options">
        {options.map((o) => (
          <sp-menu-item
            key={o.value}
            ref={(el: HTMLElement | null) => {
              if (!el) return;
              el.setAttribute("value", o.value);
              if (o.value === value) el.setAttribute("selected", "");
              else el.removeAttribute("selected");
            }}
          >
            {o.label}
          </sp-menu-item>
        ))}
      </sp-menu>
    </sp-picker>
  );
};
