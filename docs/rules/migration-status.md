# 迁移历史记录

> 读取时机：调查迁移时期的行为基线、历史决定或当时的验证证据时。
> 下文阶段状态、路径和“待用户验证”均为当时记录，不代表当前功能清单或本次验证结果。现行事实与操作入口见 [project-context.md](project-context.md)，长期约束见 [AGENTS.md](../../AGENTS.md) 按需路由。

新工程已提升至仓库根（Phase 0～5 期间位于 `app/`，下方各 Phase 记录中的 `app/...` 路径均为当时的相对路径，是准确的历史记录，不因提升而改写）。旧插件（原仓库根 `index.js` + `modules/` + `index.css` + `manifest.json`）已归档至 `old_version/`，作为行为参考与回归基线。

详细方案见计划文件（Bolt UXP + Vite + React + TS 重构方案）。

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| Phase 0 | Bolt UXP 工程骨架（React+TS、manifest v5 两面板、tooling、CLAUDE/docs） | ✅ 已完成 |
| Phase 1 | 迁移无 UI 核心层为 TS（core/models/providers/photoshop/infrastructure/i18n/utils） | ✅ 已完成 |
| Phase 2 | UI 基础层（Spectrum JSX intrinsics、移植 index.css、Zustand store） | ✅ 已完成 |
| Phase 3 | 首个端到端纵切片（Edit Tab + 一个 PPIO 模型打通管线） | ✅ 已完成（用户运行时验证通过） |
| Phase 4 | 迁移其余功能（Generate / 参考图 / 任务中心 / 设置 / 工具 / 模型管理） | 🔄 进行中（分增量） |
| Phase 5 | 生产构建与发布（CCX、release.yml、更新 adapter skill 路径） | ✅ 已完成（用户实机安装验证通过） |
| Phase 6 | 提升 `app/` 到根、归档旧代码 | ✅ 已完成 |

## Phase 0 完成记录

- 用 `bolt-uxp@1.3.8` 模板（React 变体）落地 `app/`：`uxp.config.ts`、`vite.config.ts`、`tsconfig.json`、`package.json`、`globals.d.ts`、`src/{index.tsx,main.tsx,globals.ts,api/uxp.ts,api/errors.ts}`。
- 生成的 `app/dist/manifest.json` 与旧 `manifest.json` 1:1 一致（id/name/version、manifestVersion 5、host PS 23.0.0 apiVersion 2、两个面板、权限）。
- 验证：`pnpm typecheck` ✅、`pnpm build` ✅、`pnpm lint` ✅（0 error）、`pnpm test` ✅（暂无用例）。
- 待用户验证：UXP Developer Tool 加载 `app/dist`，两个面板（痕迹AI / 模型管理）正常显示。

> 注：create-bolt-uxp@1.3.10 存在版本错配 bug（请求未发布的 `bolt-uxp@^1.3.10`），故采用 1.3.8 模板手工落地 React 变体。

## Phase 1 完成记录

机械式 CommonJS→TS/ESM 迁移，**行为不变**，落地于 `app/src/`：

- `core/types`（Model/Capabilities/GenerateOptions/GenPayload 等）、`core/models`（`param-schema.ts` + `model-manager.ts` 单例）。
- `models/**`：19 个模型全部迁移，统一 `Model` 接口，`models/index.ts` 保持注册顺序。
- `providers/**`：`base/ppio/kie/modelscope/grsai`（上传/提交/轮询/取消 `isCancelled` 行为保留）。
- `photoshop/`：`host.ts`（集中 app/core/action/fs/formats）、`queries/{selection,layer_export}.ts`、`commands/{selection,layer}.ts`。
- `infrastructure/storage`、`i18n`、`shared/utils/{index,size}.ts`。

