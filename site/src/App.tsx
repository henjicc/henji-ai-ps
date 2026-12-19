import { useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Blocks,
  Box,
  CheckCircle2,
  ChevronDown,
  Cpu,
  Download,
  ExternalLink,
  FolderSync,
  Globe,
  HardDriveDownload,
  Layers,
  Lock,
  Moon,
  Palette,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Star,
  Sun,
  Terminal,
  Wand2,
  Zap,
} from "lucide-react";
import { BilibiliIcon, BrandTileSvg } from "./components/BrandMark";
import { StudioMockup } from "./components/StudioMockup";
import {
  BUNDLED_WORKFLOWS,
  COMFY_NODES,
  FAQ_ITEMS,
  pickText,
  type ComfyNodeItem,
  type WorkflowItem,
} from "./data/catalog";
import { persistLocale, resolveInitialLocale, type SiteLocale } from "./i18n/locale";
import {
  FALLBACK_COMFY_LINK,
  FALLBACK_PLUGIN_LINKS,
  FALLBACK_PLUGIN_VERSION,
  REPO_LINKS,
  detectVisitorPlatform,
  fetchLatestComfyRelease,
  fetchLatestPluginRelease,
  type LatestComfyReleaseInfo,
  type LatestPluginReleaseInfo,
} from "./lib/releases";

type Tone = "dark" | "light";
type WfFilter = "all" | WorkflowItem["category"];
type NodeFilter = "all" | ComfyNodeItem["group"];

