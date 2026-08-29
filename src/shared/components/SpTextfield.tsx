import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { UXPIcon } from "./UXPIcon";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Props {
  value?: string;
  placeholder?: string;
  password?: boolean;
  /** Show a visibility toggle button when password=true */
  showToggle?: boolean;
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
  showToggle,
  multiline,
  onChange,
  style,
}: Props) => {
  const ref = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = ref.current as any;
    if (!el || !password) return;
    el.setAttribute("type", visible ? "text" : "password");
  }, [password, visible]);

  useEffect(() => {
    const el = ref.current as any;
    if (el && value !== undefined && el.value !== value) {
      el.setAttribute("value", value);
    }
  }, [value, visible]);

  useEffect(() => {
    const el = ref.current as any;
    if (!el || !onChange) return;
    const handler = () => onChange(el.value);
    el.addEventListener("input", handler);
    return () => el.removeEventListener("input", handler);
  }, [onChange, visible]);

  if (multiline) {
    return <sp-textarea ref={ref} placeholder={placeholder} style={style} />;
  }

  if (password && showToggle) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: "4px", ...style }}>
        {/* key forces remount so UXP sp-textfield picks up the new type attribute */}
        <sp-textfield
          key={visible ? "text" : "password"}
          ref={ref}
          placeholder={placeholder}
          style={{ flex: 1 }}
        />
        <span
          style={{ cursor: "pointer", display: "inline-flex", opacity: 0.7, flexShrink: 0 }}
          onClick={() => setVisible((v) => !v)}
        >
          <UXPIcon icon={visible ? EyeOff : Eye} size={14} />
        </span>
      </div>
    );
  }

  return <sp-textfield ref={ref} placeholder={placeholder} style={style} />;
};