关键设计：`globals.ts` 改为 import-safe（非 UXP 环境返回 `{}` 桩），使纯逻辑可在 Vitest(node) 下直接测试。`findClosestRatio` 调用方传入比例列表，保持纯函数可测。Photoshop `suspendHistory/resumeHistory/crop/itemIndex` 因 `@types/photoshop` 与运行时签名不一致，在调用点做 `any` 强转以保留真实运行时行为。

验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error；模板 `errors.ts` 3 处 any warning）、`pnpm test` ✅（26 个用例：size/utils/model-manager/payload）、`pnpm build` ✅。

> 注：新 TS 模块尚未被入口 `index.tsx` 引用，故暂不进入打包产物（Phase 3 起接线）；当前通过 typecheck/test 保证正确性。`applyTranslations`（DOM 注入）未迁移，React 直接用 `t()` 渲染。

## Phase 2 完成记录

UI 基础层，按"避免过早抽象"做精简落地：

- **Spectrum 组件方案修正**：UXP 的 `sp-*` 是宿主原生 widget（旧插件未引入任何 Spectrum 包），并非 npm Spectrum Web Components；npm 的 `@swc-react` 面向 Web SWC，与 UXP 不兼容。按 Bolt 官方指引，正确做法是把 `sp-*` 声明为 React **JSX intrinsic elements**——这才是 UXP 下"用 React 包装 Spectrum、1:1 沿用视觉"的实现。已在 `app/globals.d.ts` 声明全部 16 个用到的 `sp-*`（action-button/body/button/checkbox/detail/divider/heading/label/menu/menu-item/picker/slider/switch/tab/tabs/textarea/textfield）+ `uxp-panel`，属性用宽松开放袋类型。
- **样式**：`index.css`（792 行）原样移植为 `app/src/shared/styles/global.css`，由 `index.tsx` 全局引入（无 url() 资源依赖）。采用全局样式而非 CSS Modules，以 1:1 保真现有选择器；后续如需再按组件模块化。
- **Store**：`app/src/store/app-store.ts`（Zustand）仅含 `language` 与 `editModelId/genModelId`（明确跨组件共享的最小集）。任务状态 / 跨文档任务 store 推迟到 Phase 4 task-center，按其真实形态再建，避免臆测。
- **shared/components**：未预先搭建通用组件库，改为 Phase 3/4 按功能就地构建（避免投机抽象）。

验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error）、`pnpm build` ✅（CSS 已并入 UXP 单 bundle）。

## Phase 3 完成记录（待运行时验证）

打通 Edit Tab 端到端纵切片（PPIO 模型），管线接入打包产物（build 模块数 35 → 72）。

- **use-case**：`features/edit/use-cases/run-edit-generation.ts`——UI 无关的生成编排（选区→8px 取整→比例强制/用户调整→`getSelectionBase64`→auto_size 缩放→`adaptSizeForApi`→`createPayload`→`generate`），并把 generate.js 的"能力→参数"映射上移到 use-case（`collectModelOptions`，覆盖 optimize/negative/steps/guidance/maxSize/resolution/quality/quality_select/google_search/grsai* 全集）。返回 `resultUrls + bounds`，**放置与原版一致地放到点击缩略图时执行**。
- **UI**：`features/edit/EditPanel.tsx`——PPIO 模型选择器、提示词、（按能力显示）提示词优化、生成/取消、结果缩略图（点击放置：存在则 `replaceLayerContent`，否则 `placeImageToSelection`，复刻 results.js）。值通过 ref 在动作时读取（规避 UXP 自定义元素事件差异）；sp-picker 用原生 `change` 监听同步选择。含一个最小 PPIO API Key 行。
- **接线**：`app/AiGenPanel.tsx`（渲染 EditPanel）、`app/ModelManagerPanel.tsx`（占位）、`main.tsx`（两个 `<uxp-panel>`）、`index.tsx`（首屏前 `initLanguageFromHost()`）。
- **本切片的简化（Phase 4 补全）**：仅 PPIO 模型；auto-size 2K/4K、quantity、负面/步数/引导、分辨率/质量、参考图、蒙版/羽化、任务中心、跨文档任务、取消确认弹窗均未在 UI 暴露（use-case 已支持参数）；取消为简单标志位（轮询型模型即时生效）。视觉为主题化基础版，非逐像素还原。

