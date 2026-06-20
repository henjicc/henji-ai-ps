import type { LucideIcon } from "lucide-react";
import { getHostTextColor } from "./icon";

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Props {
  icon: LucideIcon;
  size?: number;
  color?: string;
  strokeWidth?: number;
}

/**
 * lucide icon wrapper hardened for UXP: explicit size (attr + style) and an
 * explicit resolved color, since UXP does not handle `currentColor` / stroke
 * inheritance on inline SVG. The actual stroke color is also enforced via CSS
 * on the child shapes (see shared/styles/icons.css).
 */
export function UXPIcon({ icon: Icon, size = 16, color, strokeWidth = 2.5 }: Props) {
  return (
    <Icon
      width={size}
      height={size}
      size={size}
      color={color || getHostTextColor()}
      strokeWidth={strokeWidth}
      style={{ display: "block", minWidth: size, minHeight: size } as any}
    />
  );
}
