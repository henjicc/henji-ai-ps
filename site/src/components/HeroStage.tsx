import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { Eraser, Expand, Eye, Layers, Paintbrush, ZoomIn } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { useInView, useLoop } from "../lib/motion";
import type { ModelBrand } from "./ModelIcons";
import { PluginPanel } from "./PluginPanel";
import { Scene, type SceneMood, type ScenePart } from "./SceneArt";

export const HERO_TOOLS = [
  { id: "edit", zh: "局部重绘", en: "Inpaint", wordZh: "重绘", wordEn: "repaint", icon: Paintbrush },
  { id: "expand", zh: "扩图", en: "Outpaint", wordZh: "扩图", wordEn: "extend", icon: Expand },
  { id: "erase", zh: "消除", en: "Erase", wordZh: "消除", wordEn: "erase", icon: Eraser },
  { id: "upscale", zh: "放大", en: "Upscale", wordZh: "放大", wordEn: "upscale", icon: ZoomIn },
  { id: "split", zh: "拆图层", en: "Layers", wordZh: "拆图层", wordEn: "split layers", icon: Layers },
] as const;
export type HeroTool = (typeof HERO_TOOLS)[number]["id"];

interface DemoModel { brand: ModelBrand; zh: string; en: string }
const model = (brand: ModelBrand, zh: string, en = zh): DemoModel => ({ brand, zh, en });

/** 每种功能只写插件里该功能真能选到的模型；重绘每轮换一个。 */
const MODELS: Record<HeroTool, readonly DemoModel[]> = {
  edit: [model("openai", "GPT Image 2.6"), model("nanobanana", "Nano Banana 3"), model("qwen", "Qwen Image Edit 2511")],
  expand: [model("comfyui", "扩图（我的工作流）", "Outpaint (my workflow)")],
  erase: [model("flux", "Flux Pro Erase")],
  upscale: [model("topaz", "Topaz")],
  split: [model("seedream", "Seedream 5.0 Pro")],
};

/** 当前演示的功能，以及已经轮到第几遍。 */
export interface HeroTurn { tool: HeroTool; round: number }

export function heroModel({ tool, round }: HeroTurn): DemoModel {
  return MODELS[tool][round % MODELS[tool].length];
}

/** 准备、生成中、结果 */
const PHASES_MS = [1100, 1000, 2900];
const DONE = PHASES_MS.length - 1;

const PRESETS: ReadonlyArray<{ mood: SceneMood; zh: string; en: string; promptZh: string; promptEn: string }> = [
  { mood: "snow", zh: "下一场雪", en: "Snowfall", promptZh: "下一场雪，屋里亮着灯", promptEn: "Heavy snowfall, warm lights inside" },
  { mood: "night", zh: "入夜", en: "Nightfall", promptZh: "入夜，窗里亮起灯", promptEn: "Nightfall, windows glowing" },
  { mood: "summer", zh: "盛夏正午", en: "Midsummer", promptZh: "换成盛夏正午", promptEn: "Make it a midsummer noon" },
];
const STACK: ReadonlyArray<{ parts: readonly ScenePart[]; zh: string; en: string }> = [
  { parts: ["sky"], zh: "天空", en: "Sky" },
  { parts: ["far"], zh: "远山", en: "Mountains" },
  { parts: ["lake", "boat"], zh: "湖面", en: "Lake" },
  { parts: ["near"], zh: "房屋", en: "House" },
];
const SELECTION = { x: 230, y: 375, width: 350, height: 295 };
const HOUSE_VIEW = "90 330 620 417";

function Art({ children, viewBox = "0 60 1250 840", className }: { children: ReactNode; viewBox?: string; className?: string }) {
  return (
    <svg className={className ? `art ${className}` : "art"} viewBox={viewBox} preserveAspectRatio="xMidYMid slice">
      {children}
    </svg>
  );
}

