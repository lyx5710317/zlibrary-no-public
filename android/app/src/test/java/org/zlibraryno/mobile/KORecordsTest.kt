package org.zlibraryno.mobile

import org.junit.Assert.*
import org.junit.Test

class KORecordsTest {
    @Test fun readLiteralDataAndMerge() {
        val data = parseKORecords("""-- KOReader
            return { ["percent_finished"] = 0.378, ["annotations"] = {
                [1] = { ["page"]="/body/1", ["pageno"]=34, ["text"]="第一行\n第二行", ["note"]="笔记", ["drawer"]="lighten" },
                [2] = { ["page"]=52, ["text"]="书签" },
            }, }""", "随笔.epub")
        assertEquals(listOf(38), data.progress)
        assertEquals("34", data.notes[0].page)
        assertEquals("第一行\n第二行", data.notes[0].text)
        assertEquals("书签", data.notes[1].kind)
        assertEquals(data, data.merge(data))
        assertEquals(listOf(38, 0), data.merge(KORecords(listOf(0))).progress)
        assertEquals("随笔 (2).epub", koName("随笔.epub", 2))
    }

    @Test fun canonicalFilenamesMustStillMatchExactlyOneDocument() {
        val first = """{"file":"Café.epub","percent_finished":0.5}"""
        val second = first.replace("é", "e\u0301")
        assertEquals(listOf(50), parseKORecords("""{"documents":[$first]}""", "Cafe\u0301.epub").progress)
        assertTrue(runCatching { parseKORecords("""{"documents":[$first,$second]}""", "Café.epub") }.isFailure)
    }

    @Test fun exportLiteralMarkdownWithLocations() {
        val note = KONote("划线", "5", "第一章", "第一行\n第二行", "摘录\n# 标题\n![图](url)<img>", "2026-12-25")
        val md = KORecords(listOf(16, 24), listOf(note)).markdown("读书笔记", "甲")
        assertTrue(md.startsWith("# 读书笔记\n\n作者 · 甲\n\n阅读进度 · 16% / 24%"))
        assertTrue(md.contains("## 划线 · 第一章 · 页 5 · 2026-12-25"))
        assertTrue(md.contains("> 第一行\n> 第二行\n\n笔记 · 摘录\n\\# 标题"))
        assertFalse(md.contains("!["))
        assertFalse(md.contains("<img>"))
    }

    @Test fun requireUniqueDocumentAndRejectCode() {
        val book = """{"file":"/books/随笔.epub","entries":[{"page":2,"text":"原文","note":"笔记"}]}"""
        val multi = """{"documents":[$book]}"""
        assertEquals("笔记", parseKORecords(multi, "随笔.epub").notes.single().note)
        assertTrue(runCatching { parseKORecords(multi, "随笔.pdf") }.isFailure)
        assertTrue(runCatching { parseKORecords("""{"documents":[$book,$book]}""", "随笔.epub") }.isFailure)
        for (s in listOf("return {percent_finished=os.time()}", "return {percent_finished=0}; os.exit()",
                "return " + "{".repeat(65) + "}".repeat(65), "x".repeat(4194305))) {
            assertTrue(runCatching { parseKORecords(s, "随笔.epub") }.isFailure)
        }
    }
}