验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error）、`pnpm build` ✅。**运行时需用户在 PS 验证**：填 PPIO Key→建选区→输入提示词→生成→点击结果回填。

### 运行时修复：sp-* getter-only 属性导致面板空白
首次 PS 加载报 `Cannot set property value ... which has only a getter`（React 19 给自定义元素 `sp-picker`/`sp-menu-item` 的 getter-only `value` 做属性赋值）→ 整树挂载失败、面板空白。已改为通过属性设置（ref `setAttribute("value", …)`）+ ref 读取 + 原生 `change` 监听。规则见 `docs/rules/architecture.md` 的"UXP 原生 widget 在 React 中的绑定"。重新 `pnpm build` 待验证。

## Phase 4 进度（分增量）

### 增量 4a：Settings + 全 Provider Edit（待运行时验证）
- **可复用 Spectrum 包装组件**（`shared/components/`）：`SpTextfield`（含 textarea/password）、`SpPicker`、`SpCheckbox`——统一封装"属性设置 value/checked + 原生事件读取"的绑定模式，复用 Phase 3 的 getter-only 经验。
- **Settings**（`features/settings/SettingsView.tsx`，迁移 `settings.js`）：4 个 Provider（ppio/modelscope/kie/grsai）API Key（secureStorage）+ 注册链接（`shell.openExternal`）、语言切换（即时生效，`App` 订阅 store.language 触发全树重渲染）、调整选区比例开关、比例预设增删/重置。
- **Edit 通用化**：模型选择器列出全部可见模型（`ModelManager.getVisibleModels()`，标签 `名称 (Provider)` 去重），API Key 改由 Settings 管理；齿轮按钮进入 Settings。
- **本增量仍未做**（后续增量）：Edit 高级控件（auto-size 2K/4K、数量、负面/步数/引导、分辨率/质量按钮、google_search、grsai 选择器）、参考图、蒙版/羽化、Generate Tab、任务中心、跨文档任务、工具 Tab、模型管理面板。未暴露的高级参数走 use-case 默认值（resolution 2K、quality basic/auto 等）。
- 验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error）、`pnpm build` ✅。**已用户验证通过**（下拉/图标/语言修复后）。

### 增量 4b：Edit 高级控件（能力驱动，待运行时验证）
- 新增 `SpSlider`、`ToggleGroup`/`ToggleButton` 包装；`features/edit/AdvancedControls.tsx` 按 capabilities 渲染：optimize_prompt、auto_size(2K/4K)、multi_image 数量、resolution、quality(basic/high 或 quality_ui medium/high)、quality_select、google_search、negative_prompt、steps、guidance、max_size_input。供应商渠道统一由模型级 `channels`/`defaultChannel` 驱动，并复用通用 resolution 等参数。
- `initControls(model)` 按 defaultParams/paramLimits 初始化；切换模型重置。

### 增量 4c：Edit 参考图（待运行时验证）
- `features/edit/ReferenceImages.tsx`：文件多选上传（`fs.getFileForOpening`）、从活动图层导入（`quickExportLayersToPngBase64`）、缩略图删除；按 `ref_images` 显示、`maxRefImages` 限制。拖拽排序暂缓（按插入顺序）。
- 验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error）、`pnpm build` ✅。**已用户验证通过**（修复下拉格式/排序/间距/参考图按钮/自动尺寸后）。

