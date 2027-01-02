<div align="center">

<img src="./installer/assets/brand-tile.svg" alt="痕迹 AI · Photoshop 版" width="88" height="88" />

# 痕迹 AI · Photoshop 版

**开源免费的 Adobe Photoshop AI 图像生成与修图工具 · 云端大模型 × ComfyUI 本地工作流**

<p>
  <strong>简体中文</strong> | <a href="README.en.md">English</a>
</p>

<p>
  <a href="https://henjicc.com/t/henji-ai-ps/">访问官网</a> ·
  <a href="#-下载与安装">立即下载</a> ·
  <a href="#-核心功能">核心功能</a> ·
  <a href="#-快速上手">快速上手</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/henjicc/henji-ai-ps/issues">问题反馈</a>
</p>

[![Website](https://img.shields.io/badge/官网-henjicc.com%2Ft%2Fhenji--ai--ps-09A8F7?style=flat-square)](https://henjicc.com/t/henji-ai-ps/)
[![Latest Release](https://img.shields.io/github/v/release/henjicc/henji-ai-ps?style=flat-square&label=最新版本&color=1473E6)](https://github.com/henjicc/henji-ai-ps/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/henjicc/henji-ai-ps/total?style=flat-square&label=下载量)](https://github.com/henjicc/henji-ai-ps/releases)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-22c55e?style=flat-square)](./LICENSE)
[![Bridge: MPL-2.0](https://img.shields.io/badge/原生桥接-henji--ps--bridge-0ea5e9?style=flat-square)](https://github.com/henjicc/henji-ps-bridge)
[![ComfyUI-Henjicc](https://img.shields.io/badge/配套节点-ComfyUI--Henjicc-6366f1?style=flat-square)](https://github.com/henjicc/ComfyUI-Henjicc)
[![Stars](https://img.shields.io/github/stars/henjicc/henji-ai-ps?style=flat-square&label=Stars)](https://github.com/henjicc/henji-ai-ps/stargazers)

</div>

---

**痕迹 AI · Photoshop 版** 是一款免费开源的 Adobe Photoshop AI 图像生成与修图工具。

采用**纯原生 GPU 悬浮窗 + 原生 C++ 桥接插件**架构，无需 WebView2、UXP 与 Creative Cloud 登录，开箱支持 **Photoshop 2021–2026+**；把**文生图、多图参考、选区局部重绘、AI 扩图、消除画笔、超分放大、一键图层拆分与本地 ComfyUI 工作流**融为一体——自带云端 API Key 或使用本机显卡零抽成创作。

---

## ✨ 核心功能

- **纯原生 GPU 悬浮窗 + 悬浮球，零依赖支持 Photoshop 2021–2026+**：
  - 采用纯 Go（MyGo）原生 GPU 界面与轻量桥接插件（`HenjiBridge.8li`），无需 WebView2、UXP 与 Creative Cloud 登录，单进程轻量常驻，兼容官方版与便携版 Photoshop。
  - 自动跟随 Photoshop 四套明暗主题与系统语言，点击面板与输入提示词全程保持 PS 选区蚂蚁线不丢失；支持工作区停靠，以及一键收起为圆形悬浮球贴边待命。
- **统一「创作」面板 · 选区与多画板感知**：
  - 清晰区分当前画板局部编辑与文生图 / 新建画布 / 新建画板，提示词支持 `@` 实时引用选区、参考图、画板与各图层缩略图。
  - 参考图网格支持拖拽外部文件、剪贴板粘贴、拖拽排序与交互式高清灯箱缩放预览。
- **原生多核自动对齐与三阶校色引擎**：
  - 置入画布前通过原生多核管线自动完成图像配准、局部变形补偿、整体色调与局部光影三阶校色及羽化蒙版融合（含扩图专用接缝空间色校）。
  - 宽色域（Adobe RGB / Display P3 / ProPhoto RGB）与 16-bit / CMYK / 灰度文档置入自动转换嵌入 ICC 配置，保真不偏色。
- **专业修图工具箱**：
  - 集成 **AI 扩图**（支持裁剪框外拉、九宫格锚点、多画板适配与自适应高清分条）、**AI 消除画笔**、**智能超分放大**、**一键图层拆分**（原子化整组高速导入）与 **SVG 矢量直接置入**。
- **多云端顶尖模型直连 + 流式提示词润色**：
  - 自带 API Key 直连多家主流云端生图、修图与润色服务商，未配置密钥的服务商自动收纳；支持附带参考画面的流式 AI 提示词润色、可导入导出的提示词预设与一键撤回，无中间加价与抽成。
- **ComfyUI 本地工作流双向联动（Henji Bridge v1）**：
  - 搭配开源配套节点 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)，在 ComfyUI 保存的工作流自动同步至 Photoshop，并按分类自动路由到对应「创作 / 扩图 / 消除 / 放大 / 图层拆分」面板。
  - 支持在创作页增删、切换多个 LoRA，并可用「PS 选项」节点为工作流添加下拉、滑块、开关与文本选项。
  - 支持显存遥测自适应 K 档分辨率、生成前缺模型与缺节点中文预检（附解决办法）和自动释放显存。
- **Windows 桌面安装与模型管家**：
  - 一页式自动扫描官方与便携版 Photoshop，一键安装、升级与无残留卸载；分层深度探测本机 ComfyUI，通过 `extra_model_paths.yaml` 零拷贝复用已有模型，并内置 `comfyui-control` AI 操控 Skill 导出。
  - 内置 8 套主流量化加速工作流模板与魔搭 ModelScope 优先断点续传，支持 Ed25519 签名校验与原地自动更新。

---

## 📥 下载与安装

点击下方链接直接下载最新正式版安装包（无需跳转 Releases 页面），也可前往 [产品官网](https://henjicc.com/t/henji-ai-ps/#download) 或 [GitHub Releases](https://github.com/henjicc/henji-ai-ps/releases/latest) 查看更新说明与 `SHA256SUMS.txt` 校验文件：

| 平台 | 适用环境 | 安装包 | 下载地址 |
| --- | --- | --- | --- |
| **Windows** | Windows 10 / 11（64 位 x64） | `HenjiAI-PS-windows-x64-installer.exe` | [**国内加速直链**](https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/latest/HenjiAI-PS-windows-x64-installer.exe) · [GitHub 直链](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-windows-x64-installer.exe) |
| **macOS** | macOS 13+（Apple Silicon M 系列） | `HenjiAI-PS-macos-arm64.dmg` | [**国内加速直链**](https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/latest/HenjiAI-PS-macos-arm64.dmg) · [GitHub 直链](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-macos-arm64.dmg) |

### 安装说明

- **Windows**：下载并运行 `.exe` 离线安装包即可。安装包内嵌纯原生 GPU 悬浮窗面板、原生桥接插件与 ComfyUI 模型管家，**无需安装 WebView2 或其他浏览器运行库**，开箱即用并支持原地自动更新。完整变更记录见 [CHANGELOG.md](./CHANGELOG.md)。
- **macOS**：打开 `.dmg` 并将 `HenjiAI-PS.app` 拖入「应用程序（Applications）」后打开安装器一键部署。因开源包暂未购买 Apple 开发者公证，首次打开若提示“无法验证开发者/已损坏”，在终端运行 `xattr -cr /Applications/HenjiAI-PS.app` 即可解除隔离并正常使用。

---

## 🚀 快速上手

1. **一键安装**：运行 Windows 安装器（或打开 macOS 应用程序中的 `痕迹 AI - PS 版`），勾选检测到的 Photoshop 实例（也支持拖入便携版目录或快捷方式），按需勾选本机 ComfyUI 一键部署。
2. **打开面板**：重启 Photoshop，点击顶部菜单 **文件 → 自动 → 痕迹 AI** 即可打开悬浮窗；点击窗口右上角收起图标可折叠为悬浮球。
3. **配置创作渠道（二选一或同时启用）**：
   - **云端模型**：点击面板右上角 **设置 (⚙️) → 服务商**，填入对应服务商的 API Key。
   - **本地 ComfyUI**：在桌面安装器中一键部署 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc) 与精选加速工作流，或在插件设置填入 ComfyUI 地址自动同步。

---

## 💻 系统要求

| 项目 | 最低要求 | 推荐配置 |
| --- | --- | --- |
| **操作系统** | Windows 10 / 11（64 位 x64）或 macOS 13+（Apple Silicon） | Windows 11（x64）/ macOS 14+（Apple Silicon） |
| **Adobe Photoshop** | Photoshop 2021（`22.0`）及以上（含官方版与便携版） | Photoshop 2021–2026+ 任意稳定版 |
| **额外运行依赖** | 无（原生 GPU 渲染，无需 WebView2） | 自动保持显卡驱动为常规稳定版 |
| **本地 ComfyUI（可选）** | ComfyUI V3（`comfy_api.latest`）、Python ≥ 3.10 | 搭配 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc) 与桌面模型管家 |

---

## 🧩 配套开源生态

本套件由三个独立开源仓库协同构成：

- **[henji-ai-ps](https://github.com/henjicc/henji-ai-ps)**（`GPL-3.0-only`）：原生 GPU 悬浮窗核心面板、对齐校色引擎、桌面安装与模型管家及产品官网。
- **[henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge)**（`MPL-2.0`）：Photoshop C++ 原生桥接插件（Windows `HenjiBridge.8li` / macOS Universal `HenjiBridge.plugin`），通过本地命名管道 / Unix Socket 与悬浮窗低延迟通信。
- **[ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)**（`MIT`）：ComfyUI V3 双向桥接与多媒体节点套件（13 个核心节点），支持通过安装器、ComfyUI Manager 或 [Comfy Registry](https://registry.comfy.org/zh/publishers/henjicc/nodes/comfyui-henjicc) 安装。

---

## 🛠️ 开发与构建

### 环境要求

- **Node.js** 22.x 与 **pnpm** 9.x
- **Go** 1.27+
- **MSVC（Visual Studio Build Tools）**（Windows）或 **Xcode Command Line Tools**（macOS）：用于编译嵌入式 QuickJS-NG 原生运行时（`henji_qjs.dll` / `libhenji_qjs.dylib`）

> **关于 Adobe Photoshop SDK**：开发、测试或打包本主仓库（悬浮窗界面、业务逻辑与安装器）**无需安装 Adobe Photoshop SDK**，发版与打包会直接复用公开的 [henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge) 预编译桥接包并校验 SHA-256。仅当需要从源码自行重新编译底层 C++ 桥接插件时，受 Adobe SDK 许可协议限制（禁止在公开仓库中再分发 SDK 头文件），请自行从 Adobe 开发者官方渠道获取 Photoshop C++ SDK，并按 `henji-ps-bridge` 仓库 README 配置 `PS_SDK_DIR` 编译。

### 常用命令

```bash
git clone https://github.com/henjicc/henji-ai-ps.git
cd henji-ai-ps
pnpm install

# 悬浮窗无头 TS 宿主与 QuickJS-NG 运行时
MODE=package pnpm companion:build       # 构建无头 TS 宿主包（installer/build/companion-headless）
pnpm qjs:build                          # 构建 QuickJS-NG 原生运行时 DLL（henji_qjs.dll）

# 静态检查、精准测试与版本核验
pnpm typecheck && pnpm lint             # TypeScript 与 ESLint 检查
pnpm test src/path/to/target.spec.ts    # 精准运行目标单测（单次最多 5 个文件）
pnpm release:verify                     # 校验全部版本文件与 CHANGELOG.md 一致性

# 产品官网开发与预渲染构建
pnpm site:dev                           # 启动官网本地预览（端口 5176）
pnpm site:typecheck && pnpm site:build  # 类型检查并静态预渲染构建官网（site/dist/）
```

```bash
# Go 原生悬浮窗与桌面安装器测试（在 installer/ 目录执行）
cd installer
CGO_ENABLED=0 go test -tags mygo_nowebview ./internal/... ./cmd/...
```

### 项目结构

```text
henji-ai-ps/
├── src/                        # 核心业务逻辑（TypeScript strict）
│   ├── companion/              # 无头宿主入口与原生桥接封装
│   ├── core/                   # 图像配准、三阶校色、选区与蒙版核心算法
│   ├── models/                 # 云端图像/润色模型适配层（基于 @henjicc/ai-sdk）
│   ├── features/               # 创作、扩图、消除、放大、拆层与任务队列业务
│   ├── infrastructure/         # ComfyUI 联动、存储、签名更新检测与网络适配
│   ├── photoshop/              # Photoshop 文档、选区与图层操作封装
│   └── webview-bridge/         # 宿主 RPC 协议与状态快照分发
├── installer/                  # Go 原生客户端与桌面安装器（MyGo，零 WebView2）
│   ├── cmd/companion/          # 独立原生 GPU 悬浮窗程序入口
│   ├── internal/nativeui/      # 原生 GPU 面板界面、PS 四套主题、动效与灯箱
│   ├── internal/jsruntime/     # QuickJS-NG 运行时与 Go/C 多核图像算子桥接
│   ├── internal/psbridge/      # Photoshop 原生桥接命名管道客户端与校验清单
│   ├── internal/ui/            # Windows 桌面安装与模型管家界面
│   └── assets/                 # 品牌矢量、8 套 ComfyUI 工作流模板与内置 Skill
├── site/                       # 产品静态预渲染官网（https://henjicc.com/t/henji-ai-ps/）
├── scripts/                    # 版本校验、QuickJS-NG 构建、更新清单签名与镜像同步脚本
└── docs/                       # 工程规范、模型适配资料与架构文档
```

> 仓库协作与工程细则见 [AGENTS.md](./AGENTS.md)、[项目上下文](./docs/rules/project-context.md)、[架构规则](./docs/rules/architecture.md)、[发版与分发规则](./docs/rules/release-and-distribution.md) 及 [ComfyUI 双仓协作规范](./docs/rules/comfyui-co-dev.md)。

---

## ❓ 常见问题

<details>
<summary><strong>支持 macOS 吗？首次打开被拦截怎么办？</strong></summary>

支持 macOS 13 及以上版本的 Apple Silicon（M 系列）芯片设备。打开 `.dmg` 拖入「应用程序」后，如遇系统提示“无法验证开发者”或“已损坏”，在终端执行 `xattr -cr /Applications/HenjiAI-PS.app` 即可解除隔离并打开。

</details>

<details>
<summary><strong>没有独立显卡、不安装 ComfyUI 可以使用吗？</strong></summary>

完全可以。插件内置多家云端生图、局部精修、扩图、消除、放大、拆层与提示词润色服务商，仅填自己的 API Key 即可使用；本地 ComfyUI 为可选免费扩展。

</details>

<details>
<summary><strong>桌面安装器会改动我原有的 ComfyUI 环境吗？</strong></summary>

不会。安装器仅管理 `custom_nodes/ComfyUI-Henjicc` 目录（检测到 `.git` 开发仓自动加锁保护不覆盖），绝不修改 PyTorch、ComfyUI 内核或其他自定义节点，并支持通过 `extra_model_paths.yaml` 零拷贝复用已有模型目录。

</details>

<details>
<summary><strong>API Key 保存在哪里？会经过第三方服务器吗？</strong></summary>

所有云端 API Key 与远程 ComfyUI 凭据均通过操作系统凭据管理器保存在本机，请求从本机直接发送至你选择的服务商或本地 ComfyUI，不经过任何作者中转服务器。

</details>

<details>
<summary><strong>安装完成后在 Photoshop 哪里打开？</strong></summary>

重启 Photoshop 后，在顶部菜单栏点击 **文件 → 自动 → 痕迹 AI** 即可启动或唤醒悬浮窗面板。

</details>

<details>
<summary><strong>遇到闪退或异常时如何查看日志并反馈？</strong></summary>

悬浮窗会自动记录 `companion.log`（运行日志）与 `crash.log`（异常崩溃日志）：Windows 位于 `%APPDATA%\HenjiAI\companion\logs\`，macOS 位于 `~/Library/Application Support/HenjiAI/companion/logs/`。如果是某一条任务出了问题，在「任务」页右击它，选择「复制诊断日志」或「导出诊断日志…」即可（不含 API Key、提示词原文和图片）。提交 [GitHub Issue](https://github.com/henjicc/henji-ai-ps/issues/new/choose) 时可附上相关报错片段（注意隐去个人路径与敏感信息），以便快速定位。

</details>

---

## 📄 许可证与致谢

本项目由 **痕继痕迹 (henjicc)** 开发，采用 [GNU General Public License v3.0](./LICENSE)（`GPL-3.0-only`）开源发布：

- 任何个人或组织均可免费使用本软件（含商业设计、客户项目与其他内容生产）。
- 分发原版或修改版时须继续遵守 GPLv3、提供对应源码并保留版权与许可声明；使用本插件生成或编辑的内容不受 GPLv3 约束（具体使用权取决于所用模型与服务商条款）。
- 独立原生桥接插件源码位于 [henjicc/henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge)（`MPL-2.0`）。
- 完整版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)。
- 参考项目：[PSBananaUXP](https://github.com/LiuYangArt/PSBananaUXP)

---

<div align="center">

如果「痕迹 AI · Photoshop 版」帮到了你，欢迎点一颗 Star 支持开源

**痕迹 AI · 让云端与本地 AI 无缝融入 Photoshop**

</div>
