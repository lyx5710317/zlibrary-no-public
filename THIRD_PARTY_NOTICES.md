# 第三方依赖说明

本项目源码使用 MIT 许可证，依赖与外部服务的授权分别处理。

- **ZXing Core**　Android 0.4.3 使用 `com.google.zxing:core:3.5.3` 识别 OPDS 地址二维码。© ZXing authors，按 [Apache License 2.0](https://github.com/zxing/zxing/blob/zxing-3.5.3/LICENSE) 使用。[项目源码](https://github.com/zxing/zxing/tree/zxing-3.5.3/core)。
- **BOOX 设备 SDK**　Android 0.3.4 使用 `com.onyx.android.sdk:onyxsdk-device:1.3.7` 的屏幕刷新接口，不引入传递依赖。[厂商发布的 POM](https://repo.boox.com/repository/maven-public/com/onyx/android/sdk/onyxsdk-device/1.3.7/onyxsdk-device-1.3.7.pom)标明 BSD-3。[许可和免责声明](android/app/src/main/assets/licenses/onyxsdk-device.txt)随 APK 分发。
- **早期下载引擎**继承自 `lcyy052/Zlib-downloader-public` 的 `7ab047e` 基线，采用 MIT 许可证。项目随附的 `LICENSE` 保留原版权声明与许可文本。 [源码基线](https://github.com/lcyy052/Zlib-downloader-public/tree/7ab047e6436e9f61d8597823987aa5a6f44ed1f9) · [MIT 许可证](LICENSE)
- **Lucide 图标**用于导航、视图和操作菜单，随应用本地提供。图标使用 ISC 许可证，其中源自 Feather 的图形使用 MIT 许可证。[随附许可证](public/icons-LICENSE.txt)
- **Inter 4.001 和 Geist Mono 1.701** 用于设置界面，沿用 CalibreNo 所用的字体文件。两套字体均以 SIL Open Font License 1.1 随应用分发，可离线加载。 [Inter 项目](https://github.com/rsms/inter) · [Inter 许可证](public/fonts/Inter-OFL.txt) · [Geist 项目](https://github.com/vercel/geist-font) · [Geist Mono 许可证](public/fonts/GeistMono-OFL.txt)
- **playwright-core**：由 Microsoft 及贡献者维护，Apache-2.0。依赖版本以 package-lock.json 为准。源码：[microsoft/playwright](https://github.com/microsoft/playwright)，许可证随 npm 安装保存在 node_modules/playwright-core/LICENSE。桌面包保留依赖中的许可证和 NOTICE，源码 ZIP 不包含 node_modules。
- **Electron**：桌面运行时采用 MIT 许可证，包含 Chromium、Node.js 和其他组件。桌面包保留 Electron 随附的运行时许可证与 Chromium 第三方声明。[Electron 源码与许可证](https://github.com/electron/electron)
- **Electron Forge**：采用 MIT 许可证，用于桌面打包。Windows 安装程序使用 MIT 许可证的 Squirrel.Windows。 [Electron Forge](https://github.com/electron/forge) · [Squirrel.Windows](https://github.com/Squirrel/Squirrel.Windows/blob/develop/COPYING)
- **electron-squirrel-startup**：采用 Apache-2.0 许可证，用于处理 Windows 安装事件。 [electron-squirrel-startup](https://github.com/mongodb-js/electron-squirrel-startup)
- **Nodemailer**：采用 MIT-0 许可证，用于 Kindle 邮件传书。桌面包保留依赖随附的许可证。[Nodemailer](https://github.com/nodemailer/nodemailer)
- **yauzl、@xmldom/xmldom、pngjs、jpeg-js**：用于读取 EPUB 内嵌封面及生成缩略图。yauzl、xmldom、pngjs 采用 MIT，jpeg-js 采用 BSD-3-Clause。桌面包保留各依赖随附的许可证。[yauzl](https://github.com/thejoshwolfe/yauzl) · [xmldom](https://github.com/xmldom/xmldom) · [pngjs](https://github.com/pngjs/pngjs) · [jpeg-js](https://github.com/jpeg-js/jpeg-js)
- **[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)** 用于离线生成 OPDS 地址二维码。Copyright (c) 2009 Kazuhiko Arase，采用 [MIT 许可证](https://opensource.org/license/mit)。
- **yazl、parse5**：采用 MIT 许可证。内置转换使用 yazl 打包 EPUB，使用 parse5 提取章节文本。 [yazl](https://github.com/thejoshwolfe/yazl) · [parse5](https://github.com/inikulin/parse5)
- **Noto Serif TC 和 Noto Serif JP** 用于 EPUB 转 PDF 的繁体中文、日文字形。桌面包包含两套字体的 Fontsource Variable 5.3.1 字形子集和各自的 SIL Open Font License 1.1，字体随应用离线加载。 [Noto Serif TC](https://fontsource.org/fonts/noto-serif-tc/install) · [Noto Serif JP](https://fontsource.org/fonts/noto-serif-jp/install)
- **桌面 PDF 转换运行时**采用 pypdfium2 和 PDFium 提取文字和渲染页面，使用 RapidOCR、随库发布的 PP-OCR 模型和 ONNX Runtime 在 CPU 上识别。Windows x64 和 Apple Silicon Mac 应用将 Python 运行时、PyInstaller 打包组件、模型许可及运行库的许可证分发在 `resources/pdf-ocr/licenses`。 [pypdfium2](https://github.com/pypdfium2-team/pypdfium2) · [RapidOCR](https://github.com/RapidAI/RapidOCR) · [ONNX Runtime](https://github.com/microsoft/onnxruntime) · [PyInstaller](https://github.com/pyinstaller/pyinstaller)
- **libmobi** 采用 LGPL-3.0-or-later。Windows x64 和 Apple Silicon Mac 使用独立的 `mobitool.exe` 或 `mobitool` 重建 MOBI 和 AZW3 内容，构建时关闭加密模块。应用在 `resources/kindle-runtime` 同目录提供 libmobi 0.12 对应源码归档及 LGPL、GPL 文本。Windows 使用 Zig 0.14.1，macOS 使用 Clang。 [libmobi 0.12](https://github.com/bfabiszewski/libmobi/releases/tag/v0.12) · [构建脚本](scripts/build-kindle-runtime.mjs)
- **Epub3-Kindle** 采用 MIT 许可证。Windows x64 和 Apple Silicon Mac 随包分发上游 0.5.2 的独立可执行文件，用于生成 AZW3 和 MOBI。构建时核对官方 ZIP 或 tar.gz 的 SHA-256，许可证及 Cargo 锁定依赖的许可证文本放在 `resources/epub3-kindle`。 [官方发布](https://github.com/cbz-tools/Epub3-Kindle/releases/tag/v0.5.2) · [构建脚本](scripts/build-epub3-kindle-runtime.mjs)
- **llama.cpp** 采用 MIT 许可证。Windows x64 构建分发 b12683 官方 CPU 归档中的 `llama-server`、DLL 和随附许可文件，位置为 `resources/llama-runtime`。目录同时包含推理进程所用的 Microsoft Visual C++ 运行库。 [llama.cpp b12683 官方发布](https://github.com/ggml-org/llama.cpp/releases/tag/b12683) · [该版本的 MIT 许可](https://github.com/ggml-org/llama.cpp/blob/b12683/LICENSE)
- **Qwen3.5-0.8B** 是可选 PDF 注释模型的底模，采用 Apache 2.0 许可证。发布的权重合并了训练后的 LoRA 适配器，导出仅文本权重并转换成 Q8_0 量化 GGUF。模型由用户按需下载，许可证随应用和模型 Release 提供。 [底模](https://huggingface.co/Qwen/Qwen3.5-0.8B) · [随附许可证](public/qwen-model-LICENSE.txt) · [模型 Release](https://github.com/lyx5710317/zlibrary-no-models/releases/tag/v0.1.0-preview.2)
- **Node.js**：命令行启动使用本机 Node.js。桌面包使用 Electron 内置的 Node.js 运行时，适用其本身及其组成部分的许可证。
- **Chrome / Edge**：用户自行安装，适用各浏览器自身的条款；本包不包含浏览器或用户资料。
- **GitHub Actions**：工作流引用官方 actions/checkout、actions/setup-node 和 actions/upload-artifact。项目不复制或重新授权这些工具。
- **Z-Library**：第三方网站，不是项目依赖包，也未授权本项目代表其官方身份。网站页面、电子书、封面和商标不因本项目的 MIT 许可证而获得使用授权。

公开应用截图使用本地模拟数据，示例不会提供第三方电子书文件。新增第三方代码、素材或打包依赖时，需要补充来源、许可证及其要求的声明；不能只添加一段免责说明。
