# ZlibraryNo 1.1.20 · Android 0.4.2

2026 年 12 月 26 日发布验证版。[下载安装包](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.20) · [SHA-256 清单](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.20/SHA256SUMS.txt) · [安装和升级](../README.md#安装与启动)

## 阅读器互通

- 在电脑或手机导入 KOReader 书籍目录，保留原书和同名 `.sdr`。支持刷新书签、划线和笔记，导出 Markdown。发送时遇到不同内容的同名书或遗留的记录目录，会避免把新旧记录混在一起。
- 在可信局域网开启桌面 [OPDS 无线书库](../README.md#opds-无线书库)，阅读器按需取书。共享网卡地址变化时会停止服务，请重新选择地址并开启。
- 通过 WebDAV [合并阅读记录](../README.md#koreader-双向导入)。自动合并按书开启，默认关闭。采用或上传续读位置需另行确认。墨水屏从休眠唤醒后，连接局域网前最多等待 12 秒。
- 桌面外观可以跟随系统。改进登录页重载和访问受限时的提示。修复 Mac 文件名采用不同 Unicode 形式时匹配失败的问题，拒绝损坏的 UTF-8 记录。

## 桌面验收

[构建提交 67e4de4](https://github.com/lyx5710317/zlibrary-no-public/commit/67e4de4ebeb88e2cb1e8dc4aabfcc74f3a01eec0) · [跨平台单测](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/51812076855) · [Windows 和 macOS 原生构建](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/51812084218) · [Windows 安装测试](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/51813099048)

| 平台 | 安装包大小 | 验收结果 |
| --- | ---: | --- |
| Windows x64 | 299,285,504 字节 | 470 项单测通过。验证全新安装、从 1.1.19 升级和卸载。升级后测试设置、队列和原文件均保留，MCP 固定路径可在重启后使用。打包应用通过离线 OCR、批量语料导出、EPUB 转 PDF 和 AZW3、MOBI 和 AZW3 转 EPUB 测试。 |
| macOS 15.8.3 arm64 | 139,648,983 字节 | 469 项单测通过，跳过 1 项 Windows MCP 启动器测试。只读挂载 DMG，复制应用后通过严格签名校验和启动测试。 |

两端分别通过 7 项发布测试。用安装包内的应用和隔离书库验证主题持久化、MCP、KOReader 目录导入、Markdown 导出和 OPDS 取书。核对取回的书籍与原件逐字节一致。

Windows 安装器未签名。Mac 应用使用临时签名，DMG 未签名，未经 Apple 公证。本次 Mac 验收限于 Apple Silicon，未覆盖 Intel Mac 或全部 macOS 版本。随包 OCR、部分 Kindle 格式转换和本地语义模型以 Windows x64 为准。

## Android 升级

- Android 10 及以上，版本代码 22，APK 5,378,696 字节。签名证书与 0.4.0 验证版一致。升级前备份重要数据，保留原应用并覆盖安装。签名不匹配时请停止安装。
- 121 项单测通过。Lint 为 0 个错误、9 个警告，涉及私有 NAS 证书校验、可用空间估算及偏好设置写入方式。
- 在离线 Android 12L 模拟器中从 0.4.0 验证包逐步升级至本次构建。原 EPUB 可读，进度仍为 42%。禁用系统文件选择器后，本地文件和 KOReader 目录两个导入入口都能提示原因并保留当前进程。旋转、字体缩放、后台回收恢复及带搜索缓存冷启动均通过。
- 此前索尼手机和 BOOX Leaf 的独立测试包验证了 WebDAV 记录合并、取书和唤醒重连。详见[开发阶段实测记录](ROADMAP.md)。本次发布 APK 未在两台真机上覆盖安装。
