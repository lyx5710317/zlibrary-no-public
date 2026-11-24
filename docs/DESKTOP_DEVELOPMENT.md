# Z-Library 本地书房开发技术文档

以现有 Node.js 下载引擎为基础，先交付可安装的 Windows 和 macOS 应用，再改造高频操作。Android 需要先验证登录、文件保存和后台传输，再确定首版范围。本计划以 [上游 main 的基线提交](https://github.com/lcyy052/Zlib-downloader-public/tree/7ab047e6436e9f61d8597823987aa5a6f44ed1f9) 为起点，阶段中的交付项均为待实现目标。

## 1. 当前结构

| 模块 | 现有实现 | 改造时应保留的行为 |
| --- | --- | --- |
| 启动与界面 | `start.bat`、`scripts/start-background.mjs`、`public/` | 本地启动，真实模式与演示模式各用独立的数据 |
| 本地服务 | `src/server.js` 提供 API、静态页面和 SSE 事件 | 继续发布队列和书单状态，保留回环访问和请求来源校验 |
| 站点与浏览器 | `src/provider.js`、`src/browser-config.js` 通过 Playwright 驱动 Chrome 或 Edge | 专用浏览器配置，用户手动登录和验证，搜索与下载共用会话 |
| 书单与队列 | `src/booklist*.js`、`src/queue.js`、`src/queue-storage.js`、`src/quota-recovery.js` | 保留部分导入结果、全局与书单级控制、去重、备份及额度保护 |
| 文件传输 | `src/http-download.js`、`src/browser-download.js`、`src/browser-stream-download.js` | 临时文件、安全落盘、取消、超时和按传输方式如实报告进度 |

当前发布脚本生成源码 ZIP。Windows 有启动脚本，macOS 已包含部分浏览器与启动路径，完整浏览器流程仍需实机验证。现有 CI 的系统矩阵为 Windows 和 Ubuntu。 [项目说明](../README.md) · [现有 CI](../.github/workflows/ci.yml) · [源码发布指南](RELEASING.md)

## 2. 桌面版技术选型

首选 Electron + Electron Forge。Electron 主进程负责应用窗口、单实例、目录选择、打开文件位置和应用退出，原有本地服务继续负责业务。安装验证版沿用现有本地 API 和 SSE，界面可以逐步拆分。用 Electron 自带运行时启动业务服务，先验证嵌入的 Node 版本与 Playwright、系统代理行为，再确定依赖锁定方案。 [Electron 官方文档](https://www.electronjs.org/docs/latest) · [Electron Forge 配置](https://www.electronforge.io/config/configuration)

主窗口只载入本机应用界面。保留 `127.0.0.1` 绑定与 Host、Origin 校验，限制窗口导航，关闭渲染进程的 Node 集成，启用上下文隔离。通过 preload 暴露目录选择、打开文件位置等窄接口，并在主进程校验调用来源和参数。远程站点仍在 Playwright 管理的专用浏览器窗口中打开。 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security)

把业务运行所需的目录改由启动入口显式传入。桌面模式把设置、队列、日志和专用浏览器配置写入用户数据目录，书籍写往用户选择的目录。CLI 开发入口继续支持当前目录布局。先复用系统安装的 Chrome 或 Edge，由首次启动界面负责检测和提示。 [Electron 应用路径 API](https://www.electronjs.org/docs/latest/api/app#appgetpathname)

## 3. 按顺序实施

### 阶段一：Windows 与 macOS 安装验证版

1. 从 `src/server.js` 拆出可由 CLI 和桌面启动入口复用的启动、就绪和关闭流程。把应用资源目录、用户数据目录和默认下载目录分开传参。现有 CLI 和演示模式继续用作回归入口。
2. 建立桌面窗口和单实例机制，窗口启动后等待服务就绪。关闭窗口时如有任务进行，提供继续后台运行和暂停后退出两种操作。明确退出时停止新任务，保存队列并关闭专用浏览器，再结束应用进程。
3. 增加旧版数据导入。由用户选择旧项目目录，检查旧版服务已退出，先备份目标，再复制并校验设置、队列和最近书单。已有文件保持原位置，历史路径仍指向原文件。迁移失败回滚，重复导入时识别同一来源。浏览器会话默认重新登录，跨系统时保留不可用的历史路径并提示重新定位。
4. 在 Windows 生成 `Setup.exe`，在 macOS 生成 `.dmg`。优先验证 Windows x64 和 macOS Apple Silicon，Intel Mac 和 Windows ARM64 按实际需求追加并分别验收。尽早检查打包后的 Playwright 启动、下载目录权限、代理和两端窗口行为。 [Windows 安装器](https://www.electronforge.io/config/makers/squirrel.windows) · [macOS DMG](https://www.electronforge.io/config/makers/dmg)

**验收**　在干净的 Windows 和 macOS 环境中，用户无须另装 Node.js，可从系统应用入口启动，用演示模式完成搜索与入队，再用有权访问的测试内容验证登录、下载、文件打开及重启后的队列恢复。另验证旧数据导入、目录不可写与退出时队列的行为。

### 阶段二：改造首次使用、搜索、书单和下载

| 页面 | 开发项 | 验收 |
| --- | --- | --- |
| 首次使用与顶栏 | 显示浏览器、账号和下载目录状态。提供「打开登录浏览器」和「重新检查」 | 能区分未检测、未登录、需验证、已登录及站点异常。重新检查成功后能回到原操作 |
| 搜索 | 压缩装饰区，保留封面和卡片、列表两种视图。强化搜索框、筛选、批量选择和加入队列反馈 | 用书名、作者、ISBN 搜索时，可区分加载、无结果和失败。批量加入后可直接去下载管理 |
| 书单 | 将导入、确认匹配、加入队列分成可见步骤。标出疑似多版本、未匹配、已存在和部分读取 | 停止或读取失败后，已取得条目仍可查看和选中。多版本可由用户选择 |
| 下载 | 优先显示当前任务、可处理异常和完成记录。汇总已完成、传输中、等待和失败，任务旁给出重试、登录、换版本或查看文件位置 | 全局和单书单控制互不混淆。额度用完、站点限流、登录失效和普通网络失败各有对应说明及操作 |

视觉保留墨绿色、暖灰底和书封面，提高状态文本和按钮对比度。为窄窗口、键盘操作、焦点可见和系统字体缩放安排验收。原生浏览器下载无法取得字节进度时，继续显示等待状态。全局暂停保持原有队列语义，字节级恢复留给后续独立验证。

### 阶段三：桌面发布与升级

在 GitHub Actions 添加 macOS 回归矩阵，以及按平台生成安装包的作业。先产出内部测试包，正式分发时配置 Windows 签名、macOS 签名和公证。构建产物检查应用版本、签名与 SHA-256，安装包中仅包含应用运行所需文件。更新流程至少验证一个旧版到新版的覆盖安装，设置、历史文件路径和队列应保留。停用新版本后仍能从备份恢复旧版可读的数据。 [Electron 签名指南](https://www.electronjs.org/docs/latest/tutorial/code-signing)

**验收**　完成新装、覆盖安装、卸载和意外中断测试。无账号、浏览器配置、书单、下载文件或本地日志进入仓库与安装产物。发布说明写清支持的系统、架构、浏览器依赖和数据位置。

### 阶段四：Android 可行性验证

建立一个最小原型，先验证正当访问流程中的用户登录、单本下载、切到后台、取消和重新打开后的状态，再测试保存位置、重启后的记录，以及站点验证能否继续。覆盖代表性的 Android 版本与设备，记录各版本的后台传输行为。若原型通过，先交付搜索和单本队列，再评估批量书单和本地历史。优先复用错误分类、队列状态和界面行为。桌面依赖的文件路径、浏览器控制和进程生命周期由 Android 平台实现承接。 [Android 后台传输](https://developer.android.com/develop/background-work/background-tasks/uidt) · [Android 文件访问](https://developer.android.com/training/data-storage/shared/documents-files)

## 4. 开发与回归

从仓库根目录使用 Node.js 24.14 或更新的 24.x 版本执行。

```sh
npm ci
npm run check
npm test
npm run test:release
npm run release:check
npm run demo
```

演示模式可用 `Pride`、`Walden` 或 `红楼梦`，仅生成演示占位文件。测试工具的浏览器要求和全部命令见 [现有开发说明](../README.md#开发与测试)。

| 验证场景 | 观察结果 |
| --- | --- |
| 新装、重开、应用崩溃后恢复 | 服务只启动一份，队列记录可读，未完成任务保持可恢复 |
| 旧版导入、备份回滚、历史路径不可用 | 原有数据仍可读，能看到迁移结果，不可用路径可重新定位 |
| 多书单暂停、取消、重试 | 其他书单和文件不受波及，已保存文件仍可打开 |
| 登录失效、额度用尽、请求限流 | 暂停原因与操作可见，恢复条件符合现有站点和队列规则 |
| 并发下载、同名文件、目录权限错误 | 保留完整文件，失败任务可识别，目录与文件状态一致 |
| macOS 与 Windows 实机验收 | 用演示数据与经过授权的真实账号场景分别记录结果，注明 OS、架构、应用及浏览器版本 |
