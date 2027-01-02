# 软件发版、分发与对外门面

> 读取时机：调整版本号、撰写更新日志、配置发版/部署 CI、打包 CCX/ZIP/桌面安装器、实现更新检测，或维护对外开源 README 与产品官网时。普通业务开发不触发。

发版的核心是建立以 **版本文件 + `CHANGELOG.md` + Git Tag** 为唯一事实源的单向闭环，避免多处手工维护导致版本漂移、链接失效或发版事故。涉及具体子域实现时，再按需读取对应经验文件（未涉及的不读）：

- 面向国内用户的平台选型、双源镜像同步、网络容错与应用内更新：[`experience/china-distribution-and-updater.md`](experience/china-distribution-and-updater.md)
- 跨平台桌面安装包、PE 图标清晰度、自动化验包与 CI Runner 排雷：[`experience/desktop-installers-and-packaging.md`](experience/desktop-installers-and-packaging.md)
- 开源 README 门面、产品静态官网（预渲染、SEO/GEO、免 CORS 动态直链）与增量部署：[`experience/product-site-and-readme.md`](experience/product-site-and-readme.md)

## 版本号与多文件单一事实源

- **严格 SemVer 2.0**：正式版 `MAJOR.MINOR.PATCH`，预发布追加后缀（如 `1.1.0-beta.1`），Git Tag 统一 `v<version>`。比较版本号禁止用字符串字典序（必须按数值段与预发布段比较）。
- **多文件版本号靠门禁脚本守住**：本仓版本号分布在以下权威文件，必须保持严格一致：
  - [`package.json`](../../package.json)（`version`，同时被 [`uxp.config.ts`](../../uxp.config.ts) 与官网构建插件自动读取注入）
  - [`installer/mygo.json`](../../installer/mygo.json)（`version`，驱动 Windows PE 版本资源 `gen-winres`）
  - [`installer/internal/ui/app.go`](../../installer/internal/ui/app.go)（默认 `AppVersion`，发布编译时同时用 `-ldflags` 注入）
  - [`CHANGELOG.md`](../../CHANGELOG.md)（当期 `## [x.y.z] - YYYY-MM-DD` 实质条目）
- 本地发版前与 Release 流水线第一步必须运行 `node scripts/verify-release-version.mjs [v<version>]` 强校验上述全部版本文件一致及更新日志有效；官网与文档不得手工抄写第二份硬编码版本号。
- **`latest` 推进保护**：预发布版本强制标记 `--prerelease --latest=false`，不得覆盖稳定版固定别名包或官网稳定版元数据。为旧分支发补丁时，仅在新版本 SemVer `>=` 当前最新正式版时才推进 `latest` 与固定别名。
- **应用标识不可随意变更**：UXP 插件 ID（`com.henjicc.henji-ai-ps`）与安装器标识（`com.henjicc.henji-ai-ps.installer`）已对外确立，变更会导致用户配置迁移风险或重复菜单；严禁未经评估修改。

## 更新日志（`CHANGELOG.md`）

- **唯一事实源**：根目录维护机读格式 `## [x.y.z] - YYYY-MM-DD` 的 [`CHANGELOG.md`](../../CHANGELOG.md)，GitHub Release 正文、签名更新清单（`update.json`）与应用内/安装器更新弹窗均由 [`scripts/release-notes.mjs`](../../scripts/release-notes.mjs) 自动提取，不手写第二套文案。
- **以 Git 历史为依据**：撰写前先 `git fetch`，定位上一发布 Tag（`git describe --tags --abbrev=0`），通读 `git log <prev-tag>..HEAD` 并检查未合入分支/worktree；严禁凭会话印象编造。
- **面向用户而非编译器**：按用户可感知的功能域分组（编辑、生成、工具、ComfyUI 联动、桌面安装器等），说清场景与结果；提取脚本禁用多行标志 `m` 并强制校验存在实质内容（过滤注释、空行、占位词）。

## 管理器更新弹窗

