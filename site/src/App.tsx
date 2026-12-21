import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  Globe,
  Moon,
  Sun,
  X,
} from "lucide-react";
import {
  AppleIcon,
  BilibiliIcon,
  BrandTileSvg,
  GitHubIcon,
  WindowsIcon,
} from "./components/BrandMark";
import { CanvasEditScene } from "./components/CanvasEditScene";
import { CloudPolishScene } from "./components/CloudPolishScene";
import { ComfyScene } from "./components/ComfyScene";
import { InstallerShowcase } from "./components/InstallerShowcase";
import { PhotoshopShowcase } from "./components/PhotoshopShowcase";
import {
  BUNDLED_WORKFLOWS,
  COMFY_NODES,
  FAQ_ITEMS,
  pickText,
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
  formatBytes,
  type LatestComfyReleaseInfo,
  type LatestPluginReleaseInfo,
} from "./lib/releases";

type Tone = "dark" | "light";
type ModalKind = "comfy" | "verify" | "faq" | null;

const TOTAL_SCENES = 5;
const WHEEL_NOTCH_COOLDOWN_MS = 110;
const TRACKPAD_ACTIVE_COOLDOWN_MS = 140;
const TRACKPAD_INERTIA_COOLDOWN_MS = 260;
const TRACKPAD_THRESHOLD = 48;

const SCENE_IDS = ["top", "features", "cloud", "comfyui", "download"] as const;

function sceneIndexFromHash(rawHash: string): number | null {
  const hash = rawHash.replace(/^#/, "").trim().toLowerCase();
  if (!hash || hash === "top") return 0;
  if (hash === "features" || hash === "edit") return 1;
  if (hash === "cloud" || hash === "polish") return 2;
  if (hash === "comfyui") return 3;
  if (hash === "download" || hash === "installer" || hash === "faq") return 4;
  return null;
}

function sceneStateClass(index: number, current: number): string {
  if (index === current) return "is-active";
  return index < current ? "is-above" : "is-below";
}

function formatShortDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return match ? match[1] : null;
}

