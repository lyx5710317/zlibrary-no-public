# Android 0.2.2 分页与名单更新

2026 年 12 月 13 日 · 基于 [0.2.1](ANDROID_0.2.1.md) · 版本代码 7

## 搜索翻页

使用索尼 XQ-BC72（Android 13）搜索 Carroll，筛选 EPUB 和英语。原来的第一页用 `extensions[]=epub` 和 `languages[]=english`。站点在下一页链接里用 `extensions[0]=epub` 和 `languages[0]=english` 表示同一组条件。旧版重复添加第一种写法，站点返回空结果。实机对照测试中，重复条件返回 0 本，网页原始链接返回 50 本。

- [共用分页代码](../src/search-page.js)保留站点给出的参数形式，只补全缺失的条件。比较当前页和链接时将两种写法视为同一条件。
- [安卓请求校验](../android/app/src/main/java/org/zlibraryno/mobile/Library.kt)接受相同的单选条件，继续拒绝不同站点、关键词、页码和重复或冲突的筛选。后台搜索页不再重复请求封面，列表仍由应用显示封面。
- 修复后测试脚本读到第 1 页和第 2 页各 50 本英文 EPUB。0.2.2 覆盖安装后从应用连续翻到第 3 页，三页的首屏书籍均不相同。测试结束恢复全部格式和全部语言，登录仍有效。未发起书籍下载。

## 名单更新

已确认旧地址的 404 来自公开仓库 `main` 分支缺少 `src/site-registry.json`。0.2.2 优先使用 GitHub Raw，遇到 404、服务故障或连接失败，可改从同一仓库的 Contents API 读取一次。拒绝重定向，不因签名错误或限流改用备用入口。两个来源都需要通过大小、签名、版本、防回滚和有效期核验，失败时继续保留本机文件。

2026 年 12 月 13 日已将签名名单 v1 发布到公开仓库的 `main`。[发布提交 b87baad](https://github.com/lyx5710317/zlibrary-no-public/commit/b87baad80bbb45ac39e586263e2f50c7df19aeb3) 仅新增了 [src/site-registry.json](https://github.com/lyx5710317/zlibrary-no-public/blob/main/src/site-registry.json)，共 586 字节，内容与 0.2.2 内置文件一致。

- 运行 `node scripts/check-published-registry.mjs`，GitHub Raw 和 Contents API 均返回 HTTP 200。两个来源的签名校验均通过，与本机 v1 一致。
- 在索尼 XQ-BC72 上点「账号与站点 → 更新名单」，应用显示「已在线核验 · 本机已是 v1」。手机单独访问主地址也返回 HTTP 200。实测期间 Raw 偶有连接超时或断开，后来成功读取。备用地址也读到了同一份文件。
- 本次验证的是同版本在线核验。名单于 2027-03-12 UTC 失效，需在此之前按[名单发布流程](RELEASING.md#更新站点名单)核验并发布新版本。

## 验证包与回归

- 安装包位于 `out/android/ZlibraryNo-0.2.2-validation.apk`。覆盖安装后读回的 SHA-256 与构建产物一致。
- SHA-256 为 `596e5b4a5fb9f0a90e6b1a5ef62684c9cd7aeb3a1080398964614af7174f9656`。
- 25 项 Android 单元测试通过。Lint 无错误，10 项警告涉及依赖版本和磁盘空间估算。另通过 5 项 Node 分页及名单信任测试、Chrome 网页适配器、登录布局和站点导航回归。
- [构建方法](DESKTOP_DEVELOPMENT.md#阶段四android-023-验证版)与上一版本相同。验证包使用本机原有签名，应用数据沿用原数据库。
