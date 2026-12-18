import { Tooltip } from "./Tooltip";

export interface ToggleOption {
  value: string;
  label: string;
  tooltip?: string;
}

interface GroupProps {
  options: ToggleOption[];
  value: string;
  onChange: (value: string) => void;
}

/**
 * Mutually-exclusive segmented control built from `sp-action-button`s.
 * Selection is shown via the `.selected` class (see shared/styles/components.css)
 * because UXP does not render the widget's built-in selected attribute here.
 */
export const ToggleGroup = ({ options, value, onChange }: GroupProps) => (
  <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
    {options.map((o) => {
      const button = (
        <sp-action-button
          key={o.value}
          className={o.value === value ? "selected" : undefined}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </sp-action-button>
      );
      return o.tooltip ? (
        <Tooltip key={o.value} content={o.tooltip}>
          {button}
        </Tooltip>
      ) : (
        button
      );
    })}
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
    className={selected ? "selected" : undefined}
    onClick={() => onChange(!selected)}
  >
    {children}
  </sp-action-button>
);
