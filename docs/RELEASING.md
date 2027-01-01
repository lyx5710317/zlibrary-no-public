# GitHub 发布指南

## Windows 自选安装目录（1.1.26 起）

在「选择安装位置」页点击「浏览」，也可以直接输入 `D:\Apps\ZlibraryNo`。请选择本机可写的空文件夹。安装程序只为当前用户安装，默认使用 `%LOCALAPPDATA%\Programs\ZlibraryNo`。程序目录与书库、浏览器会话、模型、缓存及下载目录分开。要更改电子书保存位置，请另行调整应用里的下载目录。

- 从旧版 Squirrel 切换时，先退出旧版和 MCP 客户端。新版会沿用原来的用户配置，旧程序仍保留在原处。确认新版的书库与设置正常后，可在 Windows「已安装的应用」中卸载旧的 **Z-Library**，保留 **ZlibraryNo**。请勿将新版装入旧程序目录。
- 后续使用同系列安装包升级，默认沿用已登记的程序目录。若要换盘，备份重要文件后卸载 **ZlibraryNo**，再安装到新的空文件夹。卸载不清空书库和设置。不要把个人文件放在程序目录里。
- Windows x64 未签名验证包使用锁文件固定的 Inno Setup 编译器。运行 `npm ci` 和 `npm run desktop:make -- --arch=x64`，产物为 `out/make/inno.windows/x64/Z-Library-Setup.exe`。旧版 Squirrel 的签名构建流程仍独立保留。正式签名前需要另行适配自选目录安装器。
- 在独立 Windows 验收环境中检查中文及空格路径、重装沿用路径、迁移后书库数据、MCP 启动与卸载。发布时必须验证安装后 `program/resources/app.asar` 的摘要与构建记录一致。

## 当前预发布版本

