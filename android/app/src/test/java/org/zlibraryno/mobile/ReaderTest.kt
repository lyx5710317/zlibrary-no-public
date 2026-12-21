package org.zlibraryno.mobile

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class ReaderTest {
    @get:Rule val temp = TemporaryFolder()
    private fun text(value: String) = ReaderBuilder().apply { append(value) }.build()

    @Test fun txtChapterLocationsPreserveBlockNumbers() {
        val raw = "前言\n\n第十二章 风雨\n" + "正文".repeat(302) + "\nChapter 13 – Water\n尾声\n第十章" + "甲".repeat(90)
        val document = text(raw)
        assertEquals(listOf("前言", "第十二章 风雨", "Chapter 13 – Water", "尾声"), document.chapters.map { it.title })
        val old = mutableListOf<String>()
        splitText(raw, old)
        assertEquals(old, document.blocks)
        assertEquals(1, document.chapter(ReadingPoint(50, block = 3)))
        assertEquals(3, document.chapter(ReadingPoint(100)))
    }

    @Test fun joinsAndSearchAcrossStorageBoundaries() = runBlocking {
        val raw = "甲".repeat(159) + "山海经" + "😀".repeat(1000) + "\n" + "Z".repeat(153) + " eight nine"
        val doc = text(raw)
        assertEquals(raw.replace('\n', ' '), doc.excerpt(doc.point(0), raw.length))
        val match = doc.find("山海经").single()
        assertEquals(159, match.point.offset)
        assertEquals(0, match.point.block)
        assertEquals("山海经", doc.excerpt(match.point, match.length))
        assertEquals(1, doc.find("EIGHT NINE").size)
        assertTrue(doc.find("   ").isEmpty())
        val first = doc.find("😀", limit = 100)
        val next = doc.find("😀", doc.absolute(first.last().point) + 2)
        assertEquals(100, first.size)
        assertEquals(doc.absolute(first.last().point) + 2, doc.absolute(next.first().point))
        for (block in doc.blocks.indices) assertTrue(block - doc.paragraphs[doc.paragraph(block)] in 0..7)
    }

    @Test fun settingsAndOldCoordinatesAreBounded() {
        val original = ReaderStyle(30, 17, 16, 26, ReaderTheme.NIGHT, true)
        assertEquals(original, ReaderStyle.parse(original.json()))
        val clean = ReaderStyle.parse(JSONObject().put("size", 500).put("margin", -100).put("theme", "bad"))
        assertEquals(32, clean.size)
        assertEquals(8, clean.margin)
        assertTrue(clean.paged(true))
        assertFalse(clean.paged(false))
        assertTrue(ReaderStyle(theme = ReaderTheme.PAPER).paged(false))
        val doc = text("序\n😀开篇\n末段")
        assertEquals(0, doc.locate(ReadingPoint(50, block = 1, offset = 1)).offset)
        assertEquals(1, doc.locate(ReadingPoint(50)).block)
        assertEquals(2, doc.locate(ReadingPoint(100)).block)
    }

    @Test fun chapterPageBoundariesAndBidirectionalAnchors() {
        val raw = "第一章\n" + "甲".repeat(160 * 70) + "\n第二章\n" + "乙".repeat(502)
        val doc = text(raw)
        assertEquals(listOf(0, 64, 71), doc.sections)
        assertEquals(71, doc.sectionAt(2).first)
        assertTrue(doc.sectionAt(2).content.startsWith("第二章"))
        for (i in doc.blocks.indices) {
            val part = doc.sectionAt(doc.section(i))
            val offset = doc.blocks[i].lastIndex
            val anchor = part.anchor(part.position(i, offset), doc.blocks.size)
            assertEquals(doc.point(i, offset), anchor)
        }
    }

    @Test fun bookmarksAreSortedDeduplicatedAndHaveNoBookText() {
        val doc = text("第一章\n这本书的正文\n第二章")
        val a = doc.point(1, 2)
        val b = doc.point(2)
        val raw = JSONArray().put(b.json()).put(a.json()).put(JSONObject()).put(a.json()).toString()
        assertFalse(raw.contains("正文"))
        assertEquals(listOf(a, b), decodeBookmarks(raw))
        assertTrue(decodeBookmarks("bad").isEmpty())
    }

    private suspend fun epub(ncx: Boolean, nav: String): ReaderDocument {
        val file = temp.newFile()
        val kind = if (ncx) """media-type="application/x-dtbncx+xml"""" else """properties="nav" media-type="application/xhtml+xml""""
        ZipOutputStream(file.outputStream()).use { zip ->
            fun write(path: String, body: String) {
                zip.putNextEntry(ZipEntry(path))
                zip.write(body.toByteArray())
                zip.closeEntry()
            }
            write("META-INF/container.xml", """<container><rootfile full-path="OPS/book.opf"/></container>""")
            write("OPS/book.opf", """<package><manifest><item id="nav" $kind href="toc/nav.xml"/><item id="a" href="c%20a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>""")
            write("OPS/toc/nav.xml", nav)
            write("OPS/c a.xhtml", """<html><body><h1 id="a">山</h1><p> 春 风 </p><h2 id='b'>海</h2><p>花</p></body></html>""")
        }
        return epubDocument(file) { it.replace(Regex("<[^>]+>"), "\n") }
    }

    @Test fun epub3AnchorsAndRelativePaths() = runBlocking {
        val doc = epub(false, """<!DOCTYPE html><html xmlns:epub="http://www.idpf.org/2007/ops"><nav epub:type="toc"><a href="../c%20a.xhtml#a">一 · 山</a><a href="https://test.invalid/x">跳过</a><a href="../c%20a.xhtml#b">二 · 海</a></nav></html>""")
        assertEquals(listOf(Chapter("一 · 山", 0), Chapter("二 · 海", 2)), doc.chapters)
        assertEquals(listOf("山", "春 风", "海", "花"), doc.blocks)
    }

    @Test fun epub2NcxAndBrokenNavigationFallback() = runBlocking {
        val doc = epub(true, """<ncx><navMap><navPoint><navLabel><text>大海</text></navLabel><content src="../c%20a.xhtml#b"/></navPoint></navMap></ncx>""")
        assertEquals(listOf(Chapter("大海", 2)), doc.chapters)
        val broken = epub(false, """<!DOCTYPE foo [<!ENTITY x "abc">]><html/>""")
        assertEquals(listOf(Chapter("山", 0)), broken.chapters)
        assertEquals(doc.blocks, broken.blocks)
    }
}
