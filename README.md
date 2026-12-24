<div align="center">

<img src="./installer/assets/brand-tile.svg" alt="痕迹 AI · Photoshop 版" width="76" height="76" />

# 痕迹 AI · Photoshop 版

**云端顶尖大模型 × ComfyUI 本地工作流，原生融入 Adobe Photoshop**

[产品官网与下载](https://henjihenji.com/t/henji-ai-ps/) · [ComfyUI 节点专题](https://henjihenji.com/t/henji-ai-ps/#comfyui) · [安装下载](#下载与安装) · [快速上手](#快速上手) · [开发与构建](#开发与构建) · [常见问题](#常见问题)

[![Website](https://img.shields.io/badge/官网-henjihenji.com%2Ft%2Fhenji--ai--ps-09A8F7?style=flat-square)](https://henjihenji.com/t/henji-ai-ps/)
[![Latest Release](https://img.shields.io/github/v/release/henjicc/henji-ai-ps?style=flat-square&label=Latest&color=1473E6)](https://github.com/henjicc/henji-ai-ps/releases)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-22c55e?style=flat-square)](./LICENSE)
[![ComfyUI-Henjicc](https://img.shields.io/badge/配套节点-ComfyUI--Henjicc-6366f1?style=flat-square)](https://github.com/henjicc/ComfyUI-Henjicc)

</div>

---

## 核心特性

- **双形态支持 Photoshop 2021–2026+**：提供 **外部悬浮窗版**（支持 Photoshop 2021 / `22.0` 及以上，不依赖 UXP 与 Creative Cloud 登录）与 **UXP 原生面板版**（支持 Photoshop 2026 / `27.0` 及以上），桌面安装器按版本给出推荐默认项并支持自由切换。
- **统一「创作」面板 · 选区与多画板感知**：将文生图、多图参考与选区局部精修融为一体，支持 `@` 引用选区/参考图/画板/图层、全图红框上下文参考、原分辨率内存烘焙加速四层自动对齐与三阶色彩矫正，以及宽色域无偏色置入，结果自然回填新图层。
- **多云端模型直连与智能提示词润色**：自带 API Key 直连主流云端生图、修图与润色大模型，未配置密钥的服务商自动收纳；内置附带参考画面的流式 AI 提示词润色，零中间抽成。
- **专业修图工具箱**：集成 **AI 扩图**（支持裁剪外拉与自适应高清分条）、**AI 消除**、**智能超分放大** 与 **一键图层拆分**，全链路保留透明通道（RGBA）并支持净化后的 SVG 矢量图形直接置入。
- **ComfyUI 本地工作流双向联动（Henji Bridge v1）**：搭配开源配套节点 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)，在 ComfyUI 中保存的图像/遮罩/SVG 工作流自动同步至 Photoshop 面板，支持硬件显存遥测自适应 K 档分辨率、生成前缺模型中文预检与自动释放显存。
- **Windows & macOS（Apple Silicon）桌面安装与模型管家**：Windows 提供离线双架构合一包（自动适配 x64 / ARM64），macOS 提供 Apple Silicon（M 系列芯片）标准 `.dmg` 安装包；支持一键原地自动更新、自动识别官方与便携版 Photoshop 一键部署，自动识别 ComfyUI 目录并零拷贝挂载已有权重，内置 8 套主流量化加速工作流与魔搭 ModelScope 优先断点续传。
- **隐私安全与签名更新**：所有 API Key 与远程 ComfyUI 凭据仅存于本机安全存储（UXP 版存于 Photoshop 插件私有存储，悬浮窗版存于操作系统凭据库），请求直连服务商或本机 ComfyUI；更新清单经 `https://henjihenji.com/t/henji-ai-ps/update.json` 检查、CNB 国内直链优先下载并支持 GitHub 回退，采用 Ed25519 验签与 SHA-256 校验。

## 下载与安装

访问 [产品官网](https://henjihenji.com/t/henji-ai-ps/#download) 自动匹配当前系统并优先走国内高速镜像，或使用下方 GitHub 永久固定直链下载最新稳定版：

| 平台与形态 | 固定直链下载（永久指向最新正式版） | 说明 |
| --- | --- | --- |
| **Windows 通用离线安装包（推荐）** | [HenjiAI-PS-windows-installer.exe](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-windows-installer.exe) | 自动适配 x64 / ARM64，一键部署 PS 插件 + ComfyUI 节点与模型管家 |
| **macOS Apple Silicon（推荐，`.dmg`）** | [HenjiAI-PS-macos-arm64.dmg](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-macos-arm64.dmg) | 适用于 M 系列芯片 Mac，含一键部署 PS 插件 + ComfyUI 模型管家与自动更新 |
| Windows 单架构安装器（x64） | [HenjiAI-PS-windows-x64-installer.exe](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-windows-x64-installer.exe) | Windows x64 原生单架构安装包 |
| Windows 单架构安装器（ARM64） | [HenjiAI-PS-windows-arm64-installer.exe](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-windows-arm64-installer.exe) | Windows ARM64 原生单架构安装包 |
| Photoshop 通用插件包（`.ccx`） | [HenjiAI-PS.ccx](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS.ccx) | 双击经 Creative Cloud 安装（支持 macOS / Windows） |
| 手动部署压缩包（`.zip`） | [HenjiAI-PS.zip](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS.zip) | 解压至 Photoshop `Plug-ins` 目录手动加载 |

> macOS 首次打开提示：将 `HenjiAI-PS.app` 拖入「应用程序」后若系统提示未签名或无法打开，可右键应用选择「打开」，或在终端执行 `xattr -cr /Applications/HenjiAI-PS.app`。
> 完整历史归档、测试版与 `SHA256SUMS.txt` 校验文件见 [GitHub Releases](https://github.com/henjicc/henji-ai-ps/releases)；变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 快速上手

1. **安装插件**：Windows 运行通用离线安装包、macOS（Apple Silicon）挂载 `.dmg` 并拖入应用程序后打开，勾选检测到的 Photoshop 实例点击安装（也可双击 `.ccx` 通过 Creative Cloud 安装）。
2. **打开面板**：重启 Photoshop，UXP 版点击 **增效工具 → 痕迹AI**，悬浮窗版点击 **滤镜 → 痕迹 AI**。
3. **配置渠道（二选一或同时启用）**：
   - **云端模型**：点击面板右上角 **设置 (⚙️) → 服务商**，填入任意所用渠道的 API Key（自动安全保存）。
   - **本地 ComfyUI**：在桌面安装与模型管家接入本机 ComfyUI 并部署 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)，或在插件设置填入 ComfyUI 服务地址并同步工作流。

## 系统要求

| 项目 | 最低要求 | 推荐配置 |
| --- | --- | --- |
| Adobe Photoshop | `22.0`（Photoshop 2021 及以上，悬浮窗版）；`27.0.0`（Photoshop 2026 及以上，支持 UXP 版与悬浮窗版） | 最新稳定版 |
| 操作系统 | Windows 10/11（x64 / ARM64）或 macOS 13+ | Windows 11 / macOS Apple Silicon（M 系列芯片） |
| 本地 ComfyUI（可选） | ComfyUI V3（`comfy_api.latest`）、Python ≥ 3.10 | 搭配 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc) 与桌面模型管家 |

## 配套 ComfyUI 自定义节点套件

本插件与 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)（MIT 开源）组成一体化创作套件，节点专题介绍与安装方式均已整合至官网 [ComfyUI 节点专题](https://henjihenji.com/t/henji-ai-ps/#comfyui)：

- 提供 `HenjiccLayerInput` / `HenjiccOutput` PS 双向桥接节点、超级输入（`HenjiccSuperLoader`）、本地资源库与原生 `LoadImage` 增强、16 槽参考图分配、尺寸画板、Qwen3-VL / Qwen2.5-Omni 本地提示词助手与 MiniMax H3 音画辅助共 12 个 V3 核心节点。
- 可通过 ComfyUI Manager 搜索 `comfyui-henjicc`、使用本仓桌面安装器一键部署，或前往 [Comfy Registry](https://registry.comfy.org/zh/publishers/henjicc/nodes/comfyui-henjicc) 查看。

## 开发与构建

技术栈：Bolt UXP（`vite-uxp-plugin`）+ Vite 6 + React 19 + TypeScript 5（strict）+ Zustand + Vitest；桌面安装器位于 [`installer/`](./installer/)（Go + MyGo）；产品静态预渲染官网位于 [`site/`](./site/)。环境要求：Node 22.x、pnpm 9.x、Go 1.27+。

```bash
pnpm install                          # 安装前端与插件依赖
pnpm dev                              # 插件热更新构建（配合 UXP Developer Tool 加载 dist/）
pnpm build                            # UXP 插件可调试构建（保留 inline sourcemap）
pnpm companion:build                  # 外部悬浮窗版宿主页与前端构建
pnpm ccx                              # 打包压缩版 .ccx（同时作为桌面安装器内嵌载荷）
pnpm zip                              # 打包压缩版 .zip（手动部署压缩包）
pnpm typecheck && pnpm lint           # 类型与静态检查
pnpm test src/path/to/target.spec.ts  # 精准单测（单次最多 5 个文件）
pnpm release:verify                   # 校验全部版本文件与 CHANGELOG.md 一致性
pnpm site:dev                         # 启动产品官网本地开发预览
pnpm site:typecheck && pnpm site:build # 类型检查并静态预渲染构建官网
```

> 仓库协作与工程细则见 [AGENTS.md](./AGENTS.md)、[项目上下文](./docs/rules/project-context.md)、[架构规则](./docs/rules/architecture.md)、[发版与分发规则](./docs/rules/release-and-distribution.md) 及 [ComfyUI 双仓协作规范](./docs/rules/comfyui-co-dev.md)。

## 常见问题

<details>
<summary>没有独立显卡、不安装 ComfyUI 可以使用吗？</summary>

完全可以。插件本身支持直连多个云端生图、精修、扩图、消除、放大、拆层与提示词润色服务商，仅填 API Key 即可工作；本地 ComfyUI 为可选增强能力。
</details>

<details>
<summary>桌面安装器会改动我原有的 ComfyUI 环境吗？</summary>

不会。安装器仅操作 `custom_nodes/ComfyUI-Henjicc` 目录（若存在 `.git` 开发仓库会默认加锁保护不覆盖），绝不修改 PyTorch、ComfyUI 内核或其他节点。
</details>

<details>
<summary>API Key 保存在哪里？会上传到第三方服务器吗？</summary>

所有密钥与 ComfyUI 远程 Token 均保存在本机安全存储（UXP 版保存在 Photoshop 插件私有安全存储，悬浮窗版保存在操作系统凭据库）中，仅直接发送给你选择的模型服务商或本地 ComfyUI，不经过任何作者中转服务器。从 UXP 版切换到悬浮窗版时，受 Photoshop 加密隔离限制，API 密钥需要在悬浮窗设置中重新填写一次。
</details>

## 许可证与致谢

本项目由 **henjicc** 开发，采用 [GNU General Public License v3.0](./LICENSE)（`GPL-3.0-only`）开源发布：

- 任何个人或组织均可免费使用本插件（含商业设计、客户项目与其他内容生产）。
- 分发原版或修改版时须继续遵守 GPLv3、提供对应源码并保留版权与许可声明；使用本插件生成或编辑的内容不受 GPLv3 约束（具体使用权取决于所用模型与服务商条款）。
- 参考项目：[PSBananaUXP](https://github.com/LiuYangArt/PSBananaUXP)