### 增量 4d：蒙版/羽化 + 任务中心（待运行时验证）
- **蒙版/羽化**：Edit 放置选项——创建结果蒙版(默认开)/创建隐藏蒙版/羽化滑块；映射 maskMode(selection/hidden/none)+featherRadius 传入 `placeImageToSelection`。
- **任务中心**：`store/task-store.ts`（Zustand 端口 `document_task_store.js`，含每文档 session、指数进度动画、activeDocument 跟踪）；`features/task-center/TaskCenter.tsx`（汇总 + 任务列表：状态/进度条/结果缩略图点击放置/切换文档/清除/取消）；`place-result.ts` 复用放置（`targetDocumentId` 直达任务文档）。
- EditPanel 生成生命周期改由 task store 驱动；结果与进度移至任务中心展示（内联结果区移除）。`index.tsx` 注册文档变更通知监听 + `syncOpenDocuments`。
- 验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error）、`pnpm test` ✅（26）、`pnpm build` ✅。**待用户 PS 验证**。
- 后续增量：工具 Tab、模型管理面板；任务中心进度由原"生成按钮渐变背景"改为独立进度条（视觉差异，已记录）。

### 增量 4e：Generate 标签 + 标签切换（待运行时验证）
- 抽出 `core/use-cases/run-generation.ts` 通用编排（Edit/Generate 共用，`isEditMode`/`snapRatio` 参数化）；`run-edit-generation` 与 `run-generate-generation` 改为薄封装。
- `features/generate/GeneratePanel.tsx`：仅列 `generate !== false` 模型、跟随选区开关（控制比例吸附）、参考图（`ref_images_generate` 回退 `ref_images`、`maxRefImagesGenerate`）、不捕获选区图（文生图）。
- `AiGenPanel` 顶部 Edit/Generate 标签（复用 `.sp-tab` 样式）+ 设置齿轮移至共享标签栏；各视图保持挂载，任务中心共享。
- 验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error）、`pnpm build` ✅。**待用户 PS 验证**（ModelScope 等纯生成模型在此被真正调用）。

### 增量 4e 补充：Generate 比例选择按钮（待运行时验证）
- 补回 4e 中暂缓的比例按钮：`photoshop/commands/selection.ts` 新增 `createRatioSelection(ratioStr)`（按文档尺寸居中生成指定比例选区，逻辑同旧 `generate_tab.js`）。
- `GeneratePanel`：模型下面、提示词上面新增"比例"行——`跟随选区` + 按模型 `supportedRatios`（为空则用全局预设）生成的比例按钮，`.ratio-buttons`/`.ratio-btn`（已在 `global.css` 中，1:1 复用原样式）；点击比例按钮立即调用 `createRatioSelection` 创建选区，点击"跟随选区"仅切换模式（生成时按 `runGeneration` 的 snapRatio 吸附）；切换模型自动重置为"跟随选区"。
- `core/use-cases/run-generation.ts`：修正 Edit/Generate 共用的 ratio 吸附逻辑差异——Edit 仍按 `useModelRatios` 能力门控是否使用模型自带比例列表，Generate（非编辑模式）始终优先使用模型自带 `supportedRatios`（无则全局预设），与旧 `generate_tab.js`/`generate.js` 行为分别一致。
- 验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error）、`pnpm test` ✅（26）、`pnpm build` ✅。**待用户 PS 验证**。

