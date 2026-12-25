<div align="center">

<img src="./installer/assets/brand-tile.svg" alt="痕迹 AI · Photoshop 版" width="84" height="84" />

# 痕迹 AI · Photoshop 版

**云端顶尖大模型 × ComfyUI 本地工作流，无缝融入 Adobe Photoshop**

<p>
  <a href="https://henjihenji.com/t/henji-ai-ps/">访问官网</a> ·
  <a href="#-下载与安装">立即下载</a> ·
  <a href="#-核心功能">核心功能</a> ·
  <a href="#-快速上手">快速上手</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/henjicc/henji-ai-ps/issues">问题反馈</a>
</p>

[![Website](https://img.shields.io/badge/官网-henjihenji.com%2Ft%2Fhenji--ai--ps-09A8F7?style=flat-square)](https://henjihenji.com/t/henji-ai-ps/)
[![Latest Release](https://img.shields.io/github/v/release/henjicc/henji-ai-ps?style=flat-square&label=最新版本&color=1473E6)](https://github.com/henjicc/henji-ai-ps/releases/latest)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-22c55e?style=flat-square)](./LICENSE)
[![Bridge: MPL-2.0](https://img.shields.io/badge/原生桥接-henji--ps--bridge-0ea5e9?style=flat-square)](https://github.com/henjicc/henji-ps-bridge)
[![ComfyUI-Henjicc](https://img.shields.io/badge/配套节点-ComfyUI--Henjicc-6366f1?style=flat-square)](https://github.com/henjicc/ComfyUI-Henjicc)
[![Stars](https://img.shields.io/github/stars/henjicc/henji-ai-ps?style=flat-square&label=Stars)](https://github.com/henjicc/henji-ai-ps/stargazers)

</div>

---

**痕迹 AI · Photoshop 版** 是一款免费开源的 Adobe Photoshop AI 图像生成与修图工具。

采用**独立悬浮窗面板 + 原生 C++ 桥接插件**架构，无需 UXP 与 Creative Cloud 登录即可直接支持 **Photoshop 2021–2026+**；把**文生图、多图参考、选区局部重绘、AI 扩图、消除画笔、超分放大、一键图层拆分与本地 ComfyUI 工作流**融为一体——自带云端 API Key 或使用本机显卡零抽成创作。

---

## ✨ 核心功能

- **独立悬浮窗 + 悬浮球模式，原生支持 Photoshop 2021–2026+**：
  - 通过轻量原生桥接插件（`HenjiBridge.8li`）接入 Photoshop「**文件 → 自动 → 痕迹 AI**」，不依赖 UXP 与 Creative Cloud 登录，支持官方版与便携版。
  - 自动跟随 Photoshop 四套明暗主题与语言，交互时保持 PS 选区蚂蚁线可见，随时可一键收起为圆形悬浮球贴边待命。
- **统一「创作」面板 · 选区与多画板感知**：
  - 清晰区分「编辑当前画板」与「文生图 / 新建画布 / 新建画板」，输入框支持 `@` 无闪烁实时引用选区、参考图、画板与图层缩略图。
  - 内置原分辨率内存烘焙加速的四层自动对齐与三阶色彩矫正引擎，宽色域（Adobe RGB / Display P3 / ProPhoto RGB）与 16-bit / CMYK 文档置入自动保真不偏色。
- **专业修图工具箱**：
  - 集成 **AI 扩图**（支持裁剪框外拉、多画板适配与自适应高清分条）、**AI 消除画笔**、**智能超分放大**、**一键图层拆分**（原子化整组图层快速导入）与 **SVG 矢量直接置入**。
- **多云端模型直连与流式提示词润色**：
  - 自带 API Key 直连多家主流云端生图、修图与润色服务商，未配置密钥的服务商自动收纳；支持附带参考画面的流式 AI 提示词润色，无中间加价与抽成。
- **ComfyUI 本地工作流双向联动（Henji Bridge v1）**：
  - 搭配开源配套节点 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)，在 ComfyUI 保存的工作流自动同步至 Photoshop，并按分类自动路由到对应「创作 / 扩图 / 消除 / 放大 / 图层拆分」工具面板。
  - 支持显存遥测自适应 K 档分辨率、生成前缺模型中文预检与自动释放显存。
- **Windows 桌面安装与模型管家**：
  - 一页式自动扫描官方与便携版 Photoshop，一键安装、升级与无残留卸载；同时支持分层深度探测本机 ComfyUI、零拷贝挂载已有模型目录与一键导出 `comfyui-control` AI 操控 Skill。
  - 内置 8 套主流量化加速工作流模板与魔搭 ModelScope 优先断点续传，支持 Ed25519 签名验证与原地自动更新。

---

## 📥 下载与安装

点击下方链接直接下载最新正式版 Windows 离线安装包，或前往 [产品官网](https://henjihenji.com/t/henji-ai-ps/#download) / [GitHub Releases](https://github.com/henjicc/henji-ai-ps/releases/latest) 查看更新说明与 `SHA256SUMS.txt` 校验文件：

| 平台 | 适用环境 | 安装包 | 下载地址 |
| --- | --- | --- | --- |
| **Windows** | Windows 10 / 11（64 位 x64） | `HenjiAI-PS-windows-x64-installer.exe` | [**国内加速直链**](https://cnb.cool/henjicc/henji-ai-ps/-/releases/download/latest/HenjiAI-PS-windows-x64-installer.exe) · [GitHub 直链](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-windows-x64-installer.exe) |

> 提示：安装包内嵌悬浮窗面板、原生桥接插件与 ComfyUI 节点模型管家，支持原地自动更新。若系统缺少 WebView2 运行库，请先安装 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。完整变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

---

## 🚀 快速上手

1. **一键安装**：运行 `HenjiAI-PS-windows-x64-installer.exe`，勾选检测到的 Photoshop 实例（也可拖入便携版目录或桌面快捷方式），按需勾选本机 ComfyUI 一键部署。
2. **打开面板**：重启 Photoshop，点击顶部菜单 **文件 → 自动 → 痕迹 AI** 即可呼出悬浮窗；点击窗口右上角收起图标可折叠为悬浮球。
3. **配置创作渠道（二选一或同时启用）**：
   - **云端模型**：点击面板右上角 **设置 (⚙️) → 服务商**，填入你所用渠道的 API Key。
   - **本地 ComfyUI**：在桌面安装器中一键部署 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc) 与精选加速工作流，或在插件设置填入 ComfyUI 地址自动同步。

---

## 💻 系统要求

| 项目 | 最低要求 | 推荐配置 |
| --- | --- | --- |
| **操作系统** | Windows 10 / 11（64 位 x64） | Windows 11（64 位 x64） |
| **Adobe Photoshop** | Photoshop 2021（`22.0`）及以上（含官方版与便携版） | Photoshop 2021–2026+ 任意稳定版 |
| **运行依赖** | Microsoft Edge WebView2 Runtime（Win11 自带） | 自动更新至最新 |
| **本地 ComfyUI（可选）** | ComfyUI V3（`comfy_api.latest`）、Python ≥ 3.10 | 搭配 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc) 与桌面模型管家 |

---

## 🧩 配套开源生态

本套件由三个独立开源仓库协同构成：

- **[henji-ai-ps](https://github.com/henjicc/henji-ai-ps)**（`GPL-3.0-only`）：悬浮窗核心面板、对齐校色引擎、桌面安装与模型管家及产品官网。
- **[henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge)**（`MPL-2.0`）：Photoshop C++ 原生桥接插件（`HenjiBridge.8li`），通过本地命名管道与悬浮窗低延迟通信。
- **[ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)**（`MIT`）：ComfyUI V3 双向桥接与多媒体节点套件（12 个核心节点），支持通过安装器、ComfyUI Manager 或 [Comfy Registry](https://registry.comfy.org/zh/publishers/henjicc/nodes/comfyui-henjicc) 安装。

---

## 🛠️ 开发与构建

核心技术栈：Vite 6 + React 19 + TypeScript 5（strict）+ Zustand + Vitest；悬浮窗宿主与桌面安装器位于 [`installer/`](./installer/)（Go 1.27+ / MyGo）；产品静态预渲染官网位于 [`site/`](./site/)。环境要求：Node 22.x、pnpm 9.x、Go 1.27+。

```bash
pnpm install                            # 安装前端依赖
MODE=package pnpm companion:build       # 构建悬浮窗无头 TS 运行时至 installer/build/companion-headless
pnpm qjs:build                          # 使用 MSVC 构建 QuickJS-NG 原生运行时 DLL（henji_qjs.dll）
pnpm typecheck && pnpm lint             # 类型与静态检查
pnpm test src/path/to/target.spec.ts    # 精准单测（单次最多 5 个文件）
pnpm release:verify                     # 校验全部版本文件与 CHANGELOG.md 一致性
pnpm site:dev                           # 启动产品官网本地开发预览
pnpm site:typecheck && pnpm site:build  # 类型检查并静态预渲染构建官网
```

```bash
# 构建悬浮窗宿主与桌面安装器（在 installer/ 目录下执行）
cd installer
go test ./internal/... ./cmd/...
```

> 仓库协作与工程细则见 [AGENTS.md](./AGENTS.md)、[项目上下文](./docs/rules/project-context.md)、[架构规则](./docs/rules/architecture.md)、[发版与分发规则](./docs/rules/release-and-distribution.md) 及 [ComfyUI 双仓协作规范](./docs/rules/comfyui-co-dev.md)。

---

## ❓ 常见问题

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

所有云端 API Key 与远程 ComfyUI 凭据仅保存在本机应用私有数据目录中，请求从本机直接发送至你选择的服务商或本地 ComfyUI，不经过任何作者中转服务器。
</details>

<details>
<summary><strong>安装完成后在 Photoshop 哪里打开？</strong></summary>

重启 Photoshop 后，在顶部菜单栏点击 **文件 → 自动 → 痕迹 AI** 即可启动或唤醒悬浮窗面板。
</details>

---

## 📄 许可证与致谢

本项目由 **痕继痕迹 (henjicc)** 开发，采用 [GNU General Public License v3.0](./LICENSE)（`GPL-3.0-only`）开源发布：

- 任何个人或组织均可免费使用本软件（含商业设计、客户项目与其他内容生产）。
- 分发原版或修改版时须继续遵守 GPLv3、提供对应源码并保留版权与许可声明；使用本插件生成或编辑的内容不受 GPLv3 约束（具体使用权取决于所用模型与服务商条款）。
- 独立原生桥接插件源码位于 [henjicc/henji-ps-bridge](https://github.com/henjicc/henji-ps-bridge)（`MPL-2.0`）。
- 参考项目：[PSBananaUXP](https://github.com/LiuYangArt/PSBananaUXP)

---

<div align="center">

如果「痕迹 AI · Photoshop 版」帮到了你，欢迎点一颗 Star 支持开源

**痕迹 AI · 让云端与本地 AI 无缝融入 Photoshop**

</div>
