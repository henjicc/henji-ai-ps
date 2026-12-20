import { useMemo, useState } from "react";
import {
  BoxSelect,
  Check,
  ChevronDown,
  Crop,
  Eraser,
  Eye,
  Hand,
  Image as ImageIcon,
  Lasso,
  Menu,
  MousePointer2,
  Paintbrush,
  PenTool,
  Plus,
  Search,
  Settings,
  Sparkles,
  Type,
  Wand2,
} from "lucide-react";
import {
  findModelIcon,
  findProviderIcon,
  renderBrandIconSvg,
} from "@henjicc/ai-sdk/icons";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { PsTileSvg } from "./BrandMark";
import { ScreenshotSlot, resolveScreenshotUrl } from "./ScreenshotSlot";

type DemoMode = "edit" | "generate" | "comfy";

function getProviderSvg(id: string, prefix: string): string | null {
  const asset =
    id === "openai" || id === "gemini"
      ? findModelIcon(id)
      : findProviderIcon(id) ?? findModelIcon(id);
  if (!asset) return null;
  return renderBrandIconSvg(asset, { variant: "color", theme: "dark", size: 13, idPrefix: prefix });
}

function MiniThumb({
  name,
  kind,
}: {
  name: string;
  kind: "selection" | "ref" | "context";
}) {
  const realUrl = resolveScreenshotUrl(name);
  if (realUrl) {
    return <img src={realUrl} alt="" className="uxp-thumb-img" draggable={false} />;
  }
  return (
    <span className={`uxp-thumb-fallback is-${kind}`} aria-hidden="true">
      {kind === "selection" ? (
        <Crop size={12} />
      ) : kind === "context" ? (
        <span className="uxp-mini-redbox" />
      ) : (
        <ImageIcon size={12} />
      )}
    </span>
  );
}

