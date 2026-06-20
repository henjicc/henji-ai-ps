import { useEffect, useRef } from "react";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Props {
  checked?: boolean;
  onChange?: (checked: boolean) => void;
}

/**
 * Wrapper over UXP `sp-switch`. Same getter-only-property pitfall as
 * `sp-checkbox`: state is reflected via the `checked` attribute and read back
 * through the native `change` event.
 */
export const SpSwitch = ({ checked, onChange }: Props) => {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = ref.current as any;
    if (!el) return;
    if (checked) el.setAttribute("checked", "");
    else el.removeAttribute("checked");
  }, [checked]);

  useEffect(() => {
    const el = ref.current as any;
    if (!el || !onChange) return;
    const handler = () => onChange(!!el.checked);
    el.addEventListener("change", handler);
    return () => el.removeEventListener("change", handler);
  }, [onChange]);

  return <sp-switch ref={ref} />;
};
