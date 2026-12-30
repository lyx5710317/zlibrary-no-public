package org.zlibraryno.mobile

import org.junit.Assert.*
import org.junit.Test

class OpdsTest {
    private val catalog = Catalog.from("电脑", "http://192.168.1.8:8789/opds", "reader")

    @Test fun onlyPrivateNumericHttpAndSameOriginLinks() {
        for (uri in listOf("http://example.org", "http://127.0.0.1", "http://8.8.8.8", catalog.url.newBuilder().username("reader").password("example").build().toString(),
            "file:///tmp", "https://nas.example/opds?page=2")) {
            assertTrue(runCatching { Catalog.from("", uri, "") }.isFailure)
        }
        assertNull(catalog.resolve(catalog.url, "//192.168.1.10:8789/opds"))
        assertNull(catalog.resolve(catalog.url, "http://192.168.1.8/download"))
        assertNull(catalog.resolve(catalog.url, "https://192.168.1.8:8789/download"))
        assertEquals("/opds/books", catalog.resolve(catalog.url, "/opds/books")?.encodedPath)
    }

    @Test fun siteFailuresLeaveIndependentQueuesAlone() {
        assertFalse("opds-123".usesSiteAccount())
        assertFalse("dav-456".usesSiteAccount())
        assertFalse("$SAMPLE_SITE/book/42".usesSiteAccount())
        assertTrue("$SAMPLE_SITE.example.org/book/42".usesSiteAccount())
        assertTrue("https://example.org/book/42".usesSiteAccount())
        val opds = Entry(Book("opds-789", "Test", "", "TXT", "https://example.org/book"),
            status = Status.FAILED, httpStatus = 513)
        assertFalse(opds.needsRetryConfirmation())
    }

    @Test fun interruptedOpdsCanBeRetriedIndependentlyAfterRestart() {
        val interrupted = Entry(Book("opds-123", "书", "", "EPUB", "https://example.org/books/1"),
            status = Status.RUNNING, uri = "pending", fingerprint = "partial").interruptedDownload()
        assertEquals(Status.PAUSED, interrupted.status)
        assertNull(interrupted.uri)
        assertNull(interrupted.fingerprint)
        assertFalse(interrupted.canRetryCloud())
        assertTrue(interrupted.error.contains("OPDS"))
    }

    @Test fun openSearchTargetsUseDescriptionDirectoryAndKeepQueryLiteral() {
        val base = catalog.url.resolve("/feeds/zh/search.xml")!!
        val url = catalog.searchTarget(base, "books?q={searchTerms}", "梦 +&春")!!
        assertEquals("/feeds/zh/books", url.encodedPath)
        assertEquals("梦 +&春", url.queryParameter("q"))
        assertNull(catalog.searchTarget(base, "//elsewhere.example/?q={searchTerms}", "a"))
    }

    @Test fun navigationAndAcquisition() {
        val xml = """<feed xmlns="http://www.w3.org/2005/Atom"><title>书库</title>
          <link rel="next" href="/opds/books?page=2"/><link rel="search" href="/opds/search.xml"/>
          <entry><title>最近添加</title><link rel="subsection" href="/opds/books"/></entry>
          <entry><title>白夜 · EPUB</title><author><name>作者</name></author>
          <link rel="http://opds-spec.org/image/thumbnail" href="/cover.jpg"/>
          <link rel="http://opds-spec.org/acquisition" href="/get/1" type="application/epub+zip"/>
          <link rel="http://opds-spec.org/acquisition" href="https://foreign.example/evil.pdf"/>
          <link rel="http://opds-spec.org/acquisition/buy" href="/buy.pdf"/></entry></feed>"""
        val feed = catalog.parseFeed(catalog.url, xml)
        assertEquals(2, feed.items.size)
        assertEquals("/opds/search.xml", feed.search)
        assertEquals("2", feed.next?.queryParameter("page"))
        assertNull(feed.items.first().book)
        val item = feed.items.last()
        val book = requireNotNull(item.book)
        assertTrue(book.opds)
        assertTrue(catalog.owns(book))
        assertFalse(catalog.copy(user = "other").owns(book))
        assertEquals("白夜", book.title)
        assertEquals("作者", book.author)
        assertEquals("/cover.jpg", item.image?.encodedPath)
        assertTrue(ShelfFilter(source = ShelfSource.OPDS).applyTo(listOf(Entry(book, Status.SAVED))).size == 1)
    }

    @Test fun rejectFakeCatalogOrEntityDeclarations() {
        for (xml in listOf("<html/>", "<feed/>", "<!DOCTYPE feed><feed xmlns=\"http://www.w3.org/2005/Atom\"/>"))
            assertTrue(runCatching { catalog.parseFeed(catalog.url, xml) }.isFailure)
    }
}
