package org.zlibraryno.mobile

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class DailyTest {
    @Test fun searchErrorsTakePrecedenceOverCachedEmptyOrIncompleteResults() {
        val empty = SearchResult(emptyList(), null, null, false)
        val partial = empty.copy(incomplete = true)
        assertEquals(SearchNotice.EMPTY, searchNotice(false, null, empty))
        assertEquals(SearchNotice.INCOMPLETE, searchNotice(false, null, partial))
        assertEquals(SearchNotice.ERROR, searchNotice(false, Problem("failed"), partial))
        assertEquals(SearchNotice.ERROR, searchNotice(false, Problem("failed"), empty))
        assertEquals(SearchNotice.NONE, searchNotice(true, null, partial))
    }

    @Test fun keywordsRetainWordBoundariesAndIsbnIsNormalized() {
        assertEquals("Lewis Carroll", searchTerm("  Lewis 　Carroll\n"))
        assertEquals("9780141439518", searchTerm("ISBN-13: 978-0-14-143951-8"))
        assertEquals("123456789X", searchTerm("ISBN 123 456 789 x"))
        assertEquals("1984", searchTerm("1984"))
        assertEquals("War and Peace", searchTerm("War and Peace"))
        val search = Search(searchTerm("Lewis   Carroll"), "EPUB", "english", 2)
        val url = search.url(DEFAULT_SITE).toHttpUrl()
        assertEquals("/s/Lewis%20Carroll", url.encodedPath)
        assertEquals("english", url.queryParameter("languages[]"))
        assertEquals("epub", url.queryParameter("extensions[]"))
        assertEquals("2", url.queryParameter("page"))
        for (bad in listOf(url.newBuilder().addPathSegment("other"), url.newBuilder().setQueryParameter("page", "1"),
            url.newBuilder().addQueryParameter("page", "3"), url.newBuilder().removeAllQueryParameters("languages[]"))) {
            assertThrows(IllegalArgumentException::class.java) { search.copy(pageLink = bad.toString()).url(DEFAULT_SITE) }
        }
    }

    @Test fun indexedPaginationIsAcceptedOnlyForTheSameSingleSelections() {
        val request = Search("Carroll", "EPUB", "english", 2)
        val second = "$DEFAULT_SITE/s/Carroll?extensions%5B0%5D=epub&languages%5B0%5D=english&page=2"
        assertEquals(second, request.copy(pageLink = second).url(DEFAULT_SITE))
        val mixed = second.replace("languages%5B0%5D", "languages%5B%5D")
        assertEquals(mixed, request.copy(pageLink = mixed).url(DEFAULT_SITE))
        for (bad in listOf(second.replace("epub", "pdf"), second.replace("english", "chinese"),
            second.replace("5B0", "5B1"), "$second&extensions[]=epub", "$second&languages[0]=english",
            "$second&languages=chinese", second.replace("page=2", "page=3"))) {
            assertThrows(IllegalArgumentException::class.java) { request.copy(pageLink = bad).url(DEFAULT_SITE) }
        }
        assertThrows(IllegalArgumentException::class.java) {
            request.copy(format = "", pageLink = second).url(DEFAULT_SITE)
        }
    }

    @Test fun reconnectOnlyBeforeSendingAndNeverOnCertificateFailures() {
        val interrupted = javax.net.ssl.SSLHandshakeException("closed").apply { initCause(java.io.EOFException()) }
        assertTrue(canReconnectFile(interrupted, false))
        assertFalse(canReconnectFile(interrupted, true))
        assertFalse(canReconnectFile(javax.net.ssl.SSLPeerUnverifiedException("host"), false))
        assertFalse(canReconnectFile(javax.net.ssl.SSLHandshakeException("certificate").apply {
            initCause(java.security.cert.CertificateException(java.io.EOFException()))
        }, false))
    }

    @Test fun manualWebRetryIsOnlySuggestedForTheFirst513() {
        val blocked = quotaFileProblem()
        val book = Book("1", "test", "", "EPUB", "https://example.org/book/1")
        val row = Entry(book, Status.FAILED, error = "任意本地化文字", httpStatus = blocked.httpStatus)
        assertTrue(row.needsRetryConfirmation())
        assertFalse(row.copy(httpStatus = null, error = "HTTP 513").needsRetryConfirmation())
        assertFalse(row.copy(status = Status.SAVED).needsRetryConfirmation())
        assertFalse(row.copy(book = book.copy(url = "$SAMPLE_SITE/book/1")).needsRetryConfirmation())
        assertTrue(downloadFailure(blocked, false).contains("HTTP 513"))
        assertFalse(downloadFailure(blocked, true).contains("HTTP 513"))
        assertTrue(downloadFailure(java.net.SocketException(), false).contains("连接中断"))
        assertTrue(downloadFailure(java.net.SocketTimeoutException(), false).contains("超时"))
        assertTrue(downloadFailure(java.net.UnknownHostException(), false).contains("网络"))
        assertTrue(downloadFailure(java.io.IOException("ENOSPC"), false).contains("空间不足"))
    }

    @Test fun boundedImportUsesSameSignatureAndExpiryRules() {
        assertThrows(Problem::class.java) { registryBytes(ByteArray(65537).inputStream()) }
        val signed = registryBytes(File("../../src/site-registry.json").inputStream())
        val list = parseRegistry(signed)
        assertTrue(list.accepts(list, list.expires.minusDays(1)))
        assertFalse(list.accepts(list, list.expires))
        val changed = signed.decodeToString().replace("verified", "revoked").toByteArray()
        assertThrows(IllegalArgumentException::class.java) { parseRegistry(changed) }
    }
}
