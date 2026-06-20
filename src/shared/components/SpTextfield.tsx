import { useEffect, useRef } from "react";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Props {
  value?: string;
  placeholder?: string;
  password?: boolean;
  multiline?: boolean;
  /** Fires on every input event with the current value. */
  onChange?: (value: string) => void;
  style?: React.CSSProperties;
}

/**
 * Wrapper over UXP `sp-textfield` / `sp-textarea`. `value`/`type` are set via
 * attributes (not React-controlled props) to avoid getter-only property writes,
 * and changes are read back through the native `input` event.
 */
export const SpTextfield = ({
  value,
  placeholder,
  password,
  multiline,
  onChange,
  style,
}: Props) => {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = ref.current as any;
    if (el && password) el.setAttribute("type", "password");
  }, [password]);

  useEffect(() => {
    const el = ref.current as any;
    if (el && value !== undefined && el.value !== value) {
      el.setAttribute("value", value);
    }
  }, [value]);

  useEffect(() => {
    const el = ref.current as any;
    if (!el || !onChange) return;
    const handler = () => onChange(el.value);
    el.addEventListener("input", handler);
    return () => el.removeEventListener("input", handler);
  }, [onChange]);

  return multiline ? (
    <sp-textarea ref={ref} placeholder={placeholder} style={style} />
  ) : (
    <sp-textfield ref={ref} placeholder={placeholder} style={style} />
  );
};
