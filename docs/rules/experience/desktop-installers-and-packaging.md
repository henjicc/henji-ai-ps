# 跨平台桌面安装包设计与验包（Windows NSIS / macOS DMG）

> 适用范围：打包、定制或排查跨平台桌面应用安装包（Windows NSIS、macOS `.app`/`.dmg`）、桌面图标清晰度、打包后自动化验包及跨平台 CI Runner 构建踩坑。macOS 签名证书、DR 与 TCC 系统权限见 [`macos-signing-permissions.md`](macos-signing-permissions.md)，版本/Tag 与 Release 流水线纪律见 [`release-and-distribution.md`](../release-and-distribution.md)。
> 来源：跨平台桌面应用（Windows + macOS，Tauri / Rust / Node.js 技术栈）真实多版本打包与发版排坑整理，2026-12。文内工具版本号（如 `dmgbuild` 组合）为 2026-12 实测锁定的参考值，新项目接入前核对最新兼容版本。

## 跨平台打包通用陷阱

- **平台专有配置彻底隔离**：平台专属的 sidecar、动态库或安装脚本放在独立平台覆盖配置（如 `tauri.windows.conf.json`），不混入公共打包配置。
- **删打包资源必须查全部覆盖配置并拆包实查**：多数打包器对平台覆盖配置执行字段合并而非覆写删除，只删公共配置里的某项资源会被平台覆盖文件悄悄加回来。增删打包资源后必须对真实产物拆包核对（Windows 用 `7z l <setup.exe>`，macOS 挂载 `.dmg` 检查 `.app` 内容），不凭配置文件推断结果。
- **`bundle.resources` 严禁硬引用 `target/release`**：许多构建器在 `debug` 和测试 profile 下也会检查或复制 `bundle.resources`。路径写死 `target/release` 会导致新克隆仓库跑 `dev` 或单测前被迫先编译一次耗时的 `release`。应由构建脚本把运行库同步到与 profile 无关的固定目录（如 `target/runtime-libs/`），打包配置统一指向该目录。

## Windows 安装包（NSIS）深度踩坑

- **原地覆盖升级不弹旧卸载器**：检测到同款 NSIS 旧版时直接原地覆盖（沿用既有安装目录、跳过目录选择页、不弹出旧版卸载器），仅当旧版来自其他打包体系（如 MSI / WiX）时先静默卸载。**必须在确认主程序及相关子进程完全退出后**，再在 `PREINSTALL` 钩子中清理旧 DLL，避免文件锁导致更新残缺。
- **用文件清单治理废弃残留**：每次安装将本版本释放的文件相对路径写入 `$INSTDIR\installed-files.txt`；下次覆盖升级前按上一版清单清理已废弃的旧 DLL/资源，防止新版不再使用的旧文件长期残留引发动态库加载冲突。
- **纯英文默认目录 + 本地化展示名**：默认安装路径及目录选择器追加的子目录名固定使用纯英文 slug（如 `<app-slug>`），规避底层原生库或工具链在非 ASCII 路径下的兼容问题；快捷方式与“应用和功能”卸载列表保留友好本地化名称；覆盖升级时沿用老目录不强迁。
- **目录选择页三道防呆守卫**：
  1. 保持 `AllowRootDirInstall=false`，禁止装进磁盘根目录；
  2. 在 `.onVerifyInstDir` 中识别通过“浏览”选中的软件专属空目录，自动去掉多余的一层 `\<app-slug>` 防套娃，但**焦点位于路径输入框时绝不干预**，避免打断用户手工编辑；
  3. 离开目录页前检查目标目录若非本软件既有目录且已包含其他文件（如公共下载目录），自动补回 `\<app-slug>` 并提示确认，防止卸载或覆盖误伤用户其他文件。
- **钩子单文件、文件关联与 64 位注册表位宽**：
  - 全部 `NSIS_HOOK_*` 宏集中在唯一一份钩子文件（如 `nsis-hooks.nsh`）：平台覆盖配置对 `installerHooks` 字段常为整体替换而非合并，拆成两份会导致其中一份静默失效。
  - 注册自定义文件扩展名关联后，补写 `DefaultIcon` 并调用 `UPDATEFILEASSOC` 刷新资源管理器缓存（卸载后同样刷新）。
  - 卸载钩子注销系统级组件（输入法、服务、Shell 扩展、开机自启）时必须用 `${If} $UpdateMode <> 1` 区分真正卸载与覆盖升级；NSIS 卸载器是 32 位进程，操作 64 位注册表项须显式切换 `SetRegView 64` / `SetRegView 32` / `SetRegView lastused`。
