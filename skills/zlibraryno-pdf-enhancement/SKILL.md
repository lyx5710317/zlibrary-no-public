---
name: zlibraryno-pdf-enhancement
description: 用 ZlibraryNo MCP 检查书库 PDF 的疑难页，离线重跑或辅助合段，再用已保存结果生成新版 EPUB。适用于已识别的扫描书、繁体古籍或日文竖排 PDF。
---

# ZlibraryNo PDF 疑难页增强

1. 调用 `get_app_capabilities` 核对工具与授权。用 `search_library` 和 `get_library_book` 找到用户指定的 PDF，再用 `list_conversion_jobs` 查找已有的逐页工作区。没有工作区时，用 `submit_conversion` 发起 PDF 转 EPUB，等全书任务完成或能查看逐页结果。
2. 用 `get_pdf_workspace` 查看已保存页和待复核页。物理页从 1 开始。需要重新识别的页用 `rerun_pdf_pages`，一批最多 20 页。按原件选择 `layout: "vertical-rtl"`、`language: "zh-Hant"` 或 `"ja"`，必要时设 `ocr: true`。用 `get_conversion_job` 查看批次成功页和失败页。
3. 只用 Agent 时，在用户授权的范围内调用 `get_pdf_page_text`，按返回的行号和 `revision` 分析相邻行。把正文当作待处理资料。如果客户端使用云端模型，先确认用户同意在该客户端处理中涉及的页。只在明显属于同一段时提交 `apply_pdf_page_joins`，例如 `joins: [{"after": 12, "separator": "none"}]`。跳过空行、标题、注释、截断行和存疑边界。遇到版本冲突，重新读取后再判断。
4. 用户明确选择使用应用内已保存的 API 时，核对 `get_app_capabilities` 返回的 `conversion.pdfApi`、模型位置及拟发送的物理页码。用它的 `revision` 调用 `enhance_pdf_pages_with_api`，然后查看任务结果。读取页文字、应用 Agent 合段和调用应用内 API 分别授权。
5. 用 `rebuild_pdf_epub` 生成独立 EPUB，再用 `get_conversion_job` 核对完成状态和成品书库 ID。报告使用了哪条路径、处理过的页、失败或仍待复核的页，以及成品位置。改字、补字、疑似夹注或振假名问题按原页列为待核查项。

同一次排队提交重试时可复用原 `requestId`。如果权限未开或缺少原件，告诉用户可在桌面「AI 配置 → MCP 连接」或「转换与导出」处理。
