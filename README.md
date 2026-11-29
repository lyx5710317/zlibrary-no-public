# ZlibraryNo

在电脑上搜索电子书、导入书单、管理下载和整理本地书库。Windows 桌面版内置电子书转换、离线 PDF OCR、逐页重跑和续跑。EPUB、TXT、普通 FB2 与处理后的 PDF 可导出为 Markdown 和 JSONL。桌面版也可通过本机 MCP 连接 Agent。

> 这是独立的非官方项目。请只下载你有权获取的内容，登录和验证由你在专用浏览器窗口里完成。程序按网站权限和额度工作。

## 安装与启动

### 桌面版

| 平台 | 验证包 | 当前状态 |
| --- | --- | --- |
| Windows x64 | `Z-Library-Setup.exe` | 1.1.8 验证构建，随包提供离线 PDF OCR 和 GGUF 推理运行时 |
| macOS Apple Silicon | `.dmg` | 1.1.8 arm64 验证构建目标 |
| Android | — | 处于规划阶段 |

从对应提交的 **Desktop validation builds** 工作流运行中下载 `desktop-validation-windows-x64` 或 `desktop-validation-macos-arm64`，解压后打开安装器。若对应提交还没有产物，可通过工作流发起构建，或按下方开发说明自行打包。访问真实站点需要本机已安装 Chrome 或 Edge。Windows 验证包未签名，macOS 的签名和公证按正式发布流程执行。本文的 PDF 逐页处理、离线 OCR 和应用内模型验收以 Windows x64 为准。 [桌面验证构建](https://github.com/lyx5710317/zlibrary-no-public/actions/workflows/desktop.yml) · [发布指南](docs/RELEASING.md#桌面构建验收与正式签名)

### 本地网页版

准备 Node.js 22+ 和 Chrome 或 Edge。需要由 Node 下载通道自动读取 HTTP/HTTPS 代理配置时，建议使用 Node.js 24.14+。从仓库下载源码后，在项目目录执行以下命令。

```sh
npm ci --omit=dev
npm run start:background
```

Windows 也可以双击 `start.bat`。默认打开 [http://127.0.0.1:3210](http://127.0.0.1:3210)。遇到端口占用时，以终端显示的地址为准。退出时在同一目录运行 `npm run stop:background`。如果启动时指定了 `PORT`，停止时也使用相同的值。

想先体验界面，可运行 `npm run demo`。安装开发依赖后，也可用 `npm run desktop:demo` 打开桌面演示。搜索 `Pride`、`Walden` 或「红楼梦」即可操作。演示下载只生成 `.demo.txt` 占位文件，演示数据与真实使用数据分别保存。

## 使用流程

1. 点击搜索页的「登录账号」或侧栏的「请登录账号」，在程序打开的 Chrome 或 Edge 窗口里完成登录和验证。可在「设置 → 账号与站点」开启「启动时恢复登录会话」，让程序重启后在后台检查已有的浏览器会话。网站会话失效时，在专用浏览器中重新登录。
2. 在「设置 → 账号与站点」确认 HTTPS 站点地址和浏览器运行方式，在「设置 → 下载」选择下载目录和同时下载数（1–3 本）。排查问题时可以切换为显示浏览器窗口。
3. 搜索书籍或读取书单，确认版本后加入队列。如果总队列处于暂停状态，到「下载管理」点「继续全部下载」。
4. 到「下载管理」看进度和暂停原因，或处理失败条目。已保存的文件可在「我的书库」里查找。
5. Windows 桌面版可通过侧栏底部的「应用菜单 ⋯ → 退出 ZlibraryNo」安全结束程序。有任务运行时关闭窗口，可以选择继续后台运行或暂停并退出。网页版通过停止命令结束后台服务，关闭浏览器标签页后服务仍会运行。

Windows 的最小化、最大化和关闭按钮位于应用右上角。拖动顶部空白处可移动窗口，双击可最大化或还原。侧栏底部的「应用菜单 ⋯」可导入 TXT / CSV 书单、选择本地电子书转换或打开下载文件夹。macOS 通过系统菜单栏执行相应操作。书单完成提醒可从侧栏底部的铃铛查看。

## 当前功能与界面

以下截图来自 1.1.6，书籍、书单、任务和额度状态均为隔离演示数据。

### 搜索书籍与比较版本

按书名、作者或 ISBN 搜索，按文件格式、语言和出版年份筛选。支持封面、网格和列表视图，可对比同一作品的不同版本、查看「本地已有」标记，再批量加入所选版本。

![搜索书籍界面与打开登录浏览器入口](docs/images/readme-open-login-browser.png)

### 批量导入书单

支持可访问的网站书单，也能粘贴书目或导入 UTF-8 TXT / CSV 文件。网站书单分批读取，停止或出现中断时可查看并选择已读取的条目。TXT / CSV 书目会先匹配候选版本，由你确认后入队。网站书单单次最多读取 5,000 本，TXT / CSV 每批最多 200 本、1 MB。 [书单文件示例](examples/)

![网站书单读取、书籍确认和批量加入](docs/images/readme-booklist.png)

### 下载控制与完成反馈

- **各书单可独立管理。** 可在顶部暂停或继续总队列，也可单独暂停、继续或取消某个书单。恢复总队列时，单独暂停的书单仍保持暂停。
- **进度和失败原因集中查看。** 下载页汇总当前任务、最近完成和书单记录。支持按状态筛选，并对失败条目单独重试或重新搜索同名版本。可读取传输字节时展示实际进度，浏览器原生下载期间显示等待状态。处理率包含失败和取消，成功数单独列出。
- **保留因限额暂停的任务。** 明确识别到每日额度用完或网站返回 HTTP 429 时，暂停新下载并保留待处理任务，界面会显示对应原因。可在「设置 → 下载 → 额度恢复后自动继续」开启每日额度检查，默认关闭。只有确认账号的每日额度恢复后，程序才继续这类任务。
- **完成结果可回看。** 书单结束后，应用内提醒会分别汇总成功、需处理、已存在和取消的数量，也可跳转到相关条目。桌面系统通知可在「提醒」中开启。

![下载管理中的总控、进度、书单记录和完成反馈](docs/images/readme-download-manager.png)

### 我的书库与文件整理

已保存的电子书可按书名、作者或格式查找，并可切换「封面」「网格」「列表」视图。书库会记住上次使用的视图。程序优先读取本地 EPUB 的封面，有可用的站点封面时可作为备选。桌面版可以直接打开文件、打开所在目录，文件移走后还可以重新关联。网页版可保存可用文件的副本。

网站书单按名称归档。匹配到可复用的本地文件时会跳过重复下载，保存新文件时避开已有文件名称。更改下载目录后，新任务使用新位置，历史记录保留原路径。清理下载记录会保留已经保存的文件。

![我的书库中的书籍查找及文件操作](docs/images/readme-library.png)

### 离线转换与 PDF 逐页处理

从「我的书库」选择一本书后点「转换…」，也可在「转换与导出 → 选择本地文件…」选择书库外的 TXT、EPUB、PDF、FB2、MOBI 或 AZW3。转换结果以新版本加入书库。Windows x64 安装包自带转换引擎和 OCR 模型，以下功能在断网时也可以使用。

- **电子书格式。** 支持 TXT 与 EPUB 互转及普通 `.fb2` 转 EPUB。可重排 EPUB 可选择「EPUB 横排」或「EPUB 右起竖排」，保留章节、目录和资源。
- **EPUB 转 PDF。** 在桌面版选择可重排 EPUB，在「转换成」中选 PDF。应用按原书阅读顺序生成 A4 纵向、横排的 PDF，正文可选取和搜索，每个正文文件另起一页。可从书库或本地文件开始，完成后在书库打开 PDF。 [格式与验收](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#普通电子书转换)
- **MOBI 和 AZW3。** Windows x64 可将无 DRM 的 MOBI 和 AZW3 转成 EPUB，保留可读取的书名、作者、章节目录、封面和插图。 [格式与验收](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#普通电子书转换)
- **EPUB 转 AZW3。** Windows x64 可从书库或本地文件选择无 DRM 的 EPUB，在「转换成」中选「AZW3（Kindle）」。转换完成后从书库点「打开所在目录」，通过 USB 将 AZW3 复制到支持 KF8 的 Kindle。使用 Send to Kindle 邮件时选择 EPUB 或 PDF。部分互动内容、媒体或排版有变化时，转换记录会提醒检查成品。 [格式与验收](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#普通电子书转换)
- **PDF 识别与试转。** 优先提取文字层，扫描页自动用本机 OCR，也可强制 OCR。试转按 PDF 文件的实际页码填写 `5, 12-15` 等范围，单次最多 20 页。可放大原页核对文字，再沿用设置「转全书」。繁体或日文的右起竖排原件可转换成横排 EPUB。
- **全书逐页保存与重跑。** 在全书任务记录中点「查看逐页结果」，可对照原页、原始识别文字和整理后文字。更改当前页的语言、阅读方向或 OCR 设置后，点「重跑本页」。重启后仍可查看已保存的文字。查看原图或重跑时需要原 PDF，本地文件可重新关联。单页结果用于后续 PDF 文档导出。 [PDF 逐页处理与双格式导出](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#pdf-逐页处理与双格式导出)
- **多页重跑。** 在逐页结果填入实际页码或范围，例如 `2, 5-8`，也可以点「填入待复核页」。设置本批的语言、阅读方向和识别方式后，点「重跑指定页」，每批最多 20 页。成功页逐页保存，失败页保留已有记录。任务结果可将失败页填入下一批。 [PDF 多页重跑](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#pdf-多页重跑)
- **全书续跑。** 中断后从逐页结果点「继续转换全书」，应用用同一份原件继续处理缺失或此前读取失败的页，并从已保存的结果生成 EPUB。重启后的本地 PDF 需要重新选择原件。

### Markdown 与 JSONL 导出

在书库中对 EPUB、TXT 或普通 FB2 点「导出…」，也可选择本地文件后把操作切换到「导出文档」。PDF 在全书逐页结果齐全后，从任务中的「查看逐页结果」进入并点击「导出 Markdown / JSONL」。两种格式都可单选或一次导出到同一目录，任务完成后可直接打开结果目录。

- **Markdown。** 默认生成全书 `book.md`。EPUB、TXT 和普通 FB2 可在「Markdown 文件」中选择「按章拆分」，打开 `index.md` 即可进入各章。章节之间使用相对链接，保留可提取的脚注和图片，可与 JSONL 同次导出。PDF 正文按物理页码组织，勾选「跨页合段」后，合并段落会标明涉及的原页。
- **JSONL。** `corpus.jsonl` 包含逐条正文和原文定位。EPUB 保留书内锚点，TXT 保留源文件行号，FB2 使用章节 ID，PDF 使用 `source.locators[].page`。PDF 跨页片段包含两个原页的定位，已保存的 PDF 逐页文字可以在原件移动后继续导出。 [知识库与语料导出](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#8-知识库与语料导出)
- **批量语料。** 在「转换与导出 → 批量语料导出」选取 2–20 个书库 EPUB、TXT、普通 FB2 或已处理的 PDF。可跳过待复核片段、检查正文重复，以及按作品划分训练集和验证集。输出包含 JSONL 和统计清单 `manifest.json`。 [多书批量语料导出](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#多书批量语料导出)

### 可选 AI 分段

在「AI配置 → PDF 默认处理方式」可保存本地规则或自定义 API，新建 PDF 任务也可临时改选。Windows x64 的「应用内小模型」提供可选的 `qwen35-08b-zlibrary-pdf-reflow`，由用户点击「下载模型」后从 GitHub 获取。下载并启用后，可在横排扫描 PDF 的试转页离线识别脚注和尾注。 [AI 配置与 PDF 任务](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#4-ai-配置页)

### 本机 Agent 和 MCP

在「AI配置 → MCP 连接」启用本地 MCP，选择客户端并按提示复制配置和试用指令。连接期间保持 ZlibraryNo 运行。首次启用可查书籍详情、派生版本和转换任务，提交、取消及读取试转正文可分别授权。页面显示桥接自检和本次运行的 Agent 活动，可从相关调用定位转换任务，再打开试转或成品。 [MCP 工具与客户端验收范围](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#6-本地-mcp-接入)

离线转换 Skill 可以安装到支持 `SKILL.md` 的 Agent。它涵盖找书、选页试转、确认后转全书和查找派生版本。 [离线转换 Skill](skills/zlibraryno-offline-conversion/SKILL.md) · [安装和试用](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#离线转换-skill)

Agent 也可查下载状态和 CalibreNo 入库回执。要让 Agent 在线找版本、提交下载并发送，在「AI配置 → MCP 连接」分别启用对应权限。发送沿用桌面选好的待整理文件夹，CalibreNo 收取后可查回入库结果。 [下载与 CalibreNo 交接 Skill](skills/zlibraryno-calibreno-handoff/SKILL.md) · [流程和权限](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#下载与-calibreno-交接)

### 发送到阅读器

在「我的书库」或「下载管理」的已完成书籍旁点击「发送到…」。连接配置和最近传书记录在「设置 → 传书」。

- **Kindle**。在亚马逊的个人文档设置里添加允许的发件邮箱，再配置 Kindle 收件地址和发件邮箱的 SMTP 信息。支持 EPUB、PDF、TXT。邮件附件应小于 50 MB，也受发件邮箱的限制。大文件可用官方 Send to Kindle 网页手动上传。桌面版使用系统凭证存储保护授权码。使用源码启动的网页版从 `KINDLE_SMTP_SECRET` 环境变量读授权码。
- **微信读书**。在传书设置中打开专用浏览器扫码登录，之后可从应用选择 EPUB，交由微信读书官网处理。待确认的书已在手机书架中时，可在「最近传书记录」点击「确认已导入」。该操作只更新本地记录。
- **BOOX**。让设备和电脑连接同一网络，在设备上开启 BOOXDrop，将屏幕显示的局域网地址填入设置。兼容的固件可直接收书，其他固件可使用设备自带上传页。跨网发送可使用设备所选服务器对应的官方 Send2BOOX 网页。

传书状态独立于下载。邮件已发送表示发件服务器已接受邮件，设备还需要同步。结果待确认时，请先检查目标。传书由用户手动选择，演示模式模拟结果。

### 送到 CalibreNo

在书籍菜单或下载管理点「送到 CalibreNo」。首次手动选择待整理文件夹后直接发送，以后沿用所选目录。发送的副本保留原文件名。

在「发送记录」点「在 CalibreNo 中收取」，也可在 CalibreNo 的「待整理 → 添加文件夹」选取同一目录。在「发送记录」刷新可查看入库结果，也可更换文件夹。

### 明暗主题与故障诊断

在「设置 → 外观」切换明亮与暗色主题，重启后保留选择。Windows 右上角的窗口按钮与应用菜单随主题切换。Windows 版使用自定义应用和任务栏图标。站点地址、浏览器、下载位置、并发和额度检查集中在同一设置页。

「设置 → 诊断与本地数据 → 检查运行环境」可以分项检查站点连接、浏览器、账号会话、目录可写性和存储空间，必要时可复制脱敏诊断摘要。

![设置中的外观切换、站点和下载设置](docs/images/readme-settings.png)

![Windows 版暗色主题下的顶部菜单](docs/images/readme-dark-menu.png)

## 本地数据与使用限制

- **本地数据。** 桌面版把设置、队列、日志、独立浏览器会话和 PDF 逐页记录保存在系统应用数据目录下的 `Z-Library Local Library`。真实模式使用 `live`，演示模式使用 `demo`。正式下载默认保存在系统下载文件夹中的 `Z-Library` 子目录。Markdown 和 JSONL 保存到用户选择的目录。PDF 分段选用「自定义API Key」时，应用向所配置的模型服务提交待判断的书页文字。
- **网页版目录。** 项目目录的 `.data/live/` 和 `.data/demo/` 分别保存状态，默认下载目录为 `downloads/books/` 和 `downloads/demo/`。服务仅监听 `127.0.0.1`。分享诊断信息前请核对脱敏内容，并妥善保管登录会话。 [安全说明](SECURITY.md)
- **可恢复的队列记录。** 退出时保存任务，重启后的待处理任务可以继续。队列文件有备份，从备份恢复后会暂停等待确认。暂停或退出会中断相关传输，恢复任务时可能从头传输该文件。
- **旧版数据迁移。** 先安全停止旧版服务，再通过「设置 → 诊断与本地数据 → 本地文件与会话 → 导入旧版数据」选择旧项目目录。已保存的书籍保留原位置，迁移后请重新登录。
- **网站状态会变化。** 可用资源、下载额度与速度由站点、账号、网络和代理决定。Windows 上已验证本地演示流程，站点登录与真实下载按各次环境验收。

## 开发与测试

推荐用 Node.js 24 和 npm 10.9+。应用由 Electron 桌面壳、本地 Node.js 服务、原生网页界面和 Playwright 浏览器协作组成。

```sh
npm ci
npm run check
npm test
npm run test:release
npm run release:check
npm run test:desktop
npm run test:queue-controls
node scripts/check-appearance.mjs
```

桌面测试使用隔离演示数据。浏览器界面及浏览器传输测试需要本机 Chrome。`npm run test:ui` 会修改它连接的演示队列，请使用 `TEST_ORIGIN` 指向单独启动的演示服务。 [贡献指南](CONTRIBUTING.md) · [本地检查流程](.github/workflows/ci.yml)

Windows x64 上准备 64 位 Python 3.11，再运行 `npm run desktop:make -- --arch=x64`。安装包随附 PDF 识别组件、OCR 模型和固定版本的 `llama.cpp` CPU 运行时。已有官方 `llama-b12683-bin-win-cpu-x64.zip` 时，可将构建环境变量 `ZLIB_LLAMA_ARCHIVE` 指向该文件。构建脚本校验归档大小和 SHA-256 后再解包。 [构建脚本](scripts/build-llama-runtime.mjs) · [llama.cpp b12683](https://github.com/ggml-org/llama.cpp/releases/tag/b12683)

Mac Apple Silicon 上运行 `npm run desktop:make -- --arch=arm64`。验证安装包输出到 `out/make/`。若 Windows 的 Squirrel 在写入图标时报告 `Fatal error: Unable to load file`，请使用纯 ASCII 的项目路径，并将当前终端的 `TEMP`、`TMP` 指向已存在的纯 ASCII 路径后重试。 [Windows 新装、升级与卸载验收](https://github.com/lyx5710317/zlibrary-no-public/actions/workflows/windows-install.yml)

Windows x64 打包版已使用隔离样本验收断网 OCR、单页重跑、重启恢复和双格式导出。繁体与日文竖排样张已核对列顺序，复杂古籍仍需用实际样书验收。 [转换与导出验收记录](docs/CONVERSION_AI_MCP_DEVELOPMENT.md#pdf-逐页处理与双格式导出)

## 项目文档

- [桌面开发与 Android 路线](docs/DESKTOP_DEVELOPMENT.md)
- [电子书转换、AI 与 MCP 开发计划](docs/CONVERSION_AI_MCP_DEVELOPMENT.md)
- [技术交接与维护](docs/HANDOFF.md)
- [技术设计复盘](docs/TECHNICAL_BLOG.md) · [实现细节](docs/TECHNICAL_BLOG_DEEP_DIVE.md)
- [发布、签名与隐私审查](docs/RELEASING.md)
- [第三方依赖说明](THIRD_PARTY_NOTICES.md)

项目源码采用 [MIT 许可证](LICENSE)。上游项目为 [lcyy052/Zlib-downloader-public](https://github.com/lcyy052/Zlib-downloader-public)。
