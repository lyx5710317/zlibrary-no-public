package org.zlibraryno.mobile

import kotlinx.coroutines.runBlocking
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.URI

class DavTest {
    @get:Rule val temp = TemporaryFolder()
    private val config = DavConfig("https://cloud.example.net/dav/", "/我的书", "reader")
    private val name = "庄子 & #1.epub"
    private val content = "the original".toByteArray()
    private val digest = content.sha()
    private val folder = ".zlibraryno/manifests/$digest"
    private val metadata = """{"title":"逍遥游","author":"庄子","publisher":"书局","isbn":"1234","year":"2026"}""".toByteArray()
    private val jpeg = byteArrayOf(-1, -40, -1, -39)

    @Test fun selectionSkipsSavedQueuedAndDuplicateContent() {
        fun item(n: String, hash: String) = cloudItem(config, temp.root, JSONObject()
            .put("name", n + ".epub").put("bytes", 12).put("digest", hash))
        val a = item("a", digest)
        val duplicate = item("b", digest)
        val other = item("c", "unrelated".toByteArray().sha())
        val all = listOf(a, duplicate, other)
        assertEquals(listOf(a, other), availableBooks(all, emptyList()))
        for (status in listOf(Status.WAITING, Status.RUNNING, Status.SAVED))
            assertEquals(listOf(other), availableBooks(all, listOf(Entry(a.book, status))))
        assertEquals(listOf(a), availableBooks(all, listOf(Entry(other.book.copy(id = "local"), Status.SAVED,
            fingerprint = other.localHash), Entry(a.book, Status.FAILED))))
    }

    @Test fun interruptedBatchCanBeRebuiltWithoutACloudCatalogOrCompletedBooks() {
        val books = (1..10).map { n ->
            val format = listOf("txt", "epub", "pdf")[(n - 1) % 3]
            cloudItem(config, temp.root, JSONObject().put("name", "同题书 $n.$format").put("title", "同题书")
                .put("bytes", 12).put("etag", "\"v$n\"").put("digest", "version $n".toByteArray().sha()))
        }
        val interrupted = books.mapIndexed { index, item ->
            val row = Entry(item.book, cloudRequest = item.json().toString())
            when (index) {
                in 0..2 -> row.copy(status = Status.SAVED, fingerprint = item.localHash, cloudRequest = null)
                3 -> row.copy(status = Status.RUNNING, uri = "pending", fingerprint = item.localHash).interruptedDownload()
                4 -> row.copy(status = Status.CANCELLED)
                else -> row.interruptedDownload()
            }
        }
        assertNull(interrupted[3].uri)
        assertNull(interrupted[3].fingerprint)
        assertEquals(Status.PAUSED, interrupted[3].status)
        val retry = interrupted.filter(Entry::canRetryCloud)
        assertEquals(6, retry.size)
        val restored = retry.map { requireNotNull(it.restoreCloudRequest(config, temp.root)) }
        assertEquals(books.filterIndexed { i, _ -> i == 3 || i >= 5 }, availableBooks(restored, interrupted))
        assertTrue(retry.none { it.restoreCloudRequest(config.copy(folder = "/其他书库"), temp.root) != null })
        assertNull(retry.first().copy(cloudRequest = "{}").restoreCloudRequest(config, temp.root))
        assertFalse(Entry(Book("site-id", "文档", "", "PDF", "https://demo.example/")).interruptedDownload().canRetryCloud())
    }

