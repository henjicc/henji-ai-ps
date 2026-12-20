import { useState } from "react";
import { Box, Check, Download, FolderOpen } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { BrandTileSvg, ComfyMarkSvg, ComfyTileSvg, PsTileSvg } from "./BrandMark";

type InstallerTab = "ps" | "comfy" | "models";

export function InstallerShowcase({
  locale,
  version,
}: {
  locale: SiteLocale;
  version: string;
}) {
  const [tab, setTab] = useState<InstallerTab>("ps");

  const wfPreview = [
    { name: "Qwen Image 2.1 Turbo", meta: pickText(locale, "8步 · 12G", "8-Step · 12G"), status: pickText(locale, "已同步", "Synced") },
    { name: "Ideogram 4.6", meta: "INT8 · 16G", status: pickText(locale, "已同步", "Synced") },
    { name: "MOSS Image", meta: "INT8 · 12G", status: pickText(locale, "就绪", "Ready") },
    { name: "Z-Image Turbo", meta: pickText(locale, "轻量 · 8G", "Light · 8G"), status: pickText(locale, "就绪", "Ready") },
  ];

  return (
    <div
      className="mygo-window"
      aria-label={pickText(locale, "痕迹 AI 桌面安装与模型管家界面还原", "Henji AI desktop installer and model manager interface")}
    >
      {/* Left Rail (#141418, exact installer/internal/ui/theme.go) */}
      <aside className="mygo-rail">
        <div className="mygo-rail-head">
          <BrandTileSvg size={22} />
          <div className="mygo-rail-brand">
            <strong>{pickText(locale, "痕迹 AI", "Henji AI")}</strong>
            <span>{pickText(locale, "Photoshop 版", "Photoshop")}</span>
          </div>
        </div>

        <nav className="mygo-nav" aria-label={pickText(locale, "安装器模块预览", "Installer preview modules")}>
          <button
            type="button"
            className={tab === "ps" ? "mygo-nav-item is-active" : "mygo-nav-item"}
            onClick={() => setTab("ps")}
          >
            <span className="mygo-nav-left">
              <PsTileSvg size={14} />
              <span>{pickText(locale, "Photoshop 插件", "PS Plugin")}</span>
            </span>
            <span className="mygo-nav-badge is-ok">2/2</span>
          </button>

          <button
            type="button"
            className={tab === "comfy" ? "mygo-nav-item is-active" : "mygo-nav-item"}
            onClick={() => setTab("comfy")}
          >
            <span className="mygo-nav-left">
              <ComfyMarkSvg size={14} />
              <span>{pickText(locale, "ComfyUI 接入", "ComfyUI")}</span>
            </span>
            <span className="mygo-nav-badge is-ok">{pickText(locale, "运行中", "Live")}</span>
          </button>

          <button
            type="button"
            className={tab === "models" ? "mygo-nav-item is-active" : "mygo-nav-item"}
            onClick={() => setTab("models")}
          >
            <span className="mygo-nav-left">
              <Box size={14} />
              <span>{pickText(locale, "工作流与模型", "Workflows")}</span>
            </span>
            <span className="mygo-nav-badge">8</span>
          </button>
        </nav>

        <div className="mygo-rail-foot" aria-hidden="true">
          <div className="mygo-queue-btn">
            <span><Download size={11} /> {pickText(locale, "下载队列", "Queue")}</span>
            <span>0</span>
          </div>
          <div className="mygo-rail-ver">
            <span>v{version}</span>
            <span>{pickText(locale, "引导", "Guide")}</span>
          </div>
        </div>
      </aside>

      {/* Right Main Workspace (#19191F) */}
      <div className="mygo-main">
        {/* Unified 40px Header (#16161B) */}
        <div className="mygo-header">
          <strong>
            {tab === "ps"
              ? pickText(locale, "Photoshop 插件", "Photoshop Plugin")
              : tab === "comfy"
                ? pickText(locale, "ComfyUI 接入", "ComfyUI Bridge")
                : pickText(locale, "工作流与模型", "Workflows & Models")}
          </strong>
          <div className="mygo-hdr-actions" aria-hidden="true">
            {tab === "models" && (
              <span className="mygo-btn-sec">{pickText(locale, "魔搭 ModelScope ▾", "ModelScope ▾")}</span>
            )}
            <span className="mygo-btn-sec">
              {tab === "ps"
                ? pickText(locale, "+ 添加目录", "+ Add Dir")
                : pickText(locale, "刷新", "Refresh")}
            </span>
          </div>
        </div>

        {/* Body */}
        <div className="mygo-body">
          {tab === "ps" && (
            <>
              <div className="mygo-card is-selected">
                <div className="mygo-card-left">
                  <span className="mygo-cb is-checked"><Check size={10} strokeWidth={3} /></span>
                  <PsTileSvg size={26} />
                  <div className="mygo-card-info">
                    <div className="mygo-card-title-row">
                      <strong>Adobe Photoshop 2026</strong>
                      <span className="mygo-meta">27.0</span>
                      <span className="mygo-status-ok"><i />{pickText(locale, `已装 v${version}`, `v${version}`)}</span>
                    </div>
                    <span className="mygo-path">C:\Program Files\Adobe\Adobe Photoshop 2026</span>
                  </div>
                </div>
              </div>

              <div className="mygo-card is-selected">
                <div className="mygo-card-left">
                  <span className="mygo-cb is-checked"><Check size={10} strokeWidth={3} /></span>
                  <PsTileSvg size={26} />
                  <div className="mygo-card-info">
                    <div className="mygo-card-title-row">
                      <strong>Adobe Photoshop</strong>
                      <span className="mygo-tag">{pickText(locale, "便携版", "Portable")}</span>
                      <span className="mygo-status-ok"><i />{pickText(locale, "兼容", "Ready")}</span>
                    </div>
                    <span className="mygo-path">&lt;PortableApps&gt;\AdobePhotoshopPortable</span>
                  </div>
                </div>
              </div>

              <div className="mygo-dropzone">
                <FolderOpen size={13} />
                <span>{pickText(locale, "拖入绿色版 / 便携版目录或桌面快捷方式 (.lnk)", "Drop portable Photoshop folder or .lnk shortcut")}</span>
              </div>
            </>
          )}

          {tab === "comfy" && (
            <>
              <div className="mygo-card">
                <div className="mygo-card-left">
                  <ComfyTileSvg size={26} />
                  <div className="mygo-card-info">
                    <div className="mygo-card-title-row">
                      <strong>ComfyUI Desktop</strong>
                      <span className="mygo-status-ok"><i />{pickText(locale, "运行中 · :8188", "Running · :8188")}</span>
                    </div>
                    <span className="mygo-path">ComfyUI-Henjicc V3 · {pickText(locale, "签名校验通过", "Signed & Verified")}</span>
                  </div>
                </div>
              </div>

              <div className="mygo-subcard">
                <div className="mygo-sub-row">
                  <span>extra_model_paths.yaml</span>
                  <span className="mygo-status-ok"><i />{pickText(locale, "零拷贝已挂载", "Zero-Copy Mounted")}</span>
                </div>
                <span className="mygo-path">{pickText(locale, "自动复用本机已有 checkpoints / diffusion_models / loras 权重", "Reuses local checkpoints, diffusion_models & loras without duplication")}</span>
              </div>
            </>
          )}

          {tab === "models" && (
            <div className="mygo-wf-list">
              {wfPreview.map((item, idx) => (
                <div key={item.name} className={idx === 0 ? "mygo-wf-row is-active" : "mygo-wf-row"}>
                  <div>
                    <strong>{item.name}</strong>
                    <span className="mygo-meta">{item.meta}</span>
                  </div>
                  <span className="mygo-status-ok"><i />{item.status}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Unified Footer (#16161B) */}
        <div className="mygo-footer">
          <span className="mygo-meta">
            {tab === "ps"
              ? pickText(locale, "一键自动更新 · 已选 2 项", "Auto-update · 2 selected")
              : tab === "comfy"
                ? pickText(locale, "仅管理 ComfyUI-Henjicc 单目录", "Manages ComfyUI-Henjicc only")
                : pickText(locale, "8 套官方量化加速工作流", "8 curated quantized workflows")}
          </span>
          <span className="mygo-primary-pill">
            {tab === "ps"
              ? pickText(locale, "一键安装 (2)", "Install (2)")
              : tab === "comfy"
                ? pickText(locale, "一键同步节点", "Sync Node")
                : pickText(locale, "同步到 PS", "Sync to PS")}
          </span>
        </div>
      </div>
    </div>
  );
}
