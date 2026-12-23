import { useId, type ReactNode } from "react";
import { ChevronDown, Plus, Settings, WandSparkles } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";

export type MaskMode = "auto" | "show" | "hide" | "none";

/** 与插件创作面板同构的示意面板；控件样式随插件走，不随官网走。 */
export function PluginPanel({
  locale,
  model,
  models,
  onModel,
  prompt,
  reference,
  maskMode,
  onMaskMode,
  feather,
  onFeather,
  busy,
  onGenerate,
}: {
  locale: SiteLocale;
  model: string;
  models: ReadonlyArray<{ id: string; label: string }>;
  onModel: (id: string) => void;
  prompt: string;
  reference: ReactNode;
  maskMode: MaskMode;
  onMaskMode: (mode: MaskMode) => void;
  feather: number;
  onFeather: (value: number) => void;
  busy: boolean;
  onGenerate: () => void;
}) {
  const id = useId();
  const t = (zh: string, en: string) => pickText(locale, zh, en);
  const masks: ReadonlyArray<[MaskMode, string]> = [
    ["auto", t("自动", "Auto")],
    ["show", t("显示", "Show")],
    ["hide", t("隐藏", "Hide")],
    ["none", t("无", "None")],
  ];

  return (
    <div className="pp">
      <div className="pp-tabs" aria-hidden="true">
        <b>{t("创作", "Create")}</b>
        <span>{t("工具", "Tools")}</span>
        <span>{t("任务", "Tasks")}</span>
        <Settings size={14} />
      </div>
      <div className="pp-body">
        <label className="pp-field" htmlFor={`${id}-model`}>
          <span>{t("模型", "Model")}</span>
          <span className="pp-select">
            <select id={`${id}-model`} value={model} onChange={(e) => onModel(e.target.value)}>
              {models.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </select>
            <ChevronDown size={13} aria-hidden="true" />
          </span>
        </label>
        <div className="pp-field">
          <span>{t("参考图", "References")}</span>
          <div className="pp-refs">
            <div className="pp-ref">{reference}</div>
            <div className="pp-ref pp-ref-add" aria-hidden="true"><Plus size={14} /></div>
          </div>
        </div>
        <div className="pp-field">
          <span>{t("提示词", "Prompt")}</span>
          <div className="pp-prompt">
            {prompt}
            <WandSparkles size={13} aria-hidden="true" />
          </div>
        </div>
        <div className="pp-field">
          <span>{t("创建蒙版", "Mask")}</span>
          <div className="pp-segs">
            {masks.map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                aria-pressed={maskMode === mode}
                onClick={() => onMaskMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="pp-slider" htmlFor={`${id}-feather`}>
          <span>{t("蒙版羽化", "Feather")}</span>
          <input
            id={`${id}-feather`}
            type="range"
            min={0}
            max={100}
            value={feather}
            disabled={maskMode === "none" || maskMode === "hide"}
            onChange={(e) => onFeather(Number(e.target.value))}
          />
          <output>{feather}</output>
        </label>
      </div>
      <div className="pp-foot">
        <button type="button" disabled={busy} onClick={onGenerate}>
          {busy ? t("正在生成", "Generating") : t("生成图像", "Generate")}
        </button>
      </div>
    </div>
  );
}
