# ZlibraryNo 1.1.29 · Android 0.4.9

## 下载与恢复

- 桌面端可暂停单本、书单或整个队列。「全部继续」保留手动暂停的单本任务。支持时显示文件大小、进度、速度与预计剩余时间。
- Mac 直连时使用系统网络保存文件，仍需专用浏览器登录和获取链接。仅允许浏览器传输的文件会标明传输方式。
- 内置下载在中断后核对本地数据、文件长度和服务器提供的强 ETag。服务器不支持续传或无法确认同一版本时从头下载。取消任务会清理对应的临时文件。
- 修复同名覆盖、取消误删、书库原件保护、转换重试和部分 WebDAV 路径问题。搜索被拒绝时可以查看站点提示或搜索本地书库，无需反复登录。

## 升级方式

Windows x64、Apple Silicon Mac 和 Android 可直接下载对应平台的最新完整安装包。升级前请备份重要书籍和阅读记录。

- Windows 1.1.26 及以上可沿用现有安装目录。1.1.25 及以前请选择新的空目录，确认数据正常后再卸载旧程序。安装包未签名。
- Mac 旧版若仍显示「打开安装包」，本次请手动替换应用。安装 1.1.29 后，后续更新可选「重启并更新」或「稍后更新」。原位替换需要可写目录，启动失败时尝试恢复旧版。应用使用临时签名，未公证。
- Android 0.4.9（29）沿用原验证包签名。若系统提示签名不一致，请保留原应用和数据。
- 新版重启后或距上次检查达到 15 分钟，下载、续传和安装前会再次核对清单。目标变更时请重新确认版本与大小。已下载且校验通过的包在断网时仍支持安装。

[更新操作说明](APP_UPDATES.md) · [Mac 审计记录](AUDIT_2026-12-30.md) · [上一版](RELEASE_1.1.28.md)

## 验收记录

- [跨平台检查](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/53101297502) 在 Windows、macOS、Linux 上共 5 组通过。本地 Windows 完整测试 595 项通过、5 项跳过，发布测试和更新界面检查均通过。
- [桌面构建](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/53101297807) 检查安装包内字体和程序架构、启动、30 个格式转换方向及离线组件。Mac 另用本地样本验证系统下载与重启恢复。原位替换与回滚使用测试应用验证，未在用户 Mac 上替换日常应用。
- [Windows 安装验收](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/53102113835) 测试全新安装、从已发布 1.1.28 升级及卸载。[发布附件核对](https://github.com/lyx5710317/zlibrary-no-public/actions/runs/53102406373) 使用相同构建产物。
- Android 177 项单测通过，Lint 0 错误、6 条警告。在 API 32 空白模拟器上离线从 0.4.3 直接升级到 0.4.9，首次安装时间不变，两版均可启动。已核对 APK 签名、版本与对齐。
- 未复测真实站点账号、私人 NAS、Mac 钥匙串跨版本授权或实体手机与 BOOX。断点续传取决于站点支持。

| 安装包 | 字节数 | SHA-256 |
| --- | ---: | --- |
| [ZlibraryNo-1.1.29-windows-x64-setup.exe](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.29/ZlibraryNo-1.1.29-windows-x64-setup.exe) | 273,467,001 | `fd5933802621dbf1a17bc39bdac25fead059c6b79f26291da4438991eb19c6bd` |
| [ZlibraryNo-1.1.29-macos-arm64.dmg](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.29/ZlibraryNo-1.1.29-macos-arm64.dmg) | 251,470,278 | `5647c1f7e33bf0a0e96d4afcca2b9dd66608c7b9231c0fa3a222885535467122` |
| [ZlibraryNo-0.4.9-android-validation.apk](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.29/ZlibraryNo-0.4.9-android-validation.apk) | 5,680,791 | `670c4f4c21bd90b8c35f959f4545408e3691dded1837dc707ee541b63708853e` |

[校验文件](https://github.com/lyx5710317/zlibrary-no-public/releases/download/v1.1.29/SHA256SUMS.txt) · [预发布页](https://github.com/lyx5710317/zlibrary-no-public/releases/tag/v1.1.29)
