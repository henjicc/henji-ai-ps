# Photoshop / UXP API 规则

> 读取时机：改变宿主生命周期、选区捕获、文档操作、原生控件绑定或 UXP 兼容边界时。

## 文档与权限边界

- 所有会改变文档的操作必须处于 `core.executeAsModal(...)` 内，统一经 [src/photoshop/modal.ts](../../src/photoshop/modal.ts) 封装。
- 读操作放 `src/photoshop/queries`，写操作放 `src/photoshop/commands`，descriptor 集中放 `src/photoshop/batch-play`；业务与 UI 不散落 `action.batchPlay`。
- 临时文件读写经 `src/infrastructure/filesystem` 边界；大文件读取尽量在 modal 外进行，减少宿主锁定时间。
- 捕获选区用 `suspendHistory` / `resumeHistory` 管理临时操作，确保失败时也恢复，不留下永久历史污染。
- 上传、轮询与导入透传并检查取消信号，链路为面板 → use-case → SDK 宿主桥接 / Photoshop 操作，不能只改变按钮状态。
- API Key 与日志脱敏遵守 [security.md](security.md) 和 [observability.md](observability.md)，不在宿主适配层另建明文存储。
- UXP 缺少部分 Web API；新增依赖或使用浏览器 API 前确认宿主支持。外部版本行为不确定时按 [research.md](research.md) 核验。

## 面板启动约束

- 清单源为 [uxp.config.ts](../../uxp.config.ts)：manifestVersion 5，Photoshop minVersion 23.0.0 / apiVersion 2；面板 ID 为 `ai-gen-panel` 与 `task-center-panel`，不得擅自更改。
- 两个 `<uxp-panel panelid="...">` 必须是 [index.html](../../index.html) 的静态节点；React 经 [src/main.tsx](../../src/main.tsx) 的 `createPortal` 渲染内容，不能用 JSX 动态创建宿主面板节点。
- 历史上动态创建节点曾导致首次 Load 空白、Reload 恢复且无报错。保留静态发现顺序，不以关闭压缩或吞错处理此类问题；修改启动链路后需验证首次 Load 与 Reload，不能只验证后者。

## 原生 widget 的 React 绑定

- `sp-*` 是 UXP 原生 widget，类型声明见 [globals.d.ts](../../globals.d.ts)。优先复用 [共享包装组件](../../src/shared/components/)。
- 部分原生属性为 getter-only；直接在 JSX 传受控 `value` / `selected` 可能触发 React 属性赋值并导致整棵面板挂载失败。
- 沿用已验证的 ref / `setAttribute` 和原生事件模式；读取值可通过 ref getter 或 `change` 事件，事件监听需清理。
- `SpPicker` 中的选项通过 `slot="options"` 挂载，由选项 `selected` attribute 维护显示。不要将此宿主约束误套成普通 HTML select。
- 更改包装组件时检查所有受影响消费者；实际宿主验证按 [testing.md](testing.md) 默认交给用户。

## 历史与验证

[迁移记录](migration-status.md) 与 [old_version](../../old_version/) 仅用于理解既有行为；不能直接复制旧 UI、旧 Provider 实现或把历史待验证状态当作当前证据。共享 `dist` 的处理见 [testing.md](testing.md)。