    @Test fun separateSelectionsReserveContentAndExcludeKnownInvalidSizes() {
        fun item(name: String, bytes: Long = 12L) = cloudItem(config, temp.root, JSONObject()
            .put("name", "$name.epub").put("bytes", bytes).put("digest", digest))
        val first = item("first")
        val alias = item("renamed")
        for (status in listOf(Status.WAITING, Status.RUNNING)) {
            val pending = Entry(first.book, status, cloudRequest = first.json().toString())
            assertTrue(availableBooks(listOf(alias), listOf(pending)).isEmpty())
            assertEquals(listOf(alias), availableBooks(listOf(alias), listOf(pending.copy(status = Status.CANCELLED))))
            assertEquals(listOf(alias), availableBooks(listOf(alias), listOf(pending.copy(cloudRequest = "bad"))))
        }
        val unknown = item("unknown", -1)
        assertEquals(listOf(unknown), availableBooks(listOf(item("too big", maxDavBytes + 1), item("empty", 0), unknown), emptyList()))
    }

    @Test fun matchingPercentKeepsTheLocalTextLocator() {
        val local = ReadingPoint(24, "第 3 章", 21, 12)
        assertFalse(ReadingPoint(24, "KOReader").canAdoptOver(local))
        assertFalse(local.copy(label = "同一位置").canAdoptOver(local))
        assertTrue(local.copy(offset = 13).canAdoptOver(local))
        assertTrue(local.canAdoptOver(ReadingPoint(24)))
        assertTrue(ReadingPoint(32).canAdoptOver(local))
        assertTrue(ReadingPoint(0).canAdoptOver(null))
    }

    @Test fun directoriesAreEncodedAndCredentialsAreScoped() {
        assertTrue(config.sameConnection(config.copy(managed = false, covers = false)))
        assertFalse(config.sameConnection(config.copy(user = "another")))
        assertFalse(config.sameConnection(config.copy(pin = digest)))
        assertFalse(config.sameConnection(config.copy(folder = "/other")))
        assertFalse(config.sameConnection(config.copy(server = "https://other.example/")))
        assertEquals("https://cloud.example.net/dav/%E6%88%91%E7%9A%84%E4%B9%A6/", config.root().toString())
        assertEquals("/dav/", config.copy(folder = "/").root().encodedPath)
        assertEquals(config.scope(), config.copy(covers = false).scope())
        assertNotEquals(config.scope(), config.copy(user = "other").scope())
        assertNotEquals(config.scope(), config.copy(managed = false).scope())
        assertNotEquals(config.scope(), config.copy(folder = "/other").scope())
        for (bad in listOf("http://cloud.example", "https://" + "user:pw@cloud.example", "https://cloud.example/?q",
                "https://cloud.example/a/%2E%2e", "https://cloud.example/a%2fb")) {
            assertThrows(Problem::class.java) { config.copy(server = bad).root() }
        }
        for (path in listOf("/../a", "/a\\b", "/a//b", "foo/%252f", "/x\u0000y")) {
            assertThrows(Problem::class.java) { config.copy(folder = path).root() }
        }
        assertThrows(Problem::class.java) { config.copy(pin = digest).root() }
        assertEquals("192.168.0.1", config.copy(server = "https://192.168.0.1", pin = digest).root().host)
        assertFalse(DavConfig.isLan("192.168.0.1.example.org"))
        assertFalse(DavConfig.isLan("172.32.0.1"))
    }

    @Test fun emptyShelfSuggestsCorrectModeWithoutDownloading() = runBlocking {
        val book = DavFile(name, false, 10L, "")
        val dirs = mutableMapOf("" to List(19) { book.copy(name = "$it.epub") })
        val source = object : DavCatalogSource {
            override suspend fun list(relative: String, children: Boolean) = dirs[relative] ?: throw DavMissing()
            override suspend fun asset(relative: String, hash: String, limit: Int): ByteArray = error("unexpected download")
        }
        val flat = config.copy(managed = false)
        assertEquals(19, source.bookListing(flat).size)
        assertTrue(runCatching { source.bookListing(config) }.exceptionOrNull()?.message.orEmpty().contains("19 本"))
        dirs[""] = listOf(DavFile("Books", true, 0L, ""))
        dirs["Books"] = listOf(book)
        assertTrue(runCatching { source.bookListing(flat) }.exceptionOrNull()?.message.orEmpty().contains("开启"))
        assertEquals(listOf(book), source.bookListing(config))
        dirs["Books"] = emptyList()
        assertTrue(source.bookListing(flat).isEmpty())
    }

