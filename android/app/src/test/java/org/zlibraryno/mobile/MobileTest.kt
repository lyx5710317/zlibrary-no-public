package org.zlibraryno.mobile

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.*
import org.junit.Test
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.MediaType.Companion.toMediaType
import org.json.JSONObject
import java.io.File
import java.util.zip.ZipFile
import javax.xml.parsers.DocumentBuilderFactory
import org.w3c.dom.Document

class MobileTest {
    @Test fun temporaryChallengeCanResolveOnTheSamePageWithoutPrompting() {
        val probe = SessionProbe()
        probe.started()
        probe.finished()
        val document = probe.generation
        repeat(6) { assertNull(probe.observe(document, VERIFY)) }
        assertEquals(SIGNED_IN, probe.observe(document, SIGNED_IN))
    }

    @Test fun challengeRequiresConsecutiveChecksOnTheCurrentDocument() {
        val probe = SessionProbe()
        probe.started()
        probe.finished()
        val first = probe.generation
        repeat(6) { assertNull(probe.observe(first, VERIFY)) }
        probe.started()
        probe.finished()
        val next = probe.generation
        assertNull(probe.observe(first, VERIFY))
        repeat(6) { assertNull(probe.observe(next, VERIFY)) }
        assertNull(probe.observe(next, UNCONFIRMED))
        repeat(6) { assertNull(probe.observe(next, VERIFY)) }
        assertEquals(VERIFY, probe.observe(next, VERIFY))
    }

    @Test fun verificationResponseMustBeReplacedBeforeAcceptingLogin() {
        val probe = SessionProbe()
        probe.started()
        probe.temporaryFailure(517)
        probe.finished()
        repeat(6) { assertNull(probe.observe(probe.generation, SIGNED_IN)) }
        assertEquals(VERIFY, probe.observe(probe.generation, SIGNED_IN))
        probe.started()
        probe.finished()
        assertEquals(SIGNED_IN, probe.observe(probe.generation, SIGNED_IN))
    }

    @Test fun briefLoginEntryCannotOverrideAHydratingHomepageOrHideDenials() {
        for (outcome in listOf(SIGNED_IN, RATE_LIMITED, ACCESS_DENIED)) {
            val probe = SessionProbe()
            probe.started()
            probe.finished()
            val document = probe.generation
            repeat(6) { assertNull(probe.observe(document, UNCONFIRMED)) }
            repeat(2) { assertNull(probe.observe(document, SIGN_IN)) }
            assertEquals(outcome, probe.observe(document, outcome))
        }
    }

    @Test fun sessionProbeAcceptsOnlyTheFinalDocumentAfterTemporaryFailure() {
        val probe = SessionProbe()
        probe.started()
        val landing = probe.generation
        probe.temporaryFailure()
        probe.finished()
        assertNull(probe.observe(landing, VERIFY))
        assertNull(probe.observe(landing, UNCONFIRMED))
        probe.started()
        assertNull(probe.observe(probe.generation, SIGNED_IN))
        probe.finished()
        assertNull(probe.observe(landing, SIGN_IN))
        assertEquals(SIGNED_IN, probe.observe(probe.generation, SIGNED_IN))
    }

    @Test fun sessionProbeBounds503AndKeepsLoginAndVerificationDistinct() {
        for (label in listOf(VERIFY, SIGN_IN, UNCONFIRMED, SIGNED_IN)) {
            val probe = SessionProbe()
            probe.started()
            probe.temporaryFailure()
            probe.finished()
            repeat(6) { assertNull(probe.observe(probe.generation, label)) }
            val expected = if (label == VERIFY || label == SIGN_IN) label else "站点暂时不可用，请稍后重试"
            assertEquals(expected, probe.observe(probe.generation, label))
        }
    }

    @Test fun continueReadingChoosesTheLatestSavedLocalVersionOnlyOnUnfilteredShelf() {
        val first = Entry(Book("a", "同名书", "", "EPUB", ""), status = Status.SAVED, uri = "content://a", opened = 11)
        val latest = first.copy(book = first.book.copy(id = "dav-b"), uri = "content://b", opened = 22)
        val rows = listOf(first, latest, first.copy(uri = null, opened = 34),
            first.copy(opened = null), first.copy(status = Status.FAILED, opened = 45))
        assertEquals(latest, recentBook(rows, false, "", ShelfFilter()))
        assertEquals(first, recentBook(rows - latest, false, "", ShelfFilter()))
        assertNull(recentBook(rows.drop(2), false, "", ShelfFilter()))
        assertNull(recentBook(rows, true, "", ShelfFilter()))
        assertNull(recentBook(rows, false, "同名", ShelfFilter()))
        assertNull(recentBook(rows, false, "", ShelfFilter(recent = true)))
        assertNull(recentBook(rows, false, "", ShelfFilter(format = "EPUB")))
    }

