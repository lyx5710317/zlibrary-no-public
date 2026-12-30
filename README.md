# ZlibraryNo

**简体中文** · [English](README_EN.md)

ZlibraryNo 是开源电子书管理工具，提供 Windows、macOS 和 Android 验证版。可以批量导入本地书籍、整理书库、通过 WebDAV 同步到手机或 BOOX，也可以搜索第三方站点、导入书单并管理下载队列。从桌面 1.1.28 起，Windows x64 和 Apple Silicon Mac 均内置离线 PDF OCR，支持六种电子书格式互转和 Markdown、JSONL 导出。桌面版支持通过本机 MCP 按权限让 Agent 查询书库或处理转换任务。

> **项目来源与致谢**
>
> ZlibraryNo 的早期下载引擎源自 [lcyy052/Zlib-downloader-public（Z-Library 本地书房）](https://github.com/lcyy052/Zlib-downloader-public) 的 [`7ab047e` 版本](https://github.com/lcyy052/Zlib-downloader-public/tree/7ab047e6436e9f61d8597823987aa5a6f44ed1f9)。感谢 [lcyy052](https://github.com/lcyy052) 和上游贡献者的开源工作。
>
> 本项目在此基础上独立开发了桌面客户端和 Android 应用，扩展了书库同步、格式转换和阅读器传书功能。项目沿用 [MIT 许可证](LICENSE)，保留上游版权声明。其他组件见[第三方依赖说明](THIRD_PARTY_NOTICES.md)。

这是独立的非官方项目。请只获取你有权下载的书籍。

**[桌面 1.1.28 · Android 0.4.8 预发布版](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.28)** · [上一版](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.27)

| [Windows x64 · EXE](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-1.1.28-windows-x64-setup.exe) | [macOS Apple Silicon · DMG](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-1.1.28-macos-arm64.dmg) | [Android 10+ · APK](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-0.4.8-android-validation.apk) |
| :---: | :---: | :---: |
| 当前用户安装，可自选目录 | 临时签名，未公证 | 支持兼容的 BOOX 阅读器 |

[SHA-256 校验文件](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/SHA256SUMS.txt) · [安装与升级](#安装与启动) · [首次使用](#首次使用) · [Android 截图与传书](#手机与-boox) · [转换与导出](#离线转换与导出) · [配置 MCP](#配置本机-mcp)

![ZlibraryNo 桌面书库的网格视图，显示 17 本藏书、格式筛选和传书入口](docs/images/readme-library.png)

**这版更新**

- **桌面转换**　拖入文件，选择目标格式即可开始。Windows 和 Apple Silicon Mac 支持六种格式互转。PDF 默认提取文字层，处理扫描件时可开启 OCR。加入书库、保留原件分别可选。
- **桌面下载与设置**　提交下载时重新勾选的书会保留。保存目录时继续编辑也不会丢失新输入。站点切换完成后，“当前”标记及时更新。
- **Android**　下载和传书记录分开显示，可筛选待处理任务，阅读器可设置宽屏自动双页。换站时清理旧会话，重试前检查地址和书籍信息。[日常操作与同步说明](docs/DAILY_USE.md)

[查看已核验站点](https://github.com/lyx5710317/zlibraryno-sites#已核验站点) · [申请核验](https://github.com/lyx5710317/zlibraryno-sites/issues/new?template=site-review.md)。申请内容公开，只填写站点首页和可选的公开公告。审核通常约 3 天，通过并发布后点「更新名单」获取。地址已核验不保证所在网络可以访问。

[三端更新和验收记录](docs/RELEASE_1.1.28.md) · [应用内更新](docs/APP_UPDATES.md) · [手机连接 OPDS](docs/OPDS_ANDROID.md) · [KOReader 导入与同步](#koreader-双向导入)

## 首次使用

**只看自己的书**可以直接进入桌面「我的书库 → 导入」或手机「书库 → 本机 → ＋ 导入」，无需登录 Z-Library。已有 WebDAV 书库可以直接[在手机上连接](#手机与-boox)。

**需要联网搜书时**，桌面端先安装 Google Chrome 或 Microsoft Edge。首次登录或网站更换域名后，按下面的步骤操作。

1. **选择站点。** 打开「设置 → 账号」，点「选择站点」或直接输入 HTTPS 首页地址。应用会自动核对名单。显示「地址已核验」后，可点「检查连接」，再点「保存账号设置」。更换域名后可能需要重新登录。
2. **登录 Z-Library。** 在同一页点「打开登录浏览器」，在弹出的专用浏览器里登录你的 Z-Library 账号，按网站提示完成验证。回到应用点「检查登录状态」。搜索页显示「登录账号」时，也可以从那里打开登录浏览器。
3. **下载第一本书。** 打开「搜索书籍」，输入书名或作者，选好版本后点「下载」。如果总队列暂停，到「下载管理」点「继续全部下载」。下载完成后可在「我的书库」打开书籍。
4. **下次打开时恢复会话。** 在「账号」查看「启动时恢复登录会话」。新版首次配置默认开启，已保存的选择保留。专用浏览器关闭后，「上次已登录」仅表示上一次检查结果。点「检查登录状态」可重新核验，过期或需要验证时再打开登录浏览器。

桌面进入「设置 → 账号」，安卓进入「设置 → 账号与站点」。地址未收录时请先更新名单，仍未收录可[在 GitHub 申请核验](https://github.com/lyx5710317/zlibraryno-sites/issues/new?template=site-review.md)。**申请会公开**，只提供公开首页与公告，切勿提交账号、私人链接或登录截图。人工审核并签名发布后，点「更新名单」即可获取。[申请与审核说明](docs/SITE_REVIEW.md)

登录或搜索遇到跨站跳转时，只有来源和目标均已核验且启用，应用才会提示切换。取消后保留原站。Android 确认切换后需在应用内重新登录。

新版新安装默认自动更新，保留桌面端已保存的选择。桌面启动时及运行期间每 24 小时检查，Android 启动或回到前台时检查是否已满 24 小时。地址核验只表示列入有效签名名单。另点「检查连接」确认网络，登录请使用应用内的账号入口。旧版需升级才能接收[新名单](https://github.com/lyx5710317/zlibraryno-sites)。

**登录遇到问题时**，先看「设置 → 账号」的提示。

| 页面提示 | 建议操作 |
| --- | --- |
| 站点拒绝访问、无法授权此次访问 | 用日常浏览器打开同一站点首页对照。若能打开，稍后在「账号」点「重新连接」请求一次已核验的首页。若同样被拒，可将页面参考编号和发生时间私下提供给站点支持。 |
| 首页已登录，搜索被拒绝 | 首页登录和搜索权限分别判断。点「查看站点提示」可切回保留的页面，不会重新发送搜索。若网页搜索也被拒绝，请将参考编号和发生时间私下提供给站点支持复核。点「搜索本地书库」可继续查找已保存的书。 |
| 请完成验证 | 在专用浏览器完成验证，保持窗口打开，回到应用检查登录状态。 |
| 访问频率受限（HTTP 429） | 等待站点解除限制，避免连续刷新。 |
| 连接检查失败 | 进入「设置 → 诊断」点「检查运行环境」，分别查看站点连接和账号会话。 |

需要反馈时可点「复制诊断信息」。报告包含程序和系统版本、浏览器名称、可读取的浏览器版本、连接检查结果和会话状态码。请勿公开密码、Cookie、私人链接或页面参考编号。

## 安装与启动

桌面 1.1.20、Android 0.4.2 及更早版本请手动覆盖安装一次。升级前备份重要书籍和记录，无需先卸载。

从[本次发布页](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.28)下载对应文件和同页的 `SHA256SUMS.txt`。Windows 用 `Get-FileHash 文件名 -Algorithm SHA256`，macOS 用 `shasum -a 256 文件名`。与清单中同名文件的摘要一致后再安装。

- **Windows x64**　先退出应用和相关 MCP 客户端，再运行未签名的 EXE。从 1.1.26 或 1.1.27 升级可沿用原目录。首次安装请选择本机可写的空文件夹。从 1.1.25 或更早的旧安装器迁移时，保留原程序目录，另选新目录。确认书库与设置正常后再卸载旧的 **Z-Library**，保留 **ZlibraryNo**。使用 MCP 时请核对客户端启动命令。[安装位置和升级说明](docs/RELEASING.md)
- **macOS Apple Silicon**　打开 `.dmg`，将应用拖到「应用程序」。应用使用临时签名，未公证。下载、书库、WebDAV 和 MCP 可用。使用 1.1.28 或更新版本可直接离线识别 PDF 和转换 Kindle 格式。可选本地 AI 模型运行时仅随 Windows x64 提供。
- **Android 10 及以上**　在手机或兼容的 BOOX 上打开版本代码 27 的验证包。若签名不一致，请保留原应用和数据。

**以后如何更新**　桌面打开「设置 → 诊断 → 关于 ZlibraryNo → 检查更新」。Android 0.4.6 及以上版本打开「设置 → 关于 ZlibraryNo → 检查更新」，0.4.5 打开「设置 → 版本更新」。应用先核验更新清单签名，下载后校验安装包，再由你确认安装。可关闭自动检查，随时手动检查。[各平台操作说明](docs/APP_UPDATES.md)

Mac 下载完成后，若显示「重启并更新」，点按即可在原位置升级并重新打开应用。点「稍后更新」会保留安装包。仍显示「打开安装包」的旧版需先手动覆盖安装一次。

<details>
<summary>历史镜像、指定提交构建与本地网页版</summary>

百度网盘仅提供[旧版 1.1.13 的 Windows 和 macOS 安装包与校验文件](https://pan.baidu.com/s/1rhzodzPg0ao72jWw6tETIQ?pwd=fvhw)，提取码为 `fvhw`。新版安装包请从 GitHub 发布页获取。

若要验证指定 Git 提交，可从 GitHub Actions 的 **Desktop validation builds** 获取。登录 GitHub，打开目标提交对应的成功构建，在 **Artifacts** 下载适合系统的 ZIP。解压后，Windows 运行 `Z-Library-Setup.exe`，macOS 打开 `.dmg` 并把应用拖到「应用程序」。校验文件 `SHA256SUMS.txt` 与构建记录 `build-evidence.json` 随产物提供。构建的 Git 提交决定包内的功能，验证包可能未签名，产物也会过期。 [桌面验证构建](https://github.com/lyx5710317/zlibrary-no-public/actions/workflows/desktop.yml) · [GitHub 产物下载说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts) · [发布与签名](docs/RELEASING.md)

本地网页版需要 Node.js 22+。如果希望 Node 下载通道读取系统的 HTTP/HTTPS 代理环境变量，建议用 Node.js 24.14+。在项目目录运行以下命令。Windows 也可使用 `start.bat`。

```sh
npm ci --omit=dev
npm run start:background
```

默认打开 `http://127.0.0.1:3210`，实际地址以终端输出为准。用 `npm run stop:background` 停止同一个项目的后台服务。只想体验界面可以运行 `npm run demo`，桌面源码演示使用 `npm run desktop:demo`。演示与真实数据分开保存。

</details>

## 让 Agent 协助安装

将下面这段交给能操作你电脑或本地终端的 Agent。安装与 MCP 配置是两步，先确认应用能够打开。

> 请帮我安装 ZlibraryNo 桌面验证版。先确认本机系统和架构，从 GitHub 仓库 `lyx5710317/zlibrary-no-public` 的 v1.1.28 发布页下载对应的 EXE 或 DMG，以及同一版本的 `SHA256SUMS.txt`。告诉我签名情况，核对同名文件的 SHA-256。校验通过后打开安装器，遇到系统确认时由我处理。装好后启动应用，打开「AI 配置 → MCP 连接」，先等我确认授权范围。

使用 GitHub CLI 下载 Windows 安装包和校验文件时，可执行下面的命令。macOS 将文件名后缀 `windows-x64-setup.exe` 换为 `macos-arm64.dmg`。

```sh
gh release download v1.1.28 --repo lyx5710317/zlibrary-no-public --pattern ZlibraryNo-1.1.28-windows-x64-setup.exe --pattern SHA256SUMS.txt --dir zlibraryno-setup
```

进入 `zlibraryno-setup` 目录，按[安装说明](#安装与启动)核对摘要。校验不符时停止安装。 [从源码构建](#开发与测试)

## 配置本机 MCP

MCP 通过本机 `stdio` 把 Agent 接到桌面应用。ZlibraryNo 和客户端需要在同一台电脑上运行。使用时保持 ZlibraryNo 打开。

1. 打开「AI 配置 → MCP 连接」，点击「启用本地 MCP」，再点击「测试本机桥接」。通过后可以在「工具」表中查看可用工具和授权状态。
2. 找到自己的客户端，点击「查看配置」和「复制配置」。使用应用在这台电脑上生成的内容，它包含当前可执行文件、桥接程序及注册文件的路径。
3. 把 `zlibrary` 条目合并进客户端已有配置，然后新开会话或重启客户端。先做只读测试，例如「请使用 ZlibraryNo MCP 查询应用能力，并从我的书库按书名查找一本书」。
4. 点顶栏右侧的 MCP 按钮可查看在线 Agent、正在执行的操作和最近 8 条调用。连接后，按钮会显示 Agent 名称或数量。历史记录可从「查看全部日志」或「AI 配置 → MCP 连接 → 调用日志」打开。

「等待连接」表示本机服务已开启。「已连接」表示客户端仍在线，只有实际调用工具时才显示「正在操作」。部分客户端检查连接后就会退出，可在日志中核对连接事件。软件自带的「测试本机桥接」不会计入调用。

日志默认仅保存在本机，保留最近 30 天内最多 5,000 条记录。可按 Agent、操作、结果和时间筛选，展开记录查看原因或定位任务。「提交下载」表示请求结果，下载完成或失败另有记录。默认不保存书名和搜索词。可暂停保存、导出筛选后的脱敏 JSONL，或清空历史。浮窗中的「清除活动」只清空最近活动。

| 客户端 | 配置位置与验证 |
| --- | --- |
| Codex 桌面端 / CLI | 选择「Codex（TOML）」，将生成的 `[mcp_servers.zlibrary]` 和环境变量段合并到 `~/.codex/config.toml`。新开会话后用 `codex mcp list` 或 CLI 会话里的 `/mcp` 查看连接。也可按客户端中的 MCP 设置入口管理。 [Codex MCP 指南](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) |
| Qoder | 在「设置 → MCP 服务 → 我的服务 → 添加」打开 `~/.qoder-cn/mcp.json`，把生成的 `zlibrary` 条目合并到 `mcpServers`，再回到服务列表查看工具。 [Qoder MCP 指南](https://docs.qoder.cn/user-guide/guide-for-using-mcp) |
| Kimi Code CLI | 选择「Kimi Code CLI」，合并到 `~/.kimi-code/mcp.json` 的 `mcpServers`。新开会话，用 `/mcp` 查看连接。 [本项目的 Kimi Code 验收记录](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#离线转换-skill) |
| 其他本地客户端 | 应用列出千问办公、智谱 ZCode、TRAE、CodeBuddy CLI、Qwen Code、VS Code、Claude Code 和 Ollama + Codex 等配置。按客户端一行的提示使用对应 JSON 或 TOML，首次连接先做只读测试。 |

可把这一段和应用复制出的配置一起交给 Agent。

> 请把这份 ZlibraryNo MCP 配置合并到我当前客户端的用户配置，保留其他 MCP 服务和设置。先检查格式、文件路径和本机桥接结果。连接后只调用 `get_app_capabilities` 和 `search_library`，报告服务是否在线、有什么工具可用。需要新增权限时，先告诉我该在哪个选项里授权。

默认授权支持查询书库、转换任务、下载状态和 CalibreNo 回执。要实际转换、联网查找版本、排队下载或发送到 CalibreNo，请分别启用需要的操作权限并保存。读取 PDF 逐页文字需要单独授权。应用关闭或 MCP 停用后，客户端连接会失效。Windows 1.1.16 将 MCP 启动路径移到用户配置目录。从更早版本升级后，请先启动 ZlibraryNo，重新复制一次 MCP 配置，再让客户端连接。以后在同一用户配置下升级可继续使用该路径。

![MCP 本地连接、工具权限与工具表](docs/images/readme-mcp.png)

### 给 Agent 安装 Skill

从源码的 `skills/` 或应用包的 `resources/skills/` 复制所需的**整个目录**。Codex 可将目录放到项目的 `.agents/skills/`。Kimi Code CLI 可用 `--skills-dir` 指向包含 Skill 目录的父目录。已连接 MCP 后，在新会话按名称调用或直接描述任务。 [Skill 安装与实测](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#离线转换-skill)

- **离线转换**。例如「在本地书库找这本 PDF，确认版本后转成 EPUB 并告诉我保存位置」。 [zlibraryno-offline-conversion](skills/zlibraryno-offline-conversion/SKILL.md)
- **PDF 疑难页增强**。通过 MCP 查看疑难页、离线重跑、辅助合段并生成新版 EPUB。Agent 可使用自身模型，也可在另行授权后使用应用中保存的 API。 [zlibraryno-pdf-enhancement](skills/zlibraryno-pdf-enhancement/SKILL.md)
- **下载与交接**。例如「找这本书的中文 EPUB，先列候选。我选择后，再下载并送到 CalibreNo，最后查入库回执」。首次发送前，在桌面选好 CalibreNo 的待整理目录。 [zlibraryno-calibreno-handoff](skills/zlibraryno-calibreno-handoff/SKILL.md)

## 当前功能与界面

书籍和书库示例取自[项目介绍原文](https://artfox.xin/articles/zlibraryno-introduction/)。下方还展示了桌面语言设置、安卓导入与 BOOX 阅读设置的实际界面。

### 搜书、书单和下载

按书名、作者或 ISBN 搜索。默认按来源顺序列出每页全部版本，已下载的版本标明「本地已有」。手动选择语言、格式或出版年份后，翻页和重试保留条件，换关键词搜索时重置。点封面或书名看详情，点作者另开搜索标签，保留原来的结果。

「书单导入」支持读取可访问的网站书单，也可以粘贴书目或导入 UTF-8 TXT / CSV 文件。核对匹配结果，勾选需要的版本再加入队列。[书单示例](examples/) · [20 本英文经典书单（CSV，附原书链接）](examples/english-classics.csv)

「下载管理」显示单本和总速度、已下载大小、失败原因和书单完成提醒。服务器提供文件大小时，还会显示百分比和预计剩余时间。可单独暂停一本书、一个书单或整个队列。继续全部下载时，手动暂停的书仍会保留暂停状态。额度耗尽或站点限流时，任务保留在队列。下载目录、并发和额度恢复选项集中在「设置 → 下载」。

桌面版通过专用浏览器登录和获取下载链接，常规文件优先由软件内置下载器保存。网站只能通过浏览器传输的文件会标明「浏览器传输」。内置下载可在暂停、断网或退出后保留进度。继续时会校验本地数据，并用服务器提供的文件长度和强 ETag 确认版本。服务器不支持分段请求、无法核实版本或文件已变化时，需要从头下载。取消任务会清理对应的临时文件。

![下载管理的总控和书单记录](docs/images/readme-download-manager.png)

### 本地书库

用封面、网格或列表查看下载的书，按书名、作者或格式查找。桌面版可打开文件及文件夹，原件移动后可重新关联。转换结果以派生版本入库，任务记录与原件可以分别管理。

**本地导入与批量管理**

1. 在「我的书库 → 导入」选择多个文件或整个文件夹，可包含子目录。支持 EPUB、PDF、TXT、MOBI、AZW3、FB2 和 DJVU。默认复制到下载目录下的「本地导入」，选「关联原文件」可节省空间。两种方式都保留原件。
2. 内容完全相同的文件自动跳过。同名但内容不同的副本会加序号。书名、作者、出版信息和封面尽量从文件读取，缺少书名时使用文件名。打开详情可查看关联或相近版本。
3. 可按书名、作者、出版社或 ISBN 查找，按语言、来源、版本、格式、文件状态和 WebDAV 核对记录筛选。支持按添加时间、下载时间、最近打开、书名、作者或大小排序。
4. 点「多选」可跨页选书，或全选当前查询结果。可批量发送到 CalibreNo、上传 WebDAV（每批最多 50 本）、转换或逐本导出 Markdown 和 JSONL（每批最多 20 本）。PDF 导出需要已有完整逐页结果。
5. 在封面、网格或列表中右键单本书，或从「更多」和书籍详情选择「移出书库」。也可多选后批量移出。默认保留磁盘文件、云端副本和下载记录。一次选择不超过 50 本且全部为本机下载文件或导入副本时，可另选移入回收站，并在系统确认框核对路径。关联原件始终保留。清空下载记录后，无法核对原路径的书只可移出书库。请等转换、传书或同步任务结束后再移出正在处理的书。

### WebDAV 书库同步

电脑与手机连接同一个 WebDAV 目录，便可在电脑上整理书籍，在手机上按需取书。先确认两端的「使用托管目录」开关一致。

1. **连接网盘**　在「设置 → 同步 → WebDAV」填写 WebDAV 的 HTTPS 地址、已有书籍目录、用户名和应用密码。如果地址已包含目标目录，将远程书籍目录填为 `/`。点「测试连接」确认目录可读，再点「保存设置」。应用密码在本机加密保存。
2. **查看差异**　点「书库同步 → 查看差异」，比较本地书库与远程目录当前层。预览只读，不传输书籍。新增书籍会按方向预选，最多 50 本。同名、版本有变化或曾在一端移除的书默认跳过。逐项选好上传、导入或跳过后，点「立即同步」。
3. **设置自动同步**　默认关闭。在「同步偏好」选择仅上传、仅下载或双向同步。上传可选原书、转换版或两者。开启后可选启动时同步、下载后上传、转换后上传及仅 Wi-Fi。保存时会再次确认。切换服务器、账号或目录后需要重新启用。
4. **单独传书**　在「我的书库」的更多菜单或多选工具栏中点「上传到 WebDAV」。要从子目录取书，点「从 WebDAV 导入」，选择书籍后点「导入所选」。书籍保存在下载目录的 `WebDAV` 子文件夹。单本上限 2 GiB。
5. **管理任务**　在「同步记录」查看进度，暂停、继续、取消或重试失败项。至少 1 MiB 的文件在服务器能确认版本、长度并支持分段下载时可从断点继续。其他下载和中断的上传从头开始。

启动同步会检查现有书库。上传范围中的原书也包括本地导入和关联的书籍。下载或转换完成后只检查新书。自动任务只补齐新增书籍，每次最多 50 本。开启「仅 Wi-Fi」后，无法确认连接类型时跳过自动任务，手动操作不受限制。上传会回读临时文件校验内容，首次上传会额外使用下载流量。

同名文件内容一致时跳过，内容不同时加序号保留两份。界面显示最近 100 条任务，核对记录单独保存。「上次核对一致」只反映上次同步的结果和当前本地文件状态。一端删除书籍，另一端的副本会保留。账号和设置不会同步，阅读进度需在 Android 设备上手动上传和采用。

#### 随书同步与托管目录

桌面端在「设置 → 同步 → WebDAV → 同步偏好 → 随书同步」选择内容。首次配置默认勾选元数据和封面，现有配置沿用原选择。Markdown 和 JSONL 默认关闭。保存后对手动和自动传书都生效。传书时只带上已有的内容，不会自动运行 OCR、转换或导出。

**连接成功却显示 0 本？** 如果原书直接放在所选目录，两端都关闭「使用托管目录」。如果原书在 `Books` 子目录内，两端都选它的父目录并开启托管模式。在手机上点「保存并同步」。Android 只切换托管模式时可沿用原密码。测试连接会显示当前目录的书籍数量，目录为空时也会检查另一种模式。

| 选项 | 同步内容 |
| --- | --- |
| 元数据 | 书名、作者、出版社、年份、语言、ISBN。导入时只补全 WebDAV 入库书籍缺失的字段和用文件名代替的书名 |
| 封面 | 本机可读取的封面，导入后可离线显示。不会为了上传封面访问原网站 |
| Markdown、JSONL | 从书库单本导出的、未经修改的完整文件，每种格式选最近一次可核验的结果。旧版导出、分章 Markdown 和合并语料不参与 |

**已有书籍如何补传**　先保存随书同步选项，点「查看差异」，选择「已核对一致」。按需选择「上传附属文件」或「导入附属文件」，再点「立即同步」。无法确认版本时，可从书库重新上传或从网盘重新导入这本书，程序会先核对原书。导入的附属文件保存在下载目录下的 `WebDAV/附属文件`，个人修改会保留。附属文件失败时可在同步记录点「重试」。

**目录如何选择**　已有网盘书库可继续使用普通目录，书籍位置不变，附属文件放在 `.zlibraryno`。新建多设备书库可以在连接设置中开启「使用托管目录」。两端请选择相同的父目录和模式。首次上传时按需创建 `Books`、`Metadata`、`Covers`、`Exports` 和 `.zlibraryno`，原有文件不会自动迁移。切换目录或模式会重置同步偏好和当前队列，请先完成待处理任务。

服务器提供剩余配额时，「测试连接」和「查看差异」会显示可用空间，空间不足会在对应文件上传前提示。已在本机自建 WsgiDAV 和局域网群晖 DS218+ 上验证基础读写、重名保护及续传。坚果云等其他服务仍需分别验证。

**局域网 NAS**　使用局域网 IPv4 的 HTTPS 地址时，设置页会出现可选的「NAS 证书指纹」。证书验证正常时留空。如果 NAS 使用私有证书，请先通过可信的管理端独立核对 WebDAV 服务所用证书的 SHA-256 指纹，再填写指纹和应用密码。证书变化后连接会停止，需核实新证书并重新填写密码。切换指纹会重置同步偏好和队列。

### 手机与 BOOX

**Android 0.4.8** 底部有搜索、下载、书库、设置四个入口。「书库」里可以切换本机、WebDAV 和 OPDS。点「设置」即可管理账号、阅读与显示、书库连接、下载和网络诊断。

| 设置与底部导航 | 导入菜单 · 深色 | BOOX Leaf · 阅读与显示 |
| :---: | :---: | :---: |
| <img src="docs/images/readme-android-settings.png" width="224" alt="Android 设置首页，底部依次为搜索、下载、书库和设置"> | <img src="docs/images/readme-android-import.png" width="208" alt="手机深色主题下的导入菜单，可选本地文件或 KOReader 目录"> | <img src="docs/images/readme-boox-display.png" width="294" alt="BOOX Leaf 的阅读与显示设置，可调整翻页按键和清屏频率"> |

**从电脑取几本书**　电脑在「设置 → 同步 → OPDS」开启共享。手机连接同一可信局域网，在「书库 → OPDS → 添加 OPDS 书库」拍摄二维码或输入地址，再填写共享账号和专用密码。可以单本下载、多选或本页全选。二维码只包含地址。[连接教程](docs/OPDS_ANDROID.md)

[下载 Android 0.4.8 验证包](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-0.4.8-android-validation.apk)。点「书库 → 本机 → ＋ 导入 → 本地文件」添加电子书。选择「KOReader 目录」还可导入阅读记录。点封面进入详情，可以打开阅读器、传书，或对 TXT 和 EPUB 使用纯文字阅读。

点「筛选与排序」可按阅读状态找书，书籍详情里可手动标记已读或未读。移出书库后约 6.5 秒内可以撤销。删除原文件需另行确认，无法撤销。到「设置 → 下载与存储」可检查文件状态、重新关联原件、清理图片和搜索缓存。

<details>
<summary>展开查看原文中的书籍详情与传书实例（Android 0.3.3）</summary>


| 本机书库 | 书籍详情 | 传书与导入确认 |
| :---: | :---: | :---: |
| <img src="docs/images/readme-android-covers.png" width="240" alt="Android 0.3.3 本机书库的封面视图，顶部可切换本机和云端"> | <img src="docs/images/readme-android-details.png" width="240" alt="来自 WebDAV 的 PDF 详情，包含阅读、传书和阅读进度入口"> | <img src="docs/images/readme-android-transfer.png" width="240" alt="Android 传书面板包含微信读书、Kindle 和 BOOX，微信读书显示已转交、待确认"> |

</details>

1. **电脑上传**　在桌面「设置 → 同步 → WebDAV」连接网盘，开启随书同步的元数据和封面，再从书库上传书籍。已有书籍可按上文补传附属文件。
2. **手机连接**　进入「设置 → WebDAV」，也可从「书库 → WebDAV → 连接 WebDAV」进入。填写相同的 HTTPS 服务器和目录，核对托管模式，输入有读取权限的账号和应用密码。使用托管目录时选择 `Books` 的上一级目录。点「测试连接」，再点「保存并同步」。
3. **按需阅读**　点 WebDAV 页右上角刷新。默认只取清单、书目和封面。关闭「同步封面」可进一步节省流量。点书籍后选「下载到本机」，完成后可离线「打开阅读」，也可选「传书 → BOOXDrop · 局域网」。
4. **批量下载**　在「WebDAV」点「多选」或长按封面，勾选书籍后点「下载所选」。可以先搜索或筛选，再点「全选」。已下载和队列中的书籍会自动跳过。断网或重启后，回到「下载」点「继续」。中断的单本会重新传输。
5. **管理本机文件**　在书籍详情或「本机 → 多选」中点「移出书库」，可保留原文件并移出记录。若要释放空间，选「删除本机文件」或「删除文件」并确认。该操作会永久删除所选文件，导入的原件还需在系统文件选择器中逐一核对。书签、阅读进度和 WebDAV 副本会保留。
6. **手机上传**　在「本机」打开书籍详情，点「上传到 WebDAV」，核对目标后确认。上传需要写入权限，支持原书、基本书目和可用封面。遇到同名文件会核对内容，有差异时另存。随后可从桌面端「从 WebDAV 导入」取回。
7. **换设备续读**　TXT 和 EPUB 可用「纯文字阅读」，本机会记住阅读位置。在「阅读进度」中点「读取网盘进度」，核对后选择「上传本机进度」。在另一台设备下载同一个文件，读取进度并点「采用网盘进度」。使用外部阅读器时可手动记录已读百分比、章节或页码。

手机传书时，微信读书和 Kindle 由相应接收应用处理。在微信读书看到文件进入书架后，再回到 ZlibraryNo 点「确认已导入」。「已转交，待确认」表示文件已交给接收应用。批量传书请在「书库 → 本机」点「多选 → 传书」。BOOXDrop 每批遇到重名文件只发送第一本，没有收到明确回执就停止。重试前请在阅读器上核对。局域网传输使用明文，请仅使用可信 Wi-Fi。

阅读 TXT 或 EPUB 时，点正文中央切换全屏，在「排版」里调整字号、行距、段距、页边距和主题。可选择上下滚动或左右翻页，宽屏支持自动双页。用「目录」「搜索」和「书签」定位原文。书签默认保存在本机。可在书籍详情通过 WebDAV 手动合并同一文件的书签和阅读状态。网盘以明文保留历史版本，请仅使用私人目录。

运行 Android 10 及以上系统的 BOOX 可安装同一验证包，按手机步骤连接 WebDAV。在「设置 → 阅读与显示 → 显示模式」选择墨水屏后，可分别开启方向键和音量键翻页，或反转按键方向。可选增强封面对比度、按键翻动书库和搜索页、宽屏增加列数。支持的 BOOX 机型可手动清屏，也可每 5、10 或 20 屏自动清屏。

断开 WebDAV 会清除连接和云端书目缓存，已下载文件、本机进度和网盘原件都会保留。 [Android 连接 OPDS](docs/OPDS_ANDROID.md) · [0.4.8 更新记录](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.28)

### 离线转换与导出

**桌面 1.1.28** 的 Windows x64 和 Apple Silicon Mac 版支持 EPUB、PDF、TXT、MOBI、AZW3、FB2 两两转换。打开「转换」，拖入文件、从书库选择或打开本地文件，点选目标格式后开始转换。默认保留原件并将成品加入书库。取消「加入书库」后可选择保存目录。最近任务可直接打开文件、查看位置或另存副本。[使用说明与限制](docs/RELEASE_1.1.28.md)

- **PDF 识别**　单本转换默认仅提取文字。扫描件请打开「OCR 文字识别」，可自动识别扫描页或识别所有页面。处理方式、排版和语言在开启后显示。转换完成后可在「任务记录」中逐页核对和重跑。
- **原件保护**　取消「保留原件」需要在系统弹窗确认。仅在转换成功、成品校验通过且原件未改变时尝试移入回收站。关联原件等受保护文件仍保留。
- **多本转换**　在「我的书库」里多选书籍后点「转换」，每批最多 20 本。所选文件支持的目标格式会自动列出。
- **文档和语料**　在「转换 → 导出」选择「文档导出」或「语料导出」。每次提交后重新选择本地文件和导出目录。

| 输出 | 内容与限制 |
| --- | --- |
| EPUB、PDF | EPUB 支持重排和横竖排调整。输出 PDF 按 A4 重新分页 |
| AZW3、MOBI | 适用于兼容的 Kindle 阅读器。现代 MOBI 在早期设备上可能无法打开。无法处理受加密保护的书籍 |
| TXT、FB2 | TXT 只保留文字。FB2 保留基础章节和支持的图片，复杂样式会简化 |
| Markdown、JSONL | 支持 EPUB、TXT、普通 FB2 和逐页结果完整的 PDF。前三种格式可按章拆分 Markdown，PDF 导出保留原页码 |

「批量语料导出」可对 2–20 本书做质量筛选、去重和按作品划分训练集与验证集。 [PDF 工作区](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#pdf-逐页处理与双格式导出) · [批量语料导出](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#多书批量语料导出)

![扫描 PDF 的逐页结果，左侧为原页图像，右侧为整理后的 OCR 文字](docs/images/readme-pdf-pages.png)

### PDF 的 AI 处理方式

在「AI 配置 → 自定义 API」填写地址、模型和所需密钥，点「测试连接」通过后再保存。更换服务地址后请重新填写密钥。Ollama 的本机地址可填 `http://127.0.0.1:11434/v1`，模型名称须与本机已安装的模型一致。

在「AI 配置 → PDF处理方式」选择本地规则、本地小模型或自定义 API。新任务可以临时改选。选择自定义 API 时，对应书页文字会提交给你配置的模型服务。

打开「AI 配置 → 本地语义模型」查看 `qwen35-08b-zlibrary-pdf-reflow`。Windows x64 桌面版在点击「下载模型」后获取约 812 MB 权重。安装并启用后，在横排扫描 PDF 转 EPUB 时可断网识别脚注、尾注和可配对的正文引用。启用状态会在重启后保留。 [模型用法与限制](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#qwen35-08b-zlibrary-pdf-reflow-pdf-注释试用) · [模型发布与校验](https://github.com/lyx5710317/zlibrary-no-models/releases/tag/v0.1.0-preview.2)

![本地语义模型说明、下载体积和启用开关](docs/images/readme-local-model.png)

### 传到阅读器和 CalibreNo

- **Kindle**。在「设置 → 传书」填写已授权的发件邮箱、SMTP 和 Kindle 收件地址。邮件支持 EPUB、PDF、TXT。转换得到的 AZW3 可通过 USB 复制到兼容设备。
- **微信读书**。通过专用浏览器扫码登录后发送 EPUB。在手机确认书已出现后，可在「最近传书记录」点「确认已导入」。
- **BOOX**。电脑和阅读器在同一网络时，使用 BOOXDrop 显示的设备地址。也可打开相应的官方传书网页。
- **KOReader**。在「传书」中选择 KOReader，将原书复制到指定目录。可离线传书，不需要开启 OPDS 或 WebDAV。
- **CalibreNo**。第一次点「送到 CalibreNo」时手动选它的待整理目录。以后点击即发送，副本以原文件名保存。「发送记录」可查看待入库或已入库状态。

![桌面传书设置，包含 Kindle 邮件传书、微信读书和 BOOXDrop](docs/images/readme-transfer-settings.png)

### KOReader 双向导入

**发送与阅读**

桌面和 Android 均可在「传书」面板选择 KOReader 目录传书。

- **桌面**　在书库或已完成的下载中点「发送到… → KOReader」。首次发送选择本机或已挂载设备的可写目录，可在传书面板或「设置 → 传书 → KOReader」更换。
- **Android**　在本机书籍详情点「传书 → KOReader · 目录传书」，首次使用授权书籍目录。可在「设置 → KOReader」更换。详情中的「KOReader」保留阅读、默认阅读器和阅读记录选项。
- **批量传书**　在本机书库多选后点「传书」，每批最多 50 本。桌面和 Android 均支持 KOReader 目录传书，同名同内容跳过，同名不同内容另存。Android 还可批量发送到 BOOXDrop。
- **查看结果**　桌面打开「设置 → 传书 → 最近传书记录」，手机打开「下载 → 传书记录」。显示最近 50 条。「已发送」表示文件写入目录成功，「已存在」表示目录里已有相同文件。无需手动确认。若要回读批注，请在 KOReader 中打开该目录里的书。

**导入与更新**

1. 在 KOReader 关闭书籍。选择同时包含原书和记录的目录，例如 `随笔.epub` 和 `随笔.sdr/metadata.epub.lua` 的上级目录。
2. 桌面端选「我的书库 → 导入 → 从 KOReader 导入书籍和记录」，安卓端选「书库 → 本机 → ＋ 导入 → KOReader 目录」。安卓需保留目录授权。BOOX 若看不到内部存储，可在文件选择器右上角菜单开启显示。
3. 桌面右键选「KOReader 阅读记录」，安卓进「书籍详情 → KOReader → 阅读记录」。打开或点「刷新记录」会核对原书，读取新增批注。点「导出 Markdown…」可保存进度、书签、划线和笔记，以及已有的章节、页码和时间。

ZlibraryNo 只在本机记住本书最近一次导入或发送的目录，不改写 `.sdr`。移动原书后请重新导入目录。集中保存的 Lua 或 JSON 需用「导入记录…」手动更新，单个文件上限 4 MiB。多书 JSON 需唯一匹配原书文件名。

**WebDAV 同步**

两端连接同一目录，使用内容相同的书。改名不影响匹配，不同版本分别保存。安卓先在「阅读记录」展开「WebDAV」。

| 操作 | 效果 |
| --- | --- |
| 从网盘读取 | 只取回记录，不上传 |
| 双向合并 | 同步批注、书签和历史进度，跳过重复项 |
| 本书自动合并 | 默认关闭。开启时立即合并，以后打开、刷新或单本导入时触发 |
| 本机采用 | 安卓从「历史进度」选择百分比并确认，仅更新本机位置 |
| 网盘续读 | 先读取或合并，再选进度并确认上传。安卓可另选「采用网盘进度」 |

合并不会改变当前续读位置。仅有百分比时按比例近似定位。批量导入目录不会自动上传。记录以 JSON 保存在网盘，建议使用私人目录。修改过的笔记可能保留两个版本。此功能不连接 KOReader 自有的进度同步服务。

墨水屏刚唤醒时，连接局域网 NAS 最多等待 12 秒。超时后本机记录仍可查看，联网后可再次合并。

### OPDS 无线书库

电脑和阅读器连接同一可信局域网后，可以直接取书。电脑需要保持开机并运行 ZlibraryNo，无需配置 WebDAV 或登录网站。

使用 ZlibraryNo 安卓版可按[手机取书教程](docs/OPDS_ANDROID.md)操作。使用 KOReader 时按以下步骤连接。

1. 电脑打开「设置 → 同步 → OPDS 局域网共享」。选择与阅读器同网段的网卡，保持默认端口 `8789`，点击「开启共享」。如果只选「仅本机」，其他设备无法访问。
2. 在 KOReader 文件浏览器点屏幕顶部，选择放大镜图标 →「OPDS 书目」→ 左上角菜单 →「添加书目」。此路径已在 Android 版 KOReader v2026.07.1 上验证。
3. 书目名称可填 ZlibraryNo。将电脑显示的完整地址填入「书目 URL」，用户名填 `reader`，密码点电脑上的「显示密码」查看。二维码只含地址。建议勾选「使用服务器文件名」以保留原文件名，方便匹配同名 `.sdr` 阅读记录。按需取书只需点「保存」，无需勾选「同步书目」。
4. 打开书目后可按最近添加、书名或作者浏览，在「转换版本」中查看已转换入库的文件。点左上角菜单 →「搜索」，可查书名、作者、出版社或 ISBN。
5. 点书名可查看书籍信息和可用的封面。首次下载先点「选择文件夹」，确认保存目录，再点格式按钮（如「EPUB ↓」）下载。点「现在阅读」即可打开。已下载的书在电脑关闭共享或移除原书后仍可阅读。
6. 电脑书库有变动时，在阅读器刷新书目。OPDS 只提供浏览和下载。要同步笔记和进度，请先导入阅读记录，再使用上面的 WebDAV 功能。
7. 用完点「关闭共享」。完全退出软件后共享会停止，下次启动需要再次开启。OPDS 专用密码通过系统凭据存储保留。重置密码后，在阅读器长按该书目，选「编辑」更新密码。

**共享范围**　同一子网中持有专用密码的设备可以读取整个书库，包括本地关联文件和转换版。HTTP 连接不加密，只在可信网络使用。请勿设置公网端口转发。连接失败时核对网卡、访客网络隔离及系统防火墙的专用网络权限。

### 设置与诊断

「设置」使用左侧分类和右侧内容，集中管理账号、下载、传书、通用、同步和诊断。「AI 配置」采用同样的布局。在宽窗口中，两页内容框向下延伸到页脚上方，较长的内容在右侧滚动。

桌面版支持在「设置 → 通用」中切换主题和界面语言。保存未完成的编辑后，选择「界面语言 → English」。切回中文请打开 Settings → General → Display language → 简体中文。Android 仍使用中文界面。

![桌面通用设置中的明暗主题和中英文界面切换](docs/images/readme-language.png)

运行有问题时，可到「设置 → 诊断」检查站点、浏览器会话和磁盘。关窗时若有任务运行，可选择继续后台处理或保存状态后退出。

## 本地数据

桌面版把会话、任务、设置及 PDF 逐页结果保存在系统应用数据目录的 `Z-Library Local Library/live` 下。演示使用 `demo`。默认下载位置为系统下载文件夹下的 `Z-Library`。网页版使用项目内的 `.data/live` 和 `downloads/books`，服务仅监听回环地址。需要迁移旧记录时，可先退出旧程序，再用「设置 → 诊断 → 本地文件与会话 → 导入旧版数据」。 [安全说明](SECURITY.md) · [维护与数据目录](docs/HANDOFF.md)

## 开发与测试

建议使用 Node.js 24、npm 10.9+ 和 Chrome。Windows x64 打包还需要 64 位 Python 3.11。macOS Apple Silicon 请在原生 arm64 环境打包。构建产物位于 `out/make/`。

```sh
npm ci
npm run check
npm test
npm run release:check
npm run test:desktop
npm run desktop:make -- --arch=x64
```

macOS 将打包参数改成 `--arch=arm64`。桌面和浏览器验收使用隔离数据。 [贡献与截图复现](CONTRIBUTING.md) · [桌面开发](docs/DESKTOP_DEVELOPMENT.md) · [转换、AI 和 MCP 开发文档](docs/CONVERSION_AI_MCP_DEVELOPMENT.md) · [发布指南](docs/RELEASING.md)

项目采用 [MIT 许可证](LICENSE)。代码来源与第三方组件见[许可说明](THIRD_PARTY_NOTICES.md)。 [问题反馈](https://github.com/lyx5710317/zlibrary-no-public/issues)

## Star History

<a href="https://www.star-history.com/?repos=lyx5710317%2Fzlibrary-no-public&amp;type=date&amp;legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=lyx5710317/zlibrary-no-public&amp;type=date&amp;theme=dark&amp;legend=top-left">
    <img alt="ZlibraryNo 的 GitHub Star 增长趋势" src="https://api.star-history.com/chart?repos=lyx5710317/zlibrary-no-public&amp;type=date&amp;legend=top-left" width="100%">
  </picture>
</a>
