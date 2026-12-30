---
name: zlibraryno-offline-conversion
description: 用 ZlibraryNo 的本机 MCP 查找书库里的电子书并离线转换，包括 PDF 整本转换，以及按任务定位派生版本。适合操作 ZlibraryNo 书库中的条目。
---

# ZlibraryNo 离线转换

通过已连接的 ZlibraryNo MCP 操作桌面书库。转换使用软件内置的离线规则，书籍与任务用应用返回的 ID 定位。

1. 调用 `get_app_capabilities`，查看当前权限和源、目标格式。用 `search_library` 找书，再用 `get_library_book` 核对书名、作者、格式、文件可用状态和派生版本。同名候选影响结果时先请用户选版本。用户已经提供可靠的书库 ID 时可直接查详情。
2. 核对 PDF 版本和目标格式。右起竖排用 `layout: "vertical-rtl"`，语言可选 `zh-Hant` 或 `ja`。MCP 默认自动识别扫描页，仅强制全页识别时传 `ocr: true`。
3. 使用 `submit_conversion` 提交书库 `libraryId` 和支持的 `format`。相同请求重试时复用 UUID 形式的 `requestId`。没有请求 ID 时先按原书 ID 用 `list_conversion_jobs` 核对已有任务。
4. 获得正文权限且确有需要时，在转换完成后用 `get_pdf_workspace` 和 `get_pdf_page_text` 核对指定页。
5. 使用 `get_conversion_job` 查询结果。任务完成并返回 `resultLibraryId` 后，用 `get_library_book` 核对成品格式和它在 `lineage` 中对应的原书。报告书名、格式、状态和成品书库 ID，告诉用户可在桌面「我的书库」找到。排队或处理中时报告任务 ID，失败时报告应用返回的错误。

如果所需工具未获授权，提示用户到「AI配置 → MCP 连接」调整对应权限。文件不可读取或需要转换书库以外的文件时，使用桌面客户端的文件选择入口。