- 大版本指 `MAJOR.MINOR`：新安装或跨大版本升级显示大版本介绍（含交流群二维码），整个大版本期间不变；同一大版本内的更新显示小更新说明。两种弹窗共用同一布局（左侧动画、右侧群二维码），只换内容。
- 每次发布小版本（`PATCH > 0`）必须更新 [`release_highlights.go`](../../installer/internal/ui/release_highlights.go) 的版本与内容，由 `verify-release-version.mjs` 校验；发布新的大版本时改写 `view_whats_new.go` 的介绍页。

## 构建模式与产物规范

以 [`vite.config.ts`](../../vite.config.ts)、[`package.json`](../../package.json) 与 [`installer/`](../../installer/) 为权威来源：

| 命令 / 模式 | 用途 | 产物要求 |
| --- | --- | --- |
| `pnpm dev` / dev | 构建监听与调试 | 不压缩，inline sourcemap |
| `pnpm build` / build | 一次性可调试构建 | 不压缩，inline sourcemap |
| `pnpm ccx` / package、`pnpm zip` / zip | 发布打包 | terser 压缩，无 sourcemap |
| `MODE=package pnpm companion:build` | 悬浮窗无头 TS 宿主构建 | 输出 `installer/build/companion-headless/host-bundle.js` 与 `installer/cmd/companion/payload/host-bundle.js.gz`，无 sourcemap |
| `pnpm qjs:build` | QuickJS-NG 原生动态库构建 | Windows 用 MSVC（`/O2 /GL /LTCG /MT`）输出零 CRT 依赖的 `henji_qjs.dll` + `.gz`；macOS 用 Apple `clang` 输出 Universal（`arm64` + `x86_64`）`libhenji_qjs.dylib` + `.gz` |
| `pnpm installer:build` | 本地可运行桌面管理器与悬浮窗构建 | 自动按 `bridge_manifest.json` 同步并强校验 `HenjiBridge` SHA-256、每次构建悬浮窗前重新生成无头脚本包（`companion:build`）再编译带 `embed_companion_ui` 的悬浮窗并 gzip 打包、最终以 `mygo_nowebview,embed_companion,embed_bridge` 内嵌构建 `installer/build/HenjiAI-PS(.exe)`；**本地编译可运行管理器严禁手敲不带同步与嵌入标签的裸 `go build`**（可加 `--skip-companion` 复用现成悬浮窗加速纯 UI 迭代） |
| `installer` Release 构建 | Windows x64 + macOS arm64 双端离线安装包 | 分别在 `windows-latest` 与 `macos-15` 构建无头 TS 宿主与 QuickJS-NG 动态库，按 `bridge_manifest.json` 下载并强校验 `HenjiBridge.8li` / `HenjiBridge.plugin.zip`，编译零 WebView2 的悬浮窗与安装器（macOS 经 `pack-macos` + `dmgbuild` 生成含 Retina 背景与拖拽布局的 `.dmg` 并校验） |

- 不手改 `dist`，不把调试产物当作发布包；打包检查按 [`testing.md`](testing.md) 协调共享 `dist` 目录，结束后恢复可调试产物。
- 混淆、UXP Hybrid C++ 均不在实施范围；独立桥接插件（`henji-ps-bridge`）在单独公开 MPL-2.0 仓库通过维护者私有 SDK 仓（只读 Deploy Key）或本机 `PS_SDK_DIR` 编译发布，严禁将 Adobe SDK 头文件引入主仓或公开仓库，主仓发版流水线仅按 `bridge_manifest.json` 下载并强校验 SHA-256 后嵌入安装器；压缩不作为秘密保护机制，密钥仍遵守 [`security.md`](security.md)。
- 产物文件名一律纯 ASCII（主力分发 Windows x64 与 macOS Apple Silicon 双端包：2 项版本资产 + 3 项稳定版固定别名 + `SHA256SUMS.txt`，共 6 个 Release 资产）：
  - 带版本号归档包：`HenjiAI-PS_<ver>_windows-x64-installer.exe`、`HenjiAI-PS_<ver>_macos-arm64.dmg`
  - 稳定版无版本号固定别名包：`HenjiAI-PS-windows-x64-installer.exe`、兼容旧直链别名 `HenjiAI-PS-windows-installer.exe`、`HenjiAI-PS-macos-arm64.dmg`
  - 完整性校验清单：`SHA256SUMS.txt`

