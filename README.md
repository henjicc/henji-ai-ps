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

- **选区感知局部精修**：自动同步当前选区尺寸，支持全图红框参考、四层自动对齐、三阶色彩矫正与无损 sRGB 色彩标记，生成结果自然回填新图层。
- **多云端模型直连 · 零抽成**：自带 API Key 直连主流云端生图、修图与润色大模型，未配置密钥的服务商自动收纳；内置附带参考画面的流式 AI 提示词润色。
- **专业修图工具箱**：集成 AI 消除画笔、智能超分放大与一键图层拆层，全链路保留透明通道（RGBA）并支持净化后的 SVG 矢量图形直接置入。
- **ComfyUI 本地工作流双向联动（Henji Bridge v1）**：搭配开源配套节点 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)，在 ComfyUI 中保存的图像/遮罩/SVG 工作流自动同步至 Photoshop 面板，支持硬件显存遥测自适应 K 档分辨率、生成前缺模型中文预检与自动释放显存。
- **Windows 一键桌面安装器与本地模型管家**：支持一键原地自动更新，自动扫描官方与绿色便携版 Photoshop 一键部署插件；自动识别 ComfyUI 目录并零拷贝挂载已有权重，内置 11 套 2026 主流量化加速工作流与魔搭 ModelScope 优先断点续传。
- **隐私安全与签名更新**：所有 API Key 与远程 ComfyUI 凭据仅存于 UXP 加密存储（`secureStorage`）；插件与安装器更新经 `https://henjihenji.com/t/henji-ai-ps/update.json`（国内加速）与 GitHub/CNB 回退检查，采用 Ed25519 验签与 SHA-256 校验。

## 下载与安装

访问 [产品官网](https://henjihenji.com/t/henji-ai-ps/#download) 自动匹配当前系统，或直接使用永久固定直链下载最新稳定版：

| 平台与形态 | 固定直链下载（永久指向最新正式版） | 说明 |
| --- | --- | --- |
| **Windows x64 一键安装器（推荐）** | [HenjiAI-PS-windows-x64-installer.exe](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-windows-x64-installer.exe) | 自动部署 PS 插件 + ComfyUI 节点 + 11 套加速工作流与模型管家 |
| **Windows ARM64 一键安装器** | [HenjiAI-PS-windows-arm64-installer.exe](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS-windows-arm64-installer.exe) | 适用于 Windows ARM64 设备 |
| **macOS / Windows 通用 `.ccx`** | [HenjiAI-PS.ccx](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS.ccx) | 双击经 Creative Cloud 安装（支持 Apple Silicon & Intel Mac） |
| **手动部署 `.zip`** | [HenjiAI-PS.zip](https://github.com/henjicc/henji-ai-ps/releases/latest/download/HenjiAI-PS.zip) | 解压至 Photoshop `Plug-ins` 目录手动加载 |

> 完整历史归档、测试版与 `SHA256SUMS.txt` 校验文件见 [GitHub Releases](https://github.com/henjicc/henji-ai-ps/releases)；变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 快速上手

1. **安装插件**：Windows 运行一键安装器勾选检测到的 Photoshop 实例并点击安装；macOS 双击 `.ccx` 通过 Creative Cloud 安装。
2. **打开面板**：重启 Photoshop，点击顶部菜单 **增效工具 → 痕迹AI**。
3. **配置渠道（二选一或同时启用）**：
   - **云端模型**：点击面板右上角 **设置 (⚙️) → 服务商**，填入任意所用渠道的 API Key（自动安全保存）。
   - **本地 ComfyUI**：在桌面安装器接入本机 ComfyUI 并部署 [ComfyUI-Henjicc](https://github.com/henjicc/ComfyUI-Henjicc)，或在插件设置填入 ComfyUI 服务地址并同步工作流。

## 系统要求

| 项目 | 最低要求 | 推荐配置 |
| --- | --- | --- |
| Adobe Photoshop | `26.0.0`（UXP Manifest v5 / WebView 本地渲染） | 最新稳定版 |
| 操作系统 | Windows 10/11（x64 / ARM64）或 macOS | Windows 11 / macOS（Apple Silicon） |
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
pnpm build                            # 可调试构建（保留 inline sourcemap）
pnpm ccx                              # 打包压缩版 .ccx
pnpm zip                              # 打包压缩版 .zip（供桌面安装器内嵌）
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

完全可以。插件本身支持直连多个云端生图、编辑、消除、放大、拆层与提示词润色服务商，仅填 API Key 即可工作；本地 ComfyUI 为可选增强能力。
</details>

<details>
<summary>桌面安装器会改动我原有的 ComfyUI 环境吗？</summary>

不会。安装器仅操作 `custom_nodes/ComfyUI-Henjicc` 目录（若存在 `.git` 开发仓库会默认加锁保护不覆盖），绝不修改 PyTorch、ComfyUI 内核或其他节点。
</details>

<details>
<summary>API Key 保存在哪里？会上传到第三方服务器吗？</summary>

所有密钥与 ComfyUI 远程 Token 均保存在 Photoshop UXP 加密存储（`secureStorage`）中，仅直接发送给你选择的模型服务商或本地 ComfyUI，不经过任何作者中转服务器。
</details>

## 许可证与致谢

本项目由 **henjicc** 开发，采用 [GNU General Public License v3.0](./LICENSE)（`GPL-3.0-only`）开源发布：

- 任何个人或组织均可免费使用本插件（含商业设计、客户项目与其他内容生产）。
- 分发原版或修改版时须继续遵守 GPLv3、提供对应源码并保留版权与许可声明；使用本插件生成或编辑的内容不受 GPLv3 约束（具体使用权取决于所用模型与服务商条款）。
- 参考项目：[PSBananaUXP](https://github.com/LiuYangArt/PSBananaUXP)
