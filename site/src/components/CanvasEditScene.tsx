import { useState } from "react";
import { AtSign, Crop, Image as ImageIcon, Layers, LayoutGrid, Maximize2, Scan, Sparkles } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { ScreenshotSlot } from "./ScreenshotSlot";

export function CanvasEditScene({ locale }: { locale: SiteLocale }) {
  const [stage, setStage] = useState<"after" | "before">("after");
  const [maskMode, setMaskMode] = useState<"auto" | "selection" | "hidden" | "none">("auto");

  const highlights = [
    { icon: AtSign, label: pickText(locale, "@ 引用选区与图层", "@ Mention Layers") },
    { icon: Scan, label: pickText(locale, "红框对齐与校色加速", "Fast Align & Color Match") },
    { icon: Maximize2, label: pickText(locale, "扩图 · 消除 · 放大 · 拆层", "Outpaint · Erase · Upscale · Layers") },
    { icon: Layers, label: pickText(locale, "多画板与透明通道", "Artboards & RGBA") },
  ];

  return (
    <div className="split-scene">
      {/* Left: Short Heading + 3 Ultra-Concise Icon Chips (Zero Paragraph Fluff) */}
      <div className="scene-copy split-copy">
        <h2 className="scene-h2">
          {pickText(locale, "懂选区，也懂多画板", "Selection & Artboard Native")}
        </h2>

        <ul className="icon-points">
          {highlights.map((item) => {
            const Icon = item.icon;
            return (
              <li key={item.label}>
                <span className="icon-point-badge" aria-hidden="true">
                  <Icon size={16} strokeWidth={1.8} />
                </span>
                <span>{item.label}</span>
              </li>
            );
          })}
        </ul>
      </div>

      {/* Right: Spacious Before/After Capture Slot + 1:1 @ Mention & Mask Slice */}
      <div className="scene-visual edit-showcase-grid">
        <div className="edit-canvas-card">
          <div className="edit-canvas-bar">
            <span className="edit-canvas-name">
              {pickText(locale, "局部精修对比", "Inpaint Comparison")}
            </span>
            <div className="edit-ba-toggle" role="tablist" aria-label={pickText(locale, "修图前后切换", "Before and after")}>
              <button
                type="button"
                role="tab"
                aria-selected={stage === "before"}
                className={stage === "before" ? "ba-btn is-active" : "ba-btn"}
                onClick={() => setStage("before")}
              >
                {pickText(locale, "原图", "Before")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={stage === "after"}
                className={stage === "after" ? "ba-btn is-active" : "ba-btn"}
                onClick={() => setStage("after")}
              >
                {pickText(locale, "精修后", "After")}
              </button>
            </div>
          </div>

          <div className="edit-canvas-stage">
            <ScreenshotSlot
              name={stage === "after" ? "edit-after" : "edit-before"}
              alt={
                stage === "after"
                  ? pickText(locale, "局部精修后效果截图", "Inpainting after screenshot")
                  : pickText(locale, "局部精修前原图截图", "Inpainting before screenshot")
              }
              title={
                stage === "after"
                  ? pickText(locale, "精修后成片画布", "Inpainted Result")
                  : pickText(locale, "原图选区画布", "Original Selection")
              }
              spec="4:3 · 1200×900"
            />
          </div>
        </div>

        {/* 1:1 Zoomed @ Mention Popup & Mask Mode Controls */}
        <div className="uxp-zoom-card" aria-label={pickText(locale, "痕迹 AI @ 引用与蒙版控件", "Henji AI @ mention and mask controls")}>
          <div className="uxp-mention-menu">
            <div className="uxp-mention-group">{pickText(locale, "参考图", "References")}</div>
            <div className="uxp-mention-row is-active">
              <span className="uxp-mention-ic"><Crop size={11} /></span>
              <span className="uxp-mention-name">@{pickText(locale, "图1", "Img1")}</span>
              <span className="uxp-mention-meta">{pickText(locale, "选区", "Selection")}</span>
            </div>
            <div className="uxp-mention-row">
              <span className="uxp-mention-ic"><ImageIcon size={11} /></span>
              <span className="uxp-mention-name">@{pickText(locale, "图2", "Img2")}</span>
              <span className="uxp-mention-meta">{pickText(locale, "参考图", "Ref #2")}</span>
            </div>
            <div className="uxp-mention-group">{pickText(locale, "画板与图层", "Artboards & Layers")}</div>
            <div className="uxp-mention-row">
              <span className="uxp-mention-ic"><LayoutGrid size={11} /></span>
              <span className="uxp-mention-name">{pickText(locale, "画板 1", "Artboard 1")}</span>
              <span className="uxp-mention-meta">{pickText(locale, "当前", "Active")}</span>
            </div>
            <div className="uxp-mention-row">
              <span className="uxp-mention-ic"><Layers size={11} /></span>
              <span className="uxp-mention-name">{pickText(locale, "主体图层", "Subject")}</span>
              <span className="uxp-mention-meta">RGBA</span>
            </div>
          </div>

          <div className="uxp-prompt-box uxp-prompt-compact">
            <div className="uxp-prompt-text">
              {pickText(locale, "参考 ", "Use ")}
              <span className="uxp-chip">
                <span className="uxp-chip-ic"><Crop size={10} /></span>
                <span>@{pickText(locale, "图1", "Img1")}</span>
              </span>
              {pickText(locale, "，替换 ", ", restyle ")}
              <span className="uxp-chip">
                <span className="uxp-chip-ic"><ImageIcon size={10} /></span>
                <span>@{pickText(locale, "图2", "Img2")}</span>
              </span>
            </div>
            <span className="uxp-wand" aria-hidden="true"><Sparkles size={12} /></span>
          </div>

          <div className="uxp-field">
            <span className="uxp-label">{pickText(locale, "图层蒙版", "Mask")}</span>
            <div className="uxp-seg-row uxp-seg-four">
              {(
                [
                  ["auto", pickText(locale, "自动", "Auto")],
                  ["selection", pickText(locale, "选区", "Select")],
                  ["hidden", pickText(locale, "隐藏", "Hide")],
                  ["none", pickText(locale, "无", "None")],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={maskMode === key ? "uxp-seg-btn is-selected" : "uxp-seg-btn"}
                  onClick={() => setMaskMode(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
