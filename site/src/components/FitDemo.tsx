import { useEffect, useRef, useState } from "react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { Scene } from "./SceneArt";

const STEPS = [
  ["原始结果", "Raw output", "有位移、色差和明显接缝", "Slightly shifted, off-color, with a visible seam."],
  ["对齐", "Align", "先对齐整体，再修正局部变形", "Match the whole, then fix local warping."],
  ["校色", "Color", "分别校正整体色调和局部光线", "Overall tone and local light are corrected separately."],
  ["羽化蒙版", "Feather", "边缘自然过渡，之后仍可编辑", "A soft mask from your selection, still editable afterwards."],
] as const;
const STEP_MS = 1900;

export function FitDemo({ locale }: { locale: SiteLocale }) {
  const [step, setStep] = useState(0);
  const [auto, setAuto] = useState(false);
  const picRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = picRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        io.disconnect();
        setAuto(true);
      },
      { threshold: 0.6 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!auto || step >= STEPS.length - 1) return;
    const timer = window.setTimeout(() => setStep(step + 1), STEP_MS);
    return () => window.clearTimeout(timer);
  }, [auto, step]);

  const masked = step === STEPS.length - 1;
  return (
    <div className="fit">
      <div className="fit-steps">
        {STEPS.map(([zh, en, dZh, dEn], i) => (
          <button
            key={zh}
            type="button"
            aria-pressed={step === i}
            onClick={() => {
              setAuto(false);
              setStep(i);
            }}
          >
            <b>{pickText(locale, zh, en)}</b>
            <span>{pickText(locale, dZh, dEn)}</span>
          </button>
        ))}
      </div>
      <div ref={picRef} className={`pane fit-pic fit-${step}`}>
        <svg viewBox="120 320 600 375" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <defs>
            <clipPath id="fit-hard"><rect x="250" y="392" width="310" height="260" /></clipPath>
            <mask id="fit-soft" maskUnits="userSpaceOnUse" x="0" y="0" width="1600" height="900">
              <rect x="262" y="404" width="286" height="236" fill="#fff" filter="url(#feather-soft)" />
            </mask>
          </defs>
          <Scene mood="dawn" />
          <g clipPath={masked ? undefined : "url(#fit-hard)"} mask={masked ? "url(#fit-soft)" : undefined}>
            <g className="fit-patch"><Scene mood="lit" /></g>
          </g>
        </svg>
      </div>
    </div>
  );
}
