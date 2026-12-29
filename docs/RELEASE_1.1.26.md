# ZlibraryNo 1.1.26 · Android 0.4.6

2026 年 12 月 29 日预发布。[GitHub 发布页](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.26)

| 平台 | 安装包 | 安装提示 |
| --- | --- | --- |
| Windows x64 | [下载 EXE](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.26/ZlibraryNo-1.1.26-windows-x64-setup.exe) | 当前用户安装，可自选目录。安装器未签名。 |
| macOS Apple Silicon | [下载 DMG](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.26/ZlibraryNo-1.1.26-macos-arm64.dmg) | 退出旧版，将应用拖入「应用程序」。应用使用临时签名，未公证。 |
| Android 10+ 和兼容的 BOOX | [下载 APK](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.26/ZlibraryNo-0.4.6-android-validation.apk) | 版本代码 26，沿用 0.4.5 验证签名，可覆盖升级。 |

升级前请备份重要书籍和阅读记录。手动下载后，可用 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.26/SHA256SUMS.txt) 核对文件。

### 这次更新

- **Windows 可以选择安装位置。** 在安装器中点「浏览」，或输入本机可写的空文件夹。再次安装时默认沿用已登记的目录。遇到非空的新目录，安装器会停止并保留原文件。书籍下载位置仍在应用里单独设置。
- **桌面端支持中英文切换。** 打开「设置 → 通用 → 界面语言」，选 English 即可。菜单、按钮和提示随语言切换，已有书名、作者和正文保留原文。
- **安卓导航和设置重新设计。** 搜索、下载、书库、设置并列在底部。四个页面使用统一标识。账号、阅读与显示、书库与同步、系统选项分组显示。
- **导入书籍更直接。** 安卓书库点「＋ 导入」，可选本地文件或 KOReader 目录。导入结果分别列出新增、重复、阅读记录和失败数量。
- **减少意外丢失。** 旋转屏幕时保留 WebDAV 和 OPDS 输入。点击下载通知前如有未保存的编辑，可以留在原页面。安卓下载和导入在写入时检查空间上限，避免未知大小的文件占满剩余空间。

### 从旧版升级

Windows 用户请先退出桌面应用和已连接的 MCP 客户端。从旧安装器升级时，选择新的空文件夹，旧程序仍保留。确认书库和设置正常后，在 Windows 已安装的应用中卸载旧的 **Z-Library**，保留 **ZlibraryNo**。使用 MCP 的用户请核对客户端启动路径。

安卓遇到签名不匹配时，请保留原应用和数据。0.4.5 在「设置 → 版本更新」检查新版，升级后入口移至「设置 → 关于 ZlibraryNo → 检查更新」。

### English

Windows and macOS now include English. Choose **设置 → 通用 → 界面语言 → English**. Windows users can choose an empty installation folder. When upgrading from the previous installer, keep the old app until you have verified your library. Android retains its Chinese interface and adds a four-tab navigation bar, simpler imports and draft protection. The Windows installer is unsigned. The macOS app is ad hoc signed and has not been notarized.

[中文说明](https://github.com/lyx5710317/zlibrary-no-public/blob/main/README.md) · [English guide](https://github.com/lyx5710317/zlibrary-no-public/blob/main/README_EN.md) · [代码审计与升级验证](https://github.com/lyx5710317/zlibrary-no-public/blob/c0184dc10c73cdeafbb4b46720eea6dc5d7fb77a/docs/AUDIT_2026-12-29.md)

## 验收记录

[构建提交 c0184dc](https://github.com/lyx5710317/zlibrary-no-public/commit/c0184dc10c73cdeafbb4b46720eea6dc5d7fb77a) · [双平台构建与启动测试](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52449350141) · [Windows 安装与升级](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52450320167) · [附件校验](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52450967887)

| 平台 | 安装包大小 | 验收结果 |
| --- | ---: | --- |
| Windows x64 | 273,418,842 字节 | 检查了中文及空格路径、非空目录保护、重装沿用目录、1.1.25 升级与卸载。核对程序归档摘要、书库文件、队列、MCP 启动和离线转换。 |
| macOS Apple Silicon | 138,459,842 字节 | 通过 GitHub 托管环境构建、DMG 检查与隔离启动测试。未在实体 Mac 手动安装。 |
| Android 10+ | 5,549,519 字节 | 140 项单元测试通过。Lint 为 0 错误、6 警告。Android 12L 模拟器原位升级通过。手机和 BOOX 的界面验收使用独立测试包，未覆盖日常版。 |

### 数据保留

Android 0.4.5 覆盖升级后，安装时间与样书摘要保持一致，阅读进度仍为 37%，列表视图与显示模式均保留。已复测未保存表单、文件选择器不可用、取消移除或删除、屏幕旋转、字体放大、后台恢复和搜索缓存。模拟器使用离线书籍，未使用用户真实账号和私有服务。

### 校验值

```text
21654ae0c910266119c889fe710deea772fb22057630a1f6ddaf23443f8ba64e  ZlibraryNo-1.1.26-windows-x64-setup.exe
ec7703989c2e38a68ae977474c0ece8b734b7b32213a703cddf7010e21cfd30d  ZlibraryNo-1.1.26-macos-arm64.dmg
465cae3bbf271cc56fe2997e360de39a753c971b44deb2e1292e857466969a81  ZlibraryNo-0.4.6-android-validation.apk
```
