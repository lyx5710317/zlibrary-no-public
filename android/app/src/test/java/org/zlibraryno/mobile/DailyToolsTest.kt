package org.zlibraryno.mobile

import java.io.File
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

class DailyToolsTest {
    private val site = "https://books.example.org"
    private fun book(n: Int = 1) = Book("$site/book/$n", "A  BOOK", "Jane Doe", "EPUB",
        "$site/book/$n/title?ticket=secret#section", cover = "$site/images/secret")

    @Test fun freshSearchIsUnrestrictedAndManualFiltersFollowOnlyOneKeyword() {
        val all = SearchFilters()
        assertEquals("$site/s/Carroll?page=1", all.request("Carroll").url(site))
        val manual = SearchFilters("EPUB", "english", "1985")
        val page = manual.editing(null, "Carroll").request("Carroll").copy(page = 2)
        assertEquals(manual, page.filters)
        assertEquals(manual, manual.editing(page, " Carroll "))
        assertEquals(all, manual.editing(page, "Other"))
        assertEquals(all, manual.editing(page, ""))
        assertEquals("$site/s/Other?page=1", manual.editing(page, "Other").request("Other").url(site))
    }

    @Test fun cachedSearchPreservesSourceOrderAndAllEditions() {
        val books = listOf(book(), book(2).copy(format = "PDF"), book(3).copy(format = "MOBI"), book(4))
        val raw = SavedSearch(site, SearchFilters().request("books"), SearchResult(books, null, null, false), 3, 0, 0)
        val restored = requireNotNull(SavedSearch.decode(raw.encode(), site, 4))
        assertEquals(books.map { it.id }, restored.result.books.map { it.id })
        assertEquals(books.map { it.format }, restored.result.books.map { it.format })
    }

    @Test fun yearSurvivesCacheAndCannotChangeDuringPaging() {
        val search = Search("books", "EPUB", "english", year = "1985")
        val next = search.copy(page = 2)
        val url = next.url(site)
        assertTrue(url.contains("yearFrom=1985&yearTo=1985"))
        assertEquals(url, next.copy(pageLink = url).url(site))
        assertTrue(runCatching { next.copy(pageLink = url.replace("yearTo=1985", "yearTo=1986")).url(site) }.isFailure)
        assertTrue(runCatching { next.copy(year = "98").url(site) }.isFailure)
        val raw = SavedSearch(site, search, SearchResult(listOf(book()), url, null, false), 12, 0, 0).encode()
        assertFalse(raw.decodeToString().contains("secret"))
        val saved = requireNotNull(SavedSearch.decode(raw, site, 13))
        assertEquals(search, saved.request)
        assertEquals(url, saved.result.next)
    }

    @Test fun favoritesDropTicketsIgnoreDuplicatesAndRejectNonBooks() {
        val first = requireNotNull(book().laterCopy())
        assertEquals("", first.cover)
        assertEquals("$site/book/1/title", first.url)
        assertNull(book().copy(id = "other").laterCopy())
        val a = JSONArray().put(first.laterJson(0))
        val b = JSONArray().put(book().laterJson(0)).put(book(2).laterJson(0))
        val merged = mergeLater(a, b)
        assertEquals(2, merged.length())
        assertFalse(merged.toString().contains("secret"))
        assertEquals(first, laterBook(merged.getJSONObject(0)))
        assertEquals(merged.toString(), mergeLater(merged, b).toString())
        assertTrue(runCatching { mergeLater(a, JSONArray().put(book().copy(url = "$site/dl/3").laterJson(0))) }.isFailure)
    }

    @Test fun searchHistoryMergeIsBoundedAndRejectsNewlines() {
        val a = JSONArray(listOf("a", "b", "c", "d", "e", "f"))
        val b = JSONArray(listOf("c", "g", "a"))
        val merged = mergeHistory(a, b)
        assertEquals(6, merged.length())
        assertEquals("g", merged.getString(0))
        assertEquals(merged.toString(), mergeHistory(merged, b).toString())
        assertTrue(runCatching { mergeHistory(a, JSONArray().put("ok\nbad")) }.isFailure)
    }

    @Test fun readingStateFilterAllowsManualOverride() {
        val one = Entry(book(), Status.SAVED)
        val two = Entry(book(2), Status.SAVED, opened = 1)
        val items = listOf(one, two)
        assertEquals(listOf(one), ShelfFilter(reading = ReadingState.NEW).applyTo(items))
        assertEquals(listOf(two), ShelfFilter(reading = ReadingState.STARTED).applyTo(items))
        assertEquals(ReadingState.DONE, readingState(null, 100))
        assertEquals(ReadingState.NEW, readingState(1, 100, ReadingState.NEW))
    }

    @Test fun bookmarkMergePreservesOffsetsAndManualChoice() {
        val start = ReadingPoint(1, block = 1)
        val later = start.copy(offset = 2)
        val local = ReaderExtras(listOf(later, start), ReadingState.NEW)
        val remote = ReaderExtras(listOf(later), ReadingState.DONE)
        val result = ReaderExtras.parse(mergeReaderExtras(remote.array(), local.array()))
        assertEquals(listOf(start, later), result.marks)
        assertEquals(ReadingState.NEW, result.state)
        assertTrue(runCatching { ReaderExtras.parse(JSONArray().put("ALL").put(JSONArray())) }.isFailure)
    }

