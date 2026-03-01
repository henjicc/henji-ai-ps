# AGENTS.md
使用中文回复，每次回复开头都添加"💡"
除非用户要求，否则禁止创建文档，禁止在处理完问题后创建总结文档
实际测试验证交给用户执行

**项目概览**
- Adobe Photoshop UXP 插件，包含两个面板：主面板 `ai-gen-panel` 与模型管理面板 `model-manager-panel`。
- 入口：`index.js` 通过 `entrypoints.setup` 挂载两个面板。
- 技术栈：原生 HTML/CSS/JS，无构建工具；Spectrum Web Components；CommonJS 模块规范。

**目录速览**
- `index.js`：UXP 入口，注册面板。
- `modules/panel/`：主面板 UI 与业务逻辑（Edit/Generate/Tools）。
- `modules/model_settings/`：模型管理面板。
- `modules/models/`：模型定义（各 Provider + 统一结构）。
- `modules/api/`：API 适配器（PPIO、ModelScope、KIE、Grsai）。
- `modules/photoshop/`：PS 选区/图层操作封装。
- `modules/storage.js`：本地存储与 API Key 管理（secureStorage）。
- `modules/localization.js`：中英文国际化。
- `index.html` / `index.css`：面板主 HTML 与样式。

**核心流程（简要）**
- Edit Tab：`modules/panel/generate.js`
  - 读取选区 → 尺寸调整/比例约束 → 选区截图 → 组装参数 → `model.createPayload` → `model.generate` → `placeImageToSelection`
- Generate Tab：`modules/panel/generate_tab.js`
  - 读取选区（仅尺寸）→ 比例/尺寸调整 → 组装参数 → `model.createPayload` → `model.generate`
- 任务状态统一由 `modules/panel/task_state.js` 管理（生成/取消按钮联动）。

---

## 开发规范（与 `base.md` 保持一致）
- 模块语法：**仅 CommonJS** (`require`/`module.exports`)。
- 命名规范：
  - 变量/函数：`camelCase`
  - 类：`PascalCase`
  - 常量：`UPPER_SNAKE_CASE`
  - 文件名：`snake_case.js`
- 内部参数命名：`camelCase`。
- API 参数命名：在 `createPayload` 内转换为 `snake_case`。

---

## 参数与能力系统
- 标准参数：定义于 `modules/param_schema.js`，面板层统一传递给 `model.createPayload(options)`。
- 标准参数（面板 → Model）：
  - `prompt`, `width`, `height`, `selectionImage`, `referenceImages`, `isEditMode`, `quantity`, `quantityPrefix`, `watermark`
- Model 能力（`capabilities`）决定 UI 控件显示：
  - `auto_size`, `multi_image`, `ref_images`, `maxRefImages`, `maxRefImagesGenerate`, `optimize_prompt`,
    `negative_prompt`, `steps`, `guidance`, `max_size_input`, `resolution`, `quality`, `quality_ui`,
    `grsai_model_selector`, `grsai_resolution`, `grsai_gpt_version`, `forceRatioLimit`
- 面板逻辑会根据 `capabilities` 与 `paramLimits/defaultParams` 动态显示/初始化控件。

---

## 新增模型（最常见的扩展点）
1. 在 `modules/models/<provider>/` 新建模型文件（参考现有结构）。
2. 必须导出标准结构：
   - `id`, `name`, `provider`, `providerId`(可选)
   - `capabilities`, `defaultParams`, `paramLimits`
   - `createPayload(options)`：将 `options` 转为 API 需要的字段（含 snake_case 转换）
   - `generate(payload, apiKey, isCancelled?)`：调用 API 并返回图片 URL 数组
3. 在 `modules/models/index.js` 注册模型。
4. 注意：
   - Edit Tab 时把 `selectionImage` 与 `referenceImages` 合并（选区图一般在首位）。
   - 尺寸建议经 `adaptSizeForApi`/`clampToMaxPixels` 处理，保证 8 的倍数与像素限制。
   - 如果模型需要比例强制限制，设置 `capabilities.forceRatioLimit = true` 并配置 `supportedRatios`。

---

## 新增 API Provider
1. 在 `modules/api/` 增加适配器（参考 `ppio.js`/`modelscope.js`/`kie.js`/`grsai.js`）。
2. 在 `modules/storage.js` 的 `PROVIDERS` 添加配置（名称/endpoint）。
3. 在 `modules/panel/init.js` 中添加 API Key 输入逻辑，并补充 `localization` 文案。
4. Model 中设置 `providerId` 以匹配存储 key（默认使用 `provider` 小写）。

---

## UI 与本地化
- 面板 HTML 由 `modules/panel/html.js` 拼装并注入，样式在 `index.css`。
- 文案统一通过 `modules/localization.js` 的 `t()`，HTML 使用 `data-i18n` / `data-i18n-placeholder`。
- 改动 UI 时同步更新：HTML → JS 事件绑定 → CSS → i18n 文案。

---

## Photoshop/UXP 约束与最佳实践
- 所有会改变文档的操作必须包在 `core.executeAsModal` 中。
- 选区/图层操作统一走 `modules/photoshop/`，不要直接散落在业务代码。
- API Key 使用 `uxp.storage.secureStorage`，不要明文存储。
- 记录 payload 时使用 `truncateBase64ForLog`，避免输出完整 base64。
- UXP 缺少部分 Web API（如 `window.matchMedia`），新增依赖请确认可用性。

---

## 工具系统（Tools Tab）
- 工具定义在 `modules/tools/*.js`，由 `modules/tools/index.js` 汇总。
- Tool 结构参考 `quick_save.js`：
  - `id`, `name`, `description`, `parameters[]`, `execute(params)`
- 参数 UI 由 `modules/panel/tools_tab.js` 动态渲染。
- 参数持久化使用 `getToolParams`/`saveToolParams`。

---

## 手动验证建议（无自动化测试）
- 启动插件后检查：
  - Edit Tab：选区生成、参考图上传、尺寸调整、取消生成
  - Generate Tab：比例选择器、参考图、模型切换
  - Settings：API Key、语言切换、比例预设、图层颜色
  - Model Manager：模型显示开关与默认模型
- 若新增 Provider/Model，至少验证一次完整请求 + 结果回填。
