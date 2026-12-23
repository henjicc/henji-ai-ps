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
    { on: api, set: setApi, title: t("云端 API", "Cloud API"), text: t("填服务商密钥，不吃显卡", "Bring your own keys, no GPU needed") },
    { on: local, set: setLocal, title: t("本机 ComfyUI", "Local ComfyUI"), text: t("用自己的显卡和工作流", "Your own GPU and workflows") },
  ];
  const results = [
    { state: "done", title: t("Photoshop 插件", "Photoshop plugin"), text: "Adobe Photoshop 2026" },
    { state: api ? "todo" : "off", title: t("云端 API", "Cloud API"), text: api ? t("到插件的设置里填上密钥就能用", "Add a key in plugin settings to start") : t("想用时，在插件设置里填密钥", "Add a key in plugin settings any time") },
    { state: local ? "done" : "off", title: t("本机 ComfyUI", "Local ComfyUI"), text: local ? t("节点已装好", "Node pack installed") : t("以后想用再接，不影响云端", "Connect later whenever you like") },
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
        <h3>{done ? t("装好了", "All set") : t("把 AI 装进 Photoshop", "Bring AI into Photoshop")}</h3>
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
              <em>{t("可安装", "Ready")}</em>
            </div>
            <h4>{t("用什么出图", "How to generate")}</h4>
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
              : t("正在写入 ComfyUI 节点", "Installing ComfyUI nodes")
            : done
              ? null
              : local
                ? t("插件和 ComfyUI 节点", "Plugin and ComfyUI nodes")
                : t("只装插件，不需要 ComfyUI", "Plugin only, no ComfyUI needed")}
          {running && <div className="iw-bar"><i style={{ width: `${progress}%` }} /></div>}
        </div>
        <button type="button" disabled={running} onClick={() => setProgress(done ? null : 0)}>
          {done ? t("再看一次", "Replay") : t("安装", "Install")}
        </button>
      </div>
    </div>
  );
}
