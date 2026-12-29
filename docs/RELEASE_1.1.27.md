# ZlibraryNo 1.1.27 · Android 0.4.7

2026 年 12 月 29 日预发布 · [GitHub 发布页](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.27) · [上一版](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.26)

| 平台 | 安装包 | 安装提示 |
| --- | --- | --- |
| Windows x64 | [下载 EXE](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/ZlibraryNo-1.1.27-windows-x64-setup.exe) | 当前用户安装，安装器未签名。从 1.1.26 升级时可沿用原安装目录。 |
| macOS Apple Silicon | [下载 DMG](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/ZlibraryNo-1.1.27-macos-arm64.dmg) | 先退出旧版，再将应用拖入「应用程序」。应用使用临时签名，未公证。 |
| Android 10+ 和兼容的 BOOX | [下载 APK](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/ZlibraryNo-0.4.7-android-validation.apk) | 版本代码 27。若系统报告签名不一致，请保留原应用及数据。 |

请先备份重要书籍和阅读记录。下载后可对照本版 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/SHA256SUMS.txt) 核对文件摘要，再安装。

### 这次更新

- **先看所有版本，再按需筛选。** 桌面和 Android 按来源顺序展示每页结果，同名版本分别列出，已下载的书标为「本地已有」。手动筛选格式、语言和年份后，翻页、重试保留条件，换关键词重新搜索时清除旧条件。
- **想读的书可以稍后下载。** 点结果旁的爱心，桌面从搜索框下方、Android 从「书库 → 本机 → 稍后下载」找回收藏。下载时可查看速度，已知总大小时还会估算剩余时间。
- **Android 书库更容易整理。** 按未读、阅读中、已读筛选。移出书籍后约 6.5 秒内可以撤销，删除原文件需单独确认且不能撤销。在「设置 → 下载与存储」可检查失效记录、重新关联原件或清理缓存。
- **横屏和墨水屏阅读。** 手机上横屏放大字号时，宽度足够的短窗口将操作区放在左侧，右边仍能看到书目。墨水屏模式可增强封面对比度、用实体键翻动搜索和书库页面，也可在宽屏上增加列数。内置阅读器分段搜索长篇 TXT。
- **从 Android 批量传到阅读器。** 「书库 → 多选 → 传书」支持 KOReader 目录和 BOOXDrop，每批最多 50 本。KOReader 遇到同名不同内容时另存。BOOXDrop 同批重名只发第一本，未收到明确回执就停止，请先在阅读器上核对再重试。局域网传输使用明文，请仅使用可信 Wi-Fi。
- **Android 设备间可选择合并阅读记录。** 连接私人 WebDAV 目录后，可手动合并收藏、最近搜索、书签和阅读状态。合并记录以明文保留历史版本，删除本机记录不会删除网盘副本。退出内置阅读器时上传进度默认关闭，开启后遇到进度冲突可在详情中比较。
- **切换站点前先确认。** 登录或搜索发生跨站跳转时，来源和目标都在有效名单中且已启用，才会提供切换提示。取消会保留原站。Android 确认切换后需重新登录，应用不会自动重试下载。

### 从旧版升级

Windows 用户请先退出应用和相关 MCP 客户端。从 1.1.25 或更早的旧安装器升级时，另选可写的空目录。确认书库和设置正常后，可卸载旧的 **Z-Library**，保留 **ZlibraryNo**，并检查 MCP 客户端的启动路径。

在 Android 0.4.6 及以上版本，打开「设置 → 关于 ZlibraryNo → 检查更新」。从旧版升级遇到签名不一致时，请勿卸载原应用。

### English

Search results keep the source order and show each edition separately. Use the heart to save a book to **Download later**. Android adds reading status filters, an undo option for removing books from the library, improved large-text layouts, e-ink controls and batch transfers to BOOXDrop. Use a private WebDAV folder to merge bookmarks and reading records between Android devices. Android’s interface remains in Chinese.

Back up your library before upgrading. The Windows installer is unsigned. The macOS app is ad hoc signed and has not been notarized. If Android reports a signing mismatch, keep the installed app and its data.

[中文说明](https://github.com/lyx5710317/zlibrary-no-public/blob/main/README.md) · [English guide](https://github.com/lyx5710317/zlibrary-no-public/blob/main/README_EN.md) · [日常操作与同步说明](https://github.com/lyx5710317/zlibrary-no-public/blob/main/docs/DAILY_USE.md)

## 验收记录

### 开发阶段

本轮开发覆盖 Android 10 至 16。基于 0.4.6 的开发包通过 165 项单元测试，Lint 为 0 错误、6 条已有警告。四轮随机测试共 1,325 次操作，未观察到应用崩溃或无响应。索尼 XQ-BC72 和 BOOX Leaf 使用独立测试包，Leaf 的实体键与画面清晰度已人工确认。

在 Android 15 模拟器上，从 0.4.6 覆盖安装同版本代码的开发包。清理图片和搜索缓存、撤销移出后，样书摘要保持一致，阅读进度仍为 37%。KOReader 目录中的同名文件保留，传入副本与样书摘要一致，重发会跳过重复文件。详见[开发阶段兼容性验收](https://github.com/lyx5710317/zlibrary-no-public/blob/main/docs/ANDROID_0.4.7_QA.md)。

### 安装包验收

| 平台 | 安装包大小 | 验收进度 |
| --- | ---: | --- |
| Windows x64 | 273,423,849 字节 | 全新安装和 1.1.26 原位升级通过，设置、下载队列和原件保留，MCP 重启、离线转换及卸载通过 |
| macOS Apple Silicon | 138,466,710 字节 | macOS 26 ARM64 构建、DMG 检查和隔离启动通过。未在实体 Mac 手动安装 |
| Android 10+ | 5,647,975 字节 | 版本代码 27，沿用上一版验证证书。165 项单元测试通过，Lint 0 错误、6 条已有警告。两台真机原位升级通过 |

桌面 512 项单元测试通过，另行复测了搜索、三种视图、下载队列、站点切换和更新界面。

[双平台构建与启动测试](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52504355396) · [Windows 新装和升级](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52507432029) · [发布文件核对](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52508402553)

### 版本代码 27 的复测

- 索尼 XQ-BC72 从 0.4.6、BOOX Leaf 从 0.4.0 覆盖升级。首次安装时间未变，已安装 APK 与发布包的 SHA-256 一致。书库、下载、设置和版本页检查通过，期间进程保持运行，未发现应用崩溃或无响应记录。
- Android 15 从 0.4.6 升级后，列表视图、样书及 37% 的阅读进度均保留。清理图片与搜索缓存、移出再撤销后，样书摘要和阅读进度未变。
- 桌面传书模块通过 Wi-Fi 发送一份临时中文 TXT，BOOXDrop 返回成功，Leaf 上的文件与原件 SHA-256 一致。测试文件已清理。微信读书和 Kindle 仅检查了接收入口。
- 两个独立客户端连接本机临时 HTTPS WebDAV 服务，合并两条书签。远端进度更新到 72% 后，客户端基于旧版本提交的 35% 被拒绝。此项未连接私人网盘或两台 Android 真机。
- 发布包内置第 6 版签名名单，包含 7 个已核验站点和 1 个已撤销站点，两个在线来源的签名均与内置名单一致。Android 15 隔离模拟器在两处已核验站点间测试取消和确认切换。目标站点的连接检测返回 HTTP 503，实际打开网页能显示登录表单。未提交账号密码，未切换真机账号。

### 校验值

三端安装包对应的 SHA-256 以 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/SHA256SUMS.txt) 为准。
