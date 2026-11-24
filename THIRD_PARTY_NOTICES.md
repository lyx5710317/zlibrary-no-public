# 第三方依赖说明

本项目源码使用 MIT 许可证，依赖与外部服务的授权分别处理。

- **playwright-core**：由 Microsoft 及贡献者维护，Apache-2.0。依赖版本以 package-lock.json 为准。源码：[microsoft/playwright](https://github.com/microsoft/playwright)，许可证随 npm 安装保存在 node_modules/playwright-core/LICENSE。桌面包保留依赖中的许可证和 NOTICE，源码 ZIP 不包含 node_modules。
- **Electron**：桌面运行时采用 MIT 许可证，包含 Chromium、Node.js 和其他组件。桌面包保留 Electron 随附的运行时许可证与 Chromium 第三方声明。[Electron 源码与许可证](https://github.com/electron/electron)
- **Electron Forge**：采用 MIT 许可证，用于桌面打包。Windows 安装程序使用 MIT 许可证的 Squirrel.Windows。 [Electron Forge](https://github.com/electron/forge) · [Squirrel.Windows](https://github.com/Squirrel/Squirrel.Windows/blob/develop/COPYING)
- **electron-squirrel-startup**：采用 Apache-2.0 许可证，用于处理 Windows 安装事件。 [electron-squirrel-startup](https://github.com/mongodb-js/electron-squirrel-startup)
- **Nodemailer**：采用 MIT-0 许可证，用于 Kindle 邮件传书。桌面包保留依赖随附的许可证。[Nodemailer](https://github.com/nodemailer/nodemailer)
- **yauzl、@xmldom/xmldom、pngjs、jpeg-js**：用于读取 EPUB 内嵌封面及生成缩略图。yauzl、xmldom、pngjs 采用 MIT，jpeg-js 采用 BSD-3-Clause。桌面包保留各依赖随附的许可证。[yauzl](https://github.com/thejoshwolfe/yauzl) · [xmldom](https://github.com/xmldom/xmldom) · [pngjs](https://github.com/pngjs/pngjs) · [jpeg-js](https://github.com/jpeg-js/jpeg-js)
- **Node.js**：命令行启动使用本机 Node.js。桌面包使用 Electron 内置的 Node.js 运行时，适用其本身及其组成部分的许可证。
- **Chrome / Edge**：用户自行安装，适用各浏览器自身的条款；本包不包含浏览器或用户资料。
- **GitHub Actions**：工作流引用官方 actions/checkout、actions/setup-node 和 actions/upload-artifact。项目不复制或重新授权这些工具。
- **Z-Library**：第三方网站，不是项目依赖包，也未授权本项目代表其官方身份。网站页面、电子书、封面和商标不因本项目的 MIT 许可证而获得使用授权。

公开应用截图使用本地模拟数据，示例不会提供第三方电子书文件。新增第三方代码、素材或打包依赖时，需要补充来源、许可证及其要求的声明；不能只添加一段免责说明。
