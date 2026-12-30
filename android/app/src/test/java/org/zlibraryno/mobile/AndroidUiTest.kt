package org.zlibraryno.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import kotlinx.coroutines.runBlocking

class AndroidUiTest {
    @Test fun searchFilterCountAndRetryMatchTheSubmittedQuery() {
        val filters = SearchFilters("EPUB")
        val request = filters.request("人间词话")
        assertEquals("筛选", SearchFilters().label)
        assertEquals("筛选 · 1", filters.label)
        assertEquals("筛选 · 3", filters.copy(language = "chinese", year = "2023").label)
        assertTrue(filters.canClearAndRetry(request, " 人间词话 ", false))
        assertFalse(filters.canClearAndRetry(request, "新关键词", false))
        assertFalse(filters.copy(year = "1999").canClearAndRetry(request, "人间词话", false))
        assertFalse(SearchFilters().canClearAndRetry(SearchFilters().request("新关键词"), "新关键词", false))
        assertTrue(filters.canClearAndRetry(filters.request("离线样书"), "", true))
    }

    @Test fun clearingCloudFiltersKeepsLocalOnlySelections() {
        val active = ShelfFilter("PDF", ShelfSource.IMPORTED, recent = true, reading = ReadingState.STARTED)
        val reset = ShelfFilter()
        assertEquals(ShelfFilter(), reset.forShelf(false, active))
        assertEquals(ShelfFilter(source = ShelfSource.IMPORTED, reading = ReadingState.STARTED), reset.forShelf(true, active))
        assertEquals(active, active.forShelf(false, reset))
    }

    @Test fun catalogFeedbackDistinguishesSlowCancelledAndFailedRequests() {
        assertEquals("正在加载书目…", catalogNotice(true, false, ""))
        assertEquals("已停止加载", catalogNotice(false, true, ""))
        assertEquals("连接超时", catalogNotice(false, true, "连接超时"))
        assertEquals("正在加载书目…", catalogNotice(true, false, "连接超时"))
        assertNull(catalogNotice(false, false, ""))
    }

    @Test fun localCopyRequiresCurrentEvidenceOfAvailability() {
        assertEquals("本机记录", localCopyLabel(null))
        assertEquals("待关联", localCopyLabel(false))
        assertEquals("已在本机", localCopyLabel(true))
    }

    @Test fun readerControlsAdaptToTheRemainingWidthAndSystemTextSize() {
        val themes = ReaderTheme.entries.map { it.label }
        assertEquals(5, readerOptionColumns(360f, 13f, themes))
        assertEquals(3, readerOptionColumns(260f, 13f, themes))
        assertEquals(2, readerOptionColumns(260f, 26f, themes))
        assertEquals(1, readerOptionColumns(180f, 26f, listOf("上下滚动", "左右翻页")))
        assertTrue(compactReaderTools(320f, paged = true, textSize = 14f))
        assertFalse(compactReaderTools(320f, paged = false, textSize = 14f))
        assertTrue(compactReaderTools(360f, paged = true, textSize = 28f))
        assertFalse(compactReaderTools(640f, paged = true, textSize = 28f))
    }

    @Test fun readerThemeOverridesDisplayOnlyInsideTheReader() {
        for (paper in listOf(false, true)) {
            assertEquals(paper, ReaderStyle().paper(paper))
            assertTrue(ReaderStyle(theme = ReaderTheme.PAPER).paper(paper))
            assertFalse(ReaderStyle(theme = ReaderTheme.NIGHT).paper(paper))
            assertFalse(ReaderStyle(theme = ReaderTheme.PAPER, pages = false).paged(paper))
        }
    }

    @Test fun restoredSettingsDoesNotLoopOrLosePreviousTab() {
        assertEquals(Page.TRANSFERS, previousTab("TRANSFERS", Page.SEARCH))
        assertEquals(Page.SHELF, previousTab("SETTINGS", Page.SHELF))
        assertEquals(Page.SEARCH, previousTab(null, Page.SEARCH))
        assertEquals(Page.SHELF, previousTab("UNKNOWN", Page.SHELF))
    }

    @Test fun downloadNotificationAndBackProtectOnlyTheCurrentDraft() {
        val session = SettingsSession(SettingsSection.OPDS)
        assertFalse(session.needsConfirmation(SettingsExit.BACK))
        session.opdsName.value = "Test"
        session.dirty = true
        assertTrue(session.needsConfirmation(SettingsExit.DOWNLOADS))
        assertEquals(SettingsExit.DOWNLOADS, session.pendingExit)
        session.pendingExit = null
        assertEquals("Test", session.opdsName.value)
        assertTrue(session.needsConfirmation(SettingsExit.BACK))
        assertEquals(SettingsExit.BACK, session.pendingExit)
        val next = SettingsSession(SettingsSection.OPDS)
        assertEquals("", next.opdsName.value)
        assertNull(next.pendingExit)
    }

    @Test fun stagingReservesRoomForPublishingAndRejectsInsufficientSpace() {
        val reserve = 32L * 1024 * 1024
        assertThrows(Problem::class.java) { stagingLimit(reserve, true) }
        assertEquals(100L, stagingLimit(reserve + 200, true))
        assertEquals(200L, stagingLimit(reserve + 200, false))
    }

    @Test fun unknownLengthCannotWriteAnOversizedChunk() {
        val data = ByteArray(65537)
        val output = ByteArrayOutputStream()
        assertThrows(Problem::class.java) {
            runBlocking { copyStream(data.inputStream(), output, 65536) }
        }
        assertEquals(65536, output.size())
        output.reset()
        assertEquals(65537L, runBlocking { copyStream(data.inputStream(), output, 65537) })
    }

    @Test fun tabOrderAndSavedNamesRemainStable() {
        assertEquals(listOf("搜索", "下载", "书库", "设置"), Page.entries.map { it.title })
        assertEquals(Page.SEARCH, Page.valueOf("SEARCH"))
        assertEquals(Page.TRANSFERS, Page.valueOf("TRANSFERS"))
        assertEquals(Page.SHELF, Page.valueOf("SHELF"))
    }

    @Test fun folderImportSeparatesReadingRecordsFromDuplicateBooks() {
        assertEquals("新增 12 本 · 重复 3 本", importSummary(12, 3, 0, 0))
        assertEquals("重复 1 本 · 阅读记录 1 本", importSummary(0, 1, 1, 0))
        assertEquals("新增 1 本 · 阅读记录 1 本 · 失败 2 项", importSummary(1, 0, 1, 2))
    }

    @Test fun emptyDirectoryAndReadErrorsAreDifferent() {
        assertEquals("未找到可导入的书籍", importSummary(0, 0, 0, 0))
        assertEquals("失败 1 项", importSummary(0, 0, 0, 1))
    }
}
