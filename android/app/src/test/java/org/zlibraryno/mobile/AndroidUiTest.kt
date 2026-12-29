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
