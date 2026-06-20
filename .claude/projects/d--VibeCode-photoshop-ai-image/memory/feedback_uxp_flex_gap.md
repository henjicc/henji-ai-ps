---
name: uxp-flex-gap-limitation
description: UXP flexbox gap 属性对 Spectrum Web Components 无效，必须用 marginRight/marginLeft 替代
metadata:
  type: feedback
---
`gap` 在 UXP 的 flexbox 容器里对 `sp-*` Spectrum Web Components（如 `sp-textfield`、`sp-button`、`sp-textarea`）不生效。

**Why:** UXP 渲染引擎的已知限制，`gap` 只可靠作用于普通 HTML 元素之间，Web Component 宿主元素不参与 flex gap 计算。

**How to apply:**
- 需要在 flex 行里给 `sp-*` 组件之间加间距时，改用 `marginRight`（或 `marginLeft`）加在各子项或其 wrapper `div` 上。
- 如果要让 `sp-textfield` 正确参与 flex 伸缩，用一个 `div` 包住它再加 `flex: 1`，而不是直接在 `sp-textfield` 上设 flex 属性。
- `gap` 在纯 HTML 元素（`div`、`span`）之间仍然有效。
