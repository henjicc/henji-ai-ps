import { useEffect, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { AppleIcon, BilibiliIcon, BrandTileSvg, GitHubIcon, QqGroupQr, QqIcon, StarIcon, WindowsIcon } from "./components/BrandMark";
import { FitDemo } from "./components/FitDemo";
import { HERO_TOOLS, HeroStage, heroModel, type HeroTool, type HeroTurn } from "./components/HeroStage";
import { ModelIconDefs, ModelMarquee, ModelReel } from "./components/ModelIcons";
import { InstallerShowcase } from "./components/InstallerShowcase";
import { Scene, SceneDefs, VistaExtension, type ScenePart } from "./components/SceneArt";
import { ScrollThumb } from "./components/ScrollThumb";
import { WorkflowDemo } from "./components/WorkflowDemo";
import { BUNDLED_WORKFLOWS, COMFY_NODES, FAQ_ITEMS, pickText } from "./data/catalog";
import { persistLocale, resolveInitialLocale, type SiteLocale } from "./i18n/locale";
import {
  FALLBACK_COMFY_LINK,
  FALLBACK_PLUGIN_LINKS,
  FALLBACK_PLUGIN_VERSION,
  REPO_LINKS,
  detectVisitorPlatform,
  fetchLatestComfyRelease,
  fetchLatestPluginRelease,
  fetchStarCount,
  type LatestComfyReleaseInfo,
  type LatestPluginReleaseInfo,
} from "./lib/releases";
import { useInView } from "./lib/motion";
import { attachPagedScroll } from "./lib/pagedScroll";
import { useSmoothScroll } from "./lib/smoothScroll";

type ModalKind = "comfy" | "verify" | "faq" | null;

const DOCUMENT_TITLES: Record<SiteLocale, string> = {
  zh: "痕迹 AI · Photoshop 版 — 云端大模型与 ComfyUI，原生融入 Photoshop",
  en: "Henji AI for Photoshop — Cloud AI & Local ComfyUI, Native in Photoshop",
};

/** 旧版整屏翻页时代已对外流传的锚点，映射到新章节。 */
const LEGACY_ANCHORS: Record<string, string> = {
  features: "fit",
  edit: "fit",
  cloud: "compare",
  polish: "compare",
  tools: "top",
};

const VISTA_PARTS: readonly ScenePart[] = ["sky", "far", "lake", "boat", "near"];

function formatShortDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return match ? match[1] : null;
}

function applyDocumentLocale(locale: SiteLocale) {
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  document.title = DOCUMENT_TITLES[locale];
}

