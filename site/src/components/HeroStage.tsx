import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Eye, EyeOff } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { PluginPanel, type MaskMode } from "./PluginPanel";
import { Scene, type SceneMood } from "./SceneArt";

interface Box { x: number; y: number; w: number; h: number }
interface Edit extends Box {
  id: number;
  preset: number;
  mask: MaskMode;
  feather: number;
  hidden: boolean;
}

const PRESETS: ReadonlyArray<{ mood: SceneMood; zh: string; en: string; promptZh: string; promptEn: string }> = [
  { mood: "snow", zh: "下一场雪", en: "Snowfall", promptZh: "下一场雪，屋里亮着灯", promptEn: "Heavy snowfall, warm lights inside" },
  { mood: "night", zh: "入夜", en: "Nightfall", promptZh: "入夜，窗里亮起灯", promptEn: "Nightfall, windows glowing" },
  { mood: "summer", zh: "盛夏正午", en: "Midsummer", promptZh: "换成盛夏正午", promptEn: "Make it a midsummer noon" },
];
const INITIAL: Box = { x: 250, y: 385, w: 310, h: 275 };
const MAX_EDITS = 4;

function boxFrom(a: { x: number; y: number }, b: { x: number; y: number }): Box {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

export function HeroStage({ locale }: { locale: SiteLocale }) {
  const t = (zh: string, en: string) => pickText(locale, zh, en);
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<{ x: number; y: number } | null>(null);
  const timerRef = useRef<number | null>(null);
  const nextIdRef = useRef(1);
  const [selection, setSelection] = useState(INITIAL);
  const [draft, setDraft] = useState<Box | null>(null);
  const [preset, setPreset] = useState(0);
  const [model, setModel] = useState("cloud");
  const [maskMode, setMaskMode] = useState<MaskMode>("auto");
  const [feather, setFeather] = useState(25);
  const [edits, setEdits] = useState<Edit[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const toCanvas = (e: ReactPointerEvent) => {
    const m = svgRef.current?.getScreenCTM();
    return m ? { x: (e.clientX - m.e) / m.a, y: (e.clientY - m.f) / m.d } : { x: 0, y: 0 };
  };

  const finishDrag = (e: ReactPointerEvent) => {
    const start = dragRef.current;
    dragRef.current = null;
    setDraft(null);
    if (!start) return;
    const next = boxFrom(start, toCanvas(e));
    if (next.w > 40 && next.h > 40) setSelection(next);
  };

  const generate = () => {
    if (busy) return;
    setBusy(true);
    const edit: Edit = {
      ...selection,
      id: nextIdRef.current++,
      preset,
      mask: maskMode,
      feather,
      hidden: false,
    };
    timerRef.current = window.setTimeout(() => {
      setEdits((prev) => [...prev, edit].slice(-MAX_EDITS));
      setBusy(false);
    }, 900);
  };

  const box = draft ?? selection;
  const hint = busy
    ? t("正在生成", "Generating")
    : edits.length > 0
      ? t("已置入为新图层，点击图层可隐藏", "Placed as a new layer. Click it to hide.")
      : t("在画面上拖动创建选区，然后点击“生成图像”", "Drag an area, then press Generate");

  return (
    <div className="work">
      <div
        className="stage"
        onPointerDown={(e) => {
          if ((e.target as Element).closest("button")) return;
          dragRef.current = toCanvas(e);
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (dragRef.current) setDraft(boxFrom(dragRef.current, toCanvas(e)));
        }}
        onPointerUp={finishDrag}
        onPointerCancel={() => {
          dragRef.current = null;
          setDraft(null);
        }}
      >
        <svg ref={svgRef} className="stage-art" viewBox="0 60 1250 840" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
          <defs>
            {edits.map((e) => {
              const inset = e.mask === "none" ? 0 : e.feather / 2;
              return (
                <mask key={e.id} id={`edit-${e.id}`} maskUnits="userSpaceOnUse" x="0" y="0" width="1600" height="900">
                  <rect
                    x={e.x + inset}
                    y={e.y + inset}
                    width={Math.max(0, e.w - inset * 2)}
                    height={Math.max(0, e.h - inset * 2)}
                    fill="#fff"
                    style={e.mask === "none" ? undefined : { filter: `blur(${e.feather / 3}px)` }}
                  />
                </mask>
              );
            })}
          </defs>
          <Scene mood="dawn" />
          {edits.map((e) =>
            e.hidden || e.mask === "hide" ? null : (
              <g key={e.id} className="edit-in" mask={`url(#edit-${e.id})`}>
                <Scene mood={PRESETS[e.preset].mood} />
              </g>
            ),
          )}
          <rect className="ants" x={box.x} y={box.y} width={box.w} height={box.h} />
          <rect className="ants ants-dash" x={box.x} y={box.y} width={box.w} height={box.h} />
        </svg>
        <div className={edits.length > 0 ? "layers" : "layers is-empty"}>
          {[...edits].reverse().map((e) => (
            <button
              key={e.id}
              type="button"
              aria-pressed={!e.hidden}
              className={e.hidden ? "is-off" : undefined}
              onClick={() =>
                setEdits((prev) => prev.map((x) => (x.id === e.id ? { ...x, hidden: !x.hidden } : x)))
              }
            >
              <svg className="layer-thumb" viewBox="0 0 1600 900" aria-hidden="true">
                <rect x={e.x} y={e.y} width={e.w} height={e.h} fill={e.mask === "hide" ? "#333" : "#fff"} />
              </svg>
              {t(PRESETS[e.preset].zh, PRESETS[e.preset].en)}
              {e.hidden ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          ))}
          <div className="layer-base">
            <svg className="layer-thumb" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <Scene mood="dawn" />
            </svg>
            {t("背景", "Background")}
          </div>
        </div>
      </div>
      <PluginPanel
        locale={locale}
        model={model}
        models={[
          { id: "cloud", label: "OpenAI - GPT Image 2.5" },
          { id: "google", label: "Google - Nano Banana Pro" },
          { id: "comfy", label: t("ComfyUI - 人像精修（我的工作流）", "ComfyUI - Portrait Retouch (my workflow)") },
        ]}
        onModel={setModel}
        prompt={t(PRESETS[preset].promptZh, PRESETS[preset].promptEn)}
        reference={
          <svg viewBox={`${selection.x} ${selection.y} ${selection.w} ${selection.h}`} preserveAspectRatio="xMidYMid slice" aria-hidden="true">
            <Scene mood="dawn" />
          </svg>
        }
        maskMode={maskMode}
        onMaskMode={setMaskMode}
        feather={feather}
        onFeather={setFeather}
        busy={busy}
        onGenerate={generate}
      />
      <div className="ask">
        <b role="status">{hint}</b>
        <div className="chips">
          {PRESETS.map((p, i) => (
            <button key={p.mood} type="button" aria-pressed={preset === i} onClick={() => setPreset(i)}>
              {t(p.zh, p.en)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
