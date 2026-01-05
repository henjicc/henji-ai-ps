# 项目开发规范 (AI Coding Rules)

这是一个 Photoshop UXP 扩展项目。以下是开发时需要遵循的规范。

## 1. 技术栈

- **平台**: Adobe UXP (Photoshop 2022+)
- **模块格式**: CommonJS (`require` / `module.exports`)
- **UI 组件**: Spectrum Web Components (`sp-*`)
- **API**: Photoshop DOM API + `batchPlay`

## 2. 多语言支持 (i18n)

### 翻译文件
- 位置: `modules/localization.js`
- 结构: `{ zh: {...}, en: {...} }` 对象

### 添加新文本
1. 在 `localization.js` 中添加翻译键值对 (zh 和 en)
2. 在 HTML 中使用 `data-i18n` 属性标记元素:
   ```html
   <sp-label data-i18n="your_key">默认中文</sp-label>
   ```
3. 对于 placeholder 使用 `data-i18n-placeholder`:
   ```html
   <sp-textfield data-i18n-placeholder="your_placeholder_key" placeholder="默认文本">
   ```
4. 动态文本使用 `t()` 函数:
   ```javascript
   const { t } = require("./localization.js");
   await app.showAlert(t("error_key"));
   ```

## 3. UXP 关键模式

### executeAsModal
所有修改 Photoshop 状态的操作**必须**在 `executeAsModal` 中执行:
```javascript
const { core } = require("photoshop");
await core.executeAsModal(async (ctx) => {
    // 修改操作
}, { commandName: "操作名称" });
```

### 文件操作
使用 `require("uxp").storage.localFileSystem`:
- 读取二进制: `file.read({ format: require("uxp").storage.formats.binary })`
- 注意返回值可能是 `{ binary_data: ArrayBuffer }` 或直接 `ArrayBuffer`

### 网络请求
在 `manifest.json` 的 `requiredPermissions.network.domains` 中声明域名。

## 4. Tab 导航

使用 div-based 自定义 Tab (非 `sp-tabs` 组件):
```html
<div class="sp-tab" data-tab="tabName">
    <sp-label data-i18n="tab_key">标签名</sp-label>
</div>
```
切换逻辑在 `panel.js` 的 `switchTab()` 函数中。

## 5. 存储

- **敏感数据** (API Key): 使用 `secureStorage`，Key 格式为 `${provider_id}_apiKey`。
- **普通设置**: 使用 `localStorage`
- 函数位于 `modules/storage.js`

## 6. 代码风格

- 注释使用中文
- 字符串使用双引号 `""`
- 异步函数必须 `await`
- 错误处理使用 `try/catch` 并显示 `app.showAlert()`

### 7. 模型与供应商架构 (Model Architecture)

项目采用基于文件的模块化架构，严禁在 UI 层 (`panel.js`) 硬编码模型逻辑。

#### 核心原则
1.  **Model Manager**: 一切模型获取均通过 `ModelManager` (`modules/model_manager.js`)。
2.  **单一模型文件**: 每个模型必须由于一个独立的 JS 文件定义（位于 `modules/models/<provider>/<model_id>.js`）。
3.  **UI 驱动**: UI 控件（如多图滑块、尺寸按钮）必须根据模型的 `capabilities` 配置动态显示/隐藏。

#### 添加新模型流程
1.  **创建文件**: 在 `modules/models/<provider>/` 下复制现有模型文件。
2.  **配置 Metadata**:
    *   `id`: `provider-model-name` (e.g. `ppio-seedream-4.5`)
    *   `provider`: 供应商 ID (e.g. `ppio`)
    *   `capabilities`: 配置功能开关 (`multi_image`, `auto_size`, `feather`, `ratios`, `ref_images`)
3.  **实现适配器**:
    *   **Payload 差异**: 仔细对照 API 文档。即使同一供应商，字段名也可能不同（如 `image` vs `images`, `max_images` 嵌套位置差异）。
    *   **Endpoint 动态化**: 底层 API Client (如 `PpioApi`) **禁止硬编码 API URL**，必须通过 `generate` 方法的参数传入。
    *   **特殊逻辑**: 如 Prompt 前缀、多图顺序生成 (Sequential Generation) 等 hack 逻辑应封装在 `createPayload` 中。
    *   `createPayload(options)`: 将通用 UI 参数转换为供应商特定的 JSON Payload。
    *   `generate(payload, apiKey)`: 调用底层的纯 HTTP Client (`modules/api/xxx.js`)。
4.  **注册**: 在 `modules/models/index.js` 中引入并导出。

#### 命名规范
*   **Provider ID**: 小写，如 `ppio`, `stability`。
*   **Logs**: 使用 `[Provider:Model]` 前缀，如 `console.log("[PPIO:Seedream] Generating...")`。

## 8. UXP 平台限制 (Known Limitations)

在 UXP 环境中，以下标准 Web API 可能不完全支持或行为不同：

- **HTML5 Drag and Drop**: 不支持 `draggable` 属性和 `dragstart/dragend/drop` 事件。**替代方案**: 使用 Pointer Events (`pointerdown/pointermove/pointerup`) 手动实现。
- **CSS opacity**: 某些场景下可能不生效。**替代方案**: 使用固定颜色值（如 `#888888`）。
- **CSS gap**: Flex/Grid 的 `gap` 属性兼容性不稳定。**替代方案**: 使用 `margin`。

## 9. 多 Tab 状态管理

当存在多个功能 Tab（如编辑、生成）时：

### 状态隔离
- 每个 Tab 应有独立的状态变量，使用前缀区分：
  ```javascript
  // 编辑 Tab
  let currentModelId = "seedream-4.5";
  let refImages = [];
  
  // 生成 Tab
  let genModelId = "seedream-4.0";
  let genRefImages = [];
  ```

### UI 元素 ID
- 使用前缀区分不同 Tab 的元素：
  - 编辑 Tab: `#model-selector`, `#btn-generate`, `#results-section`
  - 生成 Tab: `#gen-model-selector`, `#gen-btn-generate`, `#gen-results-section`

### 初始化函数
- 将 Tab 初始化逻辑分离到独立函数（如 `initGenerateTab()`），在 `initPanel()` 中调用。

## 10. 模型能力字段 (Capabilities)

在 `capabilities` 对象中定义模型功能，UI 层据此动态显示/隐藏控件：

| 字段 | 类型 | 说明 |
|------|------|------|
| `auto_size` | boolean | 是否支持自动尺寸 (2K/4K) |
| `multi_image` | boolean | 是否支持多图生成 |
| `optimize_prompt` | boolean | 是否支持提示词优化 |
| `ref_images` | boolean | 是否支持参考图上传 |
| `maxRefImages` | number | 最大参考图数量（默认 8）|
| `feather` | boolean | 是否支持羽化（客户端功能）|