    @Test fun resumeUsesTheLastReaderAndOnlyInfersLegacyTextPositionsFromBlocks() {
        val book = Book("x", "阅读记录", "", "EPUB", "")
        val entry = Entry(book, fingerprint = localDigest("a".repeat(64)))
        val point = ReadingPoint(31, "第 4 段", 3)
        assertTrue(entry.resumeInTextReader(true, null))
        assertTrue(entry.resumeInTextReader(null, point))
        assertTrue(entry.copy(book = book.copy(format = "TXT")).resumeInTextReader(true, point))
        assertFalse(entry.resumeInTextReader(false, point))
        assertFalse(entry.resumeInTextReader(null, ReadingPoint(50, "第 4 页")))
        assertFalse(entry.copy(fingerprint = null).resumeInTextReader(true, point))
        assertFalse(entry.copy(book = book.copy(format = "PDF")).resumeInTextReader(true, point))
    }

    @Test fun cancelledCopyStopsBeforeWritingRemainder() = runBlocking {
        val source = ByteArray(210_000) { 9 }
        val target = java.io.ByteArrayOutputStream()
        val transfer = launch {
            copyStream(source.inputStream(), target) { cancel() }
        }
        transfer.join()
        assertTrue(transfer.isCancelled)
        assertTrue(target.size() in 1 until source.size)
        val retry = java.io.ByteArrayOutputStream()
        assertEquals(source.size.toLong(), copyStream(source.inputStream(), retry))
        assertArrayEquals(source, retry.toByteArray())
    }

    @Test fun incompleteCopyCannotPassAsPdfAndWriteErrorsPropagate() {
        val failing = object : java.io.OutputStream() {
            override fun write(value: Int) { throw java.io.IOException("ENOSPC") }
        }
        val failure = assertThrows(java.io.IOException::class.java) {
            runBlocking { copyStream("test".byteInputStream(), failing) }
        }
        assertEquals("ENOSPC", failure.message)
        val tmp = File.createTempFile("android-pdf", ".part")
        try {
            tmp.writeText("%PDF-1.4\ntruncated")
            assertThrows(Problem::class.java) { validateFile(tmp, "PDF") }
        } finally { tmp.delete() }
    }

    @Test fun fileHashMatchesExistingPaddedLibraryIds() = runBlocking {
        val file = File.createTempFile("android-fingerprint", ".part")
        try {
            file.writeText("abc")
            assertEquals("ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=".replace('+', '-').replace('/', '_'),
                fingerprint(file))
        } finally { file.delete() }
    }

    @Test fun shelfFiltersCombineSourceFormatAndRecentRequests() {
        val local = Entry(Book("a", "同名书", "", "EPUB", ""), opened = 20)
        val remote = Entry(Book("b", "同名书", "", "EPUB", "$DEFAULT_SITE/book/2"), opened = 10)
        val other = Entry(Book("c", "其他", "", "PDF", ""))
        val entries = listOf(other, remote, local)
        assertEquals(listOf(local), ShelfFilter("EPUB", ShelfSource.IMPORTED).applyTo(entries))
        assertEquals(listOf(remote), ShelfFilter(source = ShelfSource.DOWNLOADED).applyTo(entries))
        assertEquals(listOf(local, remote), ShelfFilter(recent = true).applyTo(entries))
        assertTrue(ShelfFilter("PDF", recent = true).applyTo(entries).isEmpty())
    }

