import { useEffect, useMemo, useState } from "react";
import { Crop, RotateCcw, Sparkles, Square } from "lucide-react";
import {
  findModelIcon,
  findProviderIcon,
  renderBrandIconSvg,
  type BrandIconTheme,
} from "@henjicc/ai-sdk/icons";
import type { SiteLocale } from "../i18n/locale";
import { CLOUD_PROVIDERS, pickText } from "../data/catalog";

function resolveBrandSvg(id: string, theme: BrandIconTheme, prefix: string): string | null {
  const asset =
    id === "openai" || id === "gemini" || id === "midjourney"
      ? findModelIcon(id)
      : findProviderIcon(id) ?? findModelIcon(id);
  if (!asset) return null;
  return renderBrandIconSvg(asset, { variant: "color", theme, size: 24, idPrefix: prefix });
}

const LOOP_MS = 7400;

export function CloudPolishScene({
  locale,
  tone,
  active,
}: {
  locale: SiteLocale;
  tone: "dark" | "light";
  active: boolean;
}) {
  const [litIdx, setLitIdx] = useState(0);
  const [ms, setMs] = useState(0);

  const providers = useMemo(
    () => [
      ...CLOUD_PROVIDERS,
      { id: "midjourney", nameZh: "Midjourney", nameEn: "Midjourney" },
    ],
    [],
  );

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      setLitIdx((prev) => (prev + 1) % providers.length);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [active, providers.length]);

  useEffect(() => {
    if (!active) {
      setMs(0);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      setMs((now - start) % LOOP_MS);
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [active, locale]);

  const svgs = useMemo(
    () =>
      providers.map((item, idx) =>
        resolveBrandSvg(item.id, tone, `cloud_scene_${tone}_${idx}`),
      ),
    [providers, tone],
  );

  const roughTail = pickText(
    locale,
    " 换成深灰磨砂金属，质感高级一点",
    " into matte dark aluminum, studio finish",
  );
  const streamReasoning = pickText(
    locale,
    "识别参考画面光线与透视，补全金属材质细节…",
    "Reading reference light & perspective, refining material cues…",
  );
  const polishedTail = pickText(
    locale,
    " 替换为阳极氧化深灰磨砂金属，保留原有透视与主光方向，边缘柔和漫反射，自然投影贴合桌面。",
    " into anodized matte dark aluminum, keeping perspective and key light with soft rim reflections and grounded shadows.",
  );

  const isStreaming = ms >= 1500 && ms < 4100;
  const isPolished = ms >= 4100;
  const streamRatio = isStreaming ? Math.min(1, Math.max(0, (ms - 2000) / 1850)) : 0;
  const polishedChars = Array.from(polishedTail);
  const streamingSlice = polishedChars
    .slice(0, Math.ceil(streamRatio * polishedChars.length))
    .join("");

  return (
    <div className="cloud-stage">
      {/* 1. Spacious 2x5 Provider Brand Grid */}
      <div className="cloud-brand-grid">
        {providers.map((provider, idx) => {
          const isLit = idx === litIdx;
          const svg = svgs[idx];
          return (
            <div
              key={provider.id}
              className={isLit ? "cloud-brand-card is-lit" : "cloud-brand-card"}
            >
              {svg && (
                <span
                  className="cloud-brand-svg"
                  aria-hidden="true"
                  dangerouslySetInnerHTML={{ __html: svg }}
                />
              )}
              <span>{pickText(locale, provider.nameZh, provider.nameEn)}</span>
            </div>
          );
        })}
      </div>

      {/* 2. Spacious 1:1 PromptEditor Streaming Polish Box */}
      <div className="polish-demo-shell" aria-label={pickText(locale, "流式提示词润色演示", "Streaming prompt polish demo")}>
        <div className={isStreaming ? "uxp-prompt-box polish-box is-streaming" : "uxp-prompt-box polish-box"}>
          <div className="uxp-prompt-text">
            {pickText(locale, "将 ", "Turn ")}
            <span className="uxp-chip">
              <span className="uxp-chip-ic"><Crop size={10} /></span>
              <span>@{pickText(locale, "图1", "Img1")}</span>
            </span>
            <span>{isPolished ? polishedTail : roughTail}</span>
          </div>

          {isStreaming && (
            <div className="uxp-stream-overlay">
              <div className="uxp-stream-reasoning">{streamReasoning}</div>
              {streamingSlice && (
                <div className="uxp-stream-content">
                  @{pickText(locale, "图1", "Img1")}
                  {streamingSlice}
                </div>
              )}
            </div>
          )}

          <div className="polish-actions" aria-hidden="true">
            {isStreaming ? (
              <span className="polish-act-btn is-stop">
                <Square size={9} fill="currentColor" />
              </span>
            ) : (
              <>
                {isPolished && (
                  <span className="polish-act-btn">
                    <RotateCcw size={13} />
                  </span>
                )}
                <span className={ms >= 1200 && ms < 1550 ? "polish-act-btn is-wand-press" : "polish-act-btn is-wand"}>
                  <Sparkles size={13} />
                </span>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
