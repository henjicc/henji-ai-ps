import { Fragment } from "react";
import { ChevronDown, Plus, Settings, WandSparkles } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import type { HeroTool } from "./HeroStage";
import { Scene } from "./SceneArt";

type Field =
  | { kind: "select" | "segs"; zh: string; en: string; options: ReadonlyArray<readonly [string, string]> }
  | { kind: "refs" }
  | { kind: "prompt"; zh: string; en: string; hintZh?: string; hintEn?: string };

const same = (name: string) => [name, name] as const;

/** 字段与文案对应插件里的创作页和工具页，改插件界面时同步。 */
const PANELS: Record<HeroTool, { fields: readonly Field[]; actionZh: string; actionEn: string }> = {
  edit: {
    fields: [
      { kind: "select", zh: "模型", en: "Model", options: [same("GPT Image 2.5")] },
      { kind: "refs" },
      { kind: "prompt", zh: "提示词", en: "Prompt" },
      { kind: "segs", zh: "创建蒙版", en: "Create Mask", options: [["自动", "Auto"], ["显示", "Show"], ["隐藏", "Hide"], ["无", "None"]] },
    ],
    actionZh: "生成图像", actionEn: "Generate",
  },
  expand: {
    fields: [
      { kind: "select", zh: "模型", en: "Model", options: [same("Image Apps V2 Outpaint")] },
      { kind: "segs", zh: "扩图模式", en: "Mode", options: [["自动", "Auto"], ["整图", "Whole"], ["分段", "HD Strip"]] },
      { kind: "prompt", zh: "提示词（可选）", en: "Prompt (optional)", hintZh: "描述要扩展的内容（可选）", hintEn: "Optional: describe how to extend the scene" },
    ],
    actionZh: "开始扩图", actionEn: "Outpaint",
  },
  erase: {
    fields: [
      { kind: "select", zh: "擦除模型", en: "Erase Model", options: [same("Finegrain Eraser")] },
      { kind: "segs", zh: "模式", en: "Mode", options: [["快速", "Express"], ["标准", "Standard"], ["高级", "Premium"]] },
    ],
    actionZh: "开始绘制遮罩", actionEn: "Start Drawing Mask",
  },
  upscale: {
    fields: [
      { kind: "select", zh: "模型", en: "Model", options: [same("SeedVR2")] },
      { kind: "select", zh: "结果位置", en: "Output destination", options: [["新文档（保留放大尺寸）", "New document (full resolution)"]] },
    ],
    actionZh: "AI 放大", actionEn: "AI Upscale",
  },
  split: {
    fields: [
      { kind: "select", zh: "模型", en: "Model", options: [same("Qwen Image Layered")] },
      { kind: "prompt", zh: "分离要求（可选）", en: "Decomposition prompt (optional)", hintZh: "描述希望拆分的图层要求（可选）...", hintEn: "Describe the layers you want (optional)" },
    ],
    actionZh: "图层分离", actionEn: "Layer Decomposition",
  },
};

/** 与插件面板同构的静态示意；控件样式随插件走，不随官网走。 */
export function PluginPanel({ locale, tool, busy, prompt }: { locale: SiteLocale; tool: HeroTool; busy: boolean; prompt: string }) {
  const t = (zh: string, en: string) => pickText(locale, zh, en);
  const { fields, actionZh, actionEn } = PANELS[tool];
  const tabs = [t("创作", "Create"), t("工具", "Tools"), t("任务", "Tasks")];
  const active = tool === "edit" ? 0 : 1;

  return (
    <div className="pp">
      <div className="pp-tabs">
        {tabs.map((tab, i) => (i === active ? <b key={tab}>{tab}</b> : <span key={tab}>{tab}</span>))}
        <Settings size={14} />
      </div>
      <div className="pp-body">
        {fields.map((field, i) => (
          <Fragment key={i}>
            {field.kind === "refs" ? (
              <div className="pp-field">
                <span>{t("参考图", "References")}</span>
                <div className="pp-refs">
                  <div className="pp-ref">
                    <svg viewBox="230 375 350 295" preserveAspectRatio="xMidYMid slice"><Scene mood="dawn" /></svg>
                  </div>
                  <div className="pp-ref pp-ref-add"><Plus size={14} /></div>
                </div>
              </div>
            ) : (
              <div className="pp-field">
                <span>{t(field.zh, field.en)}</span>
                {field.kind === "prompt" ? (
                  <div className={field.hintZh ? "pp-prompt is-hint" : "pp-prompt"}>
                    {field.hintZh ? t(field.hintZh, field.hintEn ?? "") : prompt}
                    <WandSparkles size={13} />
                  </div>
                ) : field.kind === "select" ? (
                  <div className="pp-select"><span>{t(...field.options[0])}</span><ChevronDown size={13} /></div>
                ) : (
                  <div className="pp-segs">
                    {field.options.map(([zh, en], k) => <span key={zh} className={k === 0 ? "is-on" : undefined}>{t(zh, en)}</span>)}
                  </div>
                )}
              </div>
            )}
          </Fragment>
        ))}
      </div>
      <div className={busy ? "pp-foot is-busy" : "pp-foot"}>
        <span>{busy ? t("正在生成", "Generating") : t(actionZh, actionEn)}</span>
      </div>
    </div>
  );
}
