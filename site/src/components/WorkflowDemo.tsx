import { useRef } from "react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { useInView, useLoop } from "../lib/motion";

/** 按下保存前的停顿、同步后的停留 */
const PHASES_MS = [1000, 4200];

interface NodeSpec { x: number; y: number; w: number; h: number; title: string; rows: string[]; ps?: boolean }

const WIRES = [
  { from: [220, 118], to: [300, 250], color: "#64b5f6" },
  { from: [220, 142], to: [300, 274], color: "#81c784" },
  { from: [220, 318], to: [300, 298], color: "#b39ddb" },
  { from: [500, 250], to: [600, 166], color: "#64b5f6" },
] as const;

function GraphNode({ x, y, w, h, title, rows, ps }: NodeSpec) {
  return (
    <g className={ps ? "node node-ps" : "node"}>
      <rect x={x} y={y} width={w} height={h} rx="10" />
      <path className="node-head" d={`M${x} ${y + 34}v-24a10 10 0 0 1 10-10h${w - 20}a10 10 0 0 1 10 10v24z`} />
      <text x={x + 14} y={y + 23}>{title}</text>
      {rows.map((row, i) => (
        <text key={row} className="node-row" x={x + 14} y={y + 58 + i * 24}>{row}</text>
      ))}
    </g>
  );
}

export function WorkflowDemo({ locale }: { locale: SiteLocale }) {
  const ref = useRef<HTMLDivElement>(null);
  const { step } = useLoop(PHASES_MS, useInView(ref), 1);
  const saved = step === 1;
  const t = (zh: string, en: string) => pickText(locale, zh, en);
  const nodes: NodeSpec[] = [
    { x: 30, y: 60, w: 190, h: 110, title: t("PS 图层输入", "PS Input"), rows: [t("选区图像", "Selection image"), t("选区蒙版", "Selection mask")], ps: true },
    { x: 30, y: 260, w: 190, h: 90, title: t("加载模型", "Load Model"), rows: [t("你自己的模型", "Your own model")] },
    { x: 300, y: 190, w: 200, h: 150, title: t("重绘", "Inpaint"), rows: [t("图像", "image"), t("蒙版", "mask"), t("模型", "model"), t("提示词", "prompt")] },
    { x: 600, y: 106, w: 210, h: 90, title: t("PS 输出回传", "PS Output"), rows: [t("置入为新图层", "Place as new layer")], ps: true },
  ];
  return (
    <div className={saved ? "pane flow is-saved" : "pane flow"} ref={ref}>
      <div className="graph">
        <svg viewBox="0 0 860 430" role="img" aria-label={t("ComfyUI 工作流示意", "ComfyUI workflow example")}>
          {WIRES.map(({ from: [a, b], to: [c, d], color }) => (
            <path key={`${a}-${b}`} className="wire" pathLength="1" stroke={color} d={`M${a} ${b}C${a + 60} ${b} ${c - 60} ${d} ${c} ${d}`} />
          ))}
          {nodes.map((n) => <GraphNode key={n.title} {...n} />)}
        </svg>
        <span className="flow-save" aria-hidden="true">
          {saved ? t("已同步到 Photoshop", "Synced to Photoshop") : t("保存工作流", "Save workflow")}
        </span>
      </div>
      <div className="menu">
        <p>{t("插件里的模型", "Models in the plugin")}</p>
        <div>GPT Image 2.5<span>OpenAI</span></div>
        <div>Nano Banana Pro<span>Google</span></div>
        <div>Seedream 5.0 Pro<span>{t("火山引擎", "Volcengine")}</span></div>
        {saved && (
          <div className="menu-new">{t("人像精修", "Portrait Retouch")}<span>{t("我的工作流", "My workflow")}</span></div>
        )}
      </div>
    </div>
  );
}