- **定制内置 NSIS 模板须留升级对照表**：若定制了框架内置的 `nsis-installer.nsi`，在文件头集中列出全部定制点，升级打包 CLI 时对照上游新模板逐项重合并，防止静默落后。
- **Windows 任务栏/托盘图标发糊（ICO 首项排序坑）**：部分桌面框架默认取 `icon.ico` 的**第一项**作为窗口/托盘小图标而非最大项，第一项若为 16/32px 在高 DPI 屏上必然发糊。应将最大尺寸（256px）排在 ICO 第一项，同时内置任务栏常见缩放比的精确尺寸（30/36/42/48/54/60/72/96px），对 `≤ 48px` 使用简化小图稿，并用单测守住 ICO 条目排序。

## macOS 安装包（`.app` + `.dmg`）打包与验包

- **最低系统版本构建对齐与 Rust `strip` 坑**：在 `Info.plist` 声明 `LSMinimumSystemVersion`，并在原生 C/C++/Swift/Rust 编译环境统一设置 `MACOSX_DEPLOYMENT_TARGET`。若新版工具链配合较低部署目标开启 release `strip` 导致 Rust 过程宏报 `mis-aligned LINKEDIT string pool`，在 `Cargo.toml` 中设置 `[profile.release.build-override] strip = false`。
- **用 `dmgbuild` 替代 Finder AppleScript，并禁用 `hide_extensions`**：
  - 无头 macOS CI 上依赖 Finder 的 AppleScript 极易挂起或失效，改用 `dmgbuild`（如锁定 `dmgbuild==1.6.5 ds-store==1.3.1 mac-alias==2.2.2`）纯代码生成 `.DS_Store`、Retina 背景图、`/Applications` 软链与精确图标坐标。
  - **必避大坑**：**严禁对 `.app` 启用 `hide_extensions`**。它会调用 `SetFile -a E` 写入 `com.apple.FinderInfo` 扩展属性，直接导致 `codesign --verify --deep --strict` 报 `Finder information, or similar detritus not allowed` 失败；且 Finder 本身默认就会隐藏 `.app` 扩展名。
- **打包后挂载真实 `.dmg` 做自动化验包**：不要只看打包退出码为 0，在 CI 中挂起产出的 `.dmg` 跑脚本（如 `validate-macos-bundle`）逐项硬校验：
  1. **映像结构**：仅含唯一 `<应用>.app`、`/Applications` 软链、`.DS_Store` 与背景图；
  2. **签名完整**：对挂载出的 `.app` 执行 `codesign --verify --deep --strict`；
  3. **全量 Mach-O 校验**：遍历包内所有二进制与动态库，检查 `lipo -archs` 架构一致、`otool -l` 的最低系统版本不高于 `LSMinimumSystemVersion`、`otool -L` 不存在系统路径之外的本机绝对路径（如 `/opt/homebrew/...`）且所有 `@rpath`/`@loader_path`/`@executable_path` 依赖均已打入包内；
  4. **元数据与图标**：用 `plutil -extract` 校验权限描述、文件关联及图标资源（如新系统 `Assets.car` 与 `CFBundleIconName`）。
- 签名方式（固定自签名证书 vs ad-hoc）、DR 跨版本授权稳定性与 TCC 权限排障见 [`macos-signing-permissions.md`](macos-signing-permissions.md)。

## 跨平台 CI Runner 排雷

- **Windows 长路径与短缓存目录**：Runner 上启用 `git config --global core.longpaths true`，并将 Rust 缓存设为短路径（如 `CARGO_HOME=<短路径，如 D:\c>`），同时避开 260 字符路径上限和默认系统盘空间爆满。
- **macOS 构建宿主与运行目标解耦**：需要新版 Xcode / SDK 特性（如新版图标编排）时选用高版本 macOS Runner 与对应 Xcode，同时靠 `LSMinimumSystemVersion` + `MACOSX_DEPLOYMENT_TARGET` + 上述 `otool -l` 验包守住目标用户的最低系统版本。
- **原生依赖缓存副作用检查**：若原生依赖的 `build.rs` 或构建脚本在特定目录生成动态库副作用，工具链升级导致缓存布局变更时可能跳过重建并静默漏库。构建/测试包装脚本应对关键运行库做存在性检查，缺失时仅精准清理对应依赖指纹强制重编，不必全量 `clean`。
