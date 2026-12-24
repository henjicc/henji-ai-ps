# Photoshop 原生插件与 ExtendScript 桥接

> 适用范围：用 `.8li` 插件加外部程序操作 Photoshop，不经过 UXP；涉及读取像素、置入图片、选区与颜色。UXP 内的操作见 [`photoshop-api-rules.md`](../photoshop-api-rules.md)。
> 来源：2026-12 在 Windows 的 Photoshop 2021（22.5.9）与 2026（27.8.0）实机测得。macOS 未验证。耗时是单台机器的量级，只用来比较方案。

## 许可证

Adobe Photoshop SDK 协议第 12 条禁止把 SDK 与 GPL、LGPL 类软件“结合或使用”。源码里不放 SDK 也受约束，因为编译要用它的头文件。因此用到 SDK 的部分要做成独立程序、使用非 GPL 许可证，不与 GPL 代码互相复制或链接；SDK 文件不进仓库和公开 CI。这是对协议的理解，不是法律结论。

## 性能

- **慢在进出插件，不在搬运像素。** 每次调用导出或滤镜模块，不论图片多小都有约 0.3–0.5 秒固定开销。堆栈采样显示，时间主要花在每个阶段前后禁用、启用全部面板。
- **采集**：让导出模块在 `exportSelectorPrepare` 就读完像素，再返回 `userCanceledErr`，跳过后续阶段，约 0.5 秒降到 0.2 秒。脚本要捕获这个“取消”异常，并以是否收到像素判断成败。
- **逐层内存读取（`ReadLayerDesc`）**：导出模块的 `documentInfo->layersDescriptor` 包含文档所有图层（含隐藏/关眼图层、智能对象与文字层的渲染通道），配合 `ChannelPortProcs::readPixelsProc` 与 `PSScaling` 可在单次导出内零闪屏直出缩略图或单图层像素。注意 **`ReadLayerDesc::sheetID` 实际是 0 基图层栈索引（等于 ActionManager `itemIndex - 1`，背景层或最底层为 `0`），并非持久 `layerID`**；不要把 `0` 当作合并图哨兵值，须通过 `itemIndex` 映射到 `layerID`。
- **放回**：直接用 `Plc ` 置入文件。用滤镜模块写像素试过，更慢。
- 复制文档、存文件、关闭副本这条路最慢，只留给需要 Photoshop 转换颜色的文档（CMYK、灰度、32 位等）。
- 优化前先逐步计时。这几处瓶颈都和最初的猜测不同。

## 置入与选区

- `Plc ` 可以同时带偏移和缩放，一步到位。基准点是当前选区中心，没有选区时是画布中心。
- 没有分辨率信息的 PNG 按 72 ppi 计算，在 144 ppi 文档里会放大一倍，要按文档分辨率换算比例。
- 首选项可能改变置入大小，所以置入后要读 `smartObjectMore` 的四角坐标核对。图层 `bounds` 不含透明边，不能用来对位。
- **置入会清除选区，而且不能用“重新选择”恢复**，要先存成通道。
- 生成期间用户可能改选区，蒙版必须用采集时的选区，不能用放回时的。

## 颜色

**不要依赖 Photoshop 按 PNG 内嵌配置转换颜色。** 在测试用的 PS 2021（22.5.9）和 PS 2026（27.8.0，`colorSettings="Custom"`）上，不带标记、带 13 字节 `sRGB` 块、甚至带完整 `iCCP` sRGB 配置的 PNG 通过 `Plc ` 置入 Adobe RGB (1998) 文档时，结果完全相同，都没有转换（鲜艳红 `{220,40,30}` 漂移为 `{255,35,23}`）。稳妥做法是在置入前先按目标文档 ICC 把像素换算到文档色彩空间，再嵌入同一份文档 ICC（悬浮窗版在 Go 侧使用文档原始二进制 ICC，UXP 版在 `srgb-tagging.ts` 对 Adobe RGB / Display P3 / ProPhoto RGB 预换算并嵌入匹配 `iCCP`，两者在实机 PS 2026 均回读精确 `{220,40,30}`）。

灰色在 sRGB 与 Adobe RGB 之间几乎不变，**测颜色必须用鲜艳的颜色**，否则测试会误判通过。

## 脚本与调用

- 带唯一名称的模块要用 `stringIDToTypeID("<唯一名称>")` 调用。用四字符代码时，导出模块**不报错也不执行**。
- `suspendHistory` 只能包住一段同步脚本。要合并成一步撤销的操作，必须放在同一段脚本里。
- 必须设置 `DialogModes.NO`，否则一个提示框就会让脚本一直卡住。
- 主窗口还没显示或有模态对话框时不要执行脚本，应返回“忙”，让客户端稍后重试。
- ExtendScript 是 ES3，没有内置 `JSON`。
- **`ActionReference.getContainer()` 到顶时不返回 `null`**，而是返回一个底层指针为空的 `ActionReference` 壳对象；继续对其调用 `getForm()` 会抛出 Error 1208（`遇到 NULL 指针` / `NULL pointer encountered`）。递归序列化 `executeAction` 返回描述符时必须在 `getForm()` / `getDesiredClass()` 外层 `try/catch` 判停，避免动作执行成功后在反序列化阶段把结果覆盖为错误描述符。
- **不要用自建四字符表覆盖 `stringIDToTypeID()`**：Photoshop 原生 `stringIDToTypeID` 已覆盖全部标准键名与枚举；手写不存在的四字符码（例如把 `bicubicSmoother` 错写成 `charIDToTypeID("BcbS")`）不会在 ExtendScript 层抛错，而是会把非法枚举值传进 Photoshop 原生 C++ 变换引擎直接导致宿主进程闪退。只在 `stringIDToTypeID` 返回 `0` 且键长度为 4 时回退到 `charIDToTypeID`。