export function App() {
  // 首帧必须与预渲染结果一致，真实语言和系统在挂载后再同步。
  const [locale, setLocale] = useState<SiteLocale>("zh");
  const [visitorOs, setVisitorOs] = useState<"win" | "mac">("win");
  const [pluginLatest, setPluginLatest] = useState<LatestPluginReleaseInfo | null>(null);
  const [comfyLatest, setComfyLatest] = useState<LatestComfyReleaseInfo | null>(null);
  const [stars, setStars] = useState<number | null>(null);
  const [modal, setModal] = useState<ModalKind>(null);
  const [catalogTab, setCatalogTab] = useState<"workflows" | "nodes">("workflows");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [turn, setTurn] = useState<HeroTurn>({ tool: "edit", round: 0 });
  const showTool = (tool: HeroTool) =>
    setTurn((prev) => ({ tool, round: tool === "edit" && prev.tool !== "edit" ? prev.round + 1 : prev.round }));
  const heroGetRef = useRef<HTMLDivElement>(null);
  const downloadRef = useRef<HTMLSpanElement>(null);
  const heroGetShown = useInView(heroGetRef, 0);
  // 下载区一直垫在正文底下，只有正文末尾升过视口中部才算露出来
  const endShown = useInView(downloadRef, 0, "0px 0px -45% 0px");
  const [mounted, setMounted] = useState(false);

  const seek = useSmoothScroll(modal !== null, attachPagedScroll);

  useEffect(() => {
    setMounted(true);
    const initialLocale = resolveInitialLocale();
    setLocale(initialLocale);
    applyDocumentLocale(initialLocale);
    setVisitorOs(detectVisitorPlatform());

    const hash = window.location.hash.slice(1).toLowerCase();
    if (hash === "faq") setModal("faq");
    else if (LEGACY_ANCHORS[hash]) document.getElementById(LEGACY_ANCHORS[hash])?.scrollIntoView();

    const controller = new AbortController();
    void fetchLatestPluginRelease(controller.signal).then((info) => {
      if (info && !controller.signal.aborted) setPluginLatest(info);
    });
    void fetchLatestComfyRelease(controller.signal).then((info) => {
      if (info && !controller.signal.aborted) setComfyLatest(info);
    });
    void fetchStarCount(controller.signal).then((count) => {
      if (!controller.signal.aborted) setStars(count);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (modal === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setModal(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modal]);

  const t = (zh: string, en: string) => pickText(locale, zh, en);

  const toggleLocale = () => {
    const next: SiteLocale = locale === "zh" ? "en" : "zh";
    setLocale(next);
    persistLocale(next);
    applyDocumentLocale(next);
  };

  const handleCopy = (key: string, value: string) => {
    const markCopied = () => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    };
    const fallbackCopy = () => {
      if (typeof document === "undefined") return;
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        if (document.execCommand("copy")) markCopied();
      } catch {
        // 忽略受限环境剪贴板错误
      } finally {
        ta.remove();
      }
    };
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).then(markCopied).catch(fallbackCopy);
      return;
    }
    fallbackCopy();
  };

  const pluginVersion = pluginLatest?.version ?? FALLBACK_PLUGIN_VERSION;
  const pluginPubDate = formatShortDate(pluginLatest?.pubDate);
  const pluginLinks = pluginLatest?.links ?? FALLBACK_PLUGIN_LINKS;
  const comfyZipLinks = comfyLatest?.zip ?? FALLBACK_COMFY_LINK;

  const downloads = [
    <a
      key="win"
      className={visitorOs === "win" ? "btn btn-solid" : "btn"}
      href={pluginLinks.windowsX64.primaryUrl}
      target="_blank"
      rel="noreferrer"
    >
      <WindowsIcon size={17} />
      <span><i>{t("下载 ", "Download for ")}</i>Windows<i>{t(" 版", "")}</i></span>
    </a>,
    <a
      key="mac"
      className={visitorOs === "mac" ? "btn btn-solid" : "btn"}
      href={pluginLinks.macosArm64.primaryUrl}
      target="_blank"
      rel="noreferrer"
    >
      <AppleIcon size={17} />
      <span><i>{t("下载 ", "Download for ")}</i>macOS<i>{t(" 版", "")}</i></span>
    </a>,
  ];
  if (visitorOs === "mac") downloads.reverse();

  const heroTool = HERO_TOOLS.find((item) => item.id === turn.tool) ?? HERO_TOOLS[0];
  const { brand } = heroModel(turn);

  const compareRows = [
    [t("可用模型", "Models"), t("Firefly 与合作模型", "Firefly and partner models"), t("多家服务商的模型，以及 ComfyUI 工作流", "Models from many providers, plus ComfyUI workflows")],
    [t("运行位置", "Where it runs"), t("云端", "Cloud"), t("云端或本机", "Cloud or local")],
    [t("计费方式", "Cost"), t("Adobe 生成积分", "Adobe generative credits"), t("服务商按量计费，本机免费", "Pay providers directly; local is free")],
  ];

  return (
    <>
      <SceneDefs />
      <ModelIconDefs />
      <nav className="bar" aria-label={t("主导航", "Main")}>
        <a className="bar-brand" href="#top">
          <BrandTileSvg size={24} />
          {t("痕迹 AI", "Henji AI")}
        </a>
        <a className="bar-link" href="#comfyui">ComfyUI</a>
        <a className="bar-link" href="#fit">{t("对齐", "Alignment")}</a>
        <a className="bar-link" href="#installer">{t("安装", "Install")}</a>
        <a className={mounted && !heroGetShown && !endShown ? "bar-get is-on" : "bar-get"} href="#download">{t("下载", "Download")}</a>
        <a className="bar-link bar-end" href={REPO_LINKS.authorHome} target="_blank" rel="noreferrer">{t("痕继痕迹", "henjicc.com")}</a>
        <a className="bar-gh" href={REPO_LINKS.psGithub} target="_blank" rel="noreferrer">
          <GitHubIcon size={16} />
          <span>GitHub</span>
        </a>
        <button type="button" onClick={toggleLocale} aria-label={t("Switch to English", "切换到中文")}>
          {locale === "zh" ? "EN" : "中文"}
        </button>
      </nav>

      <main id="top">
        <div className="page">
        <header className="hero">
          <h1 aria-label={t("在 Photoshop 里用各家 AI 模型改图", "Edit images in Photoshop with the AI model you choose")}>
            <span aria-hidden="true">
              {t("在 PS 里用", "In Photoshop, ")}<br /><ModelReel brand={brand} />{t("", " can ")}<em key={turn.tool}>{t(heroTool.wordZh, heroTool.wordEn)}</em>
            </span>
          </h1>
          <div className="intro">
            <p className="lead">
              {t(
                "超多模型任意选择，也支持本地 ComfyUI 工作流",
                "Plenty of models to choose from, plus local ComfyUI workflows",
              )}
            </p>
            <ModelMarquee label={t("可用模型", "Available models")} />
          </div>
          <div className="row hero-get" ref={heroGetRef}>
            {downloads}
            <div className="hero-social">
              <a className="hero-link" href={REPO_LINKS.psGithub} target="_blank" rel="noreferrer">
                <span className="hero-link-icon"><GitHubIcon size={25} /></span>
                <span className="hero-link-copy">
                  <b>
                    <span>GitHub</span>
                    <em className="is-star">
                      <StarIcon size={15} />
                      {stars === null ? "Star" : stars.toLocaleString("en-US")}
                    </em>
                  </b>
                  <small>{t("去 GitHub 点个 Star 支持一下", "Star on GitHub to support us")}</small>
                </span>
              </a>
              <a className="hero-link" href={REPO_LINKS.bilibili} target="_blank" rel="noreferrer">
                <span className="hero-link-icon is-bili"><BilibiliIcon size={24} /></span>
                <span className="hero-link-copy">
                  <b><span>{t("哔哩哔哩", "Bilibili")}</span></b>
                  <small>{t("求关注！求关注！", "Follow on Bilibili!")}</small>
                </span>
              </a>
              <a className="hero-link hero-link-qq" href={REPO_LINKS.qqGroup} target="_blank" rel="noreferrer">
                <span className="hero-link-qr"><QqGroupQr /></span>
                <span className="hero-link-icon is-qq"><QqIcon size={19} /></span>
                <span className="hero-link-copy">
                  <b><span>{t("QQ 交流群", "QQ Group")}</span></b>
                  <small>{t("扫码或点击加群", "Scan or click to join")}</small>
                </span>
              </a>
            </div>
          </div>
          <HeroStage locale={locale} turn={turn} onTool={showTool} />
        </header>

        <section id="comfyui">
          <div>
            <h2>{t("运行 ComfyUI 工作流", "Run ComfyUI workflows")}</h2>
            <p className="say">
              {t(
                "加入输入和输出节点并保存，即可在插件中选择。",
                "Wire in two nodes and save. The workflow joins the plugin's model list.",
              )}
            </p>
          </div>
          <WorkflowDemo locale={locale} />
          <div className="points">
            <div><b>{t("多种输出", "Rich outputs")}</b><span>{t("蒙版、透明图像、多图层和 SVG", "Masks, cutouts, layer stacks and SVG")}</span></div>
            <div><b>{t("自定义选项", "Custom options")}</b><span>{t("在插件中调整工作流参数和多个 LoRA", "Tune workflow settings and multiple LoRAs in the plugin")}</span></div>
            <div><b>{t("模型检查", "Model check")}</b><span>{t("生成前列出缺少的模型", "Checked before every run")}</span></div>
            <div><b>{t("显存适配", "VRAM-aware")}</b><span>{t("根据可用显存选择分辨率", "Picks a resolution that fits")}</span></div>
          </div>
          <div className="links">
            <button type="button" onClick={() => { setCatalogTab("workflows"); setModal("comfy"); }}>{t("内置的 8 个工作流", "8 bundled workflows")}</button>
            <button type="button" onClick={() => { setCatalogTab("nodes"); setModal("comfy"); }}>{t("Henji Bridge 与全部节点", "Henji Bridge and all nodes")}</button>
            <a href={REPO_LINKS.comfyGithub} target="_blank" rel="noreferrer">GitHub</a>
            <a href={REPO_LINKS.comfyRegistry} target="_blank" rel="noreferrer">Comfy Registry</a>
          </div>
        </section>

        <section id="fit">
          <div>
            <h2>{t("自动对齐与校色", "AI edits that fit back in")}</h2>
            <p className="say">{t("置入前校正模型返回图像的位移和色差。", "Corrects drift and color shifts before placing.")}</p>
          </div>
          <FitDemo locale={locale} />
        </section>

        <section id="compare">
          <div><h2>{t("与生成式填充的区别", "How it differs from Generative Fill")}</h2></div>
          <table className="compare">
            <thead><tr><th /><th scope="col">{t("生成式填充", "Generative Fill")}</th><th scope="col">{t("痕迹 AI", "Henji AI")}</th></tr></thead>
            <tbody>
              {compareRows.map(([name, ps, ours]) => (
                <tr key={name}><th scope="row">{name}</th><td>{ps}</td><td>{ours}</td></tr>
              ))}
            </tbody>
          </table>
        </section>

        <section id="installer">
          <div><h2>{t("桌面安装器", "One installer for everything")}</h2></div>
          <div className="inst">
            <ul>
              <li><b>{t("插件", "Plugin")}</b><span>{t("自动检测 Photoshop，支持便携版", "Finds Photoshop on your computer, portable copies included.")}</span></li>
              <li><b>{t("ComfyUI 节点", "ComfyUI nodes")}</b><span>{t("不影响其他节点和 Python 环境", "Adds only its own nodes")}</span></li>
              <li><b>{t("模型", "Models")}</b><span>{t("下载缺少的模型，使用已有模型", "Downloads what's missing, reuses the rest")}</span></li>
            </ul>
            <InstallerShowcase locale={locale} />
          </div>
        </section>

        <span id="download" ref={downloadRef} />
        </div>

        <section className="end">
          <svg className="vista" viewBox="-700 0 2300 900" aria-hidden="true">
            <VistaExtension />
            <Scene mood="dawn" parts={VISTA_PARTS} />
          </svg>
          <h2>{t("下载", "Download")}</h2>
          <p>
            {t("免费开源 · Windows 10/11 (x64) / macOS 13+ (Apple Silicon) · Photoshop 2021 及以上", "Free and open source · Windows 10/11 (x64) / macOS 13+ (Apple Silicon) · Photoshop 2021 or later")}
            <span>v{pluginVersion}{pluginPubDate ? ` · ${pluginPubDate}` : ""}</span>
          </p>
          <div className="row">{downloads}</div>
          <div className="thanks">
            <a href={REPO_LINKS.psGithub} target="_blank" rel="noreferrer"><StarIcon size={16} />{t("点个 Star 支持一下", "Star on GitHub")}</a>
            <a href={REPO_LINKS.bilibili} target="_blank" rel="noreferrer"><BilibiliIcon size={17} />{t("在 B 站关注我", "Follow on Bilibili")}</a>
            <a href={REPO_LINKS.qqGroup} target="_blank" rel="noreferrer"><QqIcon size={16} />{t("加入 QQ 交流群", "Join QQ Group")}</a>
          </div>
          <footer>
            <div>
              <a
                className="wide-only"
                href={visitorOs === "mac" ? pluginLinks.macosArm64.githubUrl : pluginLinks.windowsX64.githubUrl}
                target="_blank"
                rel="noreferrer"
              >
                {visitorOs === "mac" ? t("GitHub 直链 (macOS)", "GitHub Direct (macOS)") : t("GitHub 直链 (Windows)", "GitHub Direct (Windows)")}
              </a>
              <a className="wide-only" href={comfyZipLinks.primaryUrl} target="_blank" rel="noreferrer">{t("ComfyUI 节点", "ComfyUI nodes")}</a>
              <button className="wide-only" type="button" onClick={() => handleCopy("mac-xattr", "xattr -cr /Applications/HenjiAI-PS.app")}>
                {copiedKey === "mac-xattr" ? t("已复制", "Copied") : t("macOS 无法打开？复制解除限制命令", "macOS blocked? Copy unlock command")}
              </button>
              <button type="button" onClick={() => setModal("verify")}>{t("更新日志与 SHA-256", "Release notes & SHA-256")}</button>
              <button type="button" onClick={() => setModal("faq")}>{t("常见问题", "FAQ")}</button>
              <a href={pluginLatest?.releaseUrl ?? REPO_LINKS.psReleases} target="_blank" rel="noreferrer">GitHub Releases</a>
            </div>
            <div>
              <span>© 2026 痕继痕迹 (henjicc)</span>
              <a href={REPO_LINKS.authorHome} target="_blank" rel="noreferrer">{t("作者主页", "Author")}</a>
              <a href={REPO_LINKS.psLicense} target="_blank" rel="noreferrer">GPL-3.0</a>
              <a className="wide-only" href={REPO_LINKS.psBridgeGithub} target="_blank" rel="noreferrer">{t("桥接源码 (MPL-2.0)", "Bridge (MPL-2.0)")}</a>
              <a className="wide-only" href="https://henjicc.com/t/henji-ai-ps/llms.txt" target="_blank" rel="noreferrer">llms.txt</a>
            </div>
          </footer>
        </section>
      </main>
      <ScrollThumb onSeek={seek} />

      {/* On-Demand Modals: ComfyUI Catalog / Verification & Release Notes / FAQ */}
      {modal !== null && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setModal(null);
          }}
        >
          <div className="modal-panel">
            <div className="modal-head">
              {modal === "comfy" ? (
                <div className="modal-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={catalogTab === "workflows"}
                    className={catalogTab === "workflows" ? "modal-tab is-active" : "modal-tab"}
                    onClick={() => setCatalogTab("workflows")}
                  >
                    {pickText(locale, "8 套加速工作流", "8 Curated Workflows")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={catalogTab === "nodes"}
                    className={catalogTab === "nodes" ? "modal-tab is-active" : "modal-tab"}
                    onClick={() => setCatalogTab("nodes")}
                  >
                    {pickText(locale, `${COMFY_NODES.length} 个 V3 节点`, `${COMFY_NODES.length} V3 Nodes`)}
                  </button>
                </div>
              ) : modal === "faq" ? (
                <strong>{pickText(locale, "常见问题", "Frequently Asked Questions")}</strong>
              ) : (
                <strong>
                  {pickText(locale, `v${pluginVersion} 更新日志与 SHA-256 校验`, `v${pluginVersion} Notes & SHA-256`)}
                </strong>
              )}
              <button
                type="button"
                className="modal-close"
                aria-label={pickText(locale, "关闭弹窗", "Close dialog")}
                onClick={() => setModal(null)}
              >
                <X size={15} />
              </button>
            </div>

            <div className="modal-body" data-lenis-prevent>
              {modal === "comfy" && catalogTab === "workflows" && (
                <div className="modal-grid">
                  {BUNDLED_WORKFLOWS.map((wf) => (
                    <div key={wf.id} className="modal-cell">
                      <div className="modal-cell-top">
                        <strong>{wf.name}</strong>
                        <span>{pickText(locale, wf.specZh, wf.specEn)}</span>
                      </div>
                      <p>{pickText(locale, wf.summaryZh, wf.summaryEn)}</p>
                    </div>
                  ))}
                </div>
              )}

              {modal === "comfy" && catalogTab === "nodes" && (
                <div className="modal-grid">
                  {COMFY_NODES.map((node) => (
                    <div key={node.id} className="modal-cell">
                      <div className="modal-cell-top">
                        <strong>{pickText(locale, node.nameZh, node.nameEn)}</strong>
                        <code>{node.id}</code>
                      </div>
                      <p>{pickText(locale, node.summaryZh, node.summaryEn)}</p>
                    </div>
                  ))}
                </div>
              )}

              {modal === "verify" && (
                <div className="modal-verify-stack">
                  <div className="modal-sha-list">
                    {(
                      [
                        [
                          "win-x64",
                          pickText(locale, "Windows 离线安装包 (x64 · .exe)", "Windows Installer (x64 · .exe)"),
                          pluginLinks.windowsX64.sha256,
                        ],
                        [
                          "mac-arm64",
                          pickText(locale, "macOS 安装映像 (Apple Silicon · .dmg)", "macOS Disk Image (Apple Silicon · .dmg)"),
                          pluginLinks.macosArm64.sha256,
                        ],
                      ] as const
                    ).map(([key, label, hash]) => (
                      <div key={key} className="modal-sha-row">
                        <span className="modal-sha-name">{label}</span>
                        {hash ? (
                          <button
                            type="button"
                            className="modal-sha-copy"
                            onClick={() => handleCopy(key, hash)}
                          >
                            <code>{hash.slice(0, 20)}…</code>
                            {copiedKey === key ? <Check size={12} /> : <Copy size={12} />}
                          </button>
                        ) : (
                          <a
                            className="modal-sha-link"
                            href={pluginLatest?.releaseUrl ?? REPO_LINKS.psReleases}
                            target="_blank"
                            rel="noreferrer"
                          >
                            SHA256SUMS.txt ↗
                          </a>
                        )}
                      </div>
                    ))}
                  </div>

                  {pluginLatest?.notes ? (
                    <pre className="modal-notes-pre">{pluginLatest.notes}</pre>
                  ) : (
                    <div className="modal-links-bar">
                      <a href={REPO_LINKS.psChangelog} target="_blank" rel="noreferrer">
                        {pickText(locale, "查看完整 CHANGELOG.md ↗", "View CHANGELOG.md ↗")}
                      </a>
                      <a href={REPO_LINKS.psLicense} target="_blank" rel="noreferrer">
                        GPL-3.0 ↗
                      </a>
                    </div>
                  )}
                </div>
              )}

              {modal === "faq" && (
                <div className="modal-faq-list">
                  {FAQ_ITEMS.map((item) => (
                    <div key={item.qZh} className="modal-faq-item">
                      <strong>{pickText(locale, item.qZh, item.qEn)}</strong>
                      <p>{pickText(locale, item.aZh, item.aEn)}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
