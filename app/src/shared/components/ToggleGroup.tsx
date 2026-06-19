export interface ToggleOption {
  value: string;
  label: string;
}

interface GroupProps {
  options: ToggleOption[];
  value: string;
  onChange: (value: string) => void;
}

/** Mutually-exclusive segmented control built from `sp-action-button`s. */
export const ToggleGroup = ({ options, value, onChange }: GroupProps) => (
  <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
    {options.map((o) => (
      <sp-action-button
        key={o.value}
        ref={(el: HTMLElement | null) => {
          if (!el) return;
          if (o.value === value) el.setAttribute("selected", "");
          else el.removeAttribute("selected");
        }}
        onClick={() => onChange(o.value)}
      >
        {o.label}
      </sp-action-button>
    ))}
  </div>
);

interface ToggleButtonProps {
  selected: boolean;
  onChange: (selected: boolean) => void;
  children?: React.ReactNode;
}

/** Single on/off toggle built from an `sp-action-button`. */
export const ToggleButton = ({
  selected,
  onChange,
  children,
}: ToggleButtonProps) => (
  <sp-action-button
    ref={(el: HTMLElement | null) => {
      if (!el) return;
      if (selected) el.setAttribute("selected", "");
      else el.removeAttribute("selected");
    }}
    onClick={() => onChange(!selected)}
  >
    {children}
  </sp-action-button>
);