export function App() {
  // Keep initial render deterministic for post-build SSR prerender (zero hydration mismatch).
  const [locale, setLocale] = useState<SiteLocale>("zh");
  const [tone, setTone] = useState<Tone>("dark");
  const [visitorOs, setVisitorOs] = useState<"win" | "mac">("win");
  const [pluginLatest, setPluginLatest] = useState<LatestPluginReleaseInfo | null>(null);
  const [comfyLatest, setComfyLatest] = useState<LatestComfyReleaseInfo | null>(null);
  const [wfFilter, setWfFilter] = useState<WfFilter>("all");
  const [nodeFilter, setNodeFilter] = useState<NodeFilter>("all");
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  useEffect(() => {
    setLocale(resolveInitialLocale());
    setVisitorOs(detectVisitorPlatform());
    const currentTone = document.documentElement.dataset.tone;
    if (currentTone === "light" || currentTone === "dark") {
      setTone(currentTone);
    }

    const controller = new AbortController();
    void fetchLatestPluginRelease(controller.signal).then((info) => {
      if (info) setPluginLatest(info);
    });
    void fetchLatestComfyRelease(controller.signal).then((info) => {
      if (info) setComfyLatest(info);
    });
    return () => controller.abort();
  }, []);

  const toggleLocale = () => {
    const next: SiteLocale = locale === "zh" ? "en" : "zh";
    setLocale(next);
    persistLocale(next);
    document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
  };

  const toggleTone = () => {
    const next: Tone = tone === "dark" ? "light" : "dark";
    setTone(next);
    document.documentElement.dataset.tone = next;
    try {
      window.localStorage.setItem("henjiPsSiteTone", next);
    } catch {
      // Ignore storage failures.
    }
  };

  const pluginVersion = pluginLatest?.version ?? FALLBACK_PLUGIN_VERSION;
  const pluginLinks = pluginLatest?.links ?? FALLBACK_PLUGIN_LINKS;
  const comfyZipLinks = comfyLatest?.zip ?? FALLBACK_COMFY_LINK;

  const filteredWorkflows = useMemo(
    () =>
      wfFilter === "all"
        ? BUNDLED_WORKFLOWS
        : BUNDLED_WORKFLOWS.filter((w) => w.category === wfFilter),
    [wfFilter],
  );

  const filteredNodes = useMemo(
    () =>
      nodeFilter === "all"
        ? COMFY_NODES
        : COMFY_NODES.filter((n) => n.group === nodeFilter),
    [nodeFilter],
  );

  const features = [
    {
      icon: Wand2,
      title: pickText(locale, "选区感知局部精修", "Selection-Aware Inpainting"),
      desc: pickText(
        locale,
        "自动读取选区尺寸与上下文，支持全图红框参考、四层自动对齐引擎、三阶色彩矫正与无损 sRGB 色彩标记，修图接缝自然无色偏。",
        "Reads selection bounds with full-canvas red-box context, 4-layer auto alignment, photometric color matching, and lossless sRGB tagging.",
      ),
    },
    {
      icon: Sparkles,
      title: pickText(locale, "多云端模型直连 · 流式润色", "Multi-Cloud Direct & Stream Polish"),
      desc: pickText(
        locale,
        "自带 API Key 零中间抽成，覆盖主流云端图像渠道与多端点加速；内置附带参考画面的流式 AI 提示词润色与思考强度调节。",
        "Bring your own API keys with zero markup across major image providers, paired with vision-aware streaming prompt polishing.",
      ),
    },
    {
      icon: Layers,
      title: pickText(locale, "专业修图工具箱与透明/矢量", "Pro Tools, Alpha & SVG Layers"),
      desc: pickText(
        locale,
        "集成 AI 消除画笔、智能超分放大与一键图层拆层；全链路保留透明通道（RGBA），并支持净化后的 SVG 矢量图形直接置入画布。",
        "Built-in erase brush, super-resolution upscaling, layer decomposition, full RGBA preservation, and sanitized SVG placement.",
      ),
    },
    {
      icon: Cpu,
      title: pickText(locale, "ComfyUI 双向深度联动", "Bidirectional ComfyUI Bridge"),
      desc: pickText(
        locale,
        "经 Henji Bridge v1 将本机或局域网 ComfyUI 工作流动态编译进 PS 面板，支持硬件显存遥测自适应 K 档分辨率、缺模型预检与自动释放显存。",
        "Compiles local or LAN ComfyUI workflows into native PS controls with VRAM-adaptive K-tier resolution, preflight checks, and VRAM offload.",
      ),
    },
    {
      icon: Zap,
      title: pickText(locale, "并发任务中心与断点恢复", "Concurrent Tasks & Recovery"),
      desc: pickText(
        locale,
        "编辑、生图、工具与 ComfyUI 统一入队并发执行；支持缓存上限控制、跨会话中断查询恢复，导入失败保留成图无需重复计费。",
        "Unified queue across Edit, Generate, Tools, and ComfyUI with bounded caching, crash recovery polling, and zero duplicate charges on retry.",
      ),
    },
    {
      icon: ShieldCheck,
      title: pickText(locale, "本地加密密钥 · 签名安全更新", "Secure Keys & Signed Updates"),
      desc: pickText(
        locale,
        "API Key 与远程 Token 仅存于 UXP 加密存储（secureStorage），绝不经作者中转；应用与节点更新均经 Ed25519 公钥验签与 SHA-256 校验。",
        "Credentials live strictly in UXP secureStorage with direct host requests; updates use Ed25519 signed manifests and SHA-256 verification.",
      ),
    },
  ];

  const primaryCtaHref =
    visitorOs === "mac" ? pluginLinks.ccx.primaryUrl : pluginLinks.windowsX64.primaryUrl;
  const primaryCtaLabel =
    visitorOs === "mac"
      ? pickText(locale, `下载 macOS 通用包 (.ccx) · v${pluginVersion}`, `Download .ccx for macOS · v${pluginVersion}`)
      : pickText(locale, `下载 Windows 一键安装器 · v${pluginVersion}`, `Download Windows Installer · v${pluginVersion}`);

  return (
    <div className="site-root">
      {/* Top Navigation */}
      <header className="topbar">
        <div className="container topbar-inner">
          <a href="#top" className="brand-link">
            <BrandTileSvg size={30} />
            <div className="brand-text">
              <strong>{pickText(locale, "痕迹 AI · Photoshop 版", "Henji AI · Photoshop")}</strong>
              <span>{pickText(locale, "含 ComfyUI-Henjicc 套件", "with ComfyUI-Henjicc")}</span>
            </div>
          </a>

          <nav className="topnav" aria-label={pickText(locale, "主导航", "Primary navigation")}>
            <a href="#features">{pickText(locale, "插件能力", "Features")}</a>
            <a href="#installer">{pickText(locale, "桌面安装器", "Installer")}</a>
            <a href="#comfyui">{pickText(locale, "ComfyUI 节点", "ComfyUI Nodes")}</a>
            <a href="#download">{pickText(locale, "下载安装", "Download")}</a>
            <a href="#faq">{pickText(locale, "常见问题", "FAQ")}</a>
          </nav>

          <div className="topbar-actions">
            <a
              className="star-pill"
              href={REPO_LINKS.psGithub}
              target="_blank"
              rel="noreferrer"
            >
              <Star size={13} />
              <span>{pickText(locale, "开源免费 · Star", "Open Source · Star")}</span>
              <ArrowUpRight size={13} />
            </a>
            <a
              className="icon-btn"
              href={REPO_LINKS.bilibili}
              target="_blank"
              rel="noreferrer"
              aria-label={pickText(locale, "作者哔哩哔哩主页", "Author Bilibili")}
            >
              <BilibiliIcon size={16} />
            </a>
            <button
              type="button"
              className="icon-btn"
              onClick={toggleLocale}
              aria-label={pickText(locale, "切换英文", "Switch to Chinese")}
            >
              <Globe size={15} />
              <span className="btn-tiny-label">{locale === "zh" ? "EN" : "中"}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={toggleTone}
              aria-label={pickText(locale, "切换浅色或深色主题", "Toggle color theme")}
            >
              {tone === "dark" ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>
        </div>
      </header>

      <main id="top">
        {/* Hero */}
        <section className="hero-section">
          <div className="hero-bg-glow" aria-hidden="true" />
          <div className="container">
            <div className="hero-head">
              <div className="hero-badges">
                <span className="pill pill-accent">
                  {pickText(locale, "开源免费 · GPL-3.0 / MIT", "Open Source · GPL-3.0 / MIT")}
                </span>
                <span className="pill">
                  Photoshop ≥ 26.0 · UXP 5
                </span>
                <span className="pill">
                  {pickText(locale, `当前稳定版 v${pluginVersion}`, `Stable v${pluginVersion}`)}
                </span>
              </div>

              <h1 className="hero-title">
                {pickText(
                  locale,
                  "云端顶尖大模型 × ComfyUI 本地工作流，原生融入 Photoshop",
                  "Cloud AI Models × Local ComfyUI Workflows, Native Inside Photoshop",
                )}
              </h1>

              <p className="hero-subtitle">
                {pickText(
                  locale,
                  "一套面向真实商业修图与视觉创作的开源工作台：在 Photoshop 内完成红框选区局部精修、多云端模型直连与流式提示词润色，并与配套 ComfyUI-Henjicc 节点无缝双向联动，附带 Windows 一键安装器与 11 套加速工作流模板。",
                  "An open-source creative suite built for real Photoshop production: selection-aware editing, multi-cloud direct APIs, streaming prompt polish, bidirectional ComfyUI-Henjicc integration, and a Windows one-click installer with 11 curated accelerated workflows.",
                )}
              </p>

              <div className="hero-ctas">
                <a className="btn btn-primary" href={primaryCtaHref}>
                  <Download size={16} />
                  <span>{primaryCtaLabel}</span>
                </a>
                <a className="btn btn-secondary" href="#comfyui">
                  <Blocks size={16} />
                  <span>{pickText(locale, "探索 ComfyUI-Henjicc 节点", "Explore ComfyUI-Henjicc")}</span>
                </a>
                <a
                  className="btn btn-ghost"
                  href={REPO_LINKS.psGithub}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span>GitHub</span>
                  <ArrowUpRight size={15} />
                </a>
              </div>

              <div className="hero-trust-row">
                <span>
                  <CheckCircle2 size={14} />
                  {pickText(locale, "自带密钥 / 本地显卡零抽成", "BYO API Key & Local GPU, Zero Markup")}
                </span>
                <span>
                  <CheckCircle2 size={14} />
                  {pickText(locale, "Windows 安装器 + macOS .ccx 全支持", "Windows Installer + macOS .ccx")}
                </span>
                <span>
                  <CheckCircle2 size={14} />
                  {pickText(locale, "国内自有加速域签名更新检测", "Signed Domestic Update Feed")}
                </span>
              </div>
            </div>

            <StudioMockup locale={locale} />
          </div>
        </section>

        {/* Photoshop Plugin Features */}
        <section id="features" className="section">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">PHOTOSHOP UXP PLUGIN</span>
              <h2>{pickText(locale, "为 Photoshop 工作流原生打磨的核心能力", "Engineered Specifically for Photoshop Workflows")}</h2>
              <p>
                {pickText(
                  locale,
                  "拒绝套壳网页：贴合 Photoshop 四套原生主题密度，聚焦选区、图层、透明通道、色彩空间与后台并发体验。",
                  "Built for Photoshop density across all four native themes—respecting selections, layer stacks, alpha channels, and sRGB fidelity.",
                )}
              </p>
            </div>

            <div className="feature-grid">
              {features.map((item) => {
                const Icon = item.icon;
                return (
                  <article key={item.title} className="card feature-card">
                    <div className="feature-icon">
                      <Icon size={18} />
                    </div>
                    <h3>{item.title}</h3>
                    <p>{item.desc}</p>
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Desktop Installer & 11 Workflows */}
        <section id="installer" className="section section-alt">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">DESKTOP INSTALLER &amp; MODEL MANAGER</span>
              <h2>
                {pickText(
                  locale,
                  "一键桌面安装器与本地模型管家",
                  "One-Click Desktop Installer & Local Model Manager",
                )}
              </h2>
              <p>
                {pickText(
                  locale,
                  "原生 Go (MyGo) 轻量单文件，零运行库依赖：一次搞定 Photoshop 插件部署、ComfyUI 节点安装、已有权重零拷贝复用与 11 套 2026 主流量化加速工作流。",
                  "A lightweight native Go (MyGo) binary that deploys the PS plugin, installs ComfyUI-Henjicc safely, mounts existing model folders zero-copy, and ships 11 ready-to-run quantized workflows.",
                )}
              </p>
            </div>

            <div className="installer-pillars">
              <div className="card pillar-card">
                <div className="pillar-num">01</div>
                <h3>{pickText(locale, "Photoshop 自动扫描与绿色版兼容", "Auto-Detect Official & Portable PS")}</h3>
                <p>
                  {pickText(
                    locale,
                    "自动发现本机系统安装版、绿色便携版及快捷方式指向的 Photoshop（26.0+），一键清理旧版 .ccx 冲突并按需提权写入插件。",
                    "Detects system and portable Photoshop 26.0+ installations (including .lnk drop), cleans stale .ccx conflicts, and installs cleanly.",
                  )}
                </p>
              </div>
              <div className="card pillar-card">
                <div className="pillar-num">02</div>
                <h3>{pickText(locale, "无侵入 ComfyUI 接入与零拷贝挂盘", "Non-Invasive ComfyUI & Zero-Copy Mount")}</h3>
                <p>
                  {pickText(
                    locale,
                    "支持 ComfyUI 官方桌面端与便携版启动脚本识别；仅管理 ComfyUI-Henjicc 单目录（默认保护 .git 仓），通过 extra_model_paths.yaml 零拷贝复用已有权重。",
                    "Supports ComfyUI Desktop & portable launchers, touches only ComfyUI-Henjicc (protecting .git), and mounts existing weights via extra_model_paths.yaml.",
                  )}
                </p>
              </div>
              <div className="card pillar-card">
                <div className="pillar-num">03</div>
                <h3>{pickText(locale, "魔搭优先断点续传与签名自更新", "ModelScope Resume & Signed Auto-Update")}</h3>
                <p>
                  {pickText(
                    locale,
                    "模型下载默认优先魔搭 ModelScope 与 HF-Mirror 国内高速节点并支持断点续传；软件自身与节点更新均走 Ed25519 签名清单与双次 SHA-256 校验。",
                    "Prioritizes ModelScope and HF-Mirror with HTTP Range resume, while software and node updates verify Ed25519 signatures and double SHA-256.",
                  )}
                </p>
              </div>
            </div>

            <div className="workflow-header">
              <div>
                <h3>{pickText(locale, "内置 11 套精选量化加速工作流模板", "11 Bundled Accelerated Workflow Templates")}</h3>
                <p>
                  {pickText(
                    locale,
                    "自动检测缺漏权重、模糊匹配本机同类量化模型，一键推送至 ComfyUI 并立即可在 Photoshop 面板调用。",
                    "Automatically matches compatible local weights, downloads only missing files, and publishes straight into Photoshop.",
                  )}
                </p>
              </div>
              <div className="filter-pills" role="group" aria-label={pickText(locale, "筛选工作流类型", "Filter workflows")}>
                {(
                  [
                    ["all", pickText(locale, "全部 (11)", "All (11)")],
                    ["generate", pickText(locale, "生图", "Generate")],
                    ["edit", pickText(locale, "编辑", "Edit")],
                    ["utility", pickText(locale, "拆层 / 抠图 / 放大", "Split / Cutout / Upscale")],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={wfFilter === key ? "filter-pill active" : "filter-pill"}
                    onClick={() => setWfFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="workflow-grid">
              {filteredWorkflows.map((wf) => (
                <div key={wf.id} className="wf-card">
                  <div className="wf-top">
                    <strong>{wf.name}</strong>
                    <span className="wf-badge">{pickText(locale, wf.badgeZh, wf.badgeEn)}</span>
                  </div>
                  <p>{pickText(locale, wf.descZh, wf.descEn)}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ComfyUI-Henjicc Dedicated Section */}
        <section id="comfyui" className="section">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">COMFYUI-HENJICC ECOSYSTEM · MIT LICENSE</span>
              <h2>
                {pickText(
                  locale,
                  "配套 ComfyUI-Henjicc 自定义节点套件",
                  "ComfyUI-Henjicc Companion Custom Node Suite",
                )}
              </h2>
              <p>
                {pickText(
                  locale,
                  "面向 ComfyUI V3 协议（Python 3.10+）打造：既是通过 Henji Bridge v1 连接 Photoshop 的双向引擎，也是一套可脱离 PS 独立使用的多媒体素材输入、资源库、提示词助手与音视频效率节点包。",
                  "Built for ComfyUI V3 (Python 3.10+): powers bidirectional Henji Bridge v1 syncing with Photoshop while also standing alone as a complete media library, multi-image routing, prompt assistant, and audio/video utility pack.",
                )}
              </p>
            </div>

            {/* Henji Bridge v1 highlights */}
            <div className="comfy-bridge-banner">
              <div className="comfy-bridge-copy">
                <div className="comfy-tag-row">
                  <span className="pill pill-accent">Henji Bridge v1</span>
                  <span className="pill">ComfyUI Nodes 2.0</span>
                  {comfyLatest?.version && (
                    <span className="pill">
                      {pickText(locale, `节点最新版 v${comfyLatest.version}`, `Node v${comfyLatest.version}`)}
                    </span>
                  )}
                </div>
                <h3>
                  {pickText(
                    locale,
                    "在 ComfyUI 里搭任何生图/修图工作流，保存即自动变成 Photoshop 插件能力",
                    "Build Any Image/Mask/SVG Graph in ComfyUI—Save to Sync Straight Into Photoshop",
                  )}
                </h3>
                <ul className="check-list">
                  <li>
                    <FolderSync size={15} />
                    <span>
                      {pickText(
                        locale,
                        "保存即自动同步：接上 HenjiccLayerInput 与 HenjiccOutput 节点，侧边栏一键同步到 PS 面板，并支持 henjicc_open 深链直达原画布调试。",
                        "Auto-sync on save: drop in HenjiccLayerInput & HenjiccOutput to expose any graph to Photoshop with one-click deep-link editing.",
                      )}
                    </span>
                  </li>
                  <li>
                    <Palette size={15} />
                    <span>
                      {pickText(
                        locale,
                        "内置本地资源库与原生 LoadImage 增强：统一浏览 input / output / temp，支持评分、标签、搜索与音视频预览，删除仅作用于 input 并二次确认。",
                        "Built-in Local Media Library & native LoadImage enhancement across input/output/temp with tags, ratings, and A/V previews.",
                      )}
                    </span>
                  </li>
                  <li>
                    <RefreshCw size={15} />
                    <span>
                      {pickText(
                        locale,
                        "硬件显存遥测与 Preflight 体检：实时回传显存/内存预算自适应分辨率，生成前预检缺失节点与模型并按相似度推荐本机已有权重。",
                        "Hardware telemetry & Preflight checks: adapts resolution to available VRAM/RAM and suggests similar local weights when files differ.",
                      )}
                    </span>
                  </li>
                  <li>
                    <Lock size={15} />
                    <span>
                      {pickText(
                        locale,
                        "安全鉴权与边界防护：本机/局域网防跨站 CSRF，公网/远程强制校验 HENJICC_PS_TOKEN Bearer 凭据；自动拦截视频/音频等非图像工作流误同步。",
                        "Secure bridge boundary: CSRF protection on LAN, mandatory HENJICC_PS_TOKEN Bearer auth remotely, and strict image/mask/SVG sync guard.",
                      )}
                    </span>
                  </li>
                </ul>

                <div className="comfy-links">
                  <a
                    className="btn btn-primary"
                    href={REPO_LINKS.comfyRegistry}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Box size={15} />
                    <span>{pickText(locale, "Comfy Registry 节点商店", "Comfy Registry")}</span>
                    <ExternalLink size={14} />
                  </a>
                  <a
                    className="btn btn-secondary"
                    href={REPO_LINKS.comfyGithub}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>{pickText(locale, "ComfyUI-Henjicc GitHub 仓库", "ComfyUI-Henjicc GitHub")}</span>
                    <ArrowUpRight size={15} />
                  </a>
                </div>
              </div>

              <div className="comfy-install-card">
                <h4>{pickText(locale, "快速安装 ComfyUI-Henjicc", "Install ComfyUI-Henjicc")}</h4>
                <div className="install-method">
                  <span className="method-badge">{pickText(locale, "方式一 · 推荐", "Option 1 · Recommended")}</span>
                  <strong>{pickText(locale, "通过 ComfyUI Manager 安装", "Via ComfyUI Manager")}</strong>
                  <p>
                    {pickText(
                      locale,
                      "在 Manager 搜索 comfyui-henjicc 或拖入工作流后点击「安装缺失节点」，安装完成后重启 ComfyUI。",
                      "Search comfyui-henjicc in ComfyUI Manager (or Install Missing Custom Nodes), then restart ComfyUI.",
                    )}
                  </p>
                </div>
                <div className="install-method">
                  <span className="method-badge">{pickText(locale, "方式二 · 一键", "Option 2 · One-Click")}</span>
                  <strong>{pickText(locale, "使用痕迹 AI 桌面安装器", "Via Henji AI Desktop Installer")}</strong>
                  <p>
                    {pickText(
                      locale,
                      "打开安装器「ComfyUI 接入」页自动识别目录，走签名校验清单一键部署或升级节点。",
                      "Open the ComfyUI tab in the desktop installer to verify and install/update with SHA-256 integrity.",
                    )}
                  </p>
                </div>
                <div className="install-method">
                  <span className="method-badge">{pickText(locale, "方式三 · 手动", "Option 3 · Manual")}</span>
                  <strong>Git Clone / Release ZIP</strong>
                  <pre className="code-snippet">
                    <code>git clone https://github.com/henjicc/ComfyUI-Henjicc.git custom_nodes/ComfyUI-Henjicc</code>
                  </pre>
                  <div className="inline-links">
                    <a href={comfyZipLinks.primaryUrl}>
                      <HardDriveDownload size={14} />
                      <span>
                        {comfyZipLinks.cnbUrl
                          ? pickText(locale, "国内高速下载 ZIP", "Download ZIP (Mirror)")
                          : pickText(locale, "下载最新 Release ZIP", "Download Latest ZIP")}
                      </span>
                    </a>
                    {comfyZipLinks.cnbUrl && (
                      <a href={comfyZipLinks.githubUrl} target="_blank" rel="noreferrer">
                        GitHub ZIP
                      </a>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* 12 Core V3 Nodes */}
            <div className="workflow-header">
              <div>
                <h3>{pickText(locale, "全部 12 个核心 V3 节点一览", "All 12 Core ComfyUI V3 Nodes")}</h3>
                <p>
                  {pickText(
                    locale,
                    "中英文界面跟随 ComfyUI 语言设置（分类显示“痕继痕迹”或“Henjicc”），内部 ID 保持稳定兼容。",
                    "Follows ComfyUI locale (category “Henjicc” / “痕继痕迹”) with stable internal node IDs.",
                  )}
                </p>
              </div>
              <div className="filter-pills" role="group" aria-label={pickText(locale, "筛选节点类别", "Filter nodes")}>
                {(
                  [
                    ["all", pickText(locale, "全部 (12)", "All (12)")],
                    ["bridge", pickText(locale, "PS 桥接 (2)", "PS Bridge (2)")],
                    ["media", pickText(locale, "素材与多图 (4)", "Media & Refs (4)")],
                    ["prompt", pickText(locale, "本地提示词 (2)", "Prompt AI (2)")],
                    ["video_audio", pickText(locale, "H3 视频与音频 (4)", "Video & Audio (4)")],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={nodeFilter === key ? "filter-pill active" : "filter-pill"}
                    onClick={() => setNodeFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="node-grid">
              {filteredNodes.map((node) => (
                <article key={node.id} className="node-card">
                  <div className="node-head">
                    <strong>{pickText(locale, node.nameZh, node.nameEn)}</strong>
                    <code>{node.id}</code>
                  </div>
                  <p>{pickText(locale, node.descZh, node.descEn)}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* Download Matrix */}
        <section id="download" className="section section-alt">
          <div className="container">
            <div className="section-head">
              <span className="eyebrow">DOWNLOAD &amp; SYSTEM REQUIREMENTS</span>
              <h2>{pickText(locale, "立即获取最新版本", "Download the Latest Release")}</h2>
              <p>
                {pickText(
                  locale,
                  `当前稳定版：痕迹 AI · Photoshop 版 v${pluginVersion}${comfyLatest?.version ? ` · ComfyUI-Henjicc v${comfyLatest.version}` : ""}。所有发布包均附带 SHA256SUMS.txt 完整性校验与 Ed25519 签名清单。`,
                  `Latest stable: Henji AI for Photoshop v${pluginVersion}${comfyLatest?.version ? ` · ComfyUI-Henjicc v${comfyLatest.version}` : ""}. All builds ship with SHA256SUMS.txt and Ed25519 signed update manifests.`,
                )}
              </p>
            </div>

            <div className="download-grid">
              {/* Card 1: Windows One-Click Installer */}
              <article className={visitorOs === "win" ? "card dl-card dl-card-highlight" : "card dl-card"}>
                <div className="dl-top">
                  <span className="dl-os">Windows 10 / 11</span>
                  {visitorOs === "win" && (
                    <span className="pill pill-accent">{pickText(locale, "推荐当前系统", "Recommended")}</span>
                  )}
                </div>
                <h3>{pickText(locale, "桌面一键安装器 + 模型管家", "Desktop Installer & Model Manager")}</h3>
                <p>
                  {pickText(
                    locale,
                    "包含最新版 Photoshop 插件、ComfyUI-Henjicc 节点一键部署、11 套精选量化工作流与模型断点续传下载器，支持官方版与绿色版 Photoshop。",
                    "Bundles the PS plugin, ComfyUI-Henjicc installer, 11 curated workflows, and resumable model downloader for official & portable Photoshop.",
                  )}
                </p>
                <div className="dl-actions">
                  <a className="btn btn-primary btn-full" href={pluginLinks.windowsX64.primaryUrl}>
                    <Download size={15} />
                    <span>
                      {pluginLinks.windowsX64.cnbUrl
                        ? pickText(locale, "Windows x64 安装器（国内高速）", "Windows x64 Installer (Mirror)")
                        : pickText(locale, "下载 Windows x64 安装器", "Download Windows x64 Installer")}
                    </span>
                  </a>
                  <div className="dl-sub-links">
                    <a href={pluginLinks.windowsArm64.primaryUrl}>Windows ARM64</a>
                    {pluginLinks.windowsX64.cnbUrl && (
                      <a href={pluginLinks.windowsX64.githubUrl} target="_blank" rel="noreferrer">
                        GitHub Direct
                      </a>
                    )}
                    <a href={REPO_LINKS.psReleases} target="_blank" rel="noreferrer">
                      SHA256SUMS &amp; Releases
                    </a>
                  </div>
                </div>
              </article>

              {/* Card 2: Universal CCX / macOS */}
              <article className={visitorOs === "mac" ? "card dl-card dl-card-highlight" : "card dl-card"}>
                <div className="dl-top">
                  <span className="dl-os">macOS &amp; Windows</span>
                  {visitorOs === "mac" && (
                    <span className="pill pill-accent">{pickText(locale, "推荐当前系统", "Recommended")}</span>
                  )}
                </div>
                <h3>{pickText(locale, "Photoshop 通用插件包 (.ccx)", "Universal Photoshop Package (.ccx)")}</h3>
                <p>
                  {pickText(
                    locale,
                    "适用于 macOS（Apple Silicon / Intel）与偏好 Creative Cloud 原生安装的 Windows 用户，双击 .ccx 即可安装；另提供 .zip 手动部署包。",
                    "For macOS (Apple Silicon / Intel) and Windows users preferring native Creative Cloud installation. Double-click .ccx or extract .zip manually.",
                  )}
                </p>
                <div className="dl-actions">
                  <a className="btn btn-primary btn-full" href={pluginLinks.ccx.primaryUrl}>
                    <Download size={15} />
                    <span>
                      {pluginLinks.ccx.cnbUrl
                        ? pickText(locale, "下载 .ccx 插件包（国内高速）", "Download .ccx Package (Mirror)")
                        : pickText(locale, "下载通用 .ccx 插件包", "Download Universal .ccx")}
                    </span>
                  </a>
                  <div className="dl-sub-links">
                    <a href={pluginLinks.zip.primaryUrl}>
                      {pickText(locale, "手动部署 .zip", "Manual .zip")}
                    </a>
                    {pluginLinks.ccx.cnbUrl && (
                      <a href={pluginLinks.ccx.githubUrl} target="_blank" rel="noreferrer">
                        GitHub Direct
                      </a>
                    )}
                    <a href={REPO_LINKS.psChangelog} target="_blank" rel="noreferrer">
                      {pickText(locale, "更新日志", "Changelog")}
                    </a>
                  </div>
                </div>
              </article>

              {/* Card 3: ComfyUI-Henjicc */}
              <article className="card dl-card">
                <div className="dl-top">
                  <span className="dl-os">ComfyUI V3 · Python 3.10+</span>
                  <span className="pill">MIT</span>
                </div>
                <h3>{pickText(locale, "ComfyUI-Henjicc 自定义节点", "ComfyUI-Henjicc Node Pack")}</h3>
                <p>
                  {pickText(
                    locale,
                    "包含全部 12 个 V3 节点、Henji Bridge v1 双向协议与本地资源库扩展。推荐经 ComfyUI Manager 安装，或下载纯净 Release ZIP 解压至 custom_nodes/。",
                    "Includes all 12 V3 nodes, Henji Bridge v1 protocol, and Local Media Library. Install via ComfyUI Manager or extract the clean Release ZIP.",
                  )}
                </p>
                <div className="dl-actions">
                  <a className="btn btn-secondary btn-full" href={comfyZipLinks.primaryUrl}>
                    <Terminal size={15} />
                    <span>
                      {comfyZipLinks.cnbUrl
                        ? pickText(locale, "下载节点 ZIP（国内高速）", "Download Node ZIP (Mirror)")
                        : pickText(locale, "下载 ComfyUI-Henjicc.zip", "Download ComfyUI-Henjicc.zip")}
                    </span>
                  </a>
                  <div className="dl-sub-links">
                    <a href={REPO_LINKS.comfyRegistry} target="_blank" rel="noreferrer">
                      Comfy Registry
                    </a>
                    <a href={REPO_LINKS.comfyReleases} target="_blank" rel="noreferrer">
                      GitHub Releases
                    </a>
                    <a href={REPO_LINKS.comfyChangelog} target="_blank" rel="noreferrer">
                      {pickText(locale, "节点日志", "Node Changelog")}
                    </a>
                  </div>
                </div>
              </article>
            </div>

            {/* Requirements summary */}
            <div className="req-strip">
              <div>
                <span>Photoshop</span>
                <strong>{pickText(locale, "Adobe Photoshop 26.0.0 及以上（UXP 5）", "Adobe Photoshop 26.0.0+ (UXP 5)")}</strong>
              </div>
              <div>
                <span>{pickText(locale, "操作系统", "OS")}</span>
                <strong>Windows 10/11 (x64 / ARM64) · macOS</strong>
              </div>
              <div>
                <span>ComfyUI ({pickText(locale, "可选", "Optional")})</span>
                <strong>{pickText(locale, "ComfyUI V3 (comfy_api.latest) · Python ≥ 3.10", "ComfyUI V3 (comfy_api.latest) · Python ≥ 3.10")}</strong>
              </div>
              <div>
                <span>{pickText(locale, "更新清单", "Signed Feeds")}</span>
                <strong>Ed25519 · SHA-256 · HTTPS</strong>
              </div>
            </div>
          </div>
        </section>

        {/* FAQ */}
        <section id="faq" className="section">
          <div className="container container-narrow">
            <div className="section-head">
              <span className="eyebrow">FAQ</span>
              <h2>{pickText(locale, "常见问题", "Frequently Asked Questions")}</h2>
            </div>

            <div className="faq-list">
              {FAQ_ITEMS.map((item, idx) => {
                const isOpen = openFaq === idx;
                return (
                  <div key={item.qZh} className={isOpen ? "faq-item open" : "faq-item"}>
                    <button
                      type="button"
                      className="faq-trigger"
                      aria-expanded={isOpen}
                      onClick={() => setOpenFaq(isOpen ? null : idx)}
                    >
                      <span>{pickText(locale, item.qZh, item.qEn)}</span>
                      <ChevronDown size={16} className="faq-chevron" />
                    </button>
                    {isOpen && (
                      <div className="faq-body">
                        <p>{pickText(locale, item.aZh, item.aEn)}</p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      </main>

      {/* Footer with ICP Filing */}
      <footer className="site-footer">
        <div className="container footer-inner">
          <div className="footer-brand">
            <BrandTileSvg size={22} />
            <span>
              {pickText(
                locale,
                "痕迹 AI · Photoshop 版（GPL-3.0） & ComfyUI-Henjicc（MIT）",
                "Henji AI for Photoshop (GPL-3.0) & ComfyUI-Henjicc (MIT)",
              )}
            </span>
          </div>

          <div className="footer-links">
            <a href={REPO_LINKS.authorHome} target="_blank" rel="noreferrer">
              {pickText(locale, "痕继痕迹主页", "Author Home")}
            </a>
            <a href={REPO_LINKS.bilibili} target="_blank" rel="noreferrer">
              {pickText(locale, "哔哩哔哩", "Bilibili")}
            </a>
            <a href={REPO_LINKS.psGithub} target="_blank" rel="noreferrer">
              henji-ai-ps
            </a>
            <a href={REPO_LINKS.comfyGithub} target="_blank" rel="noreferrer">
              ComfyUI-Henjicc
            </a>
            <a href="/t/henji-ai-ps/llms.txt" target="_blank" rel="noreferrer">
              llms.txt
            </a>
          </div>
        </div>

        <div className="container footer-icp">
          <span>© 2026 痕继痕迹 (henjicc)</span>
          <a href={REPO_LINKS.icpUrl} target="_blank" rel="noreferrer">
            {REPO_LINKS.icpLabel}
          </a>
        </div>
      </footer>
    </div>
  );
}
