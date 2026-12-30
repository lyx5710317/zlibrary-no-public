# ZlibraryNo 1.1.28 · Android 0.4.8

本次更新适用于 Windows x64、Apple Silicon Mac 和 Android。桌面版增加六种格式互转，安卓版改进换站与下载重试。

## 本轮修复

- 桌面端提交下载后保留重新勾选的书。刚取消的任务还在释放资源时，会提示稍后重试。保存下载设置时继续修改目录或并发数，新输入会保留。
- PDF 重新识别失败后，批量导出仍能使用同一份文件上次完成的结果。原文件有变化时不会复用旧内容。关闭 OCR 遇到扫描页后，不再反复提示无效续转。
- Android 0.4.8（28）手动换站时会提示并清理旧会话，重试前先检查站点和书籍信息。保留旧任务的失败原因和额度提醒。账号异常不会连带暂停离线样书。
- 站点管理器保存本地备注时统一处理域名大小写和末尾斜杠，重复地址会提示检查，避免覆盖已有备注。

## 六种格式互转

在「转换」页拖入一本书，或选择本地文件、从书库选书。点选新格式，确认下方说明，再点「开始转换」。每种原书都能选择其他五种格式。EPUB 还支持横排和右起竖排调整。

| 目标 | 使用场景与限制 |
| --- | --- |
| EPUB | 在手机或阅读器上调字号、重新分页 |
| PDF | 按 A4 重新排版，适合打印。排印结果可能和原始版式不同 |
| TXT | 只保留文字，去掉图片和样式 |
| AZW3 | 在支持 KF8 的 Kindle 上本地阅读 |
| MOBI | 输出为现代 MOBI，早期 Kindle 的兼容性受限 |
| FB2 | 保留基础章节和支持的内嵌插图，复杂样式会简化 |

10 个方向可以直接生成，另 20 个方向会用临时 EPUB 中转。中转过程只显示一项任务，完成后只保留目标文件。默认保留原书并将成品加入书库。请使用未加密且版式受支持的文件。

## PDF 转换和文件保存

- 单本转换默认直接提取文字层。打开「OCR 文字识别」才显示识别范围、处理方式、排版和语言。可选自动检测扫描页或识别所有页面。远程 API 传输文字前会请求确认。
- 关闭 OCR 时遇到扫描页，任务会提示重新开启 OCR，避免直接输出缺页的书。取消了试转和选页转全书入口，正式转换后的逐页校对、重跑及导出仍然可用。
- 「加入书库」和「保留原件」默认勾选。取消入库时选择保存目录，同名文件自动编号。任务完成后可打开文件或查看位置。
- 取消保留原件须在系统对话框中确认文件路径。程序会在成品写入并核验后检查原件，尝试将符合条件的原件移入回收站。关联原件、文件变化、失败或中断时保留原件。每次改选文件都会重置为保留原件。
- MCP 客户端请刷新工具列表。使用 `submit_conversion` 传入书库 ID 和目标格式。已移除 `preview_conversion`、试转 ID 和读取试转文字权限。已有其他权限照常保留。

## 移动端阅读和传书

- Android 将下载任务与传书记录分开，可按进行中、待处理、已完成筛选任务。管理菜单可以隐藏或恢复已完成记录。
- Android 支持展开长书名，内置阅读器新增「宽屏时自动双页」开关，按可用宽度和字号决定是否并排显示两页。
- 网页传书把试收样书和站点访问诊断收进可展开区域。样书可以单独试收，无需站点账号。

## 其他改进

- 「格式转换」「导出」「任务记录」改为顶部导航，支持中英文和明暗主题。文档导出与批量语料导出归到「导出」。去掉多余的返回按钮，开始转换按钮改为紧凑尺寸。
- 单本转换、书库批量转换和 MCP 共用可用格式清单。批量操作一次最多选择 20 本。
- 遇到缺少组件的提示，可在「设置」中运行环境检查，分别查看 PDF 识别、PDF 排印、Kindle 读取和生成。Mac 提示已移除对 Windows 安装的错误指引。

## 安装范围

Windows 安装器可自选安装目录，从 1.1.27 升级时可沿用现有位置。Mac 包仅适用于 Apple Silicon。可选的本地 AI 运行时仍限 Windows x64。Windows 安装包未做证书签名，Mac 使用临时签名，未公证。Android 为沿用原签名的验证版。

[转换技术说明](CONVERSION_AI_MCP_DEVELOPMENT.md#普通电子书转换) · [上一版](RELEASE_1.1.27.md)

## 验收记录

- [跨平台自动检查](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52720240637) 的 5 组任务均通过，覆盖 Windows、Linux 和 macOS。Node 单测 532 项、发布测试 7 项均通过。另在本机用隔离测试数据验证下载、书库、WebDAV、书单、站点切换和桌面设置。
- [Windows 和 Mac 安装包构建](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52721822016) 验证启动、离线转换、EPUB 打印、MOBI 与 AZW3 读写及 30 个格式转换方向。样本覆盖基本路径，复杂排版、受保护文件和老式 Kindle 的兼容性仍有限制。
- [Windows 安装验收](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52724230566) 使用本次构建的安装包完成全新安装及从已发布的 1.1.27 版本原位升级。[发布文件复核](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/52724727897) 核对安装包与构建提交。
- Android 177 项单测通过，Lint 无错误，有 6 条警告。已核对包名、版本代码、签名和 APK 对齐。在 Android 12L（API 32）隔离模拟器上从 0.4.7 原位升级，核对版本与首次安装时间。断网检查换站提示、取消、确认和重启后保存的新站。本轮未在实体手机或 BOOX 上复测。

### 安装包

| 下载 | 字节数 | SHA-256 |
| --- | ---: | --- |
| [ZlibraryNo-1.1.28-windows-x64-setup.exe](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-1.1.28-windows-x64-setup.exe) | 273,445,760 | `19eb6d6010d4c4cf0f9904dec7b25a83f321f16d5a13adf814a570976482dd75` |
| [ZlibraryNo-1.1.28-macos-arm64.dmg](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-1.1.28-macos-arm64.dmg) | 251,393,972 | `181832f642279932a742277f1201b94e95254c8d51ff8ec680fcd600b563d4b6` |
| [ZlibraryNo-0.4.8-android-validation.apk](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/ZlibraryNo-0.4.8-android-validation.apk) | 5,680,795 | `2ac10d77361ec0c225141c8b20ab548813c743bfa43ec0d9d9cbef4a3ab710be` |

[三端校验文件](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.28/SHA256SUMS.txt) · [预发布页](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.28)