    @Test fun epubMetadataHandlesOldAndNewCoversAndRejectsExternalReferences() {
        val file = File.createTempFile("android-info", ".epub")
        val data = byteArrayOf(1, 3, 4)
        try {
            fun write(cover: String, declaration: String = "", legacy: Boolean = false) {
                java.util.zip.ZipOutputStream(file.outputStream()).use { zip ->
                    fun part(path: String, value: ByteArray) {
                        zip.putNextEntry(java.util.zip.ZipEntry(path))
                        zip.write(value)
                        zip.closeEntry()
                    }
                    part("META-INF/container.xml",
                        """<container><rootfile full-path="OPS/Text/book.opf"/></container>""".toByteArray())
                    val meta = if (legacy) """<meta name="cover" content="front"/>""" else ""
                    val prop = if (legacy) "" else "cover-image"
                    part("OPS/Text/book.opf", """$declaration<package xmlns:dc="http://purl.org/dc/elements/1.1/">
                        <metadata>$meta<dc:title>原书名</dc:title><dc:creator>作者甲</dc:creator></metadata>
                        <manifest><item id="front" properties="$prop" href="$cover" media-type="image/jpeg"/></manifest>
                        </package>""".toByteArray())
                    part("OPS/Images/cover image.jpg", data)
                }
            }
            for (legacy in listOf(false, true)) {
                write("../Images/cover%20image.jpg", legacy = legacy)
                val info = readEpub(file)
                assertEquals("原书名", info.title)
                assertEquals("作者甲", info.author)
                assertArrayEquals(data, info.picture)
            }
            write("https://other.example/OPS/Images/cover%20image.jpg")
            assertNull(readEpub(file).picture)
            write("../Images/cover%20image.jpg", "<!DOCTYPE package>")
            assertThrows(IllegalArgumentException::class.java) { readEpub(file) }
        } finally { file.delete() }
    }

    @Test fun sessionRequiresPositiveEvidenceFromTheActiveOrigin() {
        val snapshot = JSONObject().put("origin", DEFAULT_SITE)
        assertEquals(UNCONFIRMED, sessionLabel(null, DEFAULT_SITE))
        assertEquals(UNCONFIRMED, sessionLabel(snapshot, DEFAULT_SITE))
        assertEquals(SIGN_IN, sessionLabel(snapshot.put("signInEntry", true), DEFAULT_SITE))
        assertEquals(SIGNED_IN, sessionLabel(snapshot.put("logout", true), DEFAULT_SITE))
        assertEquals(UNCONFIRMED, sessionLabel(snapshot, "https://other.example"))
        assertEquals(SIGN_IN, sessionLabel(snapshot.put("login", true), DEFAULT_SITE))
        assertEquals(VERIFY, sessionLabel(snapshot.put("challenge", true), DEFAULT_SITE))
        assertEquals(ACCESS_DENIED, sessionLabel(snapshot.put("screen", "denied"), DEFAULT_SITE))
        assertEquals(RATE_LIMITED, sessionLabel(snapshot.put("screen", "rate-limited"), DEFAULT_SITE))
        assertEquals(UNCONFIRMED, sessionLabel(snapshot, "https://other.example"))
        val denied = SessionProbe()
        denied.started()
        denied.finished()
        assertEquals(ACCESS_DENIED, denied.observe(denied.generation, ACCESS_DENIED))
    }

    @Test fun invalidResponsesNeverBecomeBooks() {
        fun evaluate(code: Int, type: String = "text/plain", data: String = "", location: String? = null) =
            okhttp3.Response.Builder().request(okhttp3.Request.Builder().url("$DEFAULT_SITE/dl/123").build())
                .code(code).protocol(okhttp3.Protocol.HTTP_1_1).message("test").body(data.toResponseBody(type.toMediaType()))
                .apply { if (location != null) header("Location", location) }.build().use { inspectDownload(it) }
        assertNull(evaluate(200, "application/epub+zip"))
        assertEquals("$DEFAULT_SITE/new", evaluate(302, location = "/new").toString())
        assertThrows(Problem::class.java) { evaluate(302, location = "http://other.example/file") }
        assertEquals(SIGN_IN, assertThrows(Problem::class.java) { evaluate(401) }.account)
        assertEquals(VERIFY, assertThrows(Problem::class.java) { evaluate(403) }.account)
        assertTrue(assertThrows(Problem::class.java) { evaluate(429) }.hold)
        assertTrue(assertThrows(Problem::class.java) { evaluate(513) }.hold)
        assertTrue(assertThrows(Problem::class.java) { evaluate(200, "text/html", "今日下载额度已用完") }
            .hint.contains("额度"))
        assertTrue(assertThrows(Problem::class.java) { evaluate(200, "application/json") }.hold)
        assertFalse(assertThrows(Problem::class.java) { evaluate(503) }.hold)
    }

