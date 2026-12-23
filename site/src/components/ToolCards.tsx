import type { ReactNode } from "react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { Scene, type ScenePart } from "./SceneArt";

const HOUSE_VIEW = "240 395 330 186";
const STACK: ReadonlyArray<readonly ScenePart[]> = [["sky"], ["far"], ["lake", "boat"], ["near"]];

function Art({ children, viewBox = "0 0 1600 900", className }: { children: ReactNode; viewBox?: string; className?: string }) {
  return (
    <svg className={className} viewBox={viewBox} preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      {children}
    </svg>
  );
}

export function ToolCards({ locale }: { locale: SiteLocale }) {
  const cards: ReadonlyArray<{ id: string; zh: string; en: string; dZh: string; dEn: string; art: ReactNode }> = [
    {
      id: "expand", zh: "扩图", en: "Outpaint", dZh: "画面不够宽，向外补全", dEn: "Extend the frame outwards",
      art: (
        <>
          <Art className="expand-in"><Scene mood="dawn" /></Art>
          <Art><rect x="480" y="180" width="640" height="540" rx="10" fill="none" stroke="#fff" strokeWidth="3" strokeDasharray="11 9" /></Art>
        </>
      ),
    },
    {
      id: "erase", zh: "消除", en: "Erase", dZh: "涂掉多余的东西", dEn: "Brush away what you don't want",
      art: (
        <Art viewBox="690 440 720 405">
          <Scene mood="dawn" parts={["sky", "far", "lake", "near"]} />
          <g className="erase-target"><Scene mood="dawn" parts={["boat"]} /></g>
          <path className="erase-brush" d="M950 700Q1050 560 1150 720" />
        </Art>
      ),
    },
    {
      id: "upscale", zh: "放大", en: "Upscale", dZh: "小图放大，细节一起补", dEn: "Enlarge and rebuild detail",
      art: (
        <>
          <Art viewBox={HOUSE_VIEW} className="upscale-low"><Scene mood="night" /></Art>
          <Art viewBox={HOUSE_VIEW} className="upscale-high"><Scene mood="night" /></Art>
          <div className="upscale-line" />
        </>
      ),
    },
    {
      id: "split", zh: "拆图层", en: "Layer split", dZh: "平图拆成能单独编辑的图层", dEn: "Turn a flat image into editable layers",
      art: (
        <div className="split">
          {STACK.map((parts, i) => (
            <i key={parts[0]} style={{ ["--z" as string]: `${i * 7 - 10}cqw` }}>
              <Art><Scene mood="dawn" parts={parts} /></Art>
            </i>
          ))}
        </div>
      ),
    },
  ];
  return (
    <div className="cards">
      {cards.map((c) => (
        <article key={c.id} className="card">
          <div className="card-art">{c.art}</div>
          <div className="card-cap">
            <b>{pickText(locale, c.zh, c.en)}</b>
            <span>{pickText(locale, c.dZh, c.dEn)}</span>
          </div>
        </article>
      ))}
    </div>
  );
}