### 增量 4f：工具 Tab + 模型管理面板（待运行时验证）
- **Tool 类型与注册表**：`core/types/tool.ts`（`ToolParamDef`/`SaveTarget`/`ToolExecuteParams`/`ToolResult`/`Tool` 接口，`name`/`description`/`parameters` 用 getter 以实时反映当前语言）；`tools/index.ts`（`ToolManager` 单例，复刻 `model_manager.js` 单例模式）。
- **quick-save 工具**：`photoshop/commands/save.ts`（`quickSaveDocument`，端口旧 `quick_save.js` 的 `executeAsModal`/`createFile`/`createSessionToken`/`batchPlay` 存为 JPEG/PNG/WebP 流程）；`tools/quick-save.ts`（`quickSaveTool`：格式/质量/命名/保存目标参数 + `execute` 通过 persistent token 解析目标文件夹）。
- **工具 Tab UI**：`features/tools/ToolsPanel.tsx`——工具选择器（当前仅 quick-save）+ 按 `ToolParamDef.type` 动态渲染 checkbox/slider/select/textfield/number/save_target_list；参数变更即时持久化（`getToolParams`/`saveToolParams`）；save_target_list 子组件支持新增文件夹（`fs.getFolder` + `createPersistentToken`）、行内保存（lucide `Save`）、删除（lucide `Trash2`）；quick-save 的 `hideRunButton: true` 隐藏通用运行按钮（仅用行内保存触发，与旧版一致）。
- **模型管理面板**：`app/ModelManagerPanel.tsx` 替换占位实现——全部模型可见性开关列表（`SpSwitch`）+ Edit/Generate 默认模型选择器；端口旧 `model_settings/index.js` 的 `updatePicker` 自动回退逻辑（当前默认值不在可见模型集中时，回退为第一个可见模型并持久化）。
- **新增组件**：`shared/components/SpSwitch.tsx`（同 `SpCheckbox` 绑定模式）。
- **接线**：`app/AiGenPanel.tsx` 新增第三个"工具"标签（与 Edit/Generate 同样的常驻挂载 + `display` 切换模式）。
- 按设计，模型管理面板的可见性/默认模型变更在主面板下次打开时生效（无需跨面板实时响应，对应旧版 `info_model_manager_tip` 文案）。
- 验证：`pnpm typecheck` ✅、`pnpm lint` ✅（0 error）、`pnpm test` ✅（26）、`pnpm build` ✅。**待用户 PS 验证**：工具 Tab 下拉/参数渲染/新增-保存-删除目标/quick-save 执行；模型管理面板可见性开关与默认模型选择器（含下次打开生效）。
- 仍遗留：参考图拖拽排序（沿用插入顺序，Phase 4 早期已记录推迟）。

## Phase 5 完成记录（待用户实机安装验证）

- **生产构建配置**：核查 `app/vite.config.ts`，Phase 0 落地时已满足要求——`MODE=package`（`pnpm ccx`）/`MODE=zip`（`pnpm zip`）下 `sourcemap: false` + `minify: "terser"`，无需改动。
- **CCX 打包验证**：本地执行 `pnpm ccx`，产物 `app/dist/assets/index-*.js` 经 terser 压缩（约 315KB / gzip 93KB，远小于 dev 构建的 ~2.3MB），`dist/assets/` 下无 `.map` 文件；`vite-uxp-plugin` 的 `generateCCX()` 在 `closeBundle` 生成 `app/ccx/com.henjicc.henji-ai-ps_PS.ccx`；解压检查内容（`assets/`、`debug.json`、`icons/*`、`index.html`、`manifest.json`）与 `uxp.config.ts` 1:1 一致，两个面板与权限完整。
- **release.yml 适配**：`.github/workflows/release.yml` 由"打包整仓库 zip"改为基于 `app/` 构建——`working-directory: app`，`pnpm install --frozen-lockfile` → `pnpm ccx` → 用 `softprops/action-gh-release` 上传 `app/ccx/*.ccx`。
- **adapter skill 路径更新**：`.codex/skills/photoshop-ai-adapter/`（`SKILL.md` + `references/{architecture,model-checklist,provider-checklist,examples}.md`）从旧 CommonJS `modules/...` 路径全部更新为新 TS 路径（`app/src/{providers,models,core,features,photoshop,infrastructure,i18n,shared}/...`），并新增"Tools（非生成类工具）"小节说明 `core/types/tool.ts`/`tools/`/`features/tools/ToolsPanel.tsx` 的通用工具扩展模式。同步镜像一份到 `.claude/skills/photoshop-ai-adapter/`（不含 Codex 专属的 `agents/openai.yaml`），后续每次修改该 skill 都需同步镜像。
- **验证边界**：CCX 构建产物与内容已在本地核实；**CCX 在 Photoshop 中通过 UXP Developer Tool 实际安装加载**、以及 **GitHub Actions 在打 tag 后的真实运行**，本环境无法执行，留给用户验证。
- **空白面板根因修复**：用户实机验证发现 CCX（及解压后用 UDT 加载）首次 Load 面板空白、Reload 后恢复正常、控制台无报错。排查过程中一度误判为 terser 压缩问题（临时关闭 minify），最终定位真实根因：`<uxp-panel>` 由 `main.tsx` 的 React 组件以 JSX 动态创建,UXP 主机发现该节点存在一个很短的时间窗口（同类已知问题：`entrypoints.setup()` 延迟超过约 20ms 可能静默失败），业务 Bundle 越大越容易超时。修复：`<uxp-panel>` 改为 `index.html` 静态标签，`main.tsx` 用 `createPortal` 渲染内容（不再创建节点本身），`index.tsx` 增加节点存在性 + `DOMContentLoaded` 守卫。修复后已恢复 `minify: "terser"` 并通过用户实机验证（解压 UDT 首次 Load + Creative Cloud 正式安装均正常）。详见 `CLAUDE.md` 已知陷阱条目。

