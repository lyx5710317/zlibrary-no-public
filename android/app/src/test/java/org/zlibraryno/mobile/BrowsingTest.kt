package org.zlibraryno.mobile

import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class BrowsingTest {
    private val site = "https://books.example"
    private val now = 1800000000000L
    private val request = Search("春 秋", "EPUB", "chinese", 3, "$site/s/test?session=secret")
    private val book = Book("$site/book/42", "春秋", "作者", "EPUB", "$site/book/42/title?token=secret#part",
        "中文", "2026", "1 MB", "https://cover.example/image?session=secret")
    private val result = SearchResult(listOf(book), "$site/s/test?page=4&session=secret", "$site/s/test?page=2", false)
    private val page = SavedSearch(site, request, result, now, 2, 39)

    @Test fun restoresTheCurrentPageWithoutReplayingLinksOrCredentials() {
        val bytes = page.encode()
        assertFalse(bytes.decodeToString().contains("secret"))
        val cached = requireNotNull(SavedSearch.decode(bytes, site, now + 60000))
        assertEquals(request.copy(pageLink = null), cached.request)
        assertEquals(2, cached.index)
        assertEquals(39, cached.offset)
        assertEquals(book.copy(cover = "", url = "$site/book/42/title"), cached.result.books.single())
        assertEquals(request.copy(page = 4, pageLink = null).url(site), cached.result.next)
        assertEquals(request.copy(page = 2, pageLink = null).url(site), cached.result.previous)
    }

    @Test fun ignoresExpiredRevokedOrMismatchedSearches() {
        val bytes = page.encode()
        assertNull(SavedSearch.decode(bytes, null, now))
        assertNull(SavedSearch.decode(bytes, "https://other.example", now))
        assertNull(SavedSearch.decode(bytes, site, now - 1))
        assertNull(SavedSearch.decode(bytes, site, now + 86400001))
        assertNull(SavedSearch.decode(byteArrayOf(1), site, now))
        assertNull(SavedSearch.decode(ByteArray(400000), site, now))
    }

    @Test fun ignoresBrokenRowsAndDuplicateLazyListKeys() {
        val json = JSONObject(page.encode().decodeToString())
        val books = json.getJSONArray("books")
        val item = books.getJSONObject(0)
        for (url in listOf("file:///book/1", "https://other.example/book/42", "$site/dl/42", "$site/book/42?token=x")) {
            item.put("url", url)
            assertNull(SavedSearch.decode(json.toString().toByteArray(), site, now))
        }
        item.put("url", "$site/book/42")
        books.put(item)
        assertNull(SavedSearch.decode(json.toString().toByteArray(), site, now))
    }

    @Test fun samplesWorkWithNoVerifiedSiteAndNoNextPage() {
        val samples = SavedSearch(SAMPLE_SITE, Search("离线样书", "", ""),
            SearchResult(sampleBooks, null, null, false), now, 0, 0)
        assertEquals(samples, SavedSearch.decode(samples.encode(), null, now))
    }

    @Test fun downloadFiltersKeepWaitingAndNetworkRecoverySeparate() {
        assertEquals(listOf(Status.WAITING, Status.RUNNING), Status.entries.filter(DownloadFilter.ACTIVE::matches))
        assertEquals(listOf(Status.FAILED, Status.PAUSED, Status.NETWORK_PAUSED),
            Status.entries.filter(DownloadFilter.ATTENTION::matches))
        assertEquals(listOf(Status.SAVED), Status.entries.filter(DownloadFilter.SAVED::matches))
        assertTrue(Status.entries.all(DownloadFilter.ALL::matches))
        assertFalse(DownloadFilter.ATTENTION.matches(Status.CANCELLED))
    }

    @Test fun loginAndRateLimitErrorsAreAvailableToTheDownloadPage() {
        for (code in listOf(401, 403, 517, 429, 513)) {
            val response = Response.Builder().request(Request.Builder().url(site).build())
                .protocol(Protocol.HTTP_1_1).message("Test").code(code).build()
            val error = assertThrows(Problem::class.java) { inspectDownload(response) }
            assertEquals(code, error.httpStatus)
            assertTrue(error.hold)
            assertEquals(code == 513, Entry(book, Status.FAILED, httpStatus = code).needsRetryConfirmation())
        }
    }

    @Test fun firstReadRespectsPaperAndPreviousReaderChoice() {
        val row = Entry(book, Status.SAVED, fingerprint = localDigest("a".repeat(64)))
        assertFalse(row.resumeInTextReader(null, null))
        assertTrue(row.resumeInTextReader(null, null, paper = true))
        assertFalse(row.resumeInTextReader(false, null, paper = true))
        assertTrue(row.copy(book = book.copy(format = "TXT")).resumeInTextReader(null, null))
        assertFalse(row.copy(book = book.copy(format = "PDF")).resumeInTextReader(null, null, paper = true))
        assertFalse(row.copy(fingerprint = null).resumeInTextReader(null, null, paper = true))
    }
}
