# Photoshop / UXP API 规则

> 读取时机：改变宿主生命周期、选区捕获、文档操作、原生控件绑定或 UXP 兼容边界时。

## 文档与权限边界

- 所有会改变文档的操作必须处于 `core.executeAsModal(...)` 内，统一经 [src/photoshop/modal.ts](../../src/photoshop/modal.ts) 封装。
- 读操作放 `src/photoshop/queries`，写操作放 `src/photoshop/commands`，descriptor 集中放 `src/photoshop/batch-play`；业务与 UI 不散落 `action.batchPlay`。
- 临时文件读写经 `src/infrastructure/filesystem` 边界；大文件读取尽量在 modal 外进行，减少宿主锁定时间。
- 采图（选区、消除、图层分离、放大与普通参考图层）优先使用只读无损的 `imaging.getPixels` + 内存编码（`encodeJpeg` / `encodeCompressedPng`），不改动文档尺寸、图层、活动标签或历史（避免画布闪烁、视口位移与临时标签闪窗）；落图置入优先使用 `placeEvent` + `smartObjectMore` 全画布对齐，避免 `app.open()` 连闪临时文档标签。仅在不支持的色彩模式、蒙版/样式/智能对象图层等位图降级路径回退到旧方式并确保失败时完整恢复；**SVG 矢量输出必须严格走 `placeEvent` 置入为矢量智能对象，不可用时 fail-closed 报错，严禁回退 `app.open()` 光栅化**。
- 上传、轮询与导入透传并检查取消信号，链路为面板 → use-case → SDK 宿主桥接 / Photoshop 操作，不能只改变按钮状态。
- API Key 与日志脱敏遵守 [security.md](security.md) 和 [observability.md](observability.md)，不在宿主适配层另建明文存储。
- UXP 缺少部分 Web API；新增依赖或使用浏览器 API 前确认宿主支持。外部版本行为不确定时按 [research.md](research.md) 核验。

## 面板启动与 WebView 约束

- 清单源为 [uxp.config.ts](../../uxp.config.ts)：manifestVersion 5，Photoshop minVersion 26.0.0 / apiVersion 2，`requiredPermissions.webview` 开启 `allow: "yes"`、`allowLocalRendering: "yes"`、`enableMessageBridge: "localAndRemote"`；主面板 ID 为 `ai-gen-panel`（内含编辑 / 生成 / 工具 / 任务四个 Tab），不得擅自更改。
- `<uxp-panel panelid="ai-gen-panel">` 及其内嵌 `<webview src="plugin:/webview-ui/ai-gen-panel.html">` 必须是 [index.html](../../index.html) 的静态节点，由 [src/index.tsx](../../src/index.tsx) 直接绑定宿主桥，不得用 React 动态创建或双挂载 `<webview>`。
- WebView 产物由 [vite.webview.config.ts](../../vite.webview.config.ts) 编译为经典 IIFE（`public/webview-ui/webview.js` + `webview.css`）以避免 `plugin:/` 协议下 ES Module CORS 问题，且宿主侧同时监听 `webview` 与 `window` 的 `message` 事件。
- 修改启动链路或清单权限后需在 Photoshop 中验证首次 Load 与 Reload，不能只验证热重载。

## 历史与验证

[迁移记录](migration-status.md) 与 [old_version](../../old_version/) 仅用于理解既有行为；不能直接复制旧 UI、旧 Provider 实现或把历史待验证状态当作当前证据。共享 `dist` 的处理见 [testing.md](testing.md)。