    @Test fun listingRejectsEscapesAndNonDavDocuments() {
        val base = config.copy(folder = "/Books").root()
        fun node(href: String, dir: Boolean = false, code: Int = 200) =
            "<response><href>$href</href><propstat><prop><resourcetype>" +
                (if (dir) "<collection/>" else "") +
                "</resourcetype><getcontentlength>12</getcontentlength><getetag>&quot;v1&quot;</getetag>" +
                "</prop><status>HTTP/1.1 $code status</status></propstat></response>"
        val xml = "<multistatus xmlns=\"DAV:\">" + node("/dav/Books/", true) +
            node("/dav/Books/庄子%20%26%20%231.epub") + node("not-found.txt", code = 404) +
            node("https://other.example.org/dav/Books/attack.pdf") + node("a%2Fb.epub") + node("%252e%252e") +
            node("../Books/duplicate.txt") + node("sub/ignore.pdf") + "</multistatus>"
        assertEquals(listOf(DavFile(name, false, 12, "\"v1\"")), davListing(xml, base))
        for (input in listOf("<html/>", "<!DOCTYPE x>$xml", "<multistatus xmlns=\"DAV:\"/>")) {
            assertThrows(Problem::class.java) { davListing(input, base) }
        }
    }

    private inner class Source(val cfg: DavConfig) : DavCatalogSource {
        val requests = mutableListOf<String>()
        val files = mutableMapOf<String, ByteArray>()
        var withManifests = true
        var listed = true
        var broken = false
        var missingLatest = false
        init {
            files[cfg.assets + "Metadata/" + metadata.sha() + ".json"] = metadata
            files[cfg.assets + "Covers/" + jpeg.sha() + ".jpg"] = jpeg
            snapshot(1, "mc")
            snapshot(2, "dj")
        }

        fun snapshot(number: Int, flags: String) {
            fun ref(data: ByteArray) = JSONObject().put("sha256", data.sha()).put("bytes", data.size)
            val assets = JSONObject()
            if ('m' in flags) assets.put("metadata", ref(metadata))
            if ('c' in flags) assets.put("covers", ref(jpeg))
            val bytes = JSONObject().put("version", 1).put("book", ref(content).put("relative", name))
                .put("assets", assets).toString().toByteArray()
            files["$folder/" + (1700000000000L + number) + "-$flags-" + bytes.sha() + ".json"] = bytes
        }

        override suspend fun list(relative: String, children: Boolean): List<DavFile> {
            return when (relative) {
                cfg.books -> if (!listed) emptyList() else listOf(
                    DavFile(name, false, content.size.toLong(), "\"v1\""), DavFile("sub.pdf", true, -1L, ""),
                    DavFile("sample.part", false, 1, ""), DavFile("book.md", false, 9, ""))
                ".zlibraryno/manifests" -> if (withManifests) listOf(DavFile(digest, true, -1, "")) else throw DavMissing()
                folder -> files.filterKeys { it.startsWith("$folder/") }.map { (path, data) ->
                    DavFile(path.substringAfterLast('/'), false, data.size.toLong(), "")
                }
                "" -> listOf(DavFile("Books", true, -1, ""))
                else -> error("unexpected listing $relative")
            }
        }

        override suspend fun asset(relative: String, hash: String, limit: Int): ByteArray {
            requests.add(relative)
            if (missingLatest && relative.startsWith("$folder/1700000000002-")) throw DavMissing()
            check(!relative.startsWith("Books/") && !relative.contains("Exports/") && !relative.endsWith(".epub"))
            val data = files[relative] ?: throw DavMissing()
            if (broken || data.sha() != hash || data.size > limit) throw Problem("bad asset")
            return data
        }
    }

