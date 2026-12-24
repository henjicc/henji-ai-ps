---
template_state: ready
template_version: 34
---

# 项目上下文

> 读取时机：进入项目、恢复上下文，或查找项目事实与权威入口时。
> 状态只表示规则已适配，不表示功能、实机验证或远端同步已完成。依赖精确版本以配置与锁文件为准。

## 目标与边界

- “痕迹AI”是 Photoshop UXP 图片生成插件，单主面板内提供创作、工具与任务三个 Tab；React 是面板实现技术，不将插件设计成网站。
- 工程已从原生实现迁移到仓库根。迁移基线保持原有 UX 与行为；后续仅按用户需求变更，不自行增加界面说明或兼容承诺。
- 宿主兼容、面板 ID 和权限以 [uxp.config.ts](../../uxp.config.ts) 为准：Photoshop ≥ 27.0.0（Photoshop 2026 及以上，UXP WebView `allowLocalRendering`）、manifestVersion 5、apiVersion 2。
- 使用 Bolt UXP、Vite、React、TypeScript strict、Zustand、Vitest。面板界面运行在本地 UXP `<webview>`（[src/webview](../../src/webview/)）中，经类型化消息桥（[src/webview-bridge](../../src/webview-bridge/)）与 UXP 宿主运行时通信。
- Node 22.x 与 CI 保持一致；使用 [package.json](../../package.json) 锁定的 pnpm，精确依赖见 [pnpm-lock.yaml](../../pnpm-lock.yaml)。未经需求支持不升级 React、Vite、Bolt、TypeScript 或 SDK。
- 当前不引入代码混淆、Hybrid C++ 或自建后端；这些只是可能的未来方案，并非已批准实施计划。

## 权威入口

| 事实或能力                 | 入口                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| 安装、开发、检查与构建命令 | [package.json](../../package.json)                                                                   |
| 插件清单、宿主与权限       | [uxp.config.ts](../../uxp.config.ts)                                                                 |
| 构建模式、压缩与 sourcemap | [vite.config.ts](../../vite.config.ts)、[vite.webview.config.ts](../../vite.webview.config.ts)       |
| 静态面板节点与 WebView 桥接 | [index.html](../../index.html)、[src/index.tsx](../../src/index.tsx)、[src/webview-bridge](../../src/webview-bridge/) |
| 分层、模型、SDK 和任务约束 | [architecture.md](architecture.md)                                                                   |
| WebView 控件与 PS 主题样式 | [src/webview/components](../../src/webview/components/)、[src/webview/styles/ps-theme.css](../../src/webview/styles/ps-theme.css) |
| 密钥与偏好存储             | [src/infrastructure/storage/index.ts](../../src/infrastructure/storage/index.ts)                     |
| SDK 宿主桥接               | [src/infrastructure/ai-sdk](../../src/infrastructure/ai-sdk/)                                        |
| 自动检查、发版与官网部署 | [check.yml](../../.github/workflows/check.yml)、[release.yml](../../.github/workflows/release.yml)、[deploy-site-ecs.yml](../../.github/workflows/deploy-site-ecs.yml) |
| 版本单一事实源与更新清单 | [CHANGELOG.md](../../CHANGELOG.md)、[verify-release-version.mjs](../../scripts/verify-release-version.mjs)、[release-notes.mjs](../../scripts/release-notes.mjs)、[updater-manifest.mjs](../../scripts/updater-manifest.mjs)、[publish-update-mirror.mjs](../../scripts/publish-update-mirror.mjs) |
| 应用内与安装器更新检测 | [src/infrastructure/updater](../../src/infrastructure/updater/)、[installer/internal/updater](../../installer/internal/updater/)（主源 `https://henjihenji.com/t/henji-ai-ps/update.json` + CNB / GitHub 备用，Ed25519 验签） |
| 产品静态官网（含 ComfyUI 专题） | [site](../../site/)、[vite.site.config.ts](../../vite.site.config.ts)、[tsconfig.site.json](../../tsconfig.site.json)（线上路径 `https://henjihenji.com/t/henji-ai-ps/`，构建期静态预渲染） |
| ComfyUI 双仓联动与桥接契约 | [comfyui-co-dev.md](comfyui-co-dev.md)、[src/infrastructure/comfyui](../../src/infrastructure/comfyui/) |
| 桌面安装与模型管家（MyGo） | [installer](../../installer/)（独立 Go 模块，支持 Windows 通用离线双架构包、`windows/amd64`、`windows/arm64` 与 macOS Apple Silicon `darwin/arm64` `.dmg`，`//go:embed` 打包插件与 8 套精选工作流 API+UI 模板，内置自更新与节点签名拉取） |
| 私人内容门禁与开源合规     | [private-content.md](private-content.md)、[.githooks/pre-commit](../../.githooks/pre-commit)         |
| 本机联调路径（不进 Git）   | `.local-data/dev-env.md`（由 `.gitignore` 忽略并受钩子保护，仅本机 AI 读取）                          |
| 外部悬浮窗版（开发中，目标 Photoshop 2021 起） | [交接.md](../task/外部悬浮窗版/交接.md) |
| 图片模型资料               | [docs/model-adaptation/README.md](../model-adaptation/README.md)                                     |
| 迁移历史与旧行为基线       | [migration-status.md](migration-status.md)、[old_version](../../old_version/) 及 Git 历史            |

图片模型资料仅存放在 `docs/model-adaptation/`；不在该目录保留 PPIO、视频模型资料，不重新创建根目录 `api_docs/`。旧归档中的 PPIO 是历史内容，不是当前适配入口。

## 运行与验证边界

- 在仓库根安装依赖；CI 使用 `pnpm install --frozen-lockfile`。
- `pnpm dev` 是 Vite 构建监听，配合 UXP Developer Tool 加载 `dist`；不是普通浏览器页面服务。热更新配置见 `uxp.config.ts`。
- `pnpm build` 生成可调试产物；`pnpm ccx` / `pnpm zip` 生成压缩发布产物。它们共用 `dist`，执行前遵循 [验证规则](testing.md) 的产物协调约定。
- `dist/manifest.json` 从 `uxp.config.ts` 生成，禁止手改 `dist`。静态面板节点必须保留在 `index.html`，详见 [宿主规则](photoshop-api-rules.md)。
- 日常验证只运行与改动直接相关的精准单测（`pnpm test <具体 *.spec.ts 文件...>`，上限 5 个；`scripts/run-tests.mjs` 与 `.agents/hooks.json` / `.claude/settings.json` 底层拦截无参数全量测试与日常 `pnpm check`）。全量 `pnpm check`（`typecheck + lint + test + build` 最小集）仅用于 CI 或用户明确要求时加 `HENJI_ALLOW_FULL_TEST=1` 执行；不保留独立 UXP 冒烟面板或额外冒烟脚本。
- UXP / Photoshop 运行时验证默认由用户执行；本地测试与构建通过不等于 Photoshop 实机验证，涉及真实 API 联调前须先核对目标、凭据、费用与授权。
- 不自动启动、停止或重载用户的 Photoshop / UXP Developer Tool。开发监听进程先确认归属，处理方式见 [testing.md](testing.md)。