export function PhotoshopShowcase({ locale }: { locale: SiteLocale }) {
  const [mode, setMode] = useState<DemoMode>("edit");
  const [resTier, setResTier] = useState<"auto" | "1K" | "2K" | "4K">("2K");
  const [dest, setDest] = useState<"current" | "new">("current");
  const [fullCanvasRef, setFullCanvasRef] = useState(true);

  const isLocal = mode === "comfy";
  const activeTab = mode === "generate" ? "generate" : "edit";

  const activeConfig = useMemo(() => {
    if (mode === "generate") {
      return {
        providerId: "gemini",
        modelLabel: "Nano Banana 2",
        docName: pickText(locale, "海报视觉.psd @ 100% (RGB/8)", "campaign-kv.psd @ 100% (RGB/8)"),
        priceText: "≈ ¥0.12",
        ctaText: pickText(locale, "生成图像", "Generate"),
        slotName: "hero-artboards",
        slotTitle: pickText(locale, "多画板生图实拍画布", "Multi-Artboard Generation Capture"),
        slotSpec: "16:10 · 1600×1000",
      };
    }
    if (mode === "comfy") {
      return {
        providerId: "comfyui",
        modelLabel: "Qwen Image 2.1 Turbo (ComfyUI)",
        docName: pickText(locale, "海报视觉.psd @ 100% (RGB/8)", "campaign-kv.psd @ 100% (RGB/8)"),
        priceText: pickText(locale, "本地免费", "Free Local"),
        ctaText: pickText(locale, "生成图像", "Generate"),
        slotName: "hero-comfy",
        slotTitle: pickText(locale, "本地 ComfyUI 联动成片画布", "Local ComfyUI Live Canvas Capture"),
        slotSpec: "16:10 · 1600×1000",
      };
    }
    return {
      providerId: "openai",
      modelLabel: "GPT Image 2.5",
      docName: pickText(locale, "海报视觉.psd @ 100% (RGB/8)", "campaign-kv.psd @ 100% (RGB/8)"),
      priceText: "≈ ¥0.08",
      ctaText: pickText(locale, "生成图像", "Generate"),
      slotName: "hero-canvas",
      slotTitle: pickText(locale, "Photoshop 选区局部精修实拍画布", "Photoshop Selection Inpainting Capture"),
      slotSpec: "16:10 · 1600×1000",
    };
  }, [locale, mode]);

  const providerSvg = useMemo(
    () => getProviderSvg(activeConfig.providerId, `ps_hero_prov_${mode}`),
    [activeConfig.providerId, mode],
  );

  const menus =
    locale === "zh"
      ? ["文件", "编辑", "图像", "图层", "文字", "选择", "滤镜", "视图", "增效工具", "窗口", "帮助"]
      : ["File", "Edit", "Image", "Layer", "Type", "Select", "Filter", "View", "Plugins", "Window", "Help"];

  const psTools = [
    { id: "move", icon: MousePointer2, active: mode === "generate" },
    { id: "marquee", icon: BoxSelect, active: mode !== "generate" },
    { id: "lasso", icon: Lasso, active: false },
    { id: "wand", icon: Wand2, active: false },
    { id: "crop", icon: Crop, active: false },
    { id: "brush", icon: Paintbrush, active: false },
    { id: "eraser", icon: Eraser, active: false },
    { id: "pen", icon: PenTool, active: false },
    { id: "type", icon: Type, active: false },
    { id: "hand", icon: Hand, active: false },
    { id: "zoom", icon: Search, active: false },
  ];

  return (
    <div
      className="ps-host-frame"
      aria-label={pickText(locale, "Photoshop 与痕迹 AI 插件高保真界面", "High-fidelity Photoshop & Henji AI plugin interface")}
    >
      {/* 1. Authentic Photoshop Top Menu Bar */}
      <div className="ps-menubar">
        <div className="ps-menubar-left">
          <PsTileSvg size={15} />
          <div className="ps-menu-items" aria-hidden="true">
            {menus.map((m) => (
              <span key={m} className={m === "增效工具" || m === "Plugins" ? "is-hl" : undefined}>
                {m}
              </span>
            ))}
          </div>
        </div>
        <div className="ps-menubar-right">
          <div className="ps-mode-switcher" role="tablist" aria-label={pickText(locale, "切换演示模式", "Switch demo mode")}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "edit"}
              className={mode === "edit" ? "ps-ws-btn is-active" : "ps-ws-btn"}
              onClick={() => {
                setMode("edit");
                setDest("current");
              }}
            >
              {pickText(locale, "局部编辑", "Local Edit")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "generate"}
              className={mode === "generate" ? "ps-ws-btn is-active" : "ps-ws-btn"}
              onClick={() => {
                setMode("generate");
                setDest("new");
              }}
            >
              {pickText(locale, "多画板生成", "Artboards")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "comfy"}
              className={mode === "comfy" ? "ps-ws-btn is-active" : "ps-ws-btn"}
              onClick={() => {
                setMode("comfy");
                setDest("current");
              }}
            >
              {pickText(locale, "本地 ComfyUI", "Local ComfyUI")}
            </button>
          </div>
        </div>
      </div>

      {/* 2. Authentic Photoshop Tool Options Bar */}
      <div className="ps-optionsbar" aria-hidden="true">
        <span className="ps-opt-tool">
          <BoxSelect size={12} />
        </span>
        <span className="ps-opt-sep" />
        <span className="ps-opt-item">
          {pickText(locale, "羽化:", "Feather:")} <b>0 px</b>
        </span>
        <span className="ps-opt-item">
          {pickText(locale, "样式:", "Style:")} <b>{pickText(locale, "正常", "Normal")}</b>
        </span>
        <span className="ps-opt-btn">{pickText(locale, "选择并遮住…", "Select & Mask…")}</span>
      </div>

      {/* 3. Main Photoshop Workspace Grid: Tools | Canvas | Layers | Docked 痕迹AI Panel */}
      <div className="ps-workspace-grid">
        {/* Left Photoshop Toolbar */}
        <div className="ps-toolbar" aria-hidden="true">
          <div className="ps-toolbar-icons">
            {psTools.map((tool) => {
              const Icon = tool.icon;
              return (
                <span key={tool.id} className={tool.active ? "ps-tool-btn is-active" : "ps-tool-btn"}>
                  <Icon size={13} strokeWidth={1.7} />
                </span>
              );
            })}
          </div>
          <div className="ps-swatches">
            <span className="ps-swatch-bg" />
            <span className="ps-swatch-fg" />
          </div>
        </div>

        {/* Center Document Area */}
        <div className="ps-doc-area">
          <div className="ps-doc-tabs" aria-hidden="true">
            <span className="ps-doc-tab is-active">
              {activeConfig.docName} <i className="ps-tab-x">×</i>
            </span>
            <span className="ps-doc-tab">
              {pickText(locale, "产品详情.psd @ 66.7%", "detail-card.psd @ 66.7%")}
            </span>
          </div>

          <div className="ps-canvas-shell">
            <div className="ps-ruler-top" aria-hidden="true">
              <span>0</span>
              <span>400</span>
              <span>800</span>
              <span>1200</span>
              <span>1600</span>
            </div>
            <div className="ps-ruler-left" aria-hidden="true">
              <span>0</span>
              <span>400</span>
              <span>800</span>
            </div>

            <div className="ps-pasteboard">
              <div className="ps-single-artboard">
                <div className="ps-ab-caption">
                  <span>
                    {mode === "generate"
                      ? pickText(locale, "画板 1 / 画板 2 · 多画板视图", "Artboard 1 / 2 · Multi-Artboard")
                      : pickText(locale, "画板 1 · 海报视觉", "Artboard 1 · Editorial KV")}
                  </span>
                  <span>1920 × 1080 · sRGB</span>
                </div>
                <div className="ps-ab-art">
                  <ScreenshotSlot
                    name={activeConfig.slotName}
                    alt={activeConfig.slotTitle}
                    title={activeConfig.slotTitle}
                    spec={activeConfig.slotSpec}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="ps-doc-statusbar" aria-hidden="true">
            <span>100%</span>
            <span className="ps-sb-div" />
            <span>{pickText(locale, "文档: 38.4M / 112.0M", "Doc: 38.4M / 112.0M")}</span>
            <span className="ps-sb-div" />
            <span>1920 × 1080 px (300 ppi)</span>
          </div>
        </div>

        {/* Slim Docked PS Layers Panel (visible on wide desktop) */}
        <div className="ps-layers-dock" aria-hidden="true">
          <div className="ps-dock-chrome">
            <span className="ps-dock-tab is-active">{pickText(locale, "图层", "Layers")}</span>
            <span className="ps-dock-tab">{pickText(locale, "通道", "Channels")}</span>
          </div>
          <div className="ps-layers-blend">
            <span className="ps-blend-select">{pickText(locale, "正常", "Normal")} ▾</span>
            <span className="ps-blend-op">100%</span>
          </div>
          <div className="ps-layers-list">
            <div className="ps-layer-entry is-selected">
              <Eye size={11} className="ps-layer-eye" />
              <span className="ps-layer-thumb">
                <MiniThumb name="hero-ref-1" kind="selection" />
              </span>
              <span className="ps-layer-mask-thumb" />
              <span className="ps-layer-name">
                {mode === "comfy"
                  ? "ComfyUI · Qwen 2.1"
                  : pickText(locale, "痕迹AI · 局部精修", "Henji AI · Inpaint")}
              </span>
            </div>
            <div className="ps-layer-entry">
              <Eye size={11} className="ps-layer-eye" />
              <span className="ps-layer-thumb ps-layer-thumb-type">T</span>
              <span className="ps-layer-name">{pickText(locale, "主视觉排版", "Headline Type")}</span>
            </div>
            <div className="ps-layer-entry">
              <Eye size={11} className="ps-layer-eye" />
              <span className="ps-layer-thumb">
                <MiniThumb name="hero-canvas" kind="ref" />
              </span>
              <span className="ps-layer-name">{pickText(locale, "背景底图", "Background")}</span>
            </div>
          </div>
        </div>

        {/* 1:1 Pixel-Faithful Docked 痕迹AI UXP Plugin Panel (exact ps-theme.css Darkest #323232) */}
        <aside className="uxp-panel">
          <div className="uxp-chrome" aria-hidden="true">
            <span className="uxp-chrome-tab">{pickText(locale, "痕迹AI", "Henji AI")}</span>
            <span className="uxp-chrome-icons">
              <span>»</span>
              <Menu size={11} />
            </span>
          </div>

          {/* Exact Real 4 Tabs: 编辑 | 生成 | 工具 | 任务 +1 | ⚙ */}
          <div className="uxp-tab-bar">
            <button
              type="button"
              className={activeTab === "edit" ? "uxp-tab is-active" : "uxp-tab"}
              onClick={() => {
                setMode("edit");
                setDest("current");
              }}
            >
              {pickText(locale, "编辑", "Edit")}
            </button>
            <button
              type="button"
              className={activeTab === "generate" ? "uxp-tab is-active" : "uxp-tab"}
              onClick={() => {
                setMode("generate");
                setDest("new");
              }}
            >
              {pickText(locale, "生成", "Gen")}
            </button>
            <span className="uxp-tab uxp-tab-static">{pickText(locale, "工具", "Tools")}</span>
            <span className="uxp-tab uxp-tab-static">
              <span>{pickText(locale, "任务", "Tasks")}</span>
              <span className="uxp-badge-done">+1</span>
            </span>
            <span className="uxp-tab-spacer" />
            <span className="uxp-gear" aria-hidden="true">
              <Settings size={13} />
            </span>
          </div>

          <div className="uxp-body">
            {/* Model Select */}
            <div className="uxp-field">
              <span className="uxp-label">{pickText(locale, "模型", "Model")}</span>
              <button
                type="button"
                className="uxp-select"
                onClick={() =>
                  setMode((prev) =>
                    prev === "edit" ? "comfy" : prev === "comfy" ? "generate" : "edit",
                  )
                }
                title={pickText(locale, "点击切换演示模型", "Click to cycle demo model")}
              >
                <span className="uxp-select-left">
                  {providerSvg && (
                    <span
                      className="uxp-provider-svg"
                      aria-hidden="true"
                      dangerouslySetInnerHTML={{ __html: providerSvg }}
                    />
                  )}
                  <span className="uxp-select-val">{activeConfig.modelLabel}</span>
                </span>
                <ChevronDown size={12} className="uxp-select-chevron" />
              </button>
            </div>

            {/* Reference Image Slots + 全图参考 */}
            <div className="uxp-field">
              <div className="uxp-field-hd">
                <span className="uxp-label">
                  {pickText(locale, "参考图 (2/4)", "References (2/4)")}
                </span>
                {activeTab === "edit" && (
                  <button
                    type="button"
                    className={fullCanvasRef ? "uxp-check is-checked" : "uxp-check"}
                    onClick={() => setFullCanvasRef((v) => !v)}
                  >
                    <span className="uxp-check-box">
                      {fullCanvasRef && <Check size={9} strokeWidth={3} />}
                    </span>
                    <span>{pickText(locale, "全图参考", "Full Ref")}</span>
                  </button>
                )}
              </div>
              <div className="uxp-ref-grid">
                <div className="uxp-ref-tile is-pinned">
                  <MiniThumb name="hero-ref-1" kind="selection" />
                  <span className="uxp-ref-num">1</span>
                </div>
                <div className="uxp-ref-tile">
                  <MiniThumb name="hero-ref-2" kind="ref" />
                  <span className="uxp-ref-num">2</span>
                </div>
                {activeTab === "edit" && fullCanvasRef && (
                  <div className="uxp-ref-tile is-context">
                    <MiniThumb name="hero-canvas" kind="context" />
                    <span className="uxp-ref-num">3</span>
                  </div>
                )}
                <span className="uxp-ref-add" aria-hidden="true">
                  <Plus size={14} />
                </span>
              </div>
            </div>

            {/* Prompt Box with Real Inline @图1 Chip & Bottom-Right Sparkles */}
            <div className="uxp-field">
              <span className="uxp-label">{pickText(locale, "提示词", "Prompt")}</span>
              <div className="uxp-prompt-box">
                <div className="uxp-prompt-text">
                  {mode === "generate" ? (
                    <>
                      {pickText(locale, "参考 ", "Match ")}
                      <span className="uxp-chip">
                        <span className="uxp-chip-thumb">
                          <MiniThumb name="hero-ref-2" kind="ref" />
                        </span>
                        <span>@{pickText(locale, "图2", "Img2")}</span>
                      </span>
                      {pickText(
                        locale,
                        " 材质与布光风格，延展生成 1:1 详情特写画板",
                        " lighting and material style, generate matching 1:1 artboard",
                      )}
                    </>
                  ) : (
                    <>
                      {pickText(locale, "将 ", "Restyle ")}
                      <span className="uxp-chip">
                        <span className="uxp-chip-thumb">
                          <MiniThumb name="hero-ref-1" kind="selection" />
                        </span>
                        <span>@{pickText(locale, "图1", "Img1")}</span>
                      </span>
                      {pickText(locale, " 替换为 ", " using ")}
                      <span className="uxp-chip">
                        <span className="uxp-chip-thumb">
                          <MiniThumb name="hero-ref-2" kind="ref" />
                        </span>
                        <span>@{pickText(locale, "图2", "Img2")}</span>
                      </span>
                      {pickText(
                        locale,
                        " 质感，保持原有光影方向与自然投影",
                        " material, preserving scene light and natural shadows",
                      )}
                    </>
                  )}
                </div>
                <span className="uxp-wand" aria-hidden="true">
                  <Sparkles size={12} />
                </span>
              </div>
            </div>

            {/* Resolution Segmented Control */}
            <div className="uxp-field">
              <span className="uxp-label">{pickText(locale, "分辨率", "Resolution")}</span>
              <div className="uxp-seg-row">
                {(["auto", "1K", "2K", "4K"] as const).map((tier) => (
                  <button
                    key={tier}
                    type="button"
                    className={resTier === tier ? "uxp-seg-btn is-selected" : "uxp-seg-btn"}
                    onClick={() => setResTier(tier)}
                  >
                    {tier === "auto" ? pickText(locale, "自动", "Auto") : tier}
                  </button>
                ))}
              </div>
            </div>

            {/* Output Destination + Feather Slider */}
            <div className="uxp-field">
              <span className="uxp-label">{pickText(locale, "结果落点", "Output")}</span>
              <div className="uxp-seg-row uxp-seg-two">
                <button
                  type="button"
                  className={dest === "current" ? "uxp-seg-btn is-selected" : "uxp-seg-btn"}
                  onClick={() => setDest("current")}
                >
                  {pickText(locale, "当前画板", "Current")}
                </button>
                <button
                  type="button"
                  className={dest === "new" ? "uxp-seg-btn is-selected" : "uxp-seg-btn"}
                  onClick={() => setDest("new")}
                >
                  {pickText(locale, "新建画板", "New Board")}
                </button>
              </div>
            </div>

            {dest === "current" && (
              <div className="uxp-slider-row">
                <div className="uxp-field-hd">
                  <span className="uxp-label">{pickText(locale, "蒙版羽化", "Feather")}</span>
                  <span className="uxp-slider-val">25</span>
                </div>
                <div className="uxp-slider-track" aria-hidden="true">
                  <div className="uxp-slider-fill" style={{ width: "25%" }} />
                  <span className="uxp-slider-thumb" style={{ left: "25%" }} />
                </div>
              </div>
            )}
          </div>

          {/* Real Single-Row ComfyTelemetryStrip when ComfyUI mode is active */}
          {isLocal && (
            <div className="uxp-telemetry" aria-label={pickText(locale, "本机 ComfyUI 硬件遥测", "Local ComfyUI telemetry")}>
              <div className="uxp-tele-cell">
                <div className="uxp-tele-hd">
                  <span>GPU</span>
                  <b>42%</b>
                </div>
                <div className="uxp-tele-track">
                  <div className="uxp-tele-fill" style={{ width: "42%" }} />
                </div>
              </div>
              <div className="uxp-tele-cell">
                <div className="uxp-tele-hd">
                  <span>{pickText(locale, "显存", "VRAM")}</span>
                  <b>6.4/12G</b>
                </div>
                <div className="uxp-tele-track">
                  <div className="uxp-tele-fill" style={{ width: "53%" }} />
                </div>
              </div>
              <div className="uxp-tele-cell">
                <div className="uxp-tele-hd">
                  <span>{pickText(locale, "内存", "RAM")}</span>
                  <b>18.2/32G</b>
                </div>
                <div className="uxp-tele-track">
                  <div className="uxp-tele-fill" style={{ width: "57%" }} />
                </div>
              </div>
            </div>
          )}

          {/* Real Spectrum Capsule Footer CTA: 生成图像 + ≈ ¥0.08 */}
          <div className="uxp-footer">
            <div className="uxp-primary-btn">
              <span>{activeConfig.ctaText}</span>
              <span className="uxp-price-pill">{activeConfig.priceText}</span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
