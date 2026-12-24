# 经验库

> 读取时机：实现涉及下表主题时，先读命中的文件；要沉淀新经验时读本文件的写法。没有命中的主题不读。

经验是在实际项目或可靠资料中得到、换一个项目仍然成立的具体知识，限于特定技术栈、平台或领域。对所有项目都成立的做法写进对应细则；只对当前项目成立的写进 [`project-context.md`](../project-context.md)。

| 主题 | 何时读 | 文件 |
|---|---|---|
| 国内软件分发、镜像同步与应用内更新 | 规划中国大陆下载与镜像方案、配置双源自动同步、实现签名更新检测与客户端网络容错（代理/UA/断点续传/验签） | [`china-distribution-and-updater.md`](china-distribution-and-updater.md) |
| 跨平台桌面安装包设计与验包 | 打包或定制 Windows 安装器、排查任务栏/PE ICO 清晰度、自动化验包或 CI Runner 排雷 | [`desktop-installers-and-packaging.md`](desktop-installers-and-packaging.md) |
| 产品介绍官网、开源 README 与静态站点部署 | 搭建或优化静态产品官网（预渲染、SEO/GEO、免 CORS 动态直链、增量 SSH/rsync 部署）或重构对外开源 README | [`product-site-and-readme.md`](product-site-and-readme.md) |
| 仓库隐私盘点与历史清理 | 盘点仓库里已有的私人内容；清理已跟踪的媒体、路径和夹具；改写已公开的历史；改动提交门禁脚本 | [`repo-privacy-cleanup.md`](repo-privacy-cleanup.md) |
| 工作区目录、Worktree 与本机缓存治理 | 整理根目录杂项与本机缓存；为 `.worktrees/` 适配工具链；安全拆除 Windows 联接点 | [`workspace-hygiene.md`](workspace-hygiene.md) |
| 精准测试架构与防过度治理 | 搭建或改造项目测试目录隔离、Diff 增量快检入口、裸全量测试防误触闸门，或治理单测膨胀与慢测试混入 | [`precision-testing.md`](precision-testing.md) |
| Photoshop 原生插件与 ExtendScript 桥接 | 用 `.8li` 插件或外部程序操作 Photoshop：读像素、置入图片、选区、颜色、性能与 SDK 许可 | [`photoshop-native-bridge.md`](photoshop-native-bridge.md) |
