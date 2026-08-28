# 架构规则

## 分层与依赖方向

固定调用链（自上而下，禁止反向依赖）：

```
React 组件 (app/, features/*/components)
  → feature use-case (features/*/use-cases, core/use-cases)
    → photoshop command/query (photoshop/commands, photoshop/queries)
       或 providers 适配器 (providers/*)
      → UXP / Photoshop API
```

- React 组件**禁止**直接出现：`require("photoshop")`、`action.batchPlay(...)`、`core.executeAsModal(...)`、直接读写 `uxp.storage`。这些必须经由对应层封装。
- 底层模块（core / photoshop / providers / infrastructure）不得反向依赖 UI 或业务编排。

## 目标目录（`src/`）

- `app/`：面板根组件与 bootstrap、错误边界。
- `features/<feature>/`：按功能纵切（edit / generate / tools / reference-images / task-center / settings / model-manager），每个含组件 + use-case。
- `core/types`、`core/models`（参数 schema + 模型注册表/排序/可见性/默认/过滤）、`core/use-cases`（无 DOM、无 React 的生成编排）。
- `models/<provider>/<model>.ts` + `models/index.ts`：模型定义与注册（扩展点）。
- `providers/`：Provider API 适配器（上传/提交/轮询/取消）。
- `photoshop/queries|commands|batch-play|modal`：PS 读/写操作、descriptor 集中、executeAsModal 封装。
- `infrastructure/storage|filesystem|network|logging`。
- `store/`：Zustand（当前模型、任务状态、跨文档任务）。
- `i18n/`、`shared/components|styles|utils`。

## 模型契约（与旧实现保持一致）

每个模型导出统一结构：`id`、`name`、`provider`、`providerId?`、`sortFamily?`、`sortVersion?`、`capabilities`、`defaultParams`、`paramLimits?`、`supportedRatios?`、`uiControls?`、`createPayload(options)`、`generate(payload, apiKey, isCancelled?)`。

- 面板层参数命名 `camelCase`；在 `createPayload()` 内转换为 Provider 的 `snake_case` 字段。
- 内部 helper 字段（如 `_imagesToUpload`、`_uploadTargetField`）不得泄漏到最终 HTTP 请求体。
- Edit 模式有 `selectionImage`（+ 可选 `referenceImages`）；Generate 模式无 `selectionImage`。仅 Edit 支持参考图时设 `ref_images: true` 且 `ref_images_generate: false`。
- 能力（`capabilities`）驱动 Edit/Generate 两个 Tab 的 UI 控件显示，含义以真实行为为准（`quality` / `quality_ui` / `resolution` 不可互换）。
- 供应商或模型专属参数通过模型的 `uiControls` 数据声明控件类型、一级/高级位置、默认值、范围和条件；两个 Tab 共享通用渲染与收集链路，禁止在 React 组件中按模型 ID 散落硬编码分支。
- `resolution` 直接决定输出尺寸，属于一级参数：当前有效渠道支持时必须常驻显示，不得收进“更多选项”或其他折叠区域。渠道不支持独立分辨率时才隐藏，并由渠道自身提供固定规格。

## UXP 原生 widget 在 React 中的绑定（重要）

`sp-*` 是 UXP 宿主原生 widget，已声明为 JSX intrinsic elements（`globals.d.ts`）。React 19 对自定义元素的 prop 采用"属性优先"策略（`propKey in element` 为真时执行 `element[prop] = value`）。部分 widget 的属性是 **getter-only**（如 `sp-picker` / `sp-menu-item` 的 `value`），用 JSX 受控 prop 传入会抛 `Cannot set property ... which has only a getter`，导致整棵 React 树挂载失败、面板空白。

规则：
- 不要给 `sp-*` 传 `value`/`selected` 等可能 getter-only 的受控 prop；改为通过 **属性**设置：`ref` 回调里 `el.setAttribute("value", ...)`，或挂载后用 ref `setAttribute`。
- 选择/输入值通过 **ref 读取**（`el.value` getter 可读），或监听 UXP 原生事件（`el.addEventListener("change", ...)`）。
- `placeholder`、`variant`、`style`、`onClick` 等可正常用 JSX（原插件即以属性/属性赋值方式使用，可设）。

## 旧实现映射（行为参考，勿直接复制 UI 代码；已归档于 `old_version/`）

- 模型注册：`old_version/modules/models/index.js`；模型管理/排序/可见性/默认/过滤：`old_version/modules/model_manager.js`；参数：`old_version/modules/param_schema.js`。
- Provider 适配：`old_version/modules/api/{ppio,kie,modelscope,grsai}.js`。
- PS 操作：`old_version/modules/photoshop/{selection,layer,layer_export}.js`。
- 尺寸/比例：`old_version/modules/panel/size_utils.js`、`old_version/modules/utils.js`(`adaptSizeForApi`)。
- i18n：`old_version/modules/localization.js`；存储：`old_version/modules/storage.js`。
- 新增 Provider/Model 的完整步骤见 `.codex/skills/photoshop-ai-adapter/`。
