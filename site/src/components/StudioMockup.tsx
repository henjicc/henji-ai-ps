import { useState } from "react";
import { Cpu, Layers, Sparkles, Wand2 } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";

type DemoTab = "edit" | "generate" | "tools" | "comfy";

export function StudioMockup({ locale }: { locale: SiteLocale }) {
  const [active, setActive] = useState<DemoTab>("edit");

  const tabs: Array<{ id: DemoTab; label: string; icon: typeof Wand2 }> = [
    { id: "edit", label: pickText(locale, "局部编辑", "Edit"), icon: Wand2 },
    { id: "generate", label: pickText(locale, "灵感生成", "Generate"), icon: Sparkles },
    { id: "tools", label: pickText(locale, "专业工具", "Tools"), icon: Layers },
    { id: "comfy", label: pickText(locale, "ComfyUI 联动", "ComfyUI"), icon: Cpu },
  ];

  return (
    <div className="studio-frame" aria-label={pickText(locale, "Photoshop 插件工作台预览", "Photoshop plugin workspace preview")}>
      <div className="studio-titlebar">
        <div className="studio-dots" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <div className="studio-doc-name">
          {pickText(locale, "product-poster-2026.psd @ 100% (RGB/8 · sRGB)", "product-poster-2026.psd @ 100% (RGB/8 · sRGB)")}
        </div>
        <span className="studio-pill">UXP 5 · PS 26+</span>
      </div>

      <div className="studio-workspace">
        {/* Left: Simulated Photoshop Canvas */}
        <div className="studio-canvas">
          <div className="canvas-checker" />
          <div className="canvas-art">
            <div className="canvas-orb canvas-orb-1" />
            <div className="canvas-orb canvas-orb-2" />
            <div className="canvas-grid-lines" />

            {active === "edit" && (
              <div className="canvas-selection-box">
                <span className="canvas-selection-tag">
                  {pickText(locale, "选区感知 · 全图红框上下文 + 自动对齐校色", "Selection-Aware · Red-Box Context + Auto Align")}
                </span>
                <div className="canvas-selection-inner">
                  <span>{pickText(locale, "无损回填新图层", "Non-Destructive Layer Fill")}</span>
                </div>
              </div>
            )}

            {active === "generate" && (
              <div className="canvas-gen-preview">
                <div className="canvas-gen-card">
                  <span className="mono-badge">16:9 · 2K</span>
                  <strong>{pickText(locale, "多图参考 · 云端与本地同台切换", "Multi-Ref · Cloud & Local Side by Side")}</strong>
                  <p>
                    {pickText(
                      locale,
                      "支持 Nano Banana、GPT Image、Seedream、Qwen Image 等云端模型与本地 ComfyUI 工作流。",
                      "Switch seamlessly between cloud providers and local ComfyUI workflows inside one panel.",
                    )}
                  </p>
                </div>
              </div>
            )}

            {active === "tools" && (
              <div className="canvas-layers-stack">
                <div className="layer-chip layer-top">
                  <span>Layer 03 · {pickText(locale, "主体透明前景 (RGBA)", "Subject Cutout (RGBA)")}</span>
                  <em>PNG</em>
                </div>
                <div className="layer-chip layer-mid">
                  <span>Layer 02 · {pickText(locale, "矢量标牌与文字", "Vector Badge & Title")}</span>
                  <em>SVG</em>
                </div>
                <div className="layer-chip layer-bot">
                  <span>Layer 01 · {pickText(locale, "智能消除 & 2K 超分底图", "Erased & 2K Upscaled Base")}</span>
                  <em>sRGB</em>
                </div>
              </div>
            )}

            {active === "comfy" && (
              <div className="canvas-bridge-diagram">
                <div className="bridge-node">
                  <span className="bridge-tag">Photoshop</span>
                  <strong>{pickText(locale, "选区 / 图层 / 遮罩", "Selection / Layer / Mask")}</strong>
                </div>
                <div className="bridge-arrow" aria-hidden="true">
                  <span>Henji Bridge v1</span>
                  <div className="bridge-line" />
                </div>
                <div className="bridge-node bridge-node-accent">
                  <span className="bridge-tag">ComfyUI-Henjicc</span>
                  <strong>HenjiccLayerInput → Output</strong>
                  <small>{pickText(locale, "显存遥测自适应 K 档 · 缺模型预检", "VRAM-Adaptive K-Tier · Preflight Check")}</small>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right: Simulated Henji AI Panel */}
        <aside className="studio-panel">
          <div className="panel-tabs" role="tablist" aria-label={pickText(locale, "插件功能预览切换", "Plugin panel tabs")}>
            {tabs.map((tab) => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active === tab.id}
                  className={active === tab.id ? "panel-tab active" : "panel-tab"}
                  onClick={() => setActive(tab.id)}
                >
                  <Icon size={13} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          <div className="panel-body">
            <div className="panel-field">
              <span className="panel-label">{pickText(locale, "模型 / 工作流", "Model / Workflow")}</span>
              <div className="panel-fake-select">
                {active === "comfy"
                  ? "ComfyUI · Qwen Image 2.1 Turbo"
                  : active === "tools"
                    ? "Qwen Image Layered · 拆层"
                    : active === "generate"
                      ? "Nano Banana 2 · 2K"
                      : "GPT Image 2.5 · 局部精修"}
              </div>
            </div>

            <div className="panel-field">
              <div className="panel-label-row">
                <span className="panel-label">{pickText(locale, "提示词", "Prompt")}</span>
                <span className="panel-mini-pill">
                  <Sparkles size={11} />
                  {pickText(locale, "流式润色", "Stream Polish")}
                </span>
              </div>
              <div className="panel-fake-prompt">
                {active === "comfy"
                  ? pickText(locale, "保持构图与光影一致，将主体材质替换为阳极氧化深灰金属，细腻柔光反射", "Keep lighting & framing; turn subject into anodized dark metal with soft rim reflections")
                  : active === "tools"
                    ? pickText(locale, "自动分离前景主体、装饰元素与背景，输出无损透明图层栈", "Separate subject, graphic elements and backdrop into clean transparent layers")
                    : pickText(locale, "在红框选区位置置入极简磨砂玻璃桌面摆件，自然投影贴合桌面透视", "Place a frosted glass studio object inside the red selection box matching desk perspective")}
              </div>
            </div>

            <div className="panel-metrics">
              <div>
                <span>{pickText(locale, "分辨率档位", "Resolution")}</span>
                <strong>{active === "comfy" ? "1.5K · Auto VRAM" : "2K · sRGB"}</strong>
              </div>
              <div>
                <span>{pickText(locale, "输出方式", "Placement")}</span>
                <strong>{active === "tools" ? pickText(locale, "透明图层组", "Layer Stack") : pickText(locale, "自动对齐回填", "Auto Align")}</strong>
              </div>
            </div>

            <div className="panel-cta-bar">
              <span>{pickText(locale, "在 Photoshop 内直接生成", "Run directly in Photoshop")}</span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
