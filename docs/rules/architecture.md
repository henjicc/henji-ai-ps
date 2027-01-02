# 架构规则

> 读取时机：改变模块职责、依赖方向、模型契约、SDK 适配边界或任务状态归属时。

## 职责与复用

- 先定位真实调用链、数据源与消费者，再选择修改位置；每个模块、类和函数职责清晰，底层不依赖展示层。
- 同一规则、契约与状态只维护一个权威来源；参数差异集中用配置或策略，不复制实现、不为未来可能性提前建框架。
- 临时 UI 状态留在局部，共享与持久化状态明确修改者、失效和恢复方式。不因结构相似强行合并变化原因不同的代码。
- 新增依赖前检查已有实现和标准库，按 [research.md](research.md) 核验兼容、维护、体积和许可；不要擅自升级核心依赖。
- 不引入裸类型逃逸、全局禁用检查或无说明的忽略标记；必要局部例外解释原因与退出条件。注释解释原因，不复述代码。
- 解决根因，不以吞错、弱化测试、关闭检查或无期限兼容双轨掩盖问题。重构仅限用户要求或当前修复必需范围。

## 分层与依赖方向

固定调用链（自上而下，禁止反向依赖）：

```
MyGo 原生 GPU 界面 (installer/internal/nativeui/) 或 UXP WebView 界面 (src/webview/)
  → 类型化消息桥 (protocol.ts: Go jsruntime ↔ headless-entry / client.ts ↔ host.ts)
    → feature use-case (features/*/use-cases, core/use-cases)
      → photoshop command/query (photoshop/commands, photoshop/queries)
         或 SDK 宿主桥接 (infrastructure/ai-sdk)
        → Desktop Companion 适配层（src/companion/ → Go HostService / net/http → HenjiBridge 命名管道）或 UXP API
```

- `src/webview/` 运行在独立 WebView2/WKWebView 沙箱内，**禁止**直接导入 `photoshop`、`uxp`、`src/photoshop/*`、`src/store/*`、`src/infrastructure/*`（由 `vite.webview.config.ts` 的 `guard-no-host-runtime-in-webview` 插件在构建期强制拦截）。
- 底层模块（core / photoshop / infrastructure）不得反向依赖 UI 或业务编排。

## 目录职责（相对 `src/`）

- `companion/`：外部悬浮窗版无头桌面适配层（`headless-polyfills.ts`、`headless-preload.ts`、`headless-entry.ts`、`ps-shim.ts`、`uxp-shim.ts`、`net-proxy.ts`），在进程内 QuickJS-NG 运行时挂载 `globalThis.__HENJI_DESKTOP_HOST__` 并直连 Go 原生 `fetch`/SSE、`WebSocket`、图像编解码、凭据与 `HenjiBridge.8li`，使全部核心业务与 Photoshop 逻辑零重写复用。