    @Test fun shelfViewRestoresOldPreferencesAndUsesFixedPhoneColumns() {
        assertEquals(ShelfView.COVERS, ShelfView.restore(null))
        assertEquals(ShelfView.COVERS, ShelfView.restore("future"))
        assertEquals(ShelfView.GRID, ShelfView.restore("TABLE"))
        assertEquals(listOf(4, 3, 1), ShelfView.entries.map { it.columns })
        ShelfView.entries.forEach { assertEquals(it, ShelfView.restore(it.name)) }
    }

    @Test fun layoutChangeTracksTheBookIdIncludingPartialRowsAndDuplicateTitles() {
        val books = (1..17).map { Entry(Book("id-$it", "同名", "作者", "EPUB", "")) }
        for (view in ShelfView.entries) {
            for (rows in listOf(books, books.reversed(), books.drop(5))) {
                val grouped = rows.chunked(view.columns)
                rows.forEach { book -> assertTrue(book in grouped[view.rowFor(rows, book.book.id)]) }
            }
            assertEquals(0, view.rowFor(books, "removed"))
            assertEquals(0, view.rowFor(emptyList(), null))
        }
    }

    @Test fun headerShowsTrustAndAccountStateWithoutExposingSiteDetails() {
        assertEquals("登录", accountLabel(SiteState.VERIFIED, SIGN_IN))
        assertEquals("去验证", accountLabel(SiteState.VERIFIED, VERIFY))
        assertEquals("待确认", accountLabel(SiteState.VERIFIED, UNCONFIRMED))
        assertEquals("已登录", accountLabel(SiteState.VERIFIED, SIGNED_IN))
        assertEquals("检查中", accountLabel(SiteState.VERIFIED, "检查登录中…"))
        assertEquals("核验中", accountLabel(null, SIGNED_IN))
        SiteState.entries.filterNot { it == SiteState.VERIFIED }.forEach {
            assertEquals("核验", accountLabel(it, SIGNED_IN))
        }
    }

    @Test fun missingWebComponentIsReportedWithoutClearingTheAccount() {
        for (cause in listOf(IllegalStateException("missing"), NoClassDefFoundError("missing"))) {
            val error = runCatching { webComponent<Unit> { throw cause } }.exceptionOrNull()
            assertTrue(error is WebProblem)
            assertEquals(WEB_UNAVAILABLE, (error as WebProblem).hint)
            assertTrue(error.hold)
            assertNull(error.account)
        }
        assertEquals("待修复", accountLabel(SiteState.VERIFIED, WEB_UNAVAILABLE))
        assertEquals("ready", webComponent { "ready" })
    }

    @Test fun webComponentKeepsCoroutineCancellationAndFatalErrors() {
        val cancel = kotlinx.coroutines.CancellationException("cancel")
        for (cause in listOf(cancel, AssertionError("other"))) {
            val thrown = runCatching { webComponent<Unit> { throw cause } }.exceptionOrNull()
            assertTrue(thrown === cause)
        }
    }

    @Test fun offlinePreviewAndSearchUseTheSameBookIds() {
        assertEquals(listOf("EPUB", "TXT", "EPUB"), sampleBooks.map { it.format })
        sampleBooks.forEach {
            assertTrue(it.sample)
            assertEquals(it.id, validBookId(SAMPLE_SITE, it.url))
            assertTrue(sampleFile(it).isNotEmpty())
        }
    }

    @Test fun shelfSortAndFilteringAreIndependentOfLayout() {
        val first = Entry(Book("a", "桃花源记", "陶渊明", "EPUB", ""), added = 1, downloaded = 4)
        val second = Entry(Book("b", "陋室铭", "刘禹锡", "TXT", ""), added = 2)
        val third = Entry(Book("c", "岳阳楼记", "范仲淹", "EPUB", ""), added = 3)
        val saved = listOf(first, second, third)
        val recent = ShelfOrder()
        assertEquals(listOf(first, third, second), recent.arrange(saved, ""))
        assertEquals(listOf(first, third), recent.arrange(saved, " epub "))
        assertEquals(listOf(second), recent.arrange(saved, "刘禹"))
        assertEquals(listOf(third), recent.arrange(saved, "阳楼"))
        val title = recent.select(ShelfColumn.TITLE)
        assertEquals(listOf(second, first, third), title.arrange(saved, ""))
        assertEquals(listOf(third, first, second), title.select(ShelfColumn.TITLE).arrange(saved, ""))
        assertEquals(listOf(third, second, first), title.select(ShelfColumn.AUTHOR).arrange(saved, ""))
        assertEquals(listOf(first, third, second), title.select(ShelfColumn.FORMAT).arrange(saved, ""))
        assertEquals(recent, title.select(ShelfColumn.ADDED))
    }

