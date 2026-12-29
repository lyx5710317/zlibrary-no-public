# ZlibraryNo 1.1.27 · Android 0.4.7

预发布候选版 · [GitHub 发布页](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.27) · [上一版](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.26)

| 平台 | 安装包 | 安装提示 |
| --- | --- | --- |
| Windows x64 | [下载 EXE](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/ZlibraryNo-1.1.27-windows-x64-setup.exe) | 当前用户安装，安装器未签名。从 1.1.26 升级时可沿用原安装目录。 |
| macOS Apple Silicon | [下载 DMG](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/ZlibraryNo-1.1.27-macos-arm64.dmg) | 先退出旧版，再将应用拖入「应用程序」。应用使用临时签名，未公证。 |
| Android 10+ 和兼容的 BOOX | [下载 APK](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/ZlibraryNo-0.4.7-android-validation.apk) | 版本代码 27。若系统报告签名不一致，请保留原应用及数据。 |

发布页公开后，可从上表下载安装包和同一版本的 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/SHA256SUMS.txt)。请先备份重要书籍和阅读记录，核对文件摘要后再安装。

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
| Windows x64 | 待核对 | 待核对构建和安装升级记录 |
| macOS Apple Silicon | 待核对 | 待核对 DMG 和启动记录 |
| Android 10+ | 待核对 | 待核对版本代码 27 的签名和升级结果 |

### 校验值

三端安装包对应的 SHA-256 以 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/SHA256SUMS.txt) 为准。
