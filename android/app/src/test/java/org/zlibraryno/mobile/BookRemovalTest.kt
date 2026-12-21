package org.zlibraryno.mobile

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class BookRemovalTest {
    private val saved = sampleBooks.mapIndexed { index, book ->
        Entry(book, Status.SAVED, added = index.toLong(),
            uri = "content://media/external/downloads/" + (index + 1), fingerprint = "digest-$index")
    }
    private val local = saved[0].copy(book = Book("local-digest", "原件", "", "TXT", ""),
        uri = "content://com.android.externalstorage.documents/document/primary%3ADownload%2Ftest.txt")

    @Test fun relinkPreservesRecentReadingAndRejectsStaleOrRemovedRows() {
        val recent = local.copy(opened = 123L)
        assertEquals(recent, local.currentForRelink(recent))
        for (changed in listOf(null, local.copy(uri = "content://other"), local.copy(added = 88L),
            local.copy(fingerprint = "other"), local.copy(status = Status.RUNNING))) {
            assertTrue(runCatching { local.currentForRelink(changed) }.exceptionOrNull() is Problem)
        }
    }

    @Test fun onlyExactDownloadItemsQualifyForDirectDeletion() {
        val row = saved[0]
        assertTrue(row.canDeleteFile(emptySet()))
        assertTrue(row.copy(uri = "content://media/external_primary/downloads/7").isAppDownload())
        for (suffix in listOf("", "0", "-1", "1/", "3/../2", "1?refresh=true", "1#fragment"))
            assertFalse(row.copy(uri = "content://media/external/downloads/$suffix").isAppDownload())
        assertFalse(row.copy(uri = "content://media/external/file/1").isAppDownload())
        assertFalse(row.copy(fingerprint = null).canDeleteFile(emptySet()))
        for (status in Status.entries - Status.SAVED)
            assertFalse(row.copy(status = status).canDeleteFile(emptySet()))
    }

    @Test fun importRequiresMatchingSelectionAndNeverAcceptsNetworkOrTreeUris() {
        val location = requireNotNull(local.uri)
        assertFalse(local.canDeleteFile(emptySet()))
        assertFalse(local.canDeleteFile(setOf(location + "2")))
        assertTrue(local.canDeleteFile(setOf(location)))
        assertTrue(local.copy(uri = "content://com.android.providers.downloads.documents/document/msf%3A12").isLocalDocument())
        val recent = local.copy(uri = "content://com.android.providers.media.documents/document/document%3A22")
        assertTrue(recent.isLocalDocument())
        assertFalse(recent.canDeleteFile(setOf(location)))
        for (uri in listOf("file:///storage/emulated/0/test.txt", "content://other/document/1",
            location.replace("/document/", "/tree/"), location + "/children", location + "?mode=write")) {
            assertFalse(local.copy(uri = uri).canDeleteFile(setOf(uri)))
        }
        assertFalse(local.copy(fingerprint = null).isLocalDocument())
    }

    @Test fun moveNeverHidesSamplesAndIncludesUnavailableFiles() {
        val batch = saved + local.copy(uri = null)
        val move = BookRemoval(batch, false)
        assertEquals(batch, move.targets)
        assertTrue(move.originals.isEmpty())
        assertTrue(move.removedSamples(batch.map { it.book.id }.toSet()).isEmpty())
    }

    @Test fun sampleCleanupOnlyTargetsSelectedAppDownloads() {
        val linked = saved[1].copy(uri = local.uri)
        val other = local.copy(book = local.book.copy(title = sampleBooks[0].title))
        val rows = listOf(saved[0], linked, saved[2], other)
        val action = BookRemoval.samples(sampleBooks.take(2), rows)
        assertEquals(listOf(saved[0]), action.targets)
        assertEquals(1, action.skipped)
        assertEquals(setOf(linked.book.id), action.removedSamples(emptySet()))
        assertEquals(sampleBooks.take(2).map { it.id }.toSet(), action.removedSamples(setOf(saved[0].book.id)))
        assertFalse(BookRemoval.samples(listOf(other.book), rows).canProceed)
        val result = sampleBooks[0].copy(language = "Chinese", size = "12 KB")
        assertEquals(listOf(saved[0]), BookRemoval.samples(listOf(result), rows).targets)
        assertTrue(BookRemoval.samples(sampleBooks, emptyList()).canProceed)
    }

    @Test fun sampleFilterAppliesToCacheAndFreshResultsWithoutChangingOtherSites() {
        val initial = SearchResult(sampleBooks + local.book, null, null, false)
        val excluded = sampleBooks.map { it.id }.toSet()
        assertEquals(listOf(local.book), initial.withoutSamples(excluded).books)
        assertEquals(initial.books.drop(1), initial.withoutSamples(setOf(sampleBooks[0].id)).books)
        assertSame(initial, initial.withoutSamples(emptySet()))
    }

    @Test fun refusesUnconfirmedMixedBatchBeforeFirstWrite() = runBlocking {
        val request = BookRemoval(saved + local, true)
        var calls = 0
        val error = runCatching { request.deleteSelected(emptySet()) { calls++ } }.exceptionOrNull()
        assertTrue(error is IllegalArgumentException)
        assertEquals(0, calls)
    }

    @Test fun mixedBatchSkipsUnsupportedAndKeepsFailedBookVisible() = runBlocking {
        val request = BookRemoval(saved + local + local.copy(uri = "content://other/document/2"), true)
        val seen = mutableListOf<Entry>()
        val result = request.deleteSelected(setOf(requireNotNull(local.uri))) {
            seen += it
            if (it == saved[1]) throw SecurityException()
        }
        assertEquals(saved + local, seen)
        assertEquals(1, request.skipped)
        assertEquals(listOf(saved[1].book.title), result.failed)
        assertEquals(3, result.success.size)
        assertEquals(setOf(saved[0].book.id, saved[2].book.id), request.removedSamples(result.success))
        assertTrue(result.summary(request, 2).contains("记录已保留"))
    }

    @Test fun cancellationStopsBatch() = runBlocking {
        var calls = 0
        val failure = runCatching {
            BookRemoval(saved, true).deleteSelected(emptySet()) { calls++; throw CancellationException() }
        }.exceptionOrNull()
        assertTrue(failure is CancellationException)
        assertEquals(1, calls)
    }
}
