# 发布与源码保护规则

## 当前范围（本次重构）

- 生产构建（`pnpm ccx` / `pnpm zip`，MODE=package/zip）：`sourcemap: false`（见 `app/vite.config.ts`）。
- 生产构建（MODE=package/zip）启用 `minify: "terser"`。此前一度怀疑压缩导致真机空白面板而临时关闭，已排查确认压缩不是根因——真正原因是 `<uxp-panel>` 由 React 动态创建，UXP 主机发现该节点的时间窗口被大 Bundle 拖慢导致静默失败（已修复，见 `CLAUDE.md` 已知陷阱：`<uxp-panel>` 必须是 `index.html` 静态标签，React 用 `createPortal` 渲染内容）。修复后已恢复 terser 压缩。
- dev/build 模式保留 inline sourcemap 便于调试；生产产物（ccx/zip）不得包含 sourcemap。
- 仅分发 `app/dist` / 打包后的 `.ccx`，不分发 TS 源码。

## 后续可选层（当前不实现，按需演进）

`.ccx` 本质是 ZIP，压缩+混淆只增加逆向成本，不能提供绝对保护。按价值递增可选：

1. **选择性 JS 混淆**：仅对 `core/`、`core/use-cases`、`photoshop/commands` 等做标识符重命名/字符串编码/移除日志；不要对 React、第三方依赖、整个 UI bundle 重度混淆，不开启全局控制流扁平化（性能损耗）。
2. **UXP Hybrid C++**：把少量高价值算法接口下沉到 `.uxpaddon`（需 Win x64 / mac Intel / mac Apple Silicon 三套编译，mac 还需签名公证）。
3. **服务器端逻辑**：私有算法、API 密钥、授权校验放服务器。

引入任一层前先评估复杂度与收益；对当前免费、功能简单的插件，打包压缩通常已足够。
