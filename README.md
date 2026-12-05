# ZlibraryNo

ZlibraryNo 把电子书搜索、书单导入、下载和本地书库放在同一个桌面应用里。Windows x64 版可离线转换电子书、识别扫描 PDF、导出 Markdown 和 JSONL，也可以把书发送到阅读器或交给 CalibreNo 整理。支持本机 MCP 的 Agent 可查询书库，并按你授予的权限发起任务。

这是独立的非官方项目。请只获取你有权下载的书籍。

**快速入口**　[首次使用](#首次使用) · [安装](#安装与启动) · [让 Agent 协助安装](#让-agent-协助安装) · [配置 MCP](#配置本机-mcp) · [转换与导出](#离线转换与导出)

## 首次使用

先[安装并打开 ZlibraryNo](#安装与启动)，确认电脑上已安装 Google Chrome 或 Microsoft Edge。

1. **填写或更换 Z-Library 地址。** 打开「设置 → 账号与站点」，在「站点地址」填入你已确认可以访问的 Z-Library 首页网址。填写 `https://域名/` 格式的根地址，然后点「保存账号与站点设置」。以后网站域名变动，回到这里更换地址。换域名后可能需要重新登录。
2. **登录 Z-Library。** 在同一页点「打开登录浏览器」，在弹出的专用浏览器里登录你的 Z-Library 账号，按网站提示完成验证。回到应用点「检查登录状态」。搜索页显示「登录账号」时，也可以从那里打开登录浏览器。
3. **下载第一本书。** 打开「搜索书籍」，输入书名或作者，选好版本后点「下载」。如果总队列暂停，到「下载管理」点「继续全部下载」。下载完成后可在「我的书库」打开书籍。
4. **下次打开时恢复会话。** 可在「账号与站点」开启「启动时恢复登录会话」并保存。应用启动时会检查已保存的会话。会话过期或站点要求验证时，再打开登录浏览器处理。

下图的 `https://demo.example` 用于演示填写格式。请使用你自己确认的站点地址。

![账号与站点中的登录入口、站点地址和保存按钮](docs/images/readme-account-site.png)

## 安装与启动

从 [ZlibraryNo v1.1.13 桌面验证版](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.13) 下载对应系统的安装包。下载后可对照 [SHA-256 校验文件](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.13/SHA256SUMS.txt) 核验。

**中国大陆备用下载**　现有百度网盘镜像提供 v1.1.8 的 Windows x64、macOS Apple Silicon 安装包和 `SHA256SUMS.txt`。提取码为 `nwrz`。 [v1.1.8 百度网盘镜像](https://pan.baidu.com/s/14N8vbFMnpjwAx5BwmX7zxw?pwd=nwrz)

| 环境 | 获取方式 | 适合使用的功能 |
| --- | --- | --- |
| Windows x64（Intel / AMD） | [下载 Windows 安装包（.exe）](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.13/ZlibraryNo-1.1.13-windows-x64-setup.exe) | 下载、书库、传书、CalibreNo、本机 MCP，以及随包提供的离线 OCR、Kindle 格式转换和小模型运行时 |
| macOS Apple Silicon（arm64） | [下载 macOS 安装包（.dmg）](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.13/ZlibraryNo-1.1.13-macos-arm64.dmg) | 桌面下载、书库和本机 MCP。随包 OCR、部分 Kindle 格式转换及模型下载以 Windows x64 为准 |
| 本地网页版 | 克隆源码后使用 Node.js 启动 | 在浏览器里搜索、管理下载和查看书库 |

Windows 运行下载的 `.exe`。macOS 打开 `.dmg` 后，将应用拖到「应用程序」。

若要验证指定 Git 提交，可从 GitHub Actions 的 **Desktop validation builds** 获取。登录 GitHub，打开目标提交对应的成功构建，在 **Artifacts** 下载适合系统的 ZIP。解压后，Windows 运行 `Z-Library-Setup.exe`，macOS 打开 `.dmg` 并把应用拖到「应用程序」。校验文件 `SHA256SUMS.txt` 与构建记录 `build-evidence.json` 随产物提供。构建的 Git 提交决定包内的功能，验证包可能未签名，产物也会过期。 [桌面验证构建](https://github.com/lyx5710317/zlibrary-no-public/actions/workflows/desktop.yml) · [GitHub 产物下载说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts) · [发布与签名](docs/RELEASING.md)

本地网页版需要 Node.js 22+。如果希望 Node 下载通道读取系统的 HTTP/HTTPS 代理环境变量，建议用 Node.js 24.14+。在项目目录运行以下命令。Windows 也可使用 `start.bat`。

```sh
npm ci --omit=dev
npm run start:background
```

默认打开 `http://127.0.0.1:3210`，实际地址以终端输出为准。用 `npm run stop:background` 停止同一个项目的后台服务。只想体验界面可以运行 `npm run demo`，桌面源码演示使用 `npm run desktop:demo`。演示与真实数据分开保存。

## 让 Agent 协助安装

将下面这段交给能操作你电脑或本地终端的 Agent。安装与 MCP 配置是两步，先确认应用能够打开。

> 请帮我安装 ZlibraryNo。先确认本机系统和架构，从 `lyx5710317/zlibrary-no-public` 的 GitHub Actions 找到 **Desktop validation builds** 中与目标提交和本机平台匹配的成功构建。告诉我构建提交、安装包路径和 `build-evidence.json` 中的签名状态，并对照 `SHA256SUMS.txt` 核验下载文件。校验通过后请打开安装器，遇到系统确认或 GitHub 登录时由我处理。装好后启动应用，打开「AI 配置 → MCP 连接」，先等我确认授权范围。

Agent 使用已登录的 GitHub CLI 时，可按下面的顺序查找构建并下载。把 `RUN_ID` 换成第一条命令输出的目标构建 ID。macOS 将产物名改为 `desktop-validation-macos-arm64`。 [GitHub CLI 下载产物](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts#downloading-workflow-artifacts)

```sh
gh run list --repo lyx5710317/zlibrary-no-public --workflow desktop.yml --status success --limit 5
gh run download RUN_ID --repo lyx5710317/zlibrary-no-public --name desktop-validation-windows-x64 --dir zlibraryno-setup
```

在 Windows 进入解压目录后可用 `Get-FileHash .\Z-Library-Setup.exe -Algorithm SHA256`，将结果与 `SHA256SUMS.txt` 中同名文件的摘要对照。校验不符或产物过期时，换用同一仓库里已验证的产物，或从所需提交自行构建。 [从源码构建](#开发与测试)

## 配置本机 MCP

MCP 通过本机 `stdio` 把 Agent 接到桌面应用。ZlibraryNo 和客户端需要在同一台电脑上运行。使用时保持 ZlibraryNo 打开。

1. 打开「AI 配置 → MCP 连接」，点击「启用本地 MCP」，再点击「测试本机桥接」。通过后可以在「工具」表中查看可用工具和授权状态。
2. 找到自己的客户端，点击「查看配置」和「复制配置」。使用应用在这台电脑上生成的内容，它包含当前可执行文件、桥接程序及注册文件的路径。
3. 把 `zlibrary` 条目合并进客户端已有配置，然后新开会话或重启客户端。先做只读测试，例如「请使用 ZlibraryNo MCP 查询应用能力，并从我的书库按书名查找一本书」。
4. 回到「MCP 连接」，点「刷新调用状态」，在「Agent 活动」中核对客户端、工具和调用结果。

| 客户端 | 配置位置与验证 |
| --- | --- |
| Codex 桌面端 / CLI | 选择「Codex（TOML）」，将生成的 `[mcp_servers.zlibrary]` 和环境变量段合并到 `~/.codex/config.toml`。新开会话后用 `codex mcp list` 或 CLI 会话里的 `/mcp` 查看连接。也可按客户端中的 MCP 设置入口管理。 [Codex MCP 指南](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) |
| Qoder | 在「设置 → MCP 服务 → 我的服务 → 添加」打开 `~/.qoder-cn/mcp.json`，把生成的 `zlibrary` 条目合并到 `mcpServers`，再回到服务列表查看工具。 [Qoder MCP 指南](https://docs.qoder.cn/user-guide/guide-for-using-mcp) |
| Kimi Code CLI | 选择「Kimi Code CLI」，合并到 `~/.kimi-code/mcp.json` 的 `mcpServers`。新开会话，用 `/mcp` 查看连接。 [本项目的 Kimi Code 验收记录](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#离线转换-skill) |
| 其他本地客户端 | 应用列出千问办公、智谱 ZCode、TRAE、CodeBuddy CLI、Qwen Code、VS Code、Claude Code 和 Ollama + Codex 等配置。按客户端一行的提示使用对应 JSON 或 TOML，首次连接先做只读测试。 |

可把这一段和应用复制出的配置一起交给 Agent。

> 请把这份 ZlibraryNo MCP 配置合并到我当前客户端的用户配置，保留其他 MCP 服务和设置。先检查格式、文件路径和本机桥接结果。连接后只调用 `get_app_capabilities` 和 `search_library`，报告服务是否在线、有什么工具可用。需要新增权限时，先告诉我该在哪个选项里授权。

默认授权支持查询书库、转换任务、下载状态和 CalibreNo 回执。要实际转换、联网查找版本、排队下载或发送到 CalibreNo，请分别启用需要的操作权限并保存。读取试转文字需要单独授权。应用关闭或 MCP 停用后，客户端连接会失效。Windows 安装版从 1.1.13 起使用固定的 MCP 启动路径。从旧版升级后，请重新复制一次配置。后续在同一位置升级可继续使用该配置，升级后先启动 ZlibraryNo，再让客户端重新连接。

![MCP 本地连接、工具权限与工具表](docs/images/readme-mcp.png)

### 给 Agent 安装 Skill

从源码的 `skills/` 或应用包的 `resources/skills/` 复制所需的**整个目录**。Codex 可将目录放到项目的 `.agents/skills/`。Kimi Code CLI 可用 `--skills-dir` 指向包含 Skill 目录的父目录。已连接 MCP 后，在新会话按名称调用或直接描述任务。 [Skill 安装与实测](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#离线转换-skill)

- **离线转换**。例如「在本地书库找这本 PDF，试转第 1 页给我看，经确认后转全书并告诉我 EPUB 在哪里」。 [zlibraryno-offline-conversion](skills/zlibraryno-offline-conversion/SKILL.md)
- **PDF 疑难页增强（开发版）**。通过 MCP 查看疑难页、离线重跑、辅助合段并生成新版 EPUB。Agent 可使用自身模型，也可在另行授权后使用应用中保存的 API。 [zlibraryno-pdf-enhancement](skills/zlibraryno-pdf-enhancement/SKILL.md)
- **下载与交接**。例如「找这本书的中文 EPUB，先列候选。我选择后，再下载并送到 CalibreNo，最后查入库回执」。首次发送前，在桌面选好 CalibreNo 的待整理目录。 [zlibraryno-calibreno-handoff](skills/zlibraryno-calibreno-handoff/SKILL.md)

## 当前功能与界面

截图使用 1.1.8 界面和隔离的演示数据。

### 搜书、书单和下载

按书名、作者或 ISBN 搜索，可按语言、格式和出版年份筛选。比较版本后选择所需文件，已有版本会标明「本地已有」。支持导入可访问的网站书单，或粘贴和导入 UTF-8 TXT / CSV 书目，由你确认匹配结果后入队。 [书单示例](examples/)

![搜索结果与网格视图](docs/images/readme-open-login-browser.png)

![书单读取及选择待下载书籍](docs/images/readme-booklist.png)

「下载管理」显示进度、失败原因和书单完成提醒。总队列和各书单可分别暂停或继续。额度耗尽或站点限流时，任务保留在队列。下载目录、并发和额度恢复选项集中在「设置 → 下载」。

![下载管理的总控和书单记录](docs/images/readme-download-manager.png)

### 本地书库

用封面、网格或列表查看下载的书，按书名、作者或格式查找。桌面版可打开文件及文件夹，原件移动后可重新关联。转换结果以派生版本入库，任务记录与原件可以分别管理。

![书库封面视图和书籍操作](docs/images/readme-library.png)

### 离线转换与导出

从「我的书库」打开书籍详情并选择「转换…」，或进「转换与导出 → 选择本地文件…」处理书库外的文件。Windows x64 桌面包可断网执行以下功能。 [格式细节与验收](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#普通电子书转换)

| 输入 | 可以得到的结果 |
| --- | --- |
| TXT、EPUB | TXT 与 EPUB 互转。可重排 EPUB 可切换为横排或右起竖排，也可导出 A4 PDF 或 Kindle AZW3 |
| FB2、MOBI、AZW3 | 普通 FB2 及无 DRM 的 MOBI、AZW3 转 EPUB |
| PDF | 用文字层或内置 OCR 转 EPUB。支持繁体和日文右起竖排原件的阅读顺序。全书逐页保存，可对照原页、单页或多页重跑，以及中断后补跑缺失页 |
| EPUB、TXT、FB2、已处理的 PDF | 可一次导出 Markdown 和带原文定位的 JSONL。EPUB、TXT、FB2 的 Markdown 支持按章拆分，PDF JSONL 保留原页码 |

「批量语料导出」可对 2–20 本书做质量筛选、去重和按作品划分训练集与验证集。 [PDF 工作区](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#pdf-逐页处理与双格式导出) · [批量语料导出](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#多书批量语料导出)

### PDF 的 AI 处理方式

在「AI 配置 → PDF 默认处理方式」选择本地规则、本地小模型或自定义 API。新任务可以临时改选。选择自定义 API 时，对应书页文字会提交给你配置的模型服务。

打开「AI 配置 → 本地语义模型」查看 `qwen35-08b-zlibrary-pdf-reflow`。Windows x64 桌面版在点击「下载模型」后获取约 812 MB 权重。安装并启用后，在横排扫描 PDF 转 EPUB 时可断网识别脚注、尾注和可配对的正文引用。启用状态会在重启后保留。 [模型用法与限制](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#qwen35-08b-zlibrary-pdf-reflow-pdf-注释试用) · [模型发布与校验](https://github.com/lyx5710317/zlibrary-no-models/releases/tag/v0.1.0-preview.2)

![本地语义模型说明、下载体积和启用开关](docs/images/readme-local-model.png)

### 传到阅读器和 CalibreNo

- **Kindle**。在「设置 → 传书」填写已授权的发件邮箱、SMTP 和 Kindle 收件地址。邮件支持 EPUB、PDF、TXT。转换得到的 AZW3 可通过 USB 复制到兼容设备。
- **微信读书**。通过专用浏览器扫码登录后发送 EPUB。在手机确认书已出现后，可在「最近传书记录」点「确认已导入」。
- **BOOX**。电脑和阅读器在同一网络时，使用 BOOXDrop 显示的设备地址。也可打开相应的官方传书网页。
- **CalibreNo**。第一次点「送到 CalibreNo」时手动选它的待整理目录。以后点击即发送，副本以原文件名保存。「发送记录」可查看待入库或已入库状态。

### 设置与诊断

「设置」使用左侧分类和右侧内容，集中管理账号与站点、下载、传书、外观和诊断。「AI 配置」采用同样的布局。在宽窗口中，两页内容框向下延伸到页脚上方，较长的内容在右侧滚动。

![新版双栏设置的下载目录和队列选项](docs/images/readme-settings.png)

运行有问题时，可到「设置 → 诊断与本地数据」检查站点、浏览器会话和磁盘。关窗时若有任务运行，可选择继续后台处理或保存状态后退出。

## 本地数据

桌面版把会话、任务、设置及 PDF 逐页结果保存在系统应用数据目录的 `Z-Library Local Library/live` 下。演示使用 `demo`。默认下载位置为系统下载文件夹下的 `Z-Library`。网页版使用项目内的 `.data/live` 和 `downloads/books`，服务仅监听回环地址。需要迁移旧记录时，可先退出旧程序，再用「设置 → 诊断与本地数据 → 本地文件与会话 → 导入旧版数据」。 [安全说明](SECURITY.md) · [维护与数据目录](docs/HANDOFF.md)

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