## 更新检测、国内分发与对外门面

- **小清单走自有国内加速域、大安装包走镜像与 GitHub**：
  - 签名更新清单主源：`https://henjicc.com/t/henji-ai-ps/update.json`（官网静态元数据 `latest.js` 同目录），备用源：CNB `update-manifest` Tag 与 GitHub `update-manifest` Tag；
  - 配套 `ComfyUI-Henjicc` 节点清单：`https://henjicc.com/t/henji-ai-ps/comfyui-update.json`（由节点仓发版流独立签署同步，不删除官网既有文件）；
  - 大安装包（`.exe` / `.ccx` / `.zip`）主源为 CNB Releases（配置 `CNB_TOKEN` 时自动同步并滚动清理老版本，仅保留最近 2 个正式版与 2 个测试版），GitHub Releases 负责永久历史归档与海外兜底；
  - 严禁在客户端、安装器或官网硬编码第三方公益 GitHub 反代（如 `ghfast.top` / `ghproxy`）或直接请求未认证 `api.github.com` 检查更新。
- **Ed25519 原始字符串信封验签**：`update.json` 采用 `{ formatVersion, keyId, payload, signature }`，公钥内置于插件、安装器与发布校验脚本，私钥仅存 GitHub Secret `UPDATER_SIGNING_PRIVATE_KEY`（并离线冷备，绝不入库）。发布生成新清单前须拉取已有有效清单合并另一通道，非全 404 失败时立即中止防清空。
- **产品官网与 README**：产品官网位于 [`site/`](../../site/)，使用 `base: "/t/henji-ai-ps/"` 并在构建期静态预渲染，涵盖 Photoshop 插件、桌面安装器/模型管家及配套 `ComfyUI-Henjicc` 节点生态专题；通过 [`.github/workflows/deploy-site-ecs.yml`](../../.github/workflows/deploy-site-ecs.yml) 增量 `rsync` 同步至源站（服务器地址、SSH 密钥与路径全部存于 GitHub Secrets，不入库）。

## CI / Release 供应链与发版闭环

- **供应链与权限最小化**：所有 GitHub Actions `uses:` 一律锁定完整 40 位 Commit SHA 并注释版本号；顶层 `permissions: contents: read`，仅发布 Job 局部提升最小写权限；普通 CI 设 `cancel-in-progress: true`，Release 与官网部署设 `cancel-in-progress: false`。
- **草稿先行、原子公开**：先带齐全部资产创建草稿（`--draft`），重跑走 `--clobber` 覆盖，全部就位后统一 `--draft=false` 公开；支持 `workflow_dispatch` 试跑构建与同提交 `publish_from_run_id` 复用产物直发。
- **授权边界**：改动 CI/发布流程与自动更新器属于高风险改动，按 [`testing.md`](testing.md) 只提交、不自动推送，等用户审阅确认后再推送；打远端 `v*` Tag 对外发版、同步镜像或生产部署必须获用户明确授权。
- **发版与官网上线闭环核验**：
  - 发版或推送官网改动前，必须先执行 `git fetch` 确认与远端同步，并跑完对应构建与版本校验；**禁止在对应平台 Release 资产尚未实际发布前把官网按钮提前改成可点击下载直链**。
  - 获授权发版时不可在工作流刚触发时宣告完成，必须盯守全部发布 Job 变绿（任何 Job 失败或卡住须第一时间排查并同步汇报），并线上核验 Release 正文未截断、版本包/固定别名包/`SHA256SUMS.txt` 齐全、`Latest`/`Pre-release` 标记正确，以及无代理逐条探测更新清单与官网**每一个平台下载按钮的实际最终 URL 返回 HTTP 200/302（零 404）**。