- `webview/`：WebView 面板根入口、Photoshop 4 主题样式（`styles/ps-theme.css`）、通用控件（`components/ui.tsx`）及各面板视图（`panels/`）。
- `webview-bridge/`：宿主与 WebView 之间的类型化协议（`protocol.ts`）、WebView 客户端桥（`client.ts`）及 UXP 宿主桥接（`host.ts`）。各领域的 RPC 处理函数在 `host/rpc/`，由 `host/rpc/index.ts` 汇总；新增方法加到对应领域文件，不写回 `host.ts`。
- `features/<feature>/`：按功能纵切（create / tools / task-center / prompt-optimization）的业务编排与 use-case。
- `core/types`、`core/media`（透明通道与图片格式检测、纯 TS 严格 SVG 净化）、`core/models`（参数 schema + 模型注册表/排序/可见性/默认/过滤）、`core/use-cases`（无 DOM、无 React 的生成编排）。
- `models/<provider>/<model>.ts` + `models/index.ts`：模型定义与注册（扩展点）。
- `infrastructure/ai-sdk/`：单一显式模型清单（`model-packs.ts`、`model-manifest.ts`）、UXP 网络/媒体兼容、SDK 生命周期与按需能力发现；供应商协议、上传、轮询与解析由 `@henjicc/ai-sdk` 负责，本仓不复制供应商实现，也不导入 SDK 整包目录。
- `infrastructure/comfyui/`：独立于 SDK 的本地/远程 ComfyUI 引擎边界（Henji Bridge v1 协议、纯 TS 无损 PNG 编码器、智能图拓扑分析器、HTTP/WS 客户端、工作流本地仓库、`workflow-to-model` 动态编译器与 `ComfyUiGenerationBridge`）；不破坏静态 SDK `MODELS` 与 SDK pack 之间的动态 1:1 覆盖不变量。
- `infrastructure/runninghub/`：独立于 SDK 的 RunningHub 内置服务商引擎边界（国内站 `.cn` / 国际站 `.ai` 双站客户端、AI 应用与工作流到动态模型映射、本地条目仓库与 `RunningHubGenerationBridge`），经 `ModelManager.setDynamicModels("runninghub", ...)` 仅向创作页注入动态模型，不接入提示词润色与静态 SDK 清单；站点偏好存共享 prefs `runninghub_site`，两站密钥分别存系统凭据库 `runninghub` / `runninghub-intl`。
- `photoshop/queries|commands|batch-play|modal`：PS 读/写操作（含 `comfy-capture.ts` Imaging 采图/Crop&Stitch/多图层捕获与 `comfy-place.ts`/`layer-stack.ts` 多语义落图）、descriptor 集中、executeAsModal 封装。
- 存储、文件系统和网络适配放 `infrastructure/` 对应模块；SDK 日志入口为 `infrastructure/ai-sdk/logger.ts`，不为目录对称新增 logging 层。
- `store/`：Zustand（当前模型、任务状态、跨文档任务，及非持久化瞬态 `task-live-store.ts` 用于高频 WS 进度与去噪预览，避免触发历史写盘）。
- `i18n/`、`shared/components|styles|utils`。

## 模型契约

每个模型导出统一结构：`id`、`name`、`provider`、`providerId?`、`sortFamily?`、`sortVersion?`、`capabilities`、`defaultParams`、`paramLimits?`、`supportedRatios?`、`uiControls?`、`createPayload(options)`。模型不包含 `generate()`；新模型优先通过 `src/models/shared/sdk-image-model.ts` 直接基于 SDK pack 声明并产出 `_sdkParams`，在 `src/infrastructure/ai-sdk/model-packs.ts` 与 `model-manifest.ts` 建立稳定 ID、用途与按需 SDK 包的唯一映射，经统一客户端执行。

- 面板层参数命名 `camelCase`；`createPayload()` 输出扁平语义载荷或直接产出 `_sdkParams`，不再伪造供应商 HTTP 协议壳再做二次逆向转换。
- 内部 helper 字段（如 `_imagesToUpload`、`_uploadTargetField`）不得泄漏到最终 HTTP 请求体。
- 挂载画布/选区时（编辑态，`attachCanvas: true`）有 `selectionImage`（+ 可选 `referenceImages`）；未挂载画布时（生成态，`attachCanvas: false`）无 `selectionImage`。仅编辑态支持参考图时设 `ref_images: true` 且 `ref_images_generate: false`。
- 能力（`capabilities`）驱动创作 Tab（编辑态 / 生成态）的 UI 控件显示，含义以真实行为为准（`quality` / `quality_ui` / `resolution` 不可互换）。
- 供应商或模型专属参数通过模型的 `uiControls` 数据声明控件类型、一级/高级位置、默认值、范围和条件；创作 Tab 在挂载与未挂载画布状态下共享通用渲染与收集链路，禁止在 React 组件中按模型 ID 散落硬编码分支。
- `resolution` 直接决定输出尺寸，属于一级参数：当前有效渠道支持时必须常驻显示，不得收进“更多选项”或其他折叠区域。渠道不支持独立分辨率时才隐藏，并由渠道自身提供固定规格。

## SDK 故障归属与模型适配

