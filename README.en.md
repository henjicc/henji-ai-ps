<div align="center">

<img src="./installer/assets/brand-tile.svg" alt="Henji AI for Photoshop" width="88" height="88" />

# Henji AI for Photoshop

**Free, Open-Source AI Image Generation & Retouching for Adobe Photoshop · Cloud Models × Local ComfyUI**

<p>
  <a href="README.md">简体中文</a> | <strong>English</strong>
</p>

<p>
  <a href="https://henjicc.com/t/henji-ai-ps/?lang=en">Website</a> ·
  <a href="#-download-and-installation">Download</a> ·
  <a href="#-key-features">Features</a> ·
  <a href="#-quick-start">Quick Start</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/henjicc/henji-ai-ps/issues">Issues</a>
</p>

[![Website](https://img.shields.io/badge/Website-henjicc.com%2Ft%2Fhenji--ai--ps-09A8F7?style=flat-square)](https://henjicc.com/t/henji-ai-ps/?lang=en)
[![Latest Release](https://img.shields.io/github/v/release/henjicc/henji-ai-ps?style=flat-square&label=Latest%20Release&color=1473E6)](https://github.com/henjicc/henji-ai-ps/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/henjicc/henji-ai-ps/total?style=flat-square&label=Downloads)](https://github.com/henjicc/henji-ai-ps/releases)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-22c55e?style=flat-square)](./LICENSE)
[![Native Bridge: MPL-2.0](https://img.shields.io/badge/Native%20Bridge-henji--ps--bridge-0ea5e9?style=flat-square)](https://github.com/henjicc/henji-ps-bridge)
[![ComfyUI Nodes: MIT](https://img.shields.io/badge/ComfyUI%20Nodes-ComfyUI--Henjicc-6366f1?style=flat-square)](https://github.com/henjicc/ComfyUI-Henjicc)
[![Stars](https://img.shields.io/github/stars/henjicc/henji-ai-ps?style=flat-square&label=Stars)](https://github.com/henjicc/henji-ai-ps/stargazers)

</div>

---

**Henji AI for Photoshop** (痕迹 AI · Photoshop 版) is a free, open-source AI image generation and retouching suite built for Adobe Photoshop.

Powered by a **pure native GPU floating panel + native C++ bridge plugin**, it works out of the box on **Photoshop 2021–2026+** without WebView2, UXP, or Creative Cloud sign-in. Bring together **text-to-image, multi-reference editing, selection inpainting, AI outpaint, erase brush, smart upscaling, one-click layer decomposition, and local ComfyUI workflows**—using your own cloud API keys or local GPU with zero markup.

---

## ✨ Key Features

- **Native GPU Floating Panel + Orb Mode for Photoshop 2021–2026+**:
  - Built with pure Go (MyGo) GPU rendering and a lightweight native bridge (`HenjiBridge.8li`)—no WebView2, UXP, or Creative Cloud sign-in required. Runs as a single low-memory process across both official and portable Photoshop builds.
  - Automatically syncs with Photoshop's four brightness themes and UI language, keeps selection marching ants visible while you click or type in the panel, supports workspace docking, and collapses into a floating orb with one click.
- **Unified Create Panel with Selection & Artboard Awareness**:
  - Clearly separates in-place canvas/selection editing from text-to-image, new canvas, and new artboard outputs. Type `@` in the prompt box to reference the active selection, reference images, artboards, or individual layers with live thumbnails.
  - Reference grid supports external file drag-and-drop, clipboard image paste, drag-to-reorder, and an interactive high-resolution GPU lightbox.
- **Multi-Core Native Auto-Alignment & 3-Stage Color Correction**:
  - Automatically aligns shifted or warped AI outputs, corrects global tone and local lighting (including dedicated spatial seam harmonization for outpainting), and creates editable feathered masks before placement.
  - Preserves color fidelity across wide-gamut (Adobe RGB / Display P3 / ProPhoto RGB), 16-bit, CMYK, and grayscale documents via automatic ICC profile conversion.
- **Professional Retouching Toolbox**:
  - Includes **AI Outpaint** (crop-tool drag expansion, 9-point anchor grid, artboard support, and adaptive HD strip stitching), **AI Erase Brush**, **Smart Upscale**, **Layer Decomposition** (fast atomic layer-group import), and **direct SVG vector placement**.
- **Direct Multi-Provider Cloud APIs + Streaming Prompt Polish**:
  - Bring your own API keys for leading cloud image generation, editing, and prompt-polishing providers—zero subscriptions or markups. Supports reference-aware streaming prompt refinement and importable prompt presets, both with one-click undo.
- **Two-Way Local ComfyUI Integration (Henji Bridge v1)**:
  - Pair with our open-source node pack [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc): wire input/output nodes, save a workflow, and it appears automatically in the matching Photoshop tool (`Create / Outpaint / Erase / Upscale / Layer Decomposition`).
  - Add, remove, and switch multiple LoRAs right in the Create tab, and expose custom dropdowns, sliders, toggles, or text fields with the PS Option node.
  - Features VRAM-aware K-tier resolution selection, preflight checks for missing models and nodes with suggested fixes, and automatic VRAM release.
- **Windows Desktop Installer & Local Model Manager**:
  - Detects installed and portable Photoshop instances in one click for clean install, upgrade, and uninstall; discovers local ComfyUI setups, mounts existing weight folders zero-copy via `extra_model_paths.yaml`, and exports the `comfyui-control` AI agent skill.
  - Bundles 8 curated quantized acceleration workflows with resumable downloads, Ed25519 signed update manifests, and in-place self-updates.

---

## 📥 Download and Installation

Click a direct link below to download the latest stable installer without leaving this page, or visit the [official website](https://henjicc.com/t/henji-ai-ps/?lang=en#download) / [GitHub Releases](https://github.com/henjicc/henji-ai-ps/releases/latest) for release notes and `SHA256SUMS.txt`:

| Platform | Requirements | Installer | Download |
| --- | --- | --- | --- |
| **Windows** | Windows 10 / 11 (64-bit x64) | `HenjiAI-PS-windows-x64-installer.exe` | [**GitHub Direct**](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-windows-x64-installer.exe) · [China Mirror Direct](https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/latest/HenjiAI-PS-windows-x64-installer.exe) |
| **macOS** | macOS 13+ (Apple Silicon) | `HenjiAI-PS-macos-arm64.dmg` | [**GitHub Direct**](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-macos-arm64.dmg) · [China Mirror Direct](https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/latest/HenjiAI-PS-macos-arm64.dmg) |

### Installation Notes

- **Windows**: Download and run the `.exe` offline installer. It bundles the pure native GPU floating panel, native bridge plugin, and ComfyUI model manager—**no WebView2 or extra browser runtime needed**, ready out of the box with in-place auto-updates. See [CHANGELOG.md](./CHANGELOG.md) for the full release history.
- **macOS**: Open the `.dmg`, drag `HenjiAI-PS.app` to Applications, and run the installer to deploy the bridge & floating panel in one click. Because this open-source build is ad-hoc signed without Apple notarization, if Gatekeeper blocks first launch, run `xattr -cr /Applications/HenjiAI-PS.app` in Terminal.

---

## 🚀 Quick Start

1. **One-Click Install**: Run the Windows installer (or open `Henji AI - PS` from Applications on macOS), select your detected Photoshop installation(s) (or drag in a portable folder / shortcut), and optionally enable one-click local ComfyUI setup.
2. **Open the Panel**: Restart Photoshop and click **File → Automate → Henji AI** to open the floating panel; click the collapse button in the top-right corner to fold it into a floating orb.
3. **Choose Your Backend (Cloud, Local, or Both)**:
   - **Cloud Models**: Open **Settings (⚙️) → Providers** in the panel and enter your API keys.
   - **Local ComfyUI**: Install [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc) and curated workflows from the desktop installer, or enter your ComfyUI server URL in plugin settings to sync workflows automatically.

---

## 💻 System Requirements

| Component | Minimum | Recommended |
| --- | --- | --- |
| **OS** | Windows 10 / 11 (64-bit x64) or macOS 13+ (Apple Silicon) | Windows 11 (x64) / macOS 14+ (Apple Silicon) |
| **Adobe Photoshop** | Photoshop 2021 (`22.0`) or later (official & portable) | Any stable Photoshop 2021–2026+ release |
| **Extra Runtime** | None (native GPU UI, zero WebView2 dependency) | Up-to-date standard graphics driver |
| **Local ComfyUI (Optional)** | ComfyUI V3 (`comfy_api.latest`), Python ≥ 3.10 | Paired with [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc) & Desktop Model Manager |

---

## 🧩 Open-Source Ecosystem

This suite is built across three open-source repositories:

- **[henji-ai-ps](https://github.com/henjicc/henji-ai-ps)** (`GPL-3.0-only`): Native GPU floating panel, alignment & color-correction engine, desktop installer & model manager, and official website.
- **[henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge)** (`MPL-2.0`): Native C++ Photoshop bridge plugin (Windows `HenjiBridge.8li` / macOS Universal `HenjiBridge.plugin`) communicating over a low-latency local named pipe / Unix domain socket.
- **[ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)** (`MIT`): ComfyUI V3 two-way bridge and multimedia node suite (13 nodes), installable via the desktop installer, ComfyUI Manager, or [Comfy Registry](https://registry.comfy.org/zh/publishers/henjicc/nodes/comfyui-henjicc).

---

## 🛠️ Development and Build

### Prerequisites

- **Node.js** 22.x and **pnpm** 9.x
- **Go** 1.27+
- **MSVC (Build Tools for Visual Studio)** on Windows or **Xcode Command Line Tools** on macOS: required to build the embedded QuickJS-NG native runtime (`henji_qjs.dll` / `libhenji_qjs.dylib`)

> **Note on Adobe Photoshop SDK**: Developing, testing, or packaging this main repository (native panel, business logic, and installer) does **not** require the Adobe Photoshop SDK—builds download and SHA-256-verify the prebuilt bridge artifacts from [henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge) Releases. Because Adobe's SDK license prohibits redistributing SDK headers in public repositories, you only need to download the official Adobe Photoshop C++ SDK from Adobe's developer portal and set `PS_SDK_DIR` (as documented in `henji-ps-bridge`) if you want to compile the native C++ bridge itself from source.

### Common Commands

```bash
git clone https://github.com/henjicc/henji-ai-ps.git
cd henji-ai-ps
pnpm install

# Headless Companion TS host bundle & QuickJS-NG native runtime
MODE=package pnpm companion:build       # Build headless TS host bundle (installer/build/companion-headless)
pnpm qjs:build                          # Build QuickJS-NG native runtime DLL (henji_qjs.dll)

# Static checks, targeted tests, and release verification
pnpm typecheck && pnpm lint             # TypeScript & ESLint checks
pnpm test src/path/to/target.spec.ts    # Targeted unit tests (up to 5 spec files per run)
pnpm release:verify                     # Verify version sync across manifests and CHANGELOG.md

# Official website dev & prerendered build
pnpm site:dev                           # Local website preview (port 5176)
pnpm site:typecheck && pnpm site:build  # Typecheck and prerender static site (site/dist/)
```

```bash
# Go native companion & desktop installer tests (run inside installer/)
cd installer
CGO_ENABLED=0 go test -tags mygo_nowebview ./internal/... ./cmd/...
```

### Project Structure

```text
henji-ai-ps/
├── src/                        # Core business logic (TypeScript strict)
│   ├── companion/              # Headless host entry & native runtime bindings
│   ├── core/                   # Registration, 3-stage color correction, mask & selection algorithms
│   ├── models/                 # Cloud image & prompt-polish model adapters (@henjicc/ai-sdk)
│   ├── features/               # Create, outpaint, erase, upscale, layer split & task queue
│   ├── infrastructure/         # ComfyUI integration, storage, signed updater & networking
│   ├── photoshop/              # Photoshop document, selection & layer wrappers
│   └── webview-bridge/         # Host RPC protocol & snapshot dispatch
├── installer/                  # Go native client & desktop installer (MyGo, zero WebView2)
│   ├── cmd/companion/          # Standalone native GPU floating panel binary
│   ├── internal/nativeui/      # Native GPU views, 4 PS themes, motion & lightbox
│   ├── internal/jsruntime/     # QuickJS-NG engine & native Go/C multi-core CV operators
│   ├── internal/psbridge/      # Named-pipe Photoshop bridge client & verified manifest
│   ├── internal/ui/            # Windows desktop installer & local model manager UI
│   └── assets/                 # Brand vectors, 8 ComfyUI workflow templates & bundled Skill
├── site/                       # Prerendered static product website (https://henjicc.com/t/henji-ai-ps/)
├── scripts/                    # Release verification, QuickJS-NG build, manifest signing & mirror sync
└── docs/                       # Engineering rules, model specs, and architecture documentation
```

---

## ❓ FAQ

<details>
<summary><strong>Is macOS supported? What if Gatekeeper blocks the app on first launch?</strong></summary>

Yes—macOS 13+ on Apple Silicon (M-series) is supported. Drag `HenjiAI-PS.app` from the `.dmg` into Applications; if macOS warns that the app is damaged or from an unidentified developer, run `xattr -cr /Applications/HenjiAI-PS.app` in Terminal.

</details>

<details>
<summary><strong>Can I use it without a dedicated GPU or ComfyUI?</strong></summary>

Yes. Connect your own API keys for cloud image generation, inpainting, outpainting, erase, upscale, layer decomposition, and streaming prompt polish right away. Local ComfyUI is completely optional.

</details>

<details>
<summary><strong>Will the desktop installer modify my existing ComfyUI environment?</strong></summary>

No. It only manages `custom_nodes/ComfyUI-Henjicc` (automatically protecting `.git` checkouts) and never touches PyTorch, ComfyUI core, or other custom nodes. Existing weight folders are mounted zero-copy via `extra_model_paths.yaml`.

</details>

<details>
<summary><strong>Where are API keys stored? Does traffic pass through a proxy server?</strong></summary>

All cloud API keys and remote ComfyUI tokens are stored locally via the OS credential manager. Requests go directly from your machine to your chosen provider or local ComfyUI—never through an author-operated relay.

</details>

<details>
<summary><strong>Where do I open the plugin in Photoshop after installing?</strong></summary>

Restart Photoshop and choose **File → Automate → Henji AI** from the top menu bar to open or summon the floating panel.

</details>

<details>
<summary><strong>Where can I find logs when reporting a bug or crash?</strong></summary>

If a specific task went wrong, right-click it in the Tasks tab and choose **Copy diagnostic log** or **Export diagnostic log…** (API keys, prompt text, and images are not included). The companion panel automatically writes `companion.log` and `crash.log` to `%APPDATA%\HenjiAI\companion\logs\` on Windows or `~/Library/Application Support/HenjiAI/companion/logs/` on macOS. Attaching relevant excerpts (with any personal paths or secrets removed) to a [GitHub Issue](https://github.com/henjicc/henji-ai-ps/issues/new/choose) helps diagnose issues quickly.

</details>

---

## 📄 License & Acknowledgments

Developed by **henjicc** and released under the [GNU General Public License v3.0](./LICENSE) (`GPL-3.0-only`):

- Free for personal and commercial design work, client projects, and content production.
- Redistributions of original or modified versions must remain under GPLv3 with source code and license notices preserved. Artwork generated or edited with the plugin is not covered by GPLv3 (refer to the terms of the AI model or provider you use).
- Standalone native bridge plugin source: [henjicc/henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge) (`MPL-2.0`).
- Full release history: [CHANGELOG.md](./CHANGELOG.md).
- Reference project: [PSBananaUXP](https://github.com/LiuYangArt/PSBananaUXP)

---

<div align="center">

If Henji AI for Photoshop helps your workflow, please consider giving it a Star

**Henji AI · Cloud Models & Local ComfyUI, Native in Photoshop**

</div>
