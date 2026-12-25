import { useRef } from "react";
import { ArrowRight, Check } from "lucide-react";
import type { SiteLocale } from "../i18n/locale";
import { pickText } from "../data/catalog";
import { useInView, useLoop } from "../lib/motion";
import { BrandTileSvg } from "./BrandMark";

/** 选好方式、安装插件、安装节点、完成 */
const PHASES_MS = [1300, 1100, 1100, 3800];
const DONE = PHASES_MS.length - 1;

/** 与桌面安装器“开始”页同构的自动演示。 */
export function InstallerShowcase({ locale }: { locale: SiteLocale }) {
  const t = (zh: string, en: string) => pickText(locale, zh, en);
  const ref = useRef<HTMLDivElement>(null);
  const { step } = useLoop(PHASES_MS, useInView(ref), DONE);
  const done = step === DONE;
  const running = step > 0 && !done;

  const ways = [
    { title: t("云端 API", "Cloud API"), text: t("使用服务商 API Key，无需独立显卡", "Bring your own keys, no GPU needed") },
    { title: t("本机 ComfyUI", "Local ComfyUI"), text: t("使用本机显卡运行工作流", "Your own GPU and workflows") },
  ];
  const results = [
    { state: "done", title: t("Photoshop 插件", "Photoshop plugin"), text: "Adobe Photoshop 2026" },
    { state: "todo", title: t("云端 API", "Cloud API"), text: t("请在插件设置中填写 API Key", "Add a key in plugin settings to start") },
    { state: "done", title: t("本机 ComfyUI", "Local ComfyUI"), text: t("节点已安装", "Node pack installed") },
  ];

  return (
    <div className="iw" ref={ref} aria-hidden="true">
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
                  {r.state === "done" ? <Check size={14} /> : <ArrowRight size={14} />}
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
                <div key={w.title}>
                  <b>{w.title}</b>
                  <i className="iw-check is-on"><Check size={12} /></i>
                  <span>{w.text}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
      <div className={running ? "iw-foot is-busy" : "iw-foot"}>
        <div>
          {done
            ? null
            : running
              ? step === 1
                ? t("正在安装插件", "Installing plugin")
                : t("正在安装 ComfyUI 节点", "Installing ComfyUI nodes")
              : t("将安装：插件、ComfyUI 节点", "Plugin and ComfyUI nodes")}
          {running && <div className="iw-bar"><i /></div>}
        </div>
        <b>{done ? t("完成", "Done") : t("安装", "Install")}</b>
      </div>
    </div>
  );
}