    @Test fun desktopSignatureAndExactOriginAreRequired() {
        val original = File("../../src/site-registry.json").readText()
        val list = parseRegistry(original.toByteArray())
        val validDay = list.expires.minusDays(1)
        val site = list.sites.entries.first { it.value == "verified" }.key
        assertEquals(SiteState.VERIFIED, list.check(site.uppercase() + "/", validDay))
        assertEquals(SiteState.UNKNOWN, list.check("$site.other.example", validDay))
        assertEquals(SiteState.EXPIRED, list.check(site, list.expires))
        assertEquals(SiteState.REVOKED, list.copy(sites = mapOf(site to "revoked")).check(site, validDay))
        assertThrows(IllegalArgumentException::class.java) {
            parseRegistry(original.replace(site, "https://forged.example").toByteArray())
        }
        assertFalse(list.accepts(list.copy(version = list.version - 1), validDay))
        assertFalse(list.accepts(list.copy(signature = "other"), validDay))
        assertFalse(list.accepts(list, list.expires))
    }

    @Test fun rejectUnsafeSiteInputAndWrongEdition() {
        listOf("https://localhost", "https://127.0.0.1", "https://a.example:8888",
            "http://a.example", "https://user@a.example", "$DEFAULT_SITE/app", "$DEFAULT_SITE./",
            "$DEFAULT_SITE?query=true").forEach { assertNull(siteAddress(it)) }
        assertNull(validBookId(DEFAULT_SITE, "$SAMPLE_SITE/book/abc"))
        assertNull(validBookId(DEFAULT_SITE, "$DEFAULT_SITE/read/abc"))
        assertEquals("$DEFAULT_SITE/book/123", validBookId(DEFAULT_SITE, "$DEFAULT_SITE/book/123/hash?lang=zh"))
    }

    @Test fun searchKeepsFiltersAndCursorInsideOneQuery() {
        val query = Search("古文 / 选集", "EPUB", "chinese")
        val url = query.url(DEFAULT_SITE).toHttpUrl()
        assertEquals(listOf("s", query.text), url.pathSegments)
        assertEquals("epub", url.queryParameter("extensions[]"))
        assertEquals("chinese", url.queryParameter("languages[]"))
        val next = url.newBuilder().removeAllQueryParameters("page").addQueryParameter("cursor", "2:next").build()
        assertEquals(next.toString(), query.copy(page = 2, pageLink = next.toString()).url(DEFAULT_SITE))
        for (bad in listOf(next.newBuilder().host("other.example"), next.newBuilder().setPathSegment(1, "other"),
            next.newBuilder().setQueryParameter("extensions[]", "pdf"))) {
            assertThrows(IllegalArgumentException::class.java) {
                query.copy(page = 2, pageLink = bad.build().toString()).url(DEFAULT_SITE)
            }
        }
    }

    @Test fun sampleNavigationPointsToASeparateReadableChapter() {
        val url = "$SAMPLE_SITE/book/3"
        val book = Book(url, "桃花源记", "陶渊明", "EPUB", url)
        val file = File.createTempFile("android-sample", ".epub")
        try {
            file.writeBytes(sampleFile(book))
            ZipFile(file).use { zip ->
                val parser = DocumentBuilderFactory.newInstance().newDocumentBuilder()
                fun xml(path: String) = zip.getInputStream(zip.getEntry(path)).use { parser.parse(it) }
                fun Document.attr(tag: String, key: String) =
                    getElementsByTagName(tag).item(0).attributes.getNamedItem(key).nodeValue
                val opf = xml(xml("META-INF/container.xml").attr("rootfile", "full-path"))
                val items = opf.getElementsByTagName("item")
                val manifest = (0 until items.length).map { items.item(it) as org.w3c.dom.Element }
                fun href(id: String) = manifest.single { it.getAttribute("id") == id }.getAttribute("href")
                val chapter = href(opf.attr("itemref", "idref"))
                val navigation = manifest.single { it.getAttribute("properties") == "nav" }.getAttribute("href")
                assertNotEquals(navigation, chapter)
                assertEquals(chapter, xml(navigation).attr("a", "href"))
                assertEquals(chapter, xml(href(opf.attr("spine", "toc"))).attr("content", "src"))
                assertTrue(xml(chapter).documentElement.textContent.contains("晋太元中"))
            }
        } finally {
            file.delete()
        }
    }