function Canvas({ tool, mood }: { tool: HeroTool; mood: SceneMood }) {
  switch (tool) {
    case "edit":
      return (
        <Art>
          <defs>
            <mask id="hero-soft" maskUnits="userSpaceOnUse" x="0" y="0" width="1600" height="900">
              <rect x="250" y="395" width="310" height="255" fill="#fff" filter="url(#feather-soft)" />
            </mask>
          </defs>
          <Scene mood="dawn" />
          <g mask="url(#hero-soft)"><g className="reveal"><Scene mood={mood} /></g></g>
          <rect className="ants" {...SELECTION} />
          <rect className="ants ants-dash" {...SELECTION} />
        </Art>
      );
    case "expand":
      return (
        <>
          <div className="expand"><Art><Scene mood="dawn" /></Art></div>
          <div className="crop" />
        </>
      );
    case "erase":
      return (
        <Art viewBox="640 420 680 457">
          <Scene mood="dawn" parts={["sky", "far", "lake", "near"]} />
          <g className="erase-target"><Scene mood="dawn" parts={["boat"]} /></g>
          <path className="erase-brush" pathLength="1" d="M950 735Q960 620 1040 600T1150 735" />
        </Art>
      );
    case "upscale":
      return (
        <>
          <Art viewBox={HOUSE_VIEW} className="upscale-low"><Scene mood="night" /></Art>
          <Art viewBox={HOUSE_VIEW} className="upscale-high"><Scene mood="night" /></Art>
          <div className="upscale-line" />
        </>
      );
    case "split":
      return (
        <div className="split">
          {STACK.map(({ parts }, i) => (
            <i key={parts[0]} style={{ ["--z" as string]: `${i * 8 - 9}cqw` }}>
              <Art viewBox="0 0 1600 900"><Scene mood="dawn" parts={parts} /></Art>
            </i>
          ))}
        </div>
      );
  }
}

/** 首屏工作台：依次自动演示五种功能，点左侧可直接看某一种。 */
export function HeroStage({ locale, turn, onTool }: { locale: SiteLocale; turn: HeroTurn; onTool: (tool: HeroTool) => void }) {
  const t = (zh: string, en: string) => pickText(locale, zh, en);
  const ref = useRef<HTMLDivElement>(null);
  const { tool, round } = turn;
  const index = HERO_TOOLS.findIndex((item) => item.id === tool);

  return (
    <div className="bench" ref={ref}>
      <div className="bench-list">
        {HERO_TOOLS.map(({ id, zh, en, icon: Icon }) => (
          <button key={id} type="button" aria-pressed={id === tool} onClick={() => onTool(id)}>
            <Icon size={18} aria-hidden="true" />
            {t(zh, en)}
          </button>
        ))}
      </div>
      <Run
        key={`${tool}-${round}`}
        locale={locale}
        turn={turn}
        stage={ref}
        onDone={() => onTool(HERO_TOOLS[(index + 1) % HERO_TOOLS.length].id)}
      />
    </div>
  );
}

function Run({ locale, turn, stage, onDone }: { locale: SiteLocale; turn: HeroTurn; stage: RefObject<HTMLDivElement | null>; onDone: () => void }) {
  const t = (zh: string, en: string) => pickText(locale, zh, en);
  const playing = useInView(stage);
  const { tool } = turn;
  const { step, round } = useLoop(PHASES_MS, playing, DONE);
  const finished = round > 0;
  const preset = PRESETS[turn.round % PRESETS.length];
  const phase = finished ? DONE : step;

  useEffect(() => {
    if (finished) onDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在这一轮播完时切换一次
  }, [finished]);

  const layers =
    phase < DONE || tool === "upscale"
      ? []
      : tool === "split"
        ? [...STACK].reverse().map((layer) => t(layer.zh, layer.en))
        : [tool === "edit" ? t(preset.zh, preset.en) : tool === "expand" ? t("扩图", "Outpaint") : t("消除", "Erase")];

  return (
    <div className="bench-stage" aria-hidden="true">
      <div className={`stage tool-${tool} at-${phase}`}>
        <Canvas tool={tool} mood={preset.mood} />
        <ul className="layers">
          {layers.map((name) => <li key={name} className="is-new"><Eye size={14} />{name}</li>)}
          {!(tool === "split" && phase === DONE) && <li><Eye size={14} />{t("背景", "Background")}</li>}
        </ul>
      </div>
      <PluginPanel locale={locale} tool={tool} model={t(heroModel(turn).zh, heroModel(turn).en)} busy={phase === 1} prompt={t(preset.promptZh, preset.promptEn)} />
    </div>
  );
}