## Phase 6 完成记录

- **文件移动**（用户手动操作）：`app/` 下全部内容（`src/`、`public/`、配置文件、`package.json`/`pnpm-lock.yaml` 等）提升为仓库根；旧原生 JS 插件（`index.js`、`modules/`、`index.css`、根 `manifest.json`、`icons/`）整体移动归档至 `old_version/`（未删除，保留完整可读历史，含 `icons/icon.psd` 源文件）；根 `index.html` 替换为新工程版本；根 `.gitignore` 替换为新工程版本（原 `PSBananaUXP/`/`uxp-photoshop-plugin-samples/` 忽略项已不存在，未带入）。
- **AGENTS.md 同步**（用户手动操作）：内容与更新后的 `CLAUDE.md` 对齐（沟通执行/核心原则/工作流程/代码约束/安全约定/项目专属信息），不再保留旧版 CommonJS 专属规范。
- **README.md / CLAUDE.md 更新**：补充仓库根"开发"小节（技术栈 + pnpm 命令）；`CLAUDE.md` 项目专属信息改为描述提升后的状态（路径去掉 `app/` 前缀、旧代码位置改为 `old_version/`），新增 `<uxp-panel>` 静态标签陷阱记录。
- **遗留路径修复**（本次复查发现并修复）：
  - `eslint.config.js` 新增 `old_version/**` 忽略——否则 `pnpm lint` 会把已归档的旧 CommonJS 代码当成当前源码检查，报 700+ 个不相关错误。
  - `.github/workflows/release.yml` 的 `working-directory: app`、`cache-dependency-path: app/pnpm-lock.yaml`、`files: app/ccx/*.ccx` 全部改为仓库根路径——否则提升后 CI 会因找不到 `app/` 目录而失败。
  - `docs/rules/architecture.md`、`docs/rules/release-security.md` 中残留的 `app/` 路径前缀（`app/src/`、`app/vite.config.ts`、`app/globals.d.ts`、`app/dist`）去掉前缀；"旧实现映射"小节的 `modules/...` 路径加上 `old_version/` 前缀，与实际归档位置一致。
  - `.codex/skills/photoshop-ai-adapter/`（含 `.claude/skills/` 镜像）的 `SKILL.md` 与 `references/*.md` 中的 `app/src/...` 路径去掉 `app/` 前缀。
- **验证**：在新根目录下 `rm -rf node_modules && pnpm install --frozen-lockfile` 重新安装、`pnpm typecheck`/`pnpm lint`/`pnpm test`/`pnpm build` 全部通过，生成的 `dist/manifest.json` 内容与提升前一致。
