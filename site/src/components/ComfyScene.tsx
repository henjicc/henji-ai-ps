import { useState } from "react";
import { ArrowUpRight, Blocks, Check, Copy, ExternalLink, Layers } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { REPO_LINKS, type AssetLinks } from "../lib/releases";
import { ComfyTileSvg } from "./BrandMark";

export function ComfyScene({
  locale,
  comfyZipLinks,
  onOpenCatalog,
}: {
  locale: SiteLocale;
  comfyZipLinks: AssetLinks;
  onOpenCatalog: (tab: "workflows" | "nodes") => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopyClone = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    const cmd = "git clone https://github.com/henjicc/ComfyUI-Henjicc.git custom_nodes/ComfyUI-Henjicc";
    void navigator.clipboard
      .writeText(cmd)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {});
  };

  return (
    <div className="comfy-scene-wrap">
      {/* Clean Airy Header (keeps ComfyUI-Henjicc & Henji Bridge for SEO/prerender) */}
      <div className="scene-copy comfy-scene-head">
        <div className="comfy-brand-row">
          <ComfyTileSvg size={26} />
          <span>ComfyUI-Henjicc · Henji Bridge v1</span>
        </div>
        <h2 className="scene-h2">
          {pickText(locale, "搭好工作流，Ctrl+S 即同步", "Build in ComfyUI, Ctrl+S to Sync")}
        </h2>
        <p className="scene-sub">
          {pickText(
            locale,
            "本地显卡免费出图，已有权重零拷贝复用。",
            "Free local GPU workflows with zero-copy weight mounting.",
          )}
        </p>
      </div>

      {/* Spacious Gallery-Grade ComfyUI Dot-Grid Node Canvas */}
      <div className="scene-visual comfy-stage-stack">
        <div className="comfy-canvas-board" aria-label={pickText(locale, "ComfyUI 三步节点管线示意", "ComfyUI 3-step node pipeline")}>
          <svg className="comfy-noodles" viewBox="0 0 920 192" preserveAspectRatio="none" aria-hidden="true">
            <path d="M 280 72 C 308 72, 314 72, 342 72" stroke="#09a8f7" strokeWidth="2.2" fill="none" strokeOpacity="0.88" />
            <path d="M 280 106 C 308 106, 314 106, 342 106" stroke="#5da9f6" strokeWidth="1.8" fill="none" strokeOpacity="0.68" />
            <path d="M 280 140 C 308 140, 314 140, 342 140" stroke="#8e8e9b" strokeWidth="1.6" fill="none" strokeOpacity="0.55" />
            <path d="M 578 96 C 606 96, 612 96, 640 96" stroke="#34d399" strokeWidth="2.4" fill="none" strokeOpacity="0.92" />
            <circle r="3.8" fill="#09a8f7">
              <animateMotion dur="2.1s" repeatCount="indefinite" path="M 280 72 C 308 72, 314 72, 342 72" />
            </circle>
            <circle r="3.8" fill="#34d399">
              <animateMotion dur="2.1s" begin="0.7s" repeatCount="indefinite" path="M 578 96 C 606 96, 612 96, 640 96" />
            </circle>
          </svg>

          <div className="comfy-nodes-row">
            <div className="cnode cnode-in">
              <div className="cnode-head cnode-head-blue">
                <span className="cnode-led led-blue" />
                <strong>HenjiccSuperLoader</strong>
              </div>
              <div className="cnode-body">
                <div className="cnode-pin-row">
                  <span className="cnode-lbl">{pickText(locale, "提示词 · @引用", "prompt")}</span>
                  <span className="cnode-sock sock-blue" />
                </div>
                <div className="cnode-pin-row">
                  <span className="cnode-lbl">{pickText(locale, "画布主图 / 蒙版", "image / mask")}</span>
                  <span className="cnode-sock sock-sky" />
                </div>
                <div className="cnode-pin-row">
                  <span className="cnode-lbl">{pickText(locale, "比例与 K 档", "preset")}</span>
                  <span className="cnode-sock sock-gray" />
                </div>
              </div>
            </div>

            <div className="cnode cnode-mid">
              <div className="cnode-head cnode-head-muted">
                <span className="cnode-led led-gray" />
                <strong>{pickText(locale, "模型主干", "Model Backbone")}</strong>
              </div>
              <div className="cnode-body cnode-mid-body">
                <div className="cnode-mid-chip">ResolutionBoard</div>
                <div className="cnode-mid-chip">Sampler · LoRA</div>
              </div>
            </div>

            <div className="cnode cnode-out">
              <div className="cnode-head cnode-head-green">
                <span className="cnode-led led-green" />
                <strong>HenjiccOutput</strong>
              </div>
              <div className="cnode-body">
                <div className="cnode-pin-row cnode-pin-left">
                  <span className="cnode-sock sock-green" />
                  <span className="cnode-lbl">images / mask / svg</span>
                </div>
                <div className="cnode-mode-pill">
                  <b>edit · rgba · layers · svg</b>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Single Clean Action Bar (Zero Dense Card Wall) */}
        <div className="comfy-action-bar">
          <button
            type="button"
            className="btn btn-secondary btn-quiet-action"
            onClick={() => onOpenCatalog("workflows")}
          >
            <Layers size={14} />
            <span>{pickText(locale, "11 套精选工作流", "11 Curated Workflows")}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-quiet-action"
            onClick={() => onOpenCatalog("nodes")}
          >
            <Blocks size={14} />
            <span>{pickText(locale, "12 个 V3 节点", "12 V3 Nodes")}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-quiet-action"
            onClick={handleCopyClone}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? pickText(locale, "已复制安装命令", "Copied git clone") : pickText(locale, "复制安装命令", "Copy git clone")}</span>
          </button>
          <a
            className="btn btn-ghost btn-quiet-action"
            href={REPO_LINKS.comfyRegistry}
            target="_blank"
            rel="noreferrer"
          >
            <span>Comfy Registry</span>
            <ExternalLink size={13} />
          </a>
          <a className="btn btn-ghost btn-quiet-action" href={comfyZipLinks.primaryUrl}>
            <span>{pickText(locale, "节点 ZIP", "Node ZIP")}</span>
            <ArrowUpRight size={13} />
          </a>
        </div>
      </div>
    </div>
  );
}
