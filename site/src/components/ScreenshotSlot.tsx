import type { ReactNode } from "react";
import { Image as ImageIcon } from "lucide-react";

/**
 * Automatically loads any real screenshot placed under `site/src/assets/screenshots/`
 * (supports .webp / .png / .jpg / .jpeg / .avif) with zero 404 console errors when empty.
 */
const SCREENSHOT_MODULES = import.meta.glob<string>(
  "../assets/screenshots/*.{webp,png,jpg,jpeg,avif}",
  { eager: true, import: "default" },
);

const SCREENSHOT_BY_STEM: Record<string, string> = {};
for (const [path, url] of Object.entries(SCREENSHOT_MODULES)) {
  const filename = path.split("/").pop() ?? "";
  const stem = filename.replace(/\.[^.]+$/, "").toLowerCase();
  if (stem && typeof url === "string") {
    SCREENSHOT_BY_STEM[stem] = url;
  }
}

export function resolveScreenshotUrl(name: string): string | null {
  return SCREENSHOT_BY_STEM[name.toLowerCase()] ?? null;
}

export function ScreenshotSlot({
  name,
  alt,
  title,
  spec,
  className = "",
  overlay,
}: {
  name: string;
  alt: string;
  title: string;
  spec: string;
  className?: string;
  overlay?: ReactNode;
}) {
  const realUrl = resolveScreenshotUrl(name);

  return (
    <div className={`ss-slot${realUrl ? " has-image" : ""}${className ? ` ${className}` : ""}`}>
      {realUrl ? (
        <img src={realUrl} alt={alt} className="ss-img" draggable={false} />
      ) : (
        <div className="ss-placeholder" aria-label={alt}>
          <span className="ss-corner ss-c-tl" aria-hidden="true" />
          <span className="ss-corner ss-c-tr" aria-hidden="true" />
          <span className="ss-corner ss-c-bl" aria-hidden="true" />
          <span className="ss-corner ss-c-br" aria-hidden="true" />

          <div className="ss-center">
            <span className="ss-icon-wrap" aria-hidden="true">
              <ImageIcon size={18} strokeWidth={1.6} />
            </span>
            <strong className="ss-title">{title}</strong>
            <code className="ss-meta">
              {spec} · {name}.webp
            </code>
          </div>
        </div>
      )}
      {overlay}
    </div>
  );
}
