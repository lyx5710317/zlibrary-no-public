---
name: zlibraryno-offline-conversion
description: 用 ZlibraryNo 的本机 MCP 查找书库里的电子书并离线转换，包括 PDF 选页试转、确认后转全书，以及按任务定位派生版本。适合操作 ZlibraryNo 书库中的条目。
---

# ZlibraryNo 离线转换

通过已连接的 ZlibraryNo MCP 操作桌面书库。转换使用软件内置的离线规则，书籍与任务用应用返回的 ID 定位。

1. 调用 `get_app_capabilities`，查看当前权限和源、目标格式。用 `search_library` 找书，再用 `get_library_book` 核对书名、作者、格式、文件可用状态和派生版本。同名候选影响结果时先请用户选版本。用户已经提供可靠的书库 ID 时可直接查详情。
2. PDF 试转使用 `preview_conversion`，参数 `libraryId` 取自书库，`pages` 是从 1 开始的 PDF 物理页码，例如 `"2, 4-6"`。用户未指定时，可先试第 1 页。右起竖排用 `layout: "vertical-rtl"`，语言按样书选 `zh-Hant` 或 `ja`。默认由应用决定提取文字或 OCR。只有需要强制扫描识别时才设 `ocr: true`。
3. 用 `get_conversion_job` 查询试转任务。获授权且用户需要文字核对时，加 `previewText: true`。最多返回前 5 个试转页，每页 1,200 字符。根据 `previewHasMorePages` 和 `truncated` 判断结果能否满足确认条件。若仅获准试转，到此报告页码、状态和警告并等确认。用户已授权在试转符合条件时转换全书，则核对条件后继续。
4. PDF 全书可用 `submit_conversion` 的 `previewJobId` 沿用已完成的试转设置。直接转换可用 `libraryId` 和能力查询支持的 `format`。试转或转换可以省略 `requestId`。使用时须为 UUID，重试同一次提交时复用该值。换会话或没有原请求 ID 时，先用 `list_conversion_jobs` 按书名或原书 ID 找回任务。只查询已有任务时，查到后报告结果即可。
5. 使用 `get_conversion_job` 查询结果。任务完成并返回 `resultLibraryId` 后，用 `get_library_book` 核对成品格式和它在 `lineage` 中对应的原书。报告书名、格式、状态和成品书库 ID，告诉用户可在桌面「我的书库」找到。排队或处理中时报告任务 ID，失败时报告应用返回的错误。

如果所需工具未获授权，提示用户到「AI配置 → MCP 连接」调整对应权限。文件不可读取或需要转换书库以外的文件时，使用桌面客户端的文件选择入口。