    @Test fun publishOnlyCheckedFiles() {
        val file = File.createTempFile("android-library", ".part")
        try {
            val book = Book("$SAMPLE_SITE/book/1", "岳阳楼记", "范仲淹", "EPUB", "$SAMPLE_SITE/book/1")
            file.writeBytes(sampleFile(book))
            validateFile(file, "EPUB")
            val sample = file.readBytes()
            java.util.zip.ZipOutputStream(file.outputStream()).use { out ->
                out.putNextEntry(java.util.zip.ZipEntry("mimetype"))
                out.write("application/epub+zip".toByteArray())
                out.closeEntry()
                out.putNextEntry(java.util.zip.ZipEntry("META-INF/container.xml"))
                out.write("""<container><rootfiles><rootfile full-path="missing.opf"/></rootfiles></container>""".toByteArray())
                out.closeEntry()
            }
            assertThrows(Problem::class.java) { validateFile(file, "EPUB") }
            for (mime in listOf("application/epub+zip\n", null, "application/zip")) {
                java.util.zip.ZipInputStream(sample.inputStream()).use { input ->
                    java.util.zip.ZipOutputStream(file.outputStream()).use { out ->
                        while (true) {
                            val name = input.nextEntry?.name ?: break
                            if (name == "mimetype" && mime == null) continue
                            out.putNextEntry(java.util.zip.ZipEntry(name))
                            if (name == "mimetype") out.write(mime!!.toByteArray()) else input.copyTo(out)
                            out.closeEntry()
                        }
                    }
                }
                if (mime == "application/zip") assertThrows(Problem::class.java) { validateFile(file, "EPUB") }
                else validateFile(file, "EPUB")
            }
            file.writeBytes(sample)
            assertThrows(Problem::class.java) { validateFile(file, "TXT") }
            file.writeText("%PDF-1.5\ntruncated")
            assertThrows(Problem::class.java) { validateFile(file, "PDF") }
            file.appendText("\n%%EOF\n")
            validateFile(file, "PDF")
            file.writeText("陋室铭")
            validateFile(file, "TXT")
            file.writeText("<!DOCTYPE html><html>Login required</html>")
            for (format in formats) assertThrows(Problem::class.java) { validateFile(file, format) }
            file.writeText("")
            assertThrows(Problem::class.java) { validateFile(file, "TXT") }
        } finally {
            file.delete()
        }
    }

    @Test fun downloadNameNeverCutsASurrogatePair() {
        val title = "书".repeat(64) + "😀附录"
        val name = fileName(Book("1", title, "", "EPUB", ""))
        assertEquals(name, name.toByteArray().decodeToString())
        assertTrue(name.endsWith(".epub"))
        assertTrue(name.toByteArray().size <= 255)
    }

    @Test fun publishedFileRetriesOnlyTheIndexAndRetainsRecoveryDataOnFailure() = runBlocking {
        val writing = Entry(Book("dav-test", "test", "", "TXT", "webdav:dav-test"),
            status = Status.RUNNING, uri = "content://media/external/downloads/7",
            fingerprint = localDigest("a".repeat(64)), cloudRequest = "{}")
        val attempts = mutableListOf<Entry>()
        writing.recordPublication {
            attempts.add(it)
            if (attempts.size == 1) throw java.io.IOException("temporary write error")
        }
        assertEquals(2, attempts.size)
        assertEquals(attempts.first(), attempts.last())
        assertEquals(Status.SAVED, attempts.last().status)
        assertEquals(writing.uri, attempts.last().uri)
        assertNull(attempts.last().cloudRequest)
        val failure = runCatching { writing.recordPublication { throw java.io.IOException("disk full") } }
        assertTrue(failure.exceptionOrNull() is PublishedFilePendingIndex)
        assertEquals(Status.RUNNING, writing.status)
        assertNotNull(writing.uri)
    }
}
