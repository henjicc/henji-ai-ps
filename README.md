<p align="left">
  <img src="./installer/assets/brand-tile.svg" alt="痕迹 AI" width="64" height="64" />
</p>

# Photoshop AI Image Generator Plugin (UXP)

Photoshop 扩展，集成了 AI 图片生成能力，支持直接在 Photoshop 内部进行文生图、参考图生图以及选区内容回填。

## ✨ 核心功能 (Features)

- **文生图 (Text to Image)**: 输入提示词直接生成高质量图片。
- **选区感知 (Selection Aware)**:
  - **尺寸自动同步**: 自动识别当前选区的大小作为生成尺寸。
  - **选区内容参考**: 自动捕获当前选区内的图像内容作为 AI 生成的底图 (Image to Image)。
  - **自动回填**: 生成结果自动缩放并填入选区位置。
- **多图参考**: 支持上传本地参考图辅助生成。
- **比例预设**: 内置常用画幅比例，支持自定义和锁定比例。

## ⚙️ 配置 (Configuration)

首次使用需要配置 API Key：

1.  在插件面板点击右上角的 **设置 (⚙️)** 图标。
2.  在设置的常规页，找到所用渠道对应的 API Key 输入框并填入密钥。
3.  密钥变更自动保存，无需点击保存按钮。

## 🛠️ 开发 (Development)

技术栈：Bolt UXP（vite-uxp-plugin）+ Vite 6 + React 19 + TypeScript 5（strict）+ Zustand。宿主 Photoshop ≥ 26.0.0，manifestVersion 5。包管理器 pnpm，Node 22.x。

```bash
pnpm install        # 安装依赖
pnpm dev            # 开发热更新（MODE=dev，配合 UXP Developer Tool 加载 dist/）
pnpm build           # 可调试构建（不压缩，保留 inline sourcemap）
pnpm ccx             # 打包 CCX（压缩，供 Creative Cloud 安装/发布）
pnpm typecheck       # 类型检查
pnpm lint            # 静态检查
pnpm test            # 单元测试
```

命令与依赖以 [package.json](package.json) 和锁文件为准。上述构建命令共用 `dist`，不要并发运行；打包验证后按 [验证规则](docs/rules/testing.md) 恢复可调试产物。Photoshop 内的实际加载与交互需单独验证。

## 项目协作与文档

- [AGENTS.md](AGENTS.md)：统一协作规则与按需阅读入口；[CLAUDE.md](CLAUDE.md) 引用同一套规则。
- [项目上下文](docs/rules/project-context.md)：产品边界、权威配置、运行与验证入口。
- [架构规则](docs/rules/architecture.md)：分层、模型与 SDK 适配、任务和结果管理。
- [Photoshop / UXP 规则](docs/rules/photoshop-api-rules.md)：文档操作、静态面板与原生控件约束。
- [发布规则](docs/rules/release-security.md)：调试与发布产物边界。
- [模型适配资料](docs/model-adaptation/README.md)：图片模型及供应商资料；历史迁移与任务记录只用于追溯，不作为当前操作指令。

## 📄 许可证 (License)

本项目由 **henjicc** 开发，以 [GNU General Public License v3.0](./LICENSE)（`GPL-3.0-only`）发布。

- 任何个人或组织均可免费使用本插件，包括用于商业设计、客户项目及其他内容生产。
- 允许查看、修改和分发源码；分发原版或修改版时，必须继续遵守 GPLv3、提供对应源码并保留版权与许可声明。
- GPLv3 允许收费分发，但接收者仍享有复制、修改和继续分发源码的权利。
- 使用本插件生成或编辑的内容不会仅因使用本插件而受到 GPLv3 约束；内容的实际使用权仍取决于所用模型、API 服务及输入素材各自的条款。

原项目：**痕迹AI（Henji AI）**

原作者：**henjicc**

项目地址：<https://github.com/henjicc/henji-ai-ps>

## 🔗 参考项目 (References)

- [PSBananaUXP](https://github.com/LiuYangArt/PSBananaUXP)
