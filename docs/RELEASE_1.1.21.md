# ZlibraryNo 1.1.21 · Android 0.4.3

2026 年 12 月 26 日发布验证版。[下载安装包](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.21) · [SHA-256 清单](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.21/SHA256SUMS.txt) · [安装与升级](../README.md#安装与启动)

## 如何升级

桌面 1.1.20、Android 0.4.2 及更早版本需要手动覆盖安装一次。升级前备份重要书籍与记录，退出旧版。请保留原应用数据。

从本版起，桌面可在「设置 → 诊断 → 关于 ZlibraryNo」检查更新，Android 可在「设置 → 版本更新」检查。默认每天检查一次，可关闭自动检查。点击下载后才会获取安装包，可暂停和继续。应用会核对更新清单签名和安装包摘要，用户确认后再安装。[更新说明](APP_UPDATES.md)

## 这版能做什么

- **从电脑取书到 Android**。在电脑「设置 → 同步 → OPDS」开启共享。手机打开「书库 → OPDS」，拍摄二维码或填写地址，用共享账号和专用密码连接。支持按书名搜索、多选和本页全选，下载后可离线打开。HTTP 仅用于可信局域网。[分步教程](OPDS_ANDROID.md)
- **区分取书与同步**。桌面「设置 → 同步」并列显示 WebDAV 和 OPDS。书籍与阅读记录同步使用 WebDAV。Android 书库分为本机、WebDAV、OPDS，连接配置集中到「设置 → 同步与书库」。
- **查看 Agent 活动**。桌面顶栏的 MCP 按钮显示连接状态和当前操作。点「查看全部日志」可按时间、Agent、操作和结果筛选，支持导出脱敏记录和清空历史。日志默认保存在本机，最多保留 30 天、5,000 条，默认不写入书名和搜索词。[配置 MCP](../README.md#配置本机-mcp)
- **改善日常操作**。统一桌面顶栏和页面边距，切换长列表后能回到原位置。Android 区分下载中断、主动取消和失败，OPDS 下载中断后可从下载页继续。

## 修复

- WebDAV 和本地导入失败时，清理前会核对目标文件，保护同名替换文件和已修改的内容。
- 清空日志或切换记录权限后，进行中的 MCP 调用不会把已清除的书名或搜索词写回日志。
- 修正重启后的更新包大小显示，排除无效的续传位置。Android 暂停下载后会重新核对缓存状态。

[本次审计与回归记录](AUDIT_2026-12-26.md) · [上一版更新](RELEASE_1.1.20.md)

## 发布验收

[构建提交 4b27bc2](https://github.com/lyx5710317/zlibrary-no-public/commit/4b27bc23acb9c48e550ce6fbd3cedb26e1ad7221) · [跨平台检查](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/51949714779) · [桌面构建](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/51949715681) · [Windows 安装与升级](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/51951535769) · [附件校验](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/51953334380)

| 平台 | 安装包大小 | 验收结果 |
| --- | ---: | --- |
| Windows x64 | 299,316,736 字节 | 483 项单测、7 项发布测试通过。验证全新安装、从 1.1.20 升级及卸载。通过应用启动、离线转换和 Agent 工作流检查。 |
| macOS 15.8.3 Apple Silicon | 139,720,979 字节 | 482 项单测通过，跳过 1 项 Windows 专用测试。7 项发布测试通过。从 DMG 复制应用后验证签名和启动。 |
| Android 10+ | 5,510,415 字节 | 版本代码 23。130 项单测通过。Lint 为 0 个错误、11 个警告。 |

Windows 安装器未签名。Mac 应用使用临时签名，DMG 未签名，未经 Apple 公证。未验证 Intel Mac。安装包不含可选模型权重，随包 OCR、部分 Kindle 格式转换和本地语义模型以 Windows x64 为准。

## Android 升级

APK 与 0.4.2 验证版签名一致。已在离线 Android 15 模拟器上安装上一版、加入样书，再覆盖安装 0.4.3。首次安装时间不变，原书仍在，OPDS 入口可见。文件选择器不可用、删除取消、屏幕旋转、字体缩放、后台回收恢复和带搜索缓存冷启动均通过。本次未在手机或 BOOX 真机覆盖安装。
