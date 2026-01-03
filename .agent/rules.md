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

- **敏感数据** (API Key): 使用 `secureStorage`
- **普通设置**: 使用 `localStorage`
- 函数位于 `modules/storage.js`

## 6. 代码风格

- 注释使用中文
- 字符串使用双引号 `""`
- 异步函数必须 `await`
- 错误处理使用 `try/catch` 并显示 `app.showAlert()`
