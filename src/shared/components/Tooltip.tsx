import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

interface TooltipProps {
  /** Plain text shown inside the hover bubble; omitted/empty disables tooltip. */
  content?: string;
  /** Hover delay in ms before showing (prevents flicker while moving mouse). */
  delayMs?: number;
  /** Make trigger span fill width (useful when wrapping full-width pickers). */
  fullWidth?: boolean;
  children: ReactNode;
}

interface TooltipCoords {
  left: number;
  top: number;
  maxWidth: number;
  ready: boolean;
}

const EDGE_MARGIN = 8;
const VERTICAL_GAP = 6;
const MAX_TOOLTIP_WIDTH = 240;

function resolvePortalHost(trigger: HTMLElement | null): HTMLElement | null {
  if (!trigger || typeof document === "undefined") return null;
  const panel = trigger.closest("uxp-panel");
  if (panel instanceof HTMLElement) return panel;
  return document.body;
}

/**
 * Reusable hover tooltip built for Photoshop UXP panels.
 *
 * - Portals into the enclosing `<uxp-panel>` root so scrolling containers with
 *   `overflow: hidden/auto` never clip the bubble.
 * - Positions relative to the panel rect, preferring below the trigger to stay
 *   clear of native `<sp-textfield>` widgets above, and auto-flips above when
 *   near the bottom edge.
 * - Clamps horizontally inside the panel width and hides immediately on click,
 *   leave, or panel scroll.
 */
export const Tooltip = ({
  content,
  delayMs = 320,
  fullWidth = false,
  children,
}: TooltipProps) => {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<TooltipCoords>({
    left: EDGE_MARGIN,
    top: EDGE_MARGIN,
    maxWidth: MAX_TOOLTIP_WIDTH,
    ready: false,
  });

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  const scheduleShow = useCallback(() => {
    if (!content) return;
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCoords((prev) => ({ ...prev, ready: false }));
      setOpen(true);
    }, delayMs);
  }, [clearTimer, content, delayMs]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  useEffect(() => {
    if (!content && open) setOpen(false);
  }, [content, open]);

  useEffect(() => {
    if (!open) return;
    const host = resolvePortalHost(triggerRef.current);
    if (!host) return;
    const handleScroll = () => setOpen(false);
    host.addEventListener("scroll", handleScroll, true);
    return () => host.removeEventListener("scroll", handleScroll, true);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !content) return;
    const trigger = triggerRef.current;
    const bubble = bubbleRef.current;
    const host = resolvePortalHost(trigger);
    if (!trigger || !bubble || !host) return;

    const hostRect = host.getBoundingClientRect();
    const targetRect = trigger.getBoundingClientRect();
    const maxWidth = Math.min(
      MAX_TOOLTIP_WIDTH,
      Math.max(140, Math.floor(hostRect.width - EDGE_MARGIN * 2)),
    );

    const bubbleRect = bubble.getBoundingClientRect();
    const tipWidth = Math.min(bubbleRect.width || maxWidth, maxWidth);
    const tipHeight = bubbleRect.height || 32;

    const relLeft = targetRect.left - hostRect.left;
    const relRight = targetRect.right - hostRect.left;
    const relTop = targetRect.top - hostRect.top;
    const relBottom = targetRect.bottom - hostRect.top;
    const centerX = (relLeft + relRight) / 2;

    const minLeft = EDGE_MARGIN;
    const maxLeft = Math.max(EDGE_MARGIN, hostRect.width - tipWidth - EDGE_MARGIN);
    const left = Math.round(
      Math.min(maxLeft, Math.max(minLeft, centerX - tipWidth / 2)),
    );

    // Prefer below trigger so we stay clear of native <sp-textfield> prompt boxes above;
    // flip above when below would overflow the panel bottom.
    const belowTop = relBottom + VERTICAL_GAP;
    const aboveTop = relTop - tipHeight - VERTICAL_GAP;
    const fitsBelow = belowTop + tipHeight <= hostRect.height - EDGE_MARGIN;
    const fitsAbove = aboveTop >= EDGE_MARGIN;

    let top = belowTop;
    if (!fitsBelow && fitsAbove) {
      top = aboveTop;
    } else if (!fitsBelow && !fitsAbove) {
      top = Math.max(
        EDGE_MARGIN,
        Math.min(belowTop, hostRect.height - tipHeight - EDGE_MARGIN),
      );
    }

    setCoords({
      left,
      top: Math.round(top),
      maxWidth,
      ready: true,
    });
  }, [open, content]);

  if (!content) {
    return <>{children}</>;
  }

  const portalHost = open ? resolvePortalHost(triggerRef.current) : null;

  return (
    <>
      <span
        ref={triggerRef}
        className={
          fullWidth
            ? "uxp-tooltip-trigger uxp-tooltip-trigger-block"
            : "uxp-tooltip-trigger"
        }
        onMouseEnter={scheduleShow}
        onMouseLeave={hide}
        onMouseDown={hide}
        onClick={hide}
      >
        {children}
      </span>
      {open &&
        portalHost &&
        createPortal(
          <div
            ref={bubbleRef}
            role="tooltip"
            className="uxp-tooltip-bubble"
            style={{
              left: `${coords.left}px`,
              top: `${coords.top}px`,
              maxWidth: `${coords.maxWidth}px`,
              opacity: coords.ready ? 1 : 0,
            }}
          >
            {content}
          </div>,
          portalHost,
        )}
    </>
  );
};
