import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { t } from "../../i18n";
import { PsButton } from "./ui";

export type CoachmarkPlacement = "top" | "bottom";
export type CoachmarkPreferredPlacement = "auto" | CoachmarkPlacement;

export interface RectLike {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface CoachmarkLayout {
  hasTarget: boolean;
  spotTop: number;
  spotLeft: number;
  spotWidth: number;
  spotHeight: number;
  bubbleTop: number;
  bubbleLeft: number;
  arrowLeft: number;
  placement: CoachmarkPlacement;
}

const EDGE_MARGIN = 10;
const SPOT_EDGE_MIN = 2;
const BUBBLE_GAP = 10;
const ARROW_SAFE_INSET = 14;
const GLIDE_DURATION_MS = 260;
const MISSING_TARGET_FALLBACK_MS = 180;

export function computeCoachmarkLayout(params: {
  targetRect: RectLike | null;
  clipRect?: RectLike | null;
  bubbleWidth: number;
  bubbleHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  preferredPlacement?: CoachmarkPreferredPlacement;
  spotlightPadding?: number;
}): CoachmarkLayout {
  const {
    targetRect,
    clipRect = null,
    bubbleWidth,
    bubbleHeight,
    viewportWidth,
    viewportHeight,
    preferredPlacement = "auto",
    spotlightPadding = 4,
  } = params;

  const safeBubbleWidth = Math.max(
    1,
    Math.min(bubbleWidth, Math.max(1, viewportWidth - EDGE_MARGIN * 2)),
  );
  const safeBubbleHeight = Math.max(1, bubbleHeight);

  if (!targetRect || targetRect.width <= 0 || targetRect.height <= 0) {
    return {
      hasTarget: false,
      spotTop: 0,
      spotLeft: 0,
      spotWidth: 0,
      spotHeight: 0,
      bubbleTop: Math.max(
        EDGE_MARGIN,
        Math.round((viewportHeight - safeBubbleHeight) / 2),
      ),
      bubbleLeft: Math.max(
        EDGE_MARGIN,
        Math.round((viewportWidth - safeBubbleWidth) / 2),
      ),
      arrowLeft: Math.round(safeBubbleWidth / 2),
      placement: "bottom",
    };
  }

  const minTop = clipRect
    ? Math.max(SPOT_EDGE_MIN, clipRect.top + SPOT_EDGE_MIN)
    : SPOT_EDGE_MIN;
  const maxBottom = clipRect
    ? Math.min(viewportHeight - SPOT_EDGE_MIN, clipRect.bottom - SPOT_EDGE_MIN)
    : viewportHeight - SPOT_EDGE_MIN;

  const spotLeft = Math.max(SPOT_EDGE_MIN, targetRect.left - spotlightPadding);
  const spotRight = Math.min(
    viewportWidth - SPOT_EDGE_MIN,
    targetRect.right + spotlightPadding,
  );
  const spotTop = Math.max(minTop, targetRect.top - spotlightPadding);
  const spotBottom = Math.min(maxBottom, targetRect.bottom + spotlightPadding);
  const spotWidth = Math.max(0, spotRight - spotLeft);
  const spotHeight = Math.max(0, spotBottom - spotTop);

  // Target scrolled completely outside its visible scroll viewport.
  if (spotWidth < 4 || spotHeight < 4) {
    return {
      hasTarget: false,
      spotTop: 0,
      spotLeft: 0,
      spotWidth: 0,
      spotHeight: 0,
      bubbleTop: Math.max(
        EDGE_MARGIN,
        Math.round((viewportHeight - safeBubbleHeight) / 2),
      ),
      bubbleLeft: Math.max(
        EDGE_MARGIN,
        Math.round((viewportWidth - safeBubbleWidth) / 2),
      ),
      arrowLeft: Math.round(safeBubbleWidth / 2),
      placement: "bottom",
    };
  }

  const spaceBelow = viewportHeight - spotBottom - EDGE_MARGIN;
  const spaceAbove = spotTop - EDGE_MARGIN;
  const needed = safeBubbleHeight + BUBBLE_GAP;

  let placement: CoachmarkPlacement;
  if (preferredPlacement === "top") {
    placement =
      spaceAbove >= needed || spaceAbove >= spaceBelow ? "top" : "bottom";
  } else if (preferredPlacement === "bottom") {
    placement =
      spaceBelow >= needed || spaceBelow >= spaceAbove ? "bottom" : "top";
  } else if (spaceBelow >= needed) {
    placement = "bottom";
  } else if (spaceAbove >= needed) {
    placement = "top";
  } else {
    placement = spaceBelow >= spaceAbove ? "bottom" : "top";
  }

  const rawTop =
    placement === "bottom"
      ? spotBottom + BUBBLE_GAP
      : spotTop - BUBBLE_GAP - safeBubbleHeight;
  const bubbleTop = Math.max(
    EDGE_MARGIN,
    Math.min(viewportHeight - safeBubbleHeight - EDGE_MARGIN, rawTop),
  );

  const targetCenterX = targetRect.left + targetRect.width / 2;
  const clampedCenterX = Math.max(
    spotLeft + 6,
    Math.min(spotRight - 6, targetCenterX),
  );
  const rawLeft = clampedCenterX - safeBubbleWidth / 2;
  const bubbleLeft = Math.max(
    EDGE_MARGIN,
    Math.min(viewportWidth - safeBubbleWidth - EDGE_MARGIN, rawLeft),
  );

  const maxArrowX = Math.max(
    ARROW_SAFE_INSET,
    safeBubbleWidth - ARROW_SAFE_INSET,
  );
  const arrowLeft = Math.max(
    ARROW_SAFE_INSET,
    Math.min(maxArrowX, clampedCenterX - bubbleLeft),
  );

  return {
    hasTarget: true,
    spotTop: Math.round(spotTop),
    spotLeft: Math.round(spotLeft),
    spotWidth: Math.round(spotWidth),
    spotHeight: Math.round(spotHeight),
    bubbleTop: Math.round(bubbleTop),
    bubbleLeft: Math.round(bubbleLeft),
    arrowLeft: Math.round(arrowLeft),
    placement,
  };
}

function findVisibleTourTarget(
  targets: readonly string[],
): HTMLElement | null {
  for (const name of targets) {
    const nodes = document.querySelectorAll<HTMLElement>(
      `[data-tour-target="${name}"]`,
    );
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const style = window.getComputedStyle(node);
        if (style.visibility !== "hidden" && style.display !== "none") {
          return node;
        }
      }
    }
  }
  return null;
}