- 升级或排障 `@henjicc/ai-sdk` 时，先对照当前精确版本的公共类型，冻结 UXP 实际送入 SDK 的 DTO，再做同版本 SDK 最小直调；对外请求的授权与费用边界另行核对。
- 合法输入在 SDK 内失败，或供应商请求偏离官方契约，才回 Henji-AI 主仓修 SDK；UXP 序列化、受限 fetch、secureStorage 凭据、媒体编码、取消和宿主兼容问题在本项目修。
- `field?: T` 只允许省略或 `T`，不自动允许 `null`；不得放宽 SDK 校验掩盖宿主错误，也不得在本仓复制 SDK provider/parser。
- 新增 Provider / Model 时读取 [适配技能](../../.codex/skills/photoshop-ai-adapter/SKILL.md)，资料统一使用 [图片模型适配目录](../model-adaptation/README.md)。修改技能时核对 `.codex/skills/`、`.agents/skills/`、`.claude/skills/` 中该技能已有镜像，公共说明同步，不复制客户端专属元数据。
- 原生控件与静态面板节点约束集中在 [photoshop-api-rules.md](photoshop-api-rules.md)，UI 文案约束见 [frontend-ui.md](frontend-ui.md)。

## 任务与结果

- 创作（含编辑态与生成态）、擦除、放大、图层分离及 ComfyUI 工作流统一进入任务中心。生成成功与结果导入是不同阶段；导入失败保留生成结果，重试导入不得重新调用生成接口。
- 支持异步任务的请求保存查询检查点（`checkpoint.engine` 区分 `"sdk"`、`"comfyui"` 与 `"runninghub"`，缺省 `"sdk"` 向后兼容），恢复仅查询远端状态（SDK 调用 `continuePolling`、ComfyUI 查询 `/history` 与 `/queue`、RunningHub 按提交时记录的站点与对应密钥查询 `/openapi/v2/query` 并无密钥下载结果）。未拿到检查点的中断请求显示状态未知，不自动重新提交。
- 动态 ComfyUI 工作流经 `ModelManager.setDynamicModels("comfyui", ...)` 注入运行期模型列表，与静态 `MODELS` 隔离；远程 ComfyUI 鉴权凭据统一走 `uxp.storage.secureStorage`，不得落明文 `localStorage` 或日志。
- 历史索引保存上一份有效备份；图片与查询参数放在独立文件中。启动仅加载任务信息，历史图片和配准数据按需读取。结果缓存上限控制新增图片写入，不自动删除待处理结果。
- 悬浮窗的 QuickJS 堆有固定上限，4K 结果的 data URL 可达数十 MB：判断类型只解析 data URL 头部（`src/core/media/data-url.ts`），不对整串做 `new URL()`、`trim()` 或正则；未落盘的大图不进入界面快照，落盘后改用本地历史地址并释放内存，放置、另存等操作按需从磁盘取回。快照构建失败必须能自行恢复，不得留下永久占用标记。
- 悬浮窗只允许一个实例：再次打开时唤醒已有实例并等待其确认；仅当旧进程无响应且身份核实（进程创建时间与路径）后才接管，启动中或窗口仍有响应时不得结束它，macOS 只提示不强杀。用 `CreateEvent` 获取同名事件时，`ERROR_ALREADY_EXISTS` 仍返回有效句柄，不能当作失败丢弃。
- 跨会话按文档路径与尺寸关联，未保存或旧版无路径的任务由用户选择当前文档。不得仅凭文件名或 Photoshop 会话内 ID 自动恢复关联。
- 持久化变更考虑旧数据、部分完成、重复恢复与退出条件，不以静默丢字段或重置用户数据实现兼容。错误与恢复验证见 [observability.md](observability.md) 和 [testing.md](testing.md)。

## 旧实现映射（行为参考，勿直接复制 UI 代码；已归档于 `old_version/`）

- 模型注册：`old_version/modules/models/index.js`；模型管理/排序/可见性/默认/过滤：`old_version/modules/model_manager.js`；参数：`old_version/modules/param_schema.js`。
- Provider 适配：`old_version/modules/api/{ppio,kie,modelscope,grsai}.js`。
- PS 操作：`old_version/modules/photoshop/{selection,layer,layer_export}.js`。
- 尺寸/比例：`old_version/modules/panel/size_utils.js`、`old_version/modules/utils.js`(`adaptSizeForApi`)。
- i18n：`old_version/modules/localization.js`；存储：`old_version/modules/storage.js`。
- 新增 Provider/Model 的完整步骤见 `.codex/skills/photoshop-ai-adapter/`。
