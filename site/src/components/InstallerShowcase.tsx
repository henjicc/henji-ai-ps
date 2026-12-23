import { useEffect, useState } from "react";
import { ArrowRight, Check, Plus } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { BrandTileSvg } from "./BrandMark";

/** 与桌面安装器“开始”页同构的可点示意，不触发真实安装。 */
export function InstallerShowcase({ locale }: { locale: SiteLocale }) {
  const t = (zh: string, en: string) => pickText(locale, zh, en);
  const [api, setApi] = useState(true);
  const [local, setLocal] = useState(true);
  const [progress, setProgress] = useState<number | null>(null);
  const done = progress === 100;
  const running = progress !== null && !done;

  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => setProgress((p) => Math.min(100, (p ?? 0) + 4)), 70);
    return () => window.clearTimeout(timer);
  }, [progress, running]);

  const ways = [
    { on: api, set: setApi, title: t("云端 API", "Cloud API"), text: t("使用服务商 API Key，无需独立显卡", "Bring your own keys, no GPU needed") },
    { on: local, set: setLocal, title: t("本机 ComfyUI", "Local ComfyUI"), text: t("使用本机显卡运行工作流", "Your own GPU and workflows") },
  ];
  const results = [
    { state: "done", title: t("Photoshop 插件", "Photoshop plugin"), text: "Adobe Photoshop 2026" },
    { state: api ? "todo" : "off", title: t("云端 API", "Cloud API"), text: api ? t("请在插件设置中填写 API Key", "Add a key in plugin settings to start") : t("未启用，可在插件设置中配置", "Add a key in plugin settings any time") },
    { state: local ? "done" : "off", title: t("本机 ComfyUI", "Local ComfyUI"), text: local ? t("节点已安装", "Node pack installed") : t("未配置", "Not set up") },
  ];

  return (
    <div className="iw">
      <div className="iw-top">
        <BrandTileSvg size={18} />
        <b>{t("痕迹 AI", "Henji AI")}</b>
        <span className="is-on">{t("开始", "Start")}</span>
        <span>Photoshop</span>
        <span>ComfyUI</span>
        <span>{t("工作流与模型", "Workflows")}</span>
      </div>
      <div className="iw-body">
        <h3>{done ? t("安装完成", "All set") : t("安装插件", "Install plugin")}</h3>
        {done ? (
          <div className="iw-list">
            {results.map((r) => (
              <div key={r.title}>
                <i className={`is-${r.state}`}>
                  {r.state === "done" ? <Check size={14} /> : r.state === "todo" ? <ArrowRight size={14} /> : <Plus size={14} />}
                </i>
                <p><b>{r.title}</b><span>{r.text}</span></p>
              </div>
            ))}
          </div>
        ) : (
          <>
            <div className="iw-ps">
              <i className="iw-check is-on"><Check size={12} /></i>
              <b>Adobe Photoshop 2026</b>
              <em>{t("未安装", "Not installed")}</em>
            </div>
            <h4>{t("图像生成方式", "How to generate")}</h4>
            <div className="iw-ways">
              {ways.map((w) => (
                <button key={w.title} type="button" aria-pressed={w.on} disabled={running} onClick={() => w.set(!w.on)}>
                  <b>{w.title}</b>
                  <i className={w.on ? "iw-check is-on" : "iw-check"}><Check size={12} /></i>
                  <span>{w.text}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      <div className="iw-foot">
        <div>
          {running
            ? (progress ?? 0) < 50 || !local
              ? t("正在安装插件", "Installing plugin")
              : t("正在安装 ComfyUI 节点", "Installing ComfyUI nodes")
            : done
              ? null
              : local
                ? t("将安装：插件、ComfyUI 节点", "Plugin and ComfyUI nodes")
                : t("将安装：插件", "Plugin")}
          {running && <div className="iw-bar"><i style={{ width: `${progress}%` }} /></div>}
        </div>
        <button type="button" disabled={running} onClick={() => setProgress(done ? null : 0)}>
          {done ? t("重新演示", "Replay") : t("安装", "Install")}
        </button>
      </div>
    </div>
  );
}