    @Test fun uploadRequiresUnchangedRemoteAndForwardMotion() {
        val start = ReadingPoint(1, block = 10, offset = 2)
        val later = start.copy(offset = 3)
        assertTrue(canPublishProgress(start, later, start))
        assertTrue(canPublishProgress(null, later, null))
        assertFalse(canPublishProgress(null, later, start))
        assertFalse(canPublishProgress(start, later, start.copy(block = 11)))
        assertFalse(canPublishProgress(later, start, later))
        assertFalse(canPublishProgress(start, start.copy(block = 9), null))
        assertFalse(canPublishProgress(start, start.copy(percent = 0), start))
    }

    @Test fun clearingFailuresPreservesPausedAndQuotaSensitiveEntries() {
        val failure = Entry(book(), Status.FAILED)
        assertTrue(failure.canClearFailure())
        assertFalse(failure.copy(httpStatus = 513).canClearFailure())
        assertFalse(failure.copy(status = Status.PAUSED).canClearFailure())
        assertFalse(failure.copy(status = Status.NETWORK_PAUSED).canClearFailure())
        assertFalse(failure.copy(status = Status.SAVED).canClearFailure())
    }

    @Test fun transferRateAndEtaResetOnRetry() {
        val first = transferSample(null, "a", 500, 1001, 1000)
        assertNull(first.secondsLeft)
        val next = transferSample(first, "a", 600, 1001, 1500)
        assertEquals(200L, next.speed)
        assertEquals(3L, next.secondsLeft)
        assertNull(transferSample(next, "b", 700, 1001, 2000).secondsLeft)
        assertNull(transferSample(next, "a", 50, 1001, 2000).secondsLeft)
        assertNull(transferSample(next, "a", 650, -1, 2000).secondsLeft)
    }

    @Test fun repairMustBeUnambiguous() {
        val issue = FileIssue(Entry(book(), Status.SAVED, fingerprint = "abc"), "missing", true)
        val other = issue.copy(row = issue.row.copy(book = book(2)))
        assertEquals(mapOf("abc" to issue.row), repairCandidates(listOf(issue)))
        assertTrue(repairCandidates(listOf(issue, other)).isEmpty())
        assertTrue(repairCandidates(listOf(issue.copy(unavailable = false), other.copy(row = other.row.copy(fingerprint = null)))).isEmpty())
    }

    @Test fun phoneAndListColumnsStayFixed() {
        assertEquals(4, ShelfView.COVERS.columnCount(460, true))
        assertEquals(3, ShelfView.GRID.columnCount(720, false))
        assertEquals(6, ShelfView.COVERS.columnCount(720, true))
        assertEquals(5, ShelfView.GRID.columnCount(720, true))
        assertEquals(1, ShelfView.LIST.columnCount(1000, true))
    }

    @Test fun windowSearchFindsEachBoundaryOnceAndKeepsOffsets() = runBlocking {
        val text = "甲".repeat(32766) + "Needle" + "乙".repeat(32760) + "needle\n尾😀"
        val document = ReaderBuilder().apply { append(text) }.build()
        val hits = document.find("needle")
        assertEquals(listOf(32766, 65532), hits.map { document.absolute(it.point) })
        assertEquals(hits.drop(1), document.find("needle", 32767))
        assertEquals("needle 尾", document.excerpt(hits.last().point, 9))
        assertEquals(1, document.find("le\n尾").size)
        assertEquals(1, document.find("甲", limit = 1).size)
    }

    @Test fun shelfInspectionRecognizesUtf16TextAndRejectsTruncatedOrBinaryFiles() {
        val data = "书名\nChapter 1\n正文".toByteArray(Charsets.UTF_16)
        assertTrue(data.matchesBookHeader("TXT", data.size.toLong()))
        assertFalse(data.matchesBookHeader("TXT", data.size.toLong() - 1))
        assertFalse(byteArrayOf(65, 0, 66, 0).matchesBookHeader("TXT", 4))
        assertFalse("%PDF-".toByteArray().matchesBookHeader("TXT", 5))
        assertTrue("%PDF-".toByteArray().matchesBookHeader("PDF", 5))
        assertFalse("PK".toByteArray().matchesBookHeader("EPUB", 2))
        assertFalse("<html>".toByteArray().matchesBookHeader("TXT", 6))
    }

    @Test fun fiveMiBTextSearchReachesFinalChapterAndCanResume() = runBlocking {
        val file = File.createTempFile("reader-large", ".txt")
        try {
            val line = "文".repeat(40) + "a".repeat(7)
            file.bufferedWriter().use { out ->
                repeat(40960) { out.append(line).append('\n') }
                out.append("第二章 结尾\nend marker")
            }
            assertTrue(file.length() > 5L * 1024 * 1024)
            val doc = plainDocument(file)
            assertEquals(40962, doc.blocks.size)
            assertEquals(40960, doc.chapters.single().block)
            val match = doc.find("END MARKER").single()
            assertEquals(40961, match.point.block)
            assertEquals("end marker", doc.excerpt(match.point))
            assertEquals(doc.find("文文文", from = 3, limit = 1).single(), doc.find("文文文", limit = 2).last())
        } finally { file.delete() }
    }

    @Test fun streamedTextUsesSameBlocksAndChapterOffsetsAcrossEncodings() = runBlocking {
        val file = File.createTempFile("reader", ".txt")
        try {
            val body = "第一章 引子\r\n" + "中".repeat(15000) + "\n\n第二章 开始\n测试"
            val expected = ReaderBuilder().apply { append(body) }.build()
            for (encoding in listOf(Charsets.UTF_8, Charsets.UTF_16, charset("GB18030"))) {
                file.writeBytes(body.toByteArray(encoding))
                val actual = plainDocument(file)
                assertEquals(expected.blocks, actual.blocks)
                assertEquals(expected.joins, actual.joins)
                assertEquals(expected.chapters, actual.chapters)
            }
        } finally { file.delete() }
    }
}