export function App() {
  // Deterministic SSR initial state (zh / dark / win / scene 0) for zero hydration mismatch.
  const [locale, setLocale] = useState<SiteLocale>("zh");
  const [tone, setTone] = useState<Tone>("dark");
  const [visitorOs, setVisitorOs] = useState<"win" | "mac">("win");
  const [current, setCurrent] = useState(0);
  const [pluginLatest, setPluginLatest] = useState<LatestPluginReleaseInfo | null>(null);
  const [comfyLatest, setComfyLatest] = useState<LatestComfyReleaseInfo | null>(null);
  const [modal, setModal] = useState<ModalKind>(null);
  const [catalogTab, setCatalogTab] = useState<"workflows" | "nodes">("workflows");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const currentRef = useRef(0);
  const sceneRefs = useRef<Array<HTMLElement | null>>([]);
  const lastStepTimeRef = useRef(0);
  const wheelAccumRef = useRef(0);
  const wheelPrevAbsRef = useRef(0);
  const wheelResetRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);

  useEffect(() => {
    currentRef.current = current;
  }, [current]);

  const goTo = useCallback((target: number) => {
    const clamped = Math.max(0, Math.min(TOTAL_SCENES - 1, target));
    if (clamped === currentRef.current) return;
    currentRef.current = clamped;
    setCurrent(clamped);
    const activeEl = sceneRefs.current[clamped];
    if (activeEl) activeEl.scrollTop = 0;
  }, []);

  const stepScene = useCallback(
    (delta: 1 | -1, minIntervalMs: number) => {
      const now = performance.now();
      if (now - lastStepTimeRef.current < minIntervalMs) return false;
      const target = currentRef.current + delta;
      if (target < 0 || target >= TOTAL_SCENES) return false;
      lastStepTimeRef.current = now;
      wheelAccumRef.current = 0;
      goTo(target);
      return true;
    },
    [goTo],
  );

  // Sync client locale, OS, theme, URL hash anchor, and dynamic release feeds after hydration.
  useEffect(() => {
    const initialLocale = resolveInitialLocale();
    setLocale(initialLocale);
    document.documentElement.lang = initialLocale === "zh" ? "zh-CN" : "en";
    document.title =
      initialLocale === "zh"
        ? "痕迹 AI · Photoshop 版 — 云端大模型与 ComfyUI，原生融入 Photoshop"
        : "Henji AI for Photoshop — Cloud AI & Local ComfyUI, Native in Photoshop";
    setVisitorOs(detectVisitorPlatform());

    const currentTone = document.documentElement.dataset.tone;
    if (currentTone === "light" || currentTone === "dark") {
      setTone(currentTone);
    }

    const hashIdx = sceneIndexFromHash(window.location.hash);
    if (hashIdx !== null && hashIdx !== 0) {
      currentRef.current = hashIdx;
      setCurrent(hashIdx);
    }

    const onHashChange = () => {
      const nextIdx = sceneIndexFromHash(window.location.hash);
      if (nextIdx !== null) goTo(nextIdx);
    };
    window.addEventListener("hashchange", onHashChange);

    const controller = new AbortController();
    void fetchLatestPluginRelease(controller.signal).then((info) => {
      if (info && !controller.signal.aborted) setPluginLatest(info);
    });
    void fetchLatestComfyRelease(controller.signal).then((info) => {
      if (info && !controller.signal.aborted) setComfyLatest(info);
    });

    return () => {
      window.removeEventListener("hashchange", onHashChange);
      controller.abort();
    };
  }, [goTo]);

  // Crisp wheel / trackpad / keyboard / touch paging with inner-scroll guard.
  useEffect(() => {
    if (modal !== null) {
      const onEsc = (e: KeyboardEvent) => {
        if (e.key === "Escape") setModal(null);
      };
      window.addEventListener("keydown", onEsc);
      return () => window.removeEventListener("keydown", onEsc);
    }

    const canActiveLayerScroll = (direction: 1 | -1): boolean => {
      const layer = sceneRefs.current[currentRef.current];
      if (!layer) return false;
      if (layer.scrollHeight <= layer.clientHeight + 2) return false;
      if (direction > 0) {
        return layer.scrollTop + layer.clientHeight < layer.scrollHeight - 2;
      }
      return layer.scrollTop > 2;
    };

    const onWheel = (event: WheelEvent) => {
      const rawY = event.deltaY;
      if (rawY === 0) return;
      const direction: 1 | -1 = rawY > 0 ? 1 : -1;

      if (canActiveLayerScroll(direction)) return;
      event.preventDefault();

      const absY = Math.abs(rawY);
      if (
        (wheelAccumRef.current > 0 && rawY < 0) ||
        (wheelAccumRef.current < 0 && rawY > 0)
      ) {
        wheelAccumRef.current = 0;
      }

      if (wheelResetRef.current !== null) window.clearTimeout(wheelResetRef.current);
      wheelResetRef.current = window.setTimeout(() => {
        wheelAccumRef.current = 0;
        wheelPrevAbsRef.current = 0;
      }, 150);

      const isDiscreteWheel = event.deltaMode !== 0 || absY >= 80;
      if (isDiscreteWheel) {
        stepScene(direction, WHEEL_NOTCH_COOLDOWN_MS);
        wheelPrevAbsRef.current = absY;
        return;
      }

      wheelAccumRef.current += rawY;
      const isAccelerating = absY >= wheelPrevAbsRef.current * 0.85;
      wheelPrevAbsRef.current = absY;

      if (Math.abs(wheelAccumRef.current) >= TRACKPAD_THRESHOLD) {
        const cooldown = isAccelerating
          ? TRACKPAD_ACTIVE_COOLDOWN_MS
          : TRACKPAD_INERTIA_COOLDOWN_MS;
        stepScene(wheelAccumRef.current > 0 ? 1 : -1, cooldown);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      const isInteractive = tag === "BUTTON" || tag === "A" || tag === "INPUT";
      if (event.key === "ArrowDown" || event.key === "PageDown") {
        event.preventDefault();
        stepScene(1, WHEEL_NOTCH_COOLDOWN_MS);
      } else if (event.key === " " && !isInteractive) {
        event.preventDefault();
        stepScene(1, WHEEL_NOTCH_COOLDOWN_MS);
      } else if (event.key === "ArrowUp" || event.key === "PageUp") {
        event.preventDefault();
        stepScene(-1, WHEEL_NOTCH_COOLDOWN_MS);
      } else if (event.key === "Home") {
        event.preventDefault();
        goTo(0);
      } else if (event.key === "End") {
        event.preventDefault();
        goTo(TOTAL_SCENES - 1);
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      touchStartYRef.current = event.touches[0]?.clientY ?? null;
    };

    const onTouchEnd = (event: TouchEvent) => {
      const startY = touchStartYRef.current;
      touchStartYRef.current = null;
      if (startY === null) return;
      const endY = event.changedTouches[0]?.clientY ?? startY;
      const dy = startY - endY;
      if (Math.abs(dy) > 42) {
        const direction: 1 | -1 = dy > 0 ? 1 : -1;
        if (!canActiveLayerScroll(direction)) {
          stepScene(direction, TRACKPAD_ACTIVE_COOLDOWN_MS);
        }
      }
    };

    window.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });

    return () => {
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEnd);
      if (wheelResetRef.current !== null) window.clearTimeout(wheelResetRef.current);
    };
  }, [goTo, modal, stepScene]);

  const toggleLocale = () => {
    const next: SiteLocale = locale === "zh" ? "en" : "zh";
    setLocale(next);
    persistLocale(next);
    document.documentElement.lang = next === "zh" ? "zh-CN" : "en";
    document.title =
      next === "zh"
        ? "痕迹 AI · Photoshop 版 — 云端大模型与 ComfyUI，原生融入 Photoshop"
        : "Henji AI for Photoshop — Cloud AI & Local ComfyUI, Native in Photoshop";
  };

  const toggleTone = () => {
    const next: Tone = tone === "dark" ? "light" : "dark";
    setTone(next);
    document.documentElement.dataset.tone = next;
    try {
      window.localStorage.setItem("henjiPsSiteTone", next);
    } catch {
      // Ignore storage access errors.
    }
  };

  const handleCopy = (key: string, value: string) => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopiedKey(key);
        window.setTimeout(() => {
          setCopiedKey((prev) => (prev === key ? null : prev));
        }, 1800);
      })
      .catch(() => {});
  };

  const pluginVersion = pluginLatest?.version ?? FALLBACK_PLUGIN_VERSION;
  const pluginPubDate = formatShortDate(pluginLatest?.pubDate);
  const pluginLinks = pluginLatest?.links ?? FALLBACK_PLUGIN_LINKS;
  const comfyZipLinks = comfyLatest?.zip ?? FALLBACK_COMFY_LINK;
  const winUniversalSize = formatBytes(pluginLinks.windowsUniversal.sizeBytes);
  const macosArm64Size = formatBytes(pluginLinks.macosArm64.sizeBytes);

  const chapterLabels = [
    pickText(locale, "概览", "Overview"),
    pickText(locale, "画布编辑", "Canvas"),
    pickText(locale, "云端润色", "Cloud AI"),
    "ComfyUI",
    pickText(locale, "安装下载", "Download"),
  ];

  const progressPct = ((current + 1) / TOTAL_SCENES) * 100;

  return (
    <div className="deck-shell">
      {/* Ultra-Light Minimal TopBar */}
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-left">
            <a
              href={REPO_LINKS.authorHome}
              className="tool-btn tool-btn-icon"
              aria-label={pickText(locale, "返回痕继痕迹主页", "Back to henjihenji.com")}
              title={pickText(locale, "返回主页", "Home")}
            >
              <ArrowLeft size={13} />
            </a>
            <button
              type="button"
              className="brand-btn"
              onClick={() => goTo(0)}
            >
              <BrandTileSvg size={20} />
              <span className="brand-name">
                {pickText(locale, "痕迹 AI · Photoshop 版", "Henji AI · Photoshop")}
              </span>
            </button>
          </div>

          <div className="topbar-actions">
            <button
              type="button"
              className="tool-btn"
              onClick={toggleLocale}
              aria-label={pickText(locale, "Switch to English", "切换到中文")}
            >
              <Globe size={13} />
              <span>{locale === "zh" ? "EN" : "中"}</span>
            </button>
            <button
              type="button"
              className="tool-btn tool-btn-icon"
              onClick={toggleTone}
              aria-label={pickText(locale, "切换明暗主题", "Toggle theme")}
            >
              {tone === "dark" ? <Sun size={13} /> : <Moon size={13} />}
            </button>
            <a
              className="tool-btn tool-btn-icon"
              href={REPO_LINKS.bilibili}
              target="_blank"
              rel="noreferrer"
              aria-label={pickText(locale, "哔哩哔哩主页", "Bilibili")}
            >
              <BilibiliIcon size={13} />
            </a>
            <a
              className="tool-btn tool-btn-icon"
              href={REPO_LINKS.psGithub}
              target="_blank"
              rel="noreferrer"
              aria-label="GitHub"
            >
              <GitHubIcon size={13} />
            </a>
          </div>
        </div>

        <div className="mobile-progress" aria-hidden="true">
          <div style={{ width: `${progressPct.toFixed(2)}%` }} />
        </div>
      </header>

      {/* Main 5-Scene Layered Deck */}
      <main className="deck-stage">
        <div className="edge-dots" role="tablist" aria-label={pickText(locale, "页面切换", "Slide navigation")}>
          {chapterLabels.map((label, idx) => (
            <button
              key={label}
              type="button"
              role="tab"
              aria-selected={current === idx}
              aria-label={label}
              title={label}
              className={current === idx ? "edge-dot is-active" : "edge-dot"}
              onClick={() => goTo(idx)}
            />
          ))}
        </div>

        {/* Scene 0: Clean Hero + Spacious 1:1 Photoshop & 痕迹AI Stage */}
        <section
          id={SCENE_IDS[0]}
          ref={(el) => { sceneRefs.current[0] = el; }}
          className={`scene-layer ${sceneStateClass(0, current)}`}
          aria-hidden={current !== 0}
        >
          <div className="scene-inner scene-hero-inner">
            <div className="scene-copy hero-copy-clean">
              <h1 className="hero-h1">
                {pickText(
                  locale,
                  "云端大模型与 ComfyUI，原生融入 Photoshop",
                  "Cloud AI & Local ComfyUI, Native in Photoshop",
                )}
              </h1>

              <p className="hero-lead">
                {pickText(
                  locale,
                  "开源免费，自带密钥与本地显卡零抽成。",
                  "Free & open source. Bring your own keys or local GPU.",
                )}
              </p>

              <div className="hero-actions">
                <a
                  className={visitorOs === "win" ? "btn btn-primary" : "btn btn-secondary"}
                  href={pluginLinks.windowsUniversal.primaryUrl}
                >
                  <WindowsIcon size={15} />
                  <span>{pickText(locale, "下载 Windows 版", "Download for Windows")}</span>
                </a>
                <a
                  className={visitorOs === "mac" ? "btn btn-primary" : "btn btn-secondary"}
                  href={pluginLinks.macosArm64.primaryUrl}
                >
                  <AppleIcon size={15} />
                  <span>{pickText(locale, "下载 macOS (Apple Silicon)", "macOS (Apple Silicon)")}</span>
                </a>
              </div>
            </div>

            <div className="scene-visual hero-stage-wrap">
              <PhotoshopShowcase locale={locale} />
            </div>
          </div>
        </section>

        {/* Scene 1: Canvas Editing & Multi-Artboards (#features) */}
        <section
          id={SCENE_IDS[1]}
          ref={(el) => { sceneRefs.current[1] = el; }}
          className={`scene-layer ${sceneStateClass(1, current)}`}
          aria-hidden={current !== 1}
        >
          <div className="scene-inner">
            <CanvasEditScene locale={locale} />
          </div>
        </section>

        {/* Scene 2: Multi-Cloud Providers & Live Streaming Prompt Polish (#cloud) */}
        <section
          id={SCENE_IDS[2]}
          ref={(el) => { sceneRefs.current[2] = el; }}
          className={`scene-layer ${sceneStateClass(2, current)}`}
          aria-hidden={current !== 2}
        >
          <div className="scene-inner scene-centered">
            <div className="scene-copy centered-copy">
              <h2 className="scene-h2">
                {pickText(locale, "主流云端直连，边看图边润色", "Direct Cloud APIs & Vision Polish")}
              </h2>
              <p className="scene-sub">
                {pickText(
                  locale,
                  "自带密钥存于本机加密存储，零中间抽成。",
                  "Bring your own API keys in local secureStorage—zero markup.",
                )}
              </p>
            </div>

            <div className="scene-visual cloud-visual-wrap">
              <CloudPolishScene locale={locale} tone={tone} active={current === 2} />
            </div>
          </div>
        </section>

        {/* Scene 3: Local ComfyUI Integration (#comfyui) */}
        <section
          id={SCENE_IDS[3]}
          ref={(el) => { sceneRefs.current[3] = el; }}
          className={`scene-layer ${sceneStateClass(3, current)}`}
          aria-hidden={current !== 3}
        >
          <div className="scene-inner">
            <ComfyScene
              locale={locale}
              comfyZipLinks={comfyZipLinks}
              onOpenCatalog={(tab) => {
                setCatalogTab(tab);
                setModal("comfy");
              }}
            />
          </div>
        </section>

        {/* Scene 4: Desktop Installer & Download (#download) */}
        <section
          id={SCENE_IDS[4]}
          ref={(el) => { sceneRefs.current[4] = el; }}
          className={`scene-layer ${sceneStateClass(4, current)}`}
          aria-hidden={current !== 4}
        >
          <div className="scene-inner scene-dl-inner">
            <div className="scene-copy dl-top-copy">
              <h2 className="scene-h2">
                {pickText(locale, "一键安装，自动更新，免费开源", "Install, Auto-Update, Free & Open Source")}
              </h2>
              <p className="scene-sub dl-meta-line">
                <span className="mono">v{pluginVersion}</span>
                {pluginPubDate && (
                  <>
                    <span className="meta-dot">·</span>
                    <span className="mono">{pluginPubDate}</span>
                  </>
                )}
                <span className="meta-dot">·</span>
                <span>Photoshop 2026 (27.0)+</span>
                <span className="meta-dot">·</span>
                <span>GPL-3.0</span>
              </p>
            </div>

            <div className="scene-visual dl-split-grid">
              {/* Left: 1:1 High-Fidelity Go MyGo Desktop Installer */}
              <InstallerShowcase locale={locale} version={pluginVersion} />

              {/* Right: Clean OS Download Cards + Lightweight Utility Actions */}
              <div className="dl-cards-col">
                <article className={visitorOs === "win" ? "dl-card is-primary" : "dl-card"}>
                  <div className="dl-card-head">
                    <span className="dl-os-ic"><WindowsIcon size={20} /></span>
                    <div className="dl-card-info">
                      <h3>Windows</h3>
                      <span>{pickText(locale, "通用离线安装包 · 自动适配 x64 / ARM64", "Universal Offline Installer · Auto x64 / ARM64")}</span>
                    </div>
                  </div>
                  <div className="dl-card-foot">
                    <a
                      className={visitorOs === "win" ? "btn btn-primary btn-full" : "btn btn-secondary btn-full"}
                      href={pluginLinks.windowsUniversal.primaryUrl}
                    >
                      <Download size={14} />
                      <span>
                        {pluginLinks.windowsUniversal.cnbUrl
                          ? pickText(locale, "下载通用安装包（国内高速）", "Universal Installer (Mirror)")
                          : pickText(locale, "下载 Windows 通用安装包 (.exe)", "Download Windows Installer")}
                      </span>
                      {winUniversalSize && <em className="btn-size">{winUniversalSize}</em>}
                    </a>
                    <div className="dl-links-row">
                      <a href={pluginLinks.windowsX64.primaryUrl}>x64 (.exe)</a>
                      <a href={pluginLinks.windowsArm64.primaryUrl}>ARM64 (.exe)</a>
                      <a href={pluginLinks.ccx.primaryUrl}>.ccx</a>
                      <a href={pluginLinks.zip.primaryUrl}>{pickText(locale, "手动 .zip", "Manual .zip")}</a>
                      {pluginLinks.windowsUniversal.cnbUrl && (
                        <a href={pluginLinks.windowsUniversal.githubUrl} target="_blank" rel="noreferrer">
                          GitHub
                        </a>
                      )}
                    </div>
                  </div>
                </article>

                <article className={visitorOs === "mac" ? "dl-card is-primary" : "dl-card"}>
                  <div className="dl-card-head">
                    <span className="dl-os-ic"><AppleIcon size={20} /></span>
                    <div className="dl-card-info">
                      <h3>macOS</h3>
                      <span>{pickText(locale, "Apple Silicon (M 系列) · 安装与模型管家 (.dmg)", "Apple Silicon (M-Series) · Installer & Manager (.dmg)")}</span>
                    </div>
                  </div>
                  <div className="dl-card-foot">
                    <a
                      className={visitorOs === "mac" ? "btn btn-primary btn-full" : "btn btn-secondary btn-full"}
                      href={pluginLinks.macosArm64.primaryUrl}
                    >
                      <Download size={14} />
                      <span>
                        {pluginLinks.macosArm64.cnbUrl
                          ? pickText(locale, "下载 Apple Silicon（国内高速）", "Apple Silicon .dmg (Mirror)")
                          : pickText(locale, "下载 macOS 安装包 (.dmg)", "Download macOS (.dmg)")}
                      </span>
                      {macosArm64Size && <em className="btn-size">{macosArm64Size}</em>}
                    </a>
                    <div className="dl-links-row">
                      <a href={pluginLinks.ccx.primaryUrl}>{pickText(locale, "通用 .ccx", "Universal .ccx")}</a>
                      <a href={pluginLinks.zip.primaryUrl}>{pickText(locale, "手动 .zip", "Manual .zip")}</a>
                      {pluginLinks.macosArm64.cnbUrl && (
                        <a href={pluginLinks.macosArm64.githubUrl} target="_blank" rel="noreferrer">
                          GitHub
                        </a>
                      )}
                      <a href={comfyZipLinks.primaryUrl}>{pickText(locale, "ComfyUI 节点", "ComfyUI ZIP")}</a>
                    </div>
                    <div className="dl-mac-tip">
                      <span>{pickText(locale, "首次打开提示：", "First launch:")}</span>
                      <button
                        type="button"
                        className="dl-mac-cmd"
                        onClick={() => handleCopy("mac-xattr", "xattr -cr /Applications/HenjiAI-PS.app")}
                        title={pickText(locale, "复制终端放行命令（或右键应用选择打开）", "Copy Terminal command (or right-click → Open)")}
                      >
                        <code>xattr -cr /Applications/HenjiAI-PS.app</code>
                        {copiedKey === "mac-xattr" ? <Check size={11} /> : <Copy size={11} />}
                      </button>
                    </div>
                  </div>
                </article>

                <div className="dl-util-row">
                  <button type="button" className="dl-util-btn" onClick={() => setModal("verify")}>
                    {pickText(locale, "更新日志与 SHA-256", "Release Notes & SHA-256")}
                  </button>
                  <span className="meta-dot" aria-hidden="true">·</span>
                  <button type="button" className="dl-util-btn" onClick={() => setModal("faq")}>
                    {pickText(locale, "常见问题", "FAQ")}
                  </button>
                  <span className="meta-dot" aria-hidden="true">·</span>
                  <a href={pluginLatest?.releaseUrl ?? REPO_LINKS.psReleases} target="_blank" rel="noreferrer">
                    Releases ↗
                  </a>
                </div>
              </div>
            </div>

            <div className="closing-legal">
              <span>© 2026 痕继痕迹 (henjicc)</span>
              <span className="meta-dot">·</span>
              <a href={REPO_LINKS.icpUrl} target="_blank" rel="noreferrer">
                {REPO_LINKS.icpLabel}
              </a>
              <span className="meta-dot">·</span>
              <a href="/t/henji-ai-ps/llms.txt" target="_blank" rel="noreferrer">
                llms.txt
              </a>
            </div>
          </div>
        </section>
      </main>

      {/* Light Desktop Bottom 5-Chapter Bar */}
      <footer className="deck-footer">
        <nav className="chapter-nav" aria-label={pickText(locale, "章节导航", "Chapters")}>
          <div className="chapter-track" aria-hidden="true">
            <div
              className="chapter-indicator"
              style={{
                width: `${100 / TOTAL_SCENES}%`,
                transform: `translate3d(${current * 100}%, 0, 0)`,
              }}
            />
          </div>

          {chapterLabels.map((label, idx) => {
            const isCurrent = idx === current;
            return (
              <button
                key={label}
                type="button"
                className={isCurrent ? "chapter-tab is-current" : "chapter-tab"}
                aria-current={isCurrent ? "page" : undefined}
                onClick={() => goTo(idx)}
              >
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
      </footer>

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
                    {pickText(locale, "12 个 V3 节点", "12 V3 Nodes")}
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

            <div className="modal-body">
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
                          "win-universal",
                          pickText(locale, "Windows 通用安装包 (.exe)", "Windows Universal (.exe)"),
                          pluginLinks.windowsUniversal.sha256,
                        ],
                        [
                          "mac-arm64",
                          pickText(locale, "macOS Apple Silicon (.dmg)", "macOS Apple Silicon (.dmg)"),
                          pluginLinks.macosArm64.sha256,
                        ],
                        ["win-x64", "Windows x64 (.exe)", pluginLinks.windowsX64.sha256],
                        ["win-arm64", "Windows ARM64 (.exe)", pluginLinks.windowsArm64.sha256],
                        ["ccx", pickText(locale, "Photoshop 通用包 (.ccx)", "Photoshop Universal (.ccx)"), pluginLinks.ccx.sha256],
                        ["zip", pickText(locale, "手动部署包 (.zip)", "Manual Package (.zip)"), pluginLinks.zip.sha256],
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
    </div>
  );
}