[桌面 1.1.29 和 Android 0.4.9](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.29) 的 EXE、DMG 和 APK 共用 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.29/SHA256SUMS.txt)。安装包大小、构建与验收结果参见[本版发布说明](RELEASE_1.1.29.md#验收记录)。

- Windows x64 验证全新安装和 1.1.28 原位升级。Apple Silicon Mac 验证 DMG、下载恢复与更新助手。旧版需手动替换一次。
- Android 包名为 `org.zlibraryno.mobile`，版本名 `0.4.9`，版本代码 `29`，最低 API 29。验证包签名延续上一版。

### 历史版本记录

[桌面 1.1.28 和 Android 0.4.8](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.28) 的 EXE、DMG 和 APK 共用 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/SHA256SUMS.txt)。安装包大小、构建记录和升级结果见[1.1.28 发布说明](RELEASE_1.1.28.md#验收记录)。

- Windows x64 验证全新安装和从已发布的 1.1.27 原位升级。Apple Silicon Mac 使用 DMG 验证安装和离线转换。
- Android 包名为 `org.zlibraryno.mobile`，版本名 `0.4.8`，版本代码 `28`，最低 API 29。签名证书与 0.4.7 一致。

[桌面 1.1.27 和 Android 0.4.7](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.27) 的 EXE、DMG 和 APK 共用 [SHA256SUMS.txt](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.27/SHA256SUMS.txt)。公开前已逐项核对草稿附件的大小和 SHA-256。安装包大小、构建记录和升级结果统一维护在[1.1.27 发布说明](RELEASE_1.1.27.md#验收记录)。

- Windows x64 沿用 1.1.26 的登记安装路径升级，书库、队列和 MCP 启动检查通过。macOS Apple Silicon 的 DMG、程序架构和隔离启动检查通过。
- Android 的包名为 `org.zlibraryno.mobile`，版本名 `0.4.7`，版本代码 `27`，最低 API 29。验证证书与 [0.4.6 验证包](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.26/ZlibraryNo-0.4.6-android-validation.apk) 一致。索尼 XQ-BC72 和 BOOX Leaf 原位升级通过。此前的[兼容性测试](ANDROID_0.4.7_QA.md)使用版本代码 26 的开发包。

[桌面 1.1.26 和 Android 0.4.6](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.26) 共用一份 [SHA-256 清单](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.26/SHA256SUMS.txt)。[本版主要更新](RELEASE_1.1.26.md)

[构建提交 c0184dc](https://github.com/lyx5710317/zlibrary-no-public/commit/c0184dc10c73cdeafbb4b46720eea6dc5d7fb77a) · [双平台构建与启动测试](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52449350141) · [Windows 安装与升级](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52450320167) · [附件校验](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52450967887)

| 平台 | 安装包大小 | 验收结果 |
| --- | ---: | --- |
| Windows x64 | 273,418,842 字节 | 检查了中文及空格路径、非空目录保护、重装沿用目录、1.1.25 升级与卸载。核对程序归档摘要、书库文件、队列、MCP 启动和离线转换。 |
| macOS Apple Silicon | 138,459,842 字节 | 通过 GitHub 托管环境构建、DMG 检查与隔离启动测试。未在实体 Mac 手动安装。 |
| Android 10+ | 5,549,519 字节 | 140 项单元测试通过。Lint 为 0 错误、6 警告。Android 12L 模拟器原位升级通过。手机和 BOOX 的界面验收使用独立测试包，未覆盖日常版。 |

## 发布及签名

发布后还需生成、校验并推送签名清单。见[应用内更新和维护者步骤](APP_UPDATES.md)。

同一版同时发布 Android 时，在 `android/` 中运行 `gradlew.bat :app:testDebugUnitTest :app:lintDebug :app:assembleValidation`。用 Android SDK 的 `apksigner verify --print-certs` 对照前一版证书，用 `aapt dump badging` 检查包名、版本代码和最低系统。将 APK 的 SHA-256 追加到桌面构建生成的清单中。发布前逐个核对上传后的三个安装包和清单摘要。验证签名仅用于测试。

从 1.1.13 到 1.1.15 的旧版升级前，退出桌面程序和相关 MCP 客户端。若安装器报告无法移除原目录，检查 Squirrel 安装日志中的路径。仅在确认安装根目录下的 mcp-runtime 是指向同一安装根目录内旧 app 版本的目录联接时，移除该联接本身后再运行安装包。保留目标文件夹和用户数据。1.1.16 起联接改在用户配置目录，升级后首次启动会更新目标。

Windows 构建时请使用不含花括号的工作目录。如果 Squirrel 生成安装包时报「Unable to load file」，可仅为打包进程指定纯英文的临时目录。签名隔离测试需要使用项目之外的临时目录。

## 既往版本与功能验收

1.1.13 已公开提供 Windows x64 与 macOS Apple Silicon 验证包。Windows 通过全新安装、覆盖升级、离线转换和安装后 MCP 重启恢复检查。隔离配置中的 Codex 和 Qoder 可在版本目录切换后用同一固定路径连接 MCP，选定版本下载与 CalibreNo 交接按模拟书源验收。 [1.1.13 发布与校验文件](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.13) · [Windows 安装验收](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/47520242629)

- 转换支持 TXT 与 EPUB 互转、可重排 EPUB 横竖排切换和普通 FB2 转 EPUB。Windows 随包提供 PDF 文字层提取与离线 OCR。
- Windows 打包版已验证从书库和本地文件断网将 EPUB 转为 PDF。中日混排样本输出四页 A4，PDF 中可找到两套随包字体、可提取的正文和可见插图。已核对固定版式文件的失败提示，以及重启后重新打开成品。源码桌面版另以《こころ》四页 EPUB 样本核对 2,971 个非空白字符，逐页与输入一致，并以独立样本验证振假名和脚注往返链接。 [打包版回归](../scripts/check-epub-pdf.mjs)
- Windows 打包版可将无 DRM 的 MOBI 和 AZW3 离线转成 EPUB。已验证书库与本地文件入口、目录跳转、封面、字体、失败提示以及重启后打开结果。6 份输出通过 EPUBCheck。 [验收脚本](../scripts/check-kindle-conversion.mjs)
- Windows 打包版已验证 EPUB 2 和 EPUB 3 离线转 AZW3。覆盖书库与本地选择、中文路径、封面、两级目录、加密输入、版式错误及带警告的结果在重启后的恢复。MCP 可对书库 EPUB 提交转换并查询生成的 AZW3。 [验收脚本](../scripts/check-epub-azw3.mjs)
- 已在阻断外网的 Windows 打包版中验证从书库和本地文件处理混合 PDF，覆盖逐页保存、单页重跑、缺页续跑、重启后的原页查看，以及 Markdown 与带物理页码的 JSONL 同时导出。EPUB、TXT 和普通 FB2 已通过双格式导出回归，包含整本 Markdown 和索引式按章导出。
- Windows x64 安装包内置推理运行时和许可文本。用户在「AI配置」点击「下载模型」时，从固定版本的 GitHub Release 获取 `qwen35-08b-zlibrary-pdf-reflow` 权重。启用后可选作 PDF 默认处理方式，在转换横排扫描 PDF 全书时离线识别注释并输出到 EPUB。 [模型使用与验收范围](CONVERSION_AI_MCP_DEVELOPMENT.md#qwen35-08b-zlibrary-pdf-reflow-pdf-注释试用)
- MCP 配置页按组列出工具、中文用途和授权状态，并提供 Qoder 等 Agent 客户端的接入配置。验收覆盖工具发现、分项授权、外部调用状态、任务历史和入库结果定位。 [打包版验收脚本](../scripts/check-ai-agent-workflows.mjs)
- Agent 书籍详情、活动与首个离线转换 Skill 已在 Windows 便携包验证。Codex CLI 与 Kimi Code CLI 均通过真实隔离会话完成 PDF 试转、全书转 EPUB 和成品定位。另验证了默认五项、完整权限八项工具，以及从新会话找回任务。 [Agent 验收记录](CONVERSION_AI_MCP_DEVELOPMENT.md#离线转换-skill)
- Agent 下载与 CalibreNo 交接在 Windows 便携包通过模拟书源和隔离书库验收，覆盖两版本择一、下载状态、重复提交、原文件名和内容，以及重启后查回入库回执。 [跨应用验收脚本](../scripts/check-agent-download-handoff.mjs)
- 运行时审计验证了后台标签页归属、浏览器请求中退出、历史下载路径失效和损坏的网站书单记录。Windows 便携包强制终止界面进程后可自动恢复，同一后台服务继续提供下载状态。包内复验了离线 OCR、PDF 逐页重跑、语料导出与 MCP 权限。 [桌面回归](../scripts/check-desktop.mjs) · [离线转换回归](../scripts/check-offline-conversion.mjs)
- PDF 多页重跑验收覆盖同批部分失败、取消、退出恢复、待复核页和重跑后双格式导出的原页定位。Windows 导出目录发布通过短时文件锁和已有目标目录保护验证。 [PDF 多页重跑](CONVERSION_AI_MCP_DEVELOPMENT.md#pdf-多页重跑)
- Windows 打包版验证了多书批量语料导出，覆盖 EPUB、普通 FB2、TXT 和已处理 PDF、质量筛选、去重、按作品分集与原文定位。已完成的任务可在重启后查看。 [多书批量语料导出](CONVERSION_AI_MCP_DEVELOPMENT.md#多书批量语料导出)

## 已整理的范围

源码、MIT 许可证、公开使用说明、安全与贡献指南、依赖说明、模拟截图、离线 CI 配置，以及允许清单式发布工具。个人交接历史与实测记录保留在本机忽略的 `.local/private-docs/`，不进入发布包。

## 生成干净包

```powershell
npm run check
npm test
npm run test:release
npm run release:check
npm run release:prepare
```

prepare 会在忽略的 `release/` 中创建一个新的唯一目录和对应 ZIP；只从允许清单复制当前文件，不复制 Git 历史、依赖、账号、日志或下载产物。不会删除旧包或修改运行数据。压缩使用 Windows 自带 PowerShell / .NET，包含 .gitignore 与 .github 等点文件，并生成 ZIP 的 SHA-256 校验文件；其他系统可使用生成的源码目录自行压缩。

`release:check` 只审查待公开的允许清单及已跟踪文件路径，不打印凭据值。它能发现部分常见令牌、私钥、带凭据 URL、敏感运行文件、个人机器路径和符号链接；不是完整安全审计。还需要人工看截图和文档。

## 首次公开：从干净目录新建仓库

**不要直接把本地现有 Git 历史推送为公开仓库。** 旧提交可能包含已从当前工作区移出的个人文档、图片和运行细节；gitignore 不追溯历史，删除文件也不清除历史。

推荐步骤：

1. 运行 prepare，解压 ZIP 到另一个新目录；检查里面没有 `.git`、`.data`、`.local`、`downloads`、日志或电子书。
2. 在 GitHub 创建新仓库，可先选 Private。不要勾选自动创建 README/许可证，避免初次推送的历史冲突。
3. 在这个**新目录**运行：
   ```powershell
   git init -b main
   git add .
   git commit -m "Initial public release"
   ```
4. 使用 GitHub 创建仓库后提供的真实地址：
   ```powershell
   git remote add origin <替换为你的实际仓库地址>
   git push -u origin main
   ```
   尖括号是说明占位符，不要原样执行。推送前核对账号、仓库和公开范围。
5. 上传后检查对应提交的 Actions 结果，保留构建和验收记录。
6. 正式 Release 使用经维护者确认的版本与 tag，说明已验收的平台、功能和分发文件。

若必须保留本地完整历史，应先进行专门的历史审查与必要脱敏。

## 发布前手工检查

- LICENSE 中的归属、年份和许可证符合你的授权决定；若希望署真实姓名或 GitHub 名，可自行替换当前项目贡献者署名。
- 依赖有明确来源和许可证；无复制来的未知授权代码。
- 账号、Cookie、签名链接、代理凭据和书单记录没有出现在正文或图片里。
- 截图是模拟数据，不误导为真实下载成功或测速结果。
- 源码 ZIP 排除电子书、浏览器、node_modules 和运行时。桌面安装包只包含应用运行所需的依赖与 Electron。
- README 明确非官方身份、适用权限和功能限制；不宣称「全资源可用」「突破额度」或固定速度。
- Issue 不要求上传私人日志或会话；源码只保留 loopback 服务说明。

## 桌面构建验收与正式签名

Windows 和 macOS 以根目录 `package.json` 中的版本号构建发布包，锁文件同步更新。安装后可在「设置 → 诊断 → 关于 ZlibraryNo」核对当前版本。GitHub Release 与国内镜像应引用同一批验收后的安装文件和 SHA-256 校验文件。记录测试包和对外发行包时分别标记渠道。

从 Windows x64 或 macOS Apple Silicon 主机发起对应构建，使用 Node.js 24 与 npm 10.9 或更新版本。Windows 构建使用 64 位 Python 3.11 打包随应用分发的 OCR 运行时，可用 `ZLIB_PDF_BUILD_PYTHON` 指向构建机上的 Python 解释器。构建时校验随包提供的 llama.cpp 和 Epub3-Kindle 官方归档，并用固定版本的 Zig 和 libmobi 源码构建 Kindle 格式读取组件。默认构建用于内部验证。 [桌面打包工作流](../.github/workflows/desktop.yml) · [OCR 构建脚本](../scripts/build-pdf-runtime.py) · [llama.cpp 构建脚本](../scripts/build-llama-runtime.mjs) · [libmobi 构建脚本](../scripts/build-kindle-runtime.mjs) · [Epub3-Kindle 打包脚本](../scripts/build-epub3-kindle-runtime.mjs)

| 构建平台 | 构建命令 | 验证产物 |
| --- | --- | --- |
| Windows x64 | `npm run desktop:make -- --arch=x64` | `Z-Library-Setup.exe` |
| macOS Apple Silicon | `npm run desktop:make -- --arch=arm64` | `.dmg` |

「Desktop validation builds」由维护者从 Actions 手动触发，验证打包应用、版本与目标架构，并在 Windows 构建中回归检查离线转换。安装包、`SHA256SUMS.txt` 和机器可读的验收记录作为 Actions 产物保存。要检查正式签名构建，使用 `scripts/check-desktop-artifacts.mjs` 的 `--require-signed`。该模式要求 Windows 信任签名，以及 macOS 签名和公证验证通过。

Apple Silicon 构建默认选用 `macos-15`。如果 GitHub 因机器不足取消任务，重新运行工作流时可将 `macos_runner` 选为 `macos-26`。切换后使用新构建的运行编号完成 Windows 安装验收和附件校验，避免混用两次构建的文件。

macOS 验证构建对整个 `.app` 使用临时签名。验收从 DMG 复制应用后执行 `codesign --verify --deep --strict`，验证用 DMG 可以保持未签名。

Mac 打包时通过 Xcode 命令行工具编译更新程序，随应用一起签名。用户端无需安装编译工具。运行 `npm run test:updates` 会在 Mac 上额外测试原位交换和启动失败回滚。发布前还应使用隔离资料目录与两个独立测试包演练升级，确认新版显示版本号后才清理备份，启动失败则重新打开旧版并保留安装包。

「Windows install acceptance」在独立的 GitHub 托管主机上分别验收全新安装与覆盖升级。升级默认使用 1.1.0 源码基线，并核对旧数据、离线转换和卸载。传入桌面构建运行编号时，两项验收使用构建产物中的同一个 Windows 安装器。 [Windows 安装验收工作流](../.github/workflows/windows-install.yml)

完成双平台构建及对应的 Windows 安装验收后，维护者可在「Stage desktop validation release」填入两项运行的编号。工作流核对两平台的版本、提交和 SHA-256，输出原安装包、校验文件和发布说明。维护者可先建立指向 `SOURCE-COMMIT.txt` 所列提交的发布草稿，再通过可选草稿标签上传经核对的附件。公开前核对草稿中三个附件的摘要。 [验证版准备工作流](../.github/workflows/desktop-release.yml)

正式签名时设置 `ZLIB_DESKTOP_SIGN=1`，并在构建进程环境中提供对应平台的完整配置。证书、私钥和密码单独保存在受控位置，签名文件放在仓库以外。

| 平台 | 配置 |
| --- | --- |
| Windows | `ZLIB_WINDOWS_CERTIFICATE_FILE` 指向代码签名 PFX 或 P12，`ZLIB_WINDOWS_CERTIFICATE_PASSWORD` 提供相应密码。 |
| macOS | 在构建主机钥匙串安装 Developer ID Application，设置 `ZLIB_MAC_SIGN_IDENTITY`。通过 `ZLIB_MAC_NOTARY_API_KEY_FILE`、`ZLIB_MAC_NOTARY_API_KEY_ID` 与 `ZLIB_MAC_NOTARY_API_ISSUER` 配置 Apple 公证。 |

签名安装包须用实际分发文件走一遍新装、升级、运行和卸载验收，并确认真实浏览器会话能手动登录和完成经授权的下载。 [Windows 签名](https://www.electronforge.io/guides/code-signing/code-signing-windows) · [macOS 签名与公证](https://www.electronforge.io/guides/code-signing/code-signing-macos)

## 更新站点名单

按[站点申请和维护](SITE_REVIEW.md)执行。新客户端内置 `src/sites.json`，在线核对 [zlibraryno-sites/main/sites.json](https://github.com/lyx5710317/zlibraryno-sites/blob/main/sites.json)。保留旧客户端使用的 `src/site-registry.json`，勿将新签名覆盖到旧路径。

发布前运行 `node --test test/site-trust.test.js test/site-manager.test.js`、`node scripts/check-site-navigation.mjs` 和 `node scripts/check-published-registry.mjs`。核对发布前后签名、版本、有效期和撤销状态。