export interface OnboardingCoachmarkProps {
  stepKey: string;
  stepIndex: number;
  totalSteps: number;
  targets: readonly string[];
  message: string;
  prevLabel: string;
  nextLabel: string;
  preferredPlacement?: CoachmarkPreferredPlacement;
  spotlightPadding?: number;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

export function OnboardingCoachmark({
  stepKey,
  stepIndex,
  totalSteps,
  targets,
  message,
  prevLabel,
  nextLabel,
  preferredPlacement = "auto",
  spotlightPadding = 4,
  onPrev,
  onNext,
  onClose,
}: OnboardingCoachmarkProps) {
  const bubbleRef = useRef<HTMLDivElement>(null);
  const activeTargetRef = useRef<HTMLElement | null>(null);
  const scrolledStepRef = useRef<string | null>(null);
  const prevStepKeyRef = useRef<string>(stepKey);
  const hasShownRef = useRef(false);
  const glideTimerRef = useRef<number | null>(null);
  const missingTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  const [layout, setLayout] = useState<CoachmarkLayout | null>(null);
  const [ready, setReady] = useState(false);
  const [gliding, setGliding] = useState(false);
  const [observedTarget, setObservedTarget] = useState<HTMLElement | null>(
    null,
  );

  const targetsSig = targets.join("|");

  const clearGlideTimer = () => {
    if (glideTimerRef.current !== null) {
      window.clearTimeout(glideTimerRef.current);
      glideTimerRef.current = null;
    }
  };

  const clearMissingTimer = () => {
    if (missingTimerRef.current !== null) {
      window.clearTimeout(missingTimerRef.current);
      missingTimerRef.current = null;
    }
  };

  const measureNow = useCallback(
    (allowFallback = false) => {
      const bubbleEl = bubbleRef.current;
      if (!bubbleEl) return;

      const targetEl = findVisibleTourTarget(targets);
      if (activeTargetRef.current !== targetEl) {
        activeTargetRef.current = targetEl;
        setObservedTarget(targetEl);
      }

      if (targetEl && scrolledStepRef.current !== stepKey) {
        scrolledStepRef.current = stepKey;
        const initialRect = targetEl.getBoundingClientRect();
        const scrollHost = targetEl.closest<HTMLElement>(".ps-scroll");
        const boundsTop = scrollHost
          ? scrollHost.getBoundingClientRect().top + 8
          : 8;
        const boundsBottom = scrollHost
          ? scrollHost.getBoundingClientRect().bottom - 8
          : window.innerHeight - 8;
        if (initialRect.top < boundsTop || initialRect.bottom > boundsBottom) {
          targetEl.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      }

      if (!targetEl && !allowFallback) {
        if (missingTimerRef.current === null) {
          missingTimerRef.current = window.setTimeout(() => {
            missingTimerRef.current = null;
            measureNow(true);
          }, MISSING_TARGET_FALLBACK_MS);
        }
        return;
      }

      clearMissingTimer();

      const targetRect = targetEl ? targetEl.getBoundingClientRect() : null;
      const scrollHost = targetEl?.closest<HTMLElement>(".ps-scroll") ?? null;
      const clipRect = scrollHost ? scrollHost.getBoundingClientRect() : null;

      const nextLayout = computeCoachmarkLayout({
        targetRect,
        clipRect,
        bubbleWidth: bubbleEl.offsetWidth || 256,
        bubbleHeight: bubbleEl.offsetHeight || 104,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        preferredPlacement,
        spotlightPadding,
      });

      setLayout((prev) => {
        if (
          prev &&
          prev.hasTarget === nextLayout.hasTarget &&
          prev.spotTop === nextLayout.spotTop &&
          prev.spotLeft === nextLayout.spotLeft &&
          prev.spotWidth === nextLayout.spotWidth &&
          prev.spotHeight === nextLayout.spotHeight &&
          prev.bubbleTop === nextLayout.bubbleTop &&
          prev.bubbleLeft === nextLayout.bubbleLeft &&
          prev.arrowLeft === nextLayout.arrowLeft &&
          prev.placement === nextLayout.placement
        ) {
          return prev;
        }
        return nextLayout;
      });

      if (!hasShownRef.current) {
        hasShownRef.current = true;
        window.requestAnimationFrame(() => {
          setReady(true);
        });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetsSig, stepKey, preferredPlacement, spotlightPadding],
  );

  const scheduleMeasure = useCallback(
    (disableGlide = false) => {
      if (disableGlide) {
        clearGlideTimer();
        setGliding(false);
      }
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        measureNow(false);
      });
    },
    [measureNow],
  );

  useLayoutEffect(() => {
    if (prevStepKeyRef.current !== stepKey) {
      prevStepKeyRef.current = stepKey;
      if (hasShownRef.current) {
        setGliding(true);
        clearGlideTimer();
        glideTimerRef.current = window.setTimeout(() => {
          glideTimerRef.current = null;
          setGliding(false);
        }, GLIDE_DURATION_MS);
      }
    }
    measureNow(false);
    // Re-measure one frame later in case a freshly opened panel finishes layout asynchronously.
    const followRaf = window.requestAnimationFrame(() => {
      measureNow(false);
    });
    return () => {
      window.cancelAnimationFrame(followRaf);
    };
  }, [stepKey, message, measureNow]);

  useEffect(() => {
    const onScroll = () => scheduleMeasure(true);
    const onResize = () => scheduleMeasure(true);

    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => scheduleMeasure(false))
        : null;

    if (resizeObserver) {
      resizeObserver.observe(document.documentElement);
      if (bubbleRef.current) resizeObserver.observe(bubbleRef.current);
      if (observedTarget) resizeObserver.observe(observedTarget);
    }

    const rootNode = document.getElementById("webview-root");
    const mutationObserver =
      rootNode && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => scheduleMeasure(false))
        : null;
    if (mutationObserver && rootNode) {
      mutationObserver.observe(rootNode, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "class", "data-tour-target"],
      });
    }

    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [observedTarget, scheduleMeasure]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (
        document.querySelector(
          ".ps-lightbox-backdrop, .ps-dialog-backdrop, .ps-select-menu, .ps-mention-menu",
        )
      ) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    return () => {
      clearGlideTimer();
      clearMissingTimer();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  const resolvedLayout = layout;
  const showSpotlight = Boolean(resolvedLayout?.hasTarget);

  return createPortal(
    <div className="ps-tour-layer" aria-hidden={false}>
      {showSpotlight && resolvedLayout ? (
        <div
          className={`ps-tour-spotlight${gliding ? " is-gliding" : ""}${ready ? " is-ready" : ""}`}
          style={{
            top: resolvedLayout.spotTop,
            left: resolvedLayout.spotLeft,
            width: resolvedLayout.spotWidth,
            height: resolvedLayout.spotHeight,
          }}
        />
      ) : (
        resolvedLayout && (
          <div
            className={`ps-tour-fallback-scrim${ready ? " is-ready" : ""}`}
          />
        )
      )}

      <div
        ref={bubbleRef}
        role="dialog"
        aria-live="polite"
        aria-label={`${stepIndex + 1}/${totalSteps}`}
        className={`ps-tour-bubble${gliding ? " is-gliding" : ""}${ready && resolvedLayout ? " is-ready" : ""}`}
        data-placement={resolvedLayout?.placement ?? "bottom"}
        style={
          resolvedLayout
            ? {
                top: resolvedLayout.bubbleTop,
                left: resolvedLayout.bubbleLeft,
              }
            : {
                top: 0,
                left: 0,
                visibility: "hidden",
              }
        }
      >
        {showSpotlight && resolvedLayout && (
          <span
            className={`ps-tour-arrow${gliding ? " is-gliding" : ""}`}
            aria-hidden="true"
            style={{ left: resolvedLayout.arrowLeft }}
          />
        )}

        <div className="ps-tour-header">
          <span className="ps-tour-step">
            {stepIndex + 1}/{totalSteps}
          </span>
          <button
            type="button"
            className="ps-tour-close"
            aria-label={t("btn_close")}
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>

        <div className="ps-tour-body">{message}</div>

        <div className="ps-tour-footer">
          <PsButton variant="ghost" size="sm" onClick={onPrev}>
            {prevLabel}
          </PsButton>
          <PsButton variant="primary" size="sm" onClick={onNext}>
            {nextLabel}
          </PsButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}
