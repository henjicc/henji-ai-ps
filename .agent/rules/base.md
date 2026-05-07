---
trigger: always_on
---

## 开发规范

### 代码风格

- **模块语法**: 使用 CommonJS (`require`/`module.exports`)，不使用 ES Modules
- **命名规范**:
  - 变量/函数: `camelCase`
  - 类名: `PascalCase`
  - 常量: `UPPER_SNAKE_CASE`
  - 文件名: `snake_case.js`
- **内部参数命名**: 统一使用 `camelCase`（如 `referenceImages`、`optimizePrompt`）
- **API 参数命名**: 在 `createPayload` 中转换为 `snake_case`（如 `negative_prompt`）

### 验证约定

- **代码自查由 Codex 负责**：在提交修改前，优先做静态检查、代码路径检查、最小化脚本验证和逻辑一致性检查。
- **实际运行验证由用户负责**：不要主动执行需要 Photoshop/UXP 实际环境、真实联网生成、真实界面交互的联调测试，除非用户明确要求。
- **避免不必要测试**：如果问题已经可以通过代码阅读、局部脚本验证或静态推导确认，就不要重复补做运行测试。
- **汇报方式**：回复中说明“已完成代码层自查，实际测试由用户执行”即可，不要把未做的联调测试包装成已验证。

### 新增模型

1. 在 `modules/models/<provider>/` 创建模型定义文件
2. 导出以下标准结构：

```javascript
module.exports = {
    id: "model-id",           // 唯一标识符
    name: "Display Name",     // UI 显示名称
    provider: "Provider",     // 提供商名称
    providerId: "provider",   // API Key 存储 ID（可选，默认用 provider 小写）
    sortFamily: "family",     // 可选：同系列模型分组排序
    sortVersion: "5.0-lite",  // 可选：系列内按新到旧排序
    
    capabilities: {           // 能力配置 → 决定 UI 显示哪些控件
        auto_size: true,      // 2K/4K 尺寸选项
        multi_image: true,    // 批量生成
        ref_images: true,     // 参考图上传
        maxRefImages: 8,      // 最大参考图数量
        optimize_prompt: true,// 提示词优化选项
        negative_prompt: true,// 负面提示词输入
        steps: true,          // 采样步数滑块
        guidance: true,       // 引导系数滑块
        max_size_input: true  // 尺寸最大值输入
    },
    
    defaultParams: { ... },   // 参数默认值
    paramLimits: { ... },     // 参数范围（供 UI 校验）
    
    createPayload: (options) => { ... },  // 将标准参数转为 API 请求体
    generate: async (payload, apiKey) => { ... }  // 调用 API 并返回图片 URL 数组
};
```

3. 在 `modules/models/index.js` 注册模型
4. 如果是同一供应商下的版本迭代模型（如 Seedream 4.0 / 4.5 / 5.0 Lite），补充 `sortFamily` 和 `sortVersion`，让新版本稳定排在旧版本前面

### 新增 API 提供商

1. 在 `modules/api/` 创建 API 类（参考 `ppio.js` 或 `modelscope.js`）
2. 在 `modules/storage.js` 的 `PROVIDERS` 常量添加配置
3. 设置面板会自动为新提供商显示 API Key 输入框

### 参数系统

#### Panel → Model 参数契约 (`standardOptions`)

Panel 层 (`generate.js`/`generate_tab.js`) 传递给 Model 的 `createPayload(options)`:

| 参数 | 类型 | 说明 |
|------|------|------|
| `prompt` | string | 用户提示词 |
| `width` | number | 调整后的宽度 |
| `height` | number | 调整后的高度 |
| `selectionImage` | string \| null | Edit Tab: 选区截图 (base64)；Generate Tab: null |
| `referenceImages` | string[] | 用户手动上传的参考图 (不含选区) |
| `isEditMode` | boolean | true = Edit Tab, false = Generate Tab |
| `quantity` | number | 生成数量 (默认 1) |
| `quantityPrefix` | string | 批量生成时的提示词前缀 |
| `watermark` | boolean | 是否添加水印 |

> **职责边界**：
> - Panel 层只负责收集原始数据并标记模式。
> - Model 层负责按需合并 `selectionImage` 和 `referenceImages`。

#### 标准参数定义

- **标准参数**（`param_schema.js` → `STANDARD_PARAMS`）: 所有模型共用
  - `prompt`, `width`, `height`, `selectionImage`, `referenceImages`, `isEditMode`, `quantity`, `watermark`
- **特定参数**（`MODEL_SPECIFIC_PARAMS`）: 按模型 `capabilities` 启用
  - `optimizePrompt`, `negativePrompt`, `steps`, `guidance`, `maxSize`, `resolution`, `quality`

### Panel 模块职责

| 文件 | 职责 |
|------|------|
| `init.js` | 初始化、Tab 切换、模型选择器 |
| `generate.js` | 编辑模式（基于选区）生成 |
| `generate_tab.js` | 生成 Tab（文生图/图生图） |
| `ref_image_manager.js` | 参考图上传管理 |
| `size_utils.js` | 尺寸计算与比例调整 |
| `results.js` | 生成结果展示 |
| `settings.js` | 设置面板逻辑 |

### UXP 注意事项

- 无 `window.matchMedia`，需 polyfill
- 网络权限已配置 `domains: "all"`
- 国际化支持中英文（`localization.js`）

---

## 项目信息

### 技术栈

- **平台**: Adobe Photoshop UXP 插件
- **语言**: HTML + CSS + JavaScript（原生，无构建工具）

### 目录结构

```
photoshop-ai-image/
├── index.js              # UXP 入口点
├── index.html            # 面板 HTML
├── index.css             # 样式
├── manifest.json         # 插件清单
└── modules/
    ├── panel/            # 面板模块（已拆分）
    ├── models/           # 模型定义
    │   ├── ppio/         # PPIO 模型
    │   └── modelscope/   # 魔搭模型
    ├── api/              # API 适配器
    ├── model_manager.js  # 模型管理器
    ├── param_schema.js   # 参数 Schema
    ├── storage.js        # 存储管理
    └── localization.js   # 国际化
```
