# ZlibraryNo 1.1.25 · Android 0.4.5

2026 年 12 月 28 日预发布。[下载安装包](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.25) · [SHA-256 清单](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.25/SHA256SUMS.txt)

## 这次更新

- **选择已核验站点**　打开「设置 → 账号」（Android 为「账号与站点」），直接选择已核验地址，或输入其他首页申请核验。桌面下拉列表悬浮在地址栏旁，展开时不再推移下方设置。点「检测全部站点」可对比连接情况，应用不会自动切换地址。
- **登录与搜索**　区分地址已核验、网络可达和账号已登录。改进桌面搜索跳转时的等待逻辑。Android 登录页已经可以操作时，后台资源加载慢不再导致整页被超时提示覆盖。
- **KOReader 目录传书**　桌面和 Android 的「传书」入口支持批量发送到指定目录，每批最多 50 本。同名同内容自动跳过，内容不同则另存。传书记录可查看每本书的结果。
- **可靠性**　修复切换地址后仍显示旧核验结果的问题。统一日期与版本校验，修复历史记录轮换时可能丢失进行中任务的问题。

[查看已核验站点](https://github.com/lyx5710317/zlibraryno-sites#已核验站点) · [申请核验](https://github.com/lyx5710317/zlibraryno-sites/issues/new?template=site-review.md)。申请内容公开，只填写站点首页和可选的公开公告。审核通常约 3 天，通过并发布后点「更新名单」获取。地址已核验不保证所在网络可以访问。

## 安装与升级

桌面 1.1.21、Android 0.4.3 起支持在设置中检查更新。更早版本请手动覆盖安装。升级前备份重要书籍和记录，无需先卸载。手动下载时请对照 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.25/SHA256SUMS.txt) 校验。

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| Windows x64 | [1.1.25 EXE](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.25/ZlibraryNo-1.1.25-windows-x64-setup.exe) | 退出旧版和相关 MCP 客户端后运行。安装器未签名。 |
| macOS Apple Silicon | [1.1.25 DMG](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.25/ZlibraryNo-1.1.25-macos-arm64.dmg) | 退出旧版，将应用拖至「应用程序」替换。应用为临时签名，DMG 未签名，未经 Apple 公证。 |
| Android 10+、兼容的 BOOX | [0.4.5 APK](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.25/ZlibraryNo-0.4.5-android-validation.apk) | 版本代码 25，与 0.4.3 验证包签名一致。若提示签名冲突，请保留原应用和数据。 |

本次发布三个安装包。iPhone Safari 和 PWA 仍为源码试用功能。请仅处理有权获取的书籍。

## 验收记录

[构建提交 05b5baf](https://github.com/lyx5710317/zlibrary-no-public/commit/05b5baf5517b658b7eefffdb1c9b3674276fb035) · [双平台构建与启动测试](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52278064240) · [Windows 安装与升级](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52280783169) · [附件校验](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52281737825)

| 平台 | 安装包大小 | 验收结果 |
| --- | ---: | --- |
| Windows x64 | 299,321,856 字节 | 同一安装包通过全新安装、从 1.1.21 升级和卸载测试。通过离线转换、EPUB 打印、Kindle 格式转换及 AI 配置与 Agent 工作流检查。 |
| macOS Apple Silicon | 139,721,195 字节 | 通过构建、DMG 检查和隔离环境启动测试。未进行实体 Mac 手动安装验收。 |
| Android 10+ | 5,543,695 字节 | 133 项单元测试通过。Lint 为 0 个错误、12 个警告。使用 Android 12L 模拟器验证升级，未在手机或 BOOX 真机覆盖安装。 |

### Android 升级

离线安装 0.4.3，加入《桃花源记》节选，再用 0.4.5 覆盖安装。首次安装时间保持不变，原书仍在，详情页可打开「传书 → KOReader · 目录传书」入口。文件选择器不可用、移出书库与删除文件时取消、屏幕旋转、字体缩放、后台进程回收及缓存搜索冷启动都已通过测试。