    @Test fun refreshOnlyFetchesTheLatestNecessaryAssetsAndCachesThem() = runBlocking {
        val catalog = CloudCatalog(config, temp.root)
        val source = Source(config)
        for (n in 3..50) source.snapshot(n, "dj")
        val result = catalog.refresh(source) { _, _ -> }.single()
        assertEquals("逍遥游", result.book.title)
        assertEquals("书局", result.publisher)
        assertEquals("1234", result.isbn)
        assertEquals(4, source.requests.size)
        assertArrayEquals(jpeg, File(URI(result.book.cover)).readBytes())
        assertEquals(result, catalog.read().single())
        source.requests.clear()
        assertEquals(result, catalog.refresh(source) { _, _ -> }.single())
        assertTrue(source.requests.isEmpty())
        source.snapshot(51, "m")
        source.broken = true
        assertThrows(Problem::class.java) { runBlocking { catalog.refresh(source) { _, _ -> } } }
        assertEquals(result, catalog.read().single())
        source.listed = false
        assertTrue(catalog.refresh(source) { _, _ -> }.isEmpty())
        assertTrue(catalog.read().isEmpty())
    }

    @Test fun removedSnapshotFallsBackAndCoverToggleRetainsOfflineIndexOnFailure() = runBlocking {
        val source = Source(config)
        source.missingLatest = true
        val catalog = CloudCatalog(config, temp.root)
        val item = catalog.refresh(source) { _, _ -> }.single()
        assertEquals("逍遥游", item.book.title)
        assertTrue(item.book.cover.isNotBlank())
        val plain = CloudCatalog(config.copy(covers = false), temp.root)
        source.snapshot(3, "m")
        source.broken = true
        assertThrows(Problem::class.java) { runBlocking { plain.refresh(source) { _, _ -> } } }
        assertEquals(item.book.copy(cover = ""), plain.read().single().book)
        assertEquals(item, catalog.read().single())
    }

    @Test fun ordinaryModeSupportsMetadataOnlyAndBooksWithoutManifests() = runBlocking {
        val plain = config.copy(managed = false, covers = false)
        val source = Source(plain)
        val catalog = CloudCatalog(plain, temp.root)
        val item = catalog.refresh(source) { _, _ -> }.single()
        assertEquals("", item.book.cover)
        assertEquals("庄子", item.book.author)
        assertTrue(source.requests.last().startsWith(".zlibraryno/Metadata/"))
        assertFalse(source.requests.any { it.contains("Covers/") })
        source.withManifests = false
        source.requests.clear()
        val fallback = catalog.refresh(source) { _, _ -> }.single()
        assertEquals("庄子 & #1", fallback.book.title)
        assertNull(fallback.localHash)
        assertTrue(source.requests.isEmpty())
        catalog.clear()
        assertTrue(catalog.read().isEmpty())
    }

    @Test fun missingCoverDoesNotHideTheBook() = runBlocking {
        val source = Source(config)
        source.files.keys.removeAll { it.startsWith("Covers/") }
        val item = CloudCatalog(config, temp.root).refresh(source) { _, _ -> }.single()
        assertEquals("逍遥游", item.book.title)
        assertEquals("", item.book.cover)
    }

    @Test fun onDemandDownloadEnforcesLengthAndFingerprintBeforePublish() {
        val target = temp.newFile()
        val item = runBlocking { CloudCatalog(config, temp.root).refresh(Source(config)) { _, _ -> }.single() }
        val verified = runBlocking { saveDavBook(content.toResponseBody(), item, target) { _, _ -> } }
        assertEquals(item.localHash, verified)
        assertEquals(runBlocking { fingerprint(target) }, verified)
        for (bad in listOf(content.copyOf(5), content + 1.toByte(), ByteArray(content.size))) {
            assertThrows(Problem::class.java) {
                runBlocking { saveDavBook(bad.toResponseBody(), item, target) { _, _ -> } }
            }
        }
    }
}
