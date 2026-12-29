package org.zlibraryno.mobile

import kotlinx.coroutines.runBlocking
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException

class DavUploadTest {
    @get:Rule val temp = TemporaryFolder()
    private val config = DavConfig("https://dav.example.org/", "/书库", "qa")
    private val book = Book("local-1", "试读", "作者", "TXT", "", language = "中文", year = "2026")
    private val source = DavPayload("file body".toByteArray())
    private val name = "试读 & #1.txt"
    private val device = "test".toByteArray().sha()
    private val cover = byteArrayOf(-1, -40, -1, -39)

    private class Disk : DavStore {
        val folders = mutableSetOf("")
        val files = mutableMapOf<String, ByteArray>()
        var racePayload: ByteArray? = null
        var race = false
        var denied = ""
        var writes = 0
        override suspend fun ensureFolder(relative: String) {
            var current = relative
            while (current.isNotEmpty()) {
                folders.add(current)
                current = current.substringBeforeLast('/', "")
            }
        }
        override suspend fun list(relative: String, children: Boolean): List<DavFile> {
            if (relative !in folders) throw DavMissing()
            val prefix = if (relative.isEmpty()) "" else "$relative/"
            return (folders + files.keys).mapNotNull { path ->
                val child = path.removePrefix(prefix)
                if (!path.startsWith(prefix) || child.isEmpty() || '/' in child) null
                else DavFile(child, path in folders, files[path]?.size?.toLong() ?: -1L, "")
            }
        }
        override suspend fun asset(relative: String, hash: String, limit: Int): ByteArray {
            val data = files[relative] ?: throw DavMissing()
            require(data.size <= limit && data.sha() == hash)
            return data
        }
        override suspend fun getKORecords(relative: String) = files[relative] ?: throw DavMissing()
        override suspend fun getReadingExtras(relative: String) = files[relative] ?: throw DavMissing()
        override suspend fun getProgress(relative: String) = files[relative] ?: throw DavMissing()
        override suspend fun matches(relative: String, payload: DavPayload) = files[relative]?.sha()?.equals(payload.sha)
        override suspend fun create(relative: String, payload: DavPayload, report: DavReport): Boolean {
            require(relative.substringBeforeLast('/', "") in folders)
            if (denied.isNotEmpty() && relative.startsWith(denied)) throw Problem("read only")
            if (race) {
                race = false
                files[relative] = racePayload ?: "other device".toByteArray()
                return false
            }
            if (relative in files) return false
            val buffer = Buffer()
            payload.body(report).writeTo(buffer)
            files[relative] = buffer.readByteArray()
            writes++
            return true
        }
    }

    @Test fun readingExtrasReuseUnchangedVersionsAndNeverOverwriteRaces() = runBlocking {
        val disk = Disk()
        val folder = ".zlibraryno/reader/history/"
        val local = JSONArray(listOf("one"))
        disk.mergeExtras("history", local, ::mergeHistory)
        val first = requireNotNull(disk.files[folder + "000000000001.json"])
        assertEquals(local.toString(), disk.mergeExtras("history", JSONArray(), ::mergeHistory).toString())
        assertEquals(1, disk.writes)
        val next = JSONArray(listOf("two"))
        disk.race = true
        val competing = JSONObject(first.decodeToString()).put("revision", 2)
            .put("items", JSONArray(listOf("three"))).toString().toByteArray()
        disk.racePayload = competing
        val conflict = runCatching { disk.mergeExtras("history", next, ::mergeHistory) }.exceptionOrNull()
        assertTrue(conflict is Problem)
        assertArrayEquals(competing, disk.files[folder + "000000000002.json"])
        val merged = disk.mergeExtras("history", next, ::mergeHistory)
        assertEquals(listOf("two", "three"), List(merged.length()) { merged.getString(it) })
        assertTrue(folder + "000000000003.json" in disk.files)
        assertArrayEquals(first, disk.files[folder + "000000000001.json"])
        assertEquals(2, disk.writes)
    }

    @Test fun readingExtrasRejectForeignCorruptAndOversizeRevisionsWithoutWriting() = runBlocking {
        val disk = Disk()
        val folder = ".zlibraryno/reader/history"
        disk.ensureFolder(folder)
        val foreign = JSONObject().put("version", 1).put("revision", 1).put("key", "later").put("items", JSONArray())
        for (bytes in listOf(foreign.toString().toByteArray(), byteArrayOf(0), ByteArray(extrasLimit + 1))) {
            disk.files["$folder/000000000001.json"] = bytes
            assertTrue(runCatching { disk.mergeExtras("history", JSONArray().put("new"), ::mergeHistory) }.isFailure)
            assertEquals(0, disk.writes)
        }
        assertTrue(runCatching { disk.mergeExtras("../later", JSONArray(), ::mergeHistory) }.isFailure)
    }

    @Test fun supplementDesktopBookOnlySnapshotWithoutUploadingTheOriginalAgain() = runBlocking {
        val server = Disk()
        val folder = ".zlibraryno/manifests/" + source.sha
        server.ensureFolder(folder)
        server.ensureFolder("Books")
        server.files["Books/$name"] = source.open().use { it.readBytes() }
        val manifest = JSONObject().put("version", 1).put("assets", JSONObject())
            .put("book", JSONObject().put("sha256", source.sha).put("bytes", source.size).put("relative", name))
            .toString().toByteArray()
        server.files[folder + "/1700000000000--" + manifest.sha() + ".json"] = manifest
        val catalog = CloudCatalog(config, temp.root)
        val before = catalog.refresh(server) { _, _ -> }.single()
        assertFalse(before.hasMetadata)
        assertEquals(Uploaded(name, true), server.upload(config, device, name, book, source, null, before) { _, _, _ -> })
        assertEquals(2, server.writes)
        val after = catalog.refresh(server) { _, _ -> }.single()
        assertTrue(after.hasMetadata)
        assertEquals(book.author, after.book.author)
        assertEquals(after, catalog.read().single())
        server.upload(config, device, name, book, source, null, after) { _, _, _ -> }
        assertEquals(2, server.writes)
    }

    @Test fun desktopCompatibleManifestsRoundTripInBothModes() = runBlocking {
        for (managed in listOf(true, false)) {
            val cfg = config.copy(managed = managed)
            val server = Disk()
            val catalogue = CloudCatalog(cfg, temp.root)
            assertTrue(catalogue.refresh(server) { _, _ -> }.isEmpty())
            assertEquals(Uploaded(name, false), server.upload(cfg, device, name, book, source, cover, null) { _, _, _ -> })
            val result = catalogue.refresh(server) { _, _ -> }.single()
            assertEquals(source.sha, result.digest)
            assertEquals(cover.sha(), result.coverHash)
            assertEquals(book.author, result.book.author)
            assertEquals(book.title, result.book.title)
            assertEquals(4, server.writes)
            assertTrue(server.upload(cfg, device, "other.txt", book, source, cover, result) { _, _, _ -> }.reused)
            assertEquals(4, server.writes)
            assertTrue(server.files.keys.none { "progress" in it })
        }
    }

    @Test fun occupiedNamesAndRacesNeverOverwriteAndPartialResultsCanBeRetried() = runBlocking {
        val store = Disk()
        store.race = true
        store.denied = "Metadata/"
        assertThrows(Problem::class.java) {
            runBlocking { store.upload(config, device, name, book, source, null, null) { _, _, _ -> } }
        }
        assertEquals("other device", store.files["Books/$name"]!!.decodeToString())
        val expected = uploadName(name, 1)
        assertEquals(source.sha, store.files["Books/$expected"]!!.sha())
        store.denied = ""
        val retry = store.upload(config, device, name, book, source, null, null) { _, _, _ -> }
        assertEquals(Uploaded(expected, true), retry)
        assertEquals(2, store.files.keys.count { it.startsWith("Books/") })
        assertEquals(1, store.files.keys.count { it.startsWith(".zlibraryno/manifests/") })
    }

    @Test fun namesArePortableAndLengthIsBounded() {
        for (invalid in listOf("CON.txt", "a:b.epub", "../x.txt", "x.pdf.exe", ".demo.txt", "x\\y.pdf", "a%2fb.txt")) {
            assertThrows(Problem::class.java) { uploadName(invalid, 0) }
        }
        val result = uploadName("书".repeat(82) + "😀.epub", 8)
        assertTrue(result.toByteArray().size <= 255)
        assertTrue(result.endsWith(" (9).epub"))
    }

    @Test fun streamChangedSincePreflightIsRejected() = runBlocking {
        val bytes = ByteArray(170000) { it.toByte() }
        val payload = DavPayload(bytes)
        assertTrue(payload.matches(bytes.toResponseBody()) {})
        assertFalse(payload.matches(bytes.copyOf(10).toResponseBody()) {})
        val changed = bytes.copyOf().apply { set(420, 0) }
        assertFalse(payload.matches(changed.toResponseBody()) {})
        val different = DavPayload(payload.size, payload.sha) { changed.inputStream() }
        val body = different.body { _, _, _ -> }
        assertThrows(IOException::class.java) { body.writeTo(Buffer()) }
        Unit
    }

    @Test fun koRecordsReadDesktopRevisionAndPreserveBothWriters() = runBlocking {
        val store = Disk()
        val path = ".zlibraryno/koreader/" + source.sha
        val active = ".zlibraryno/progress/" + source.sha
        store.ensureFolder(active)
        store.files[active + "/000000000001.json"] =
            """{"version":1,"sha256":"${source.sha}","revision":1,"label":"KOReader","percent":72}""".toByteArray()
        val first = """{"version":1,"sha256":"${source.sha}","revision":1,"progress":[35],"notes":[["划线","4","第一章","摘录","笔记",""]]}"""
        val mine = KONote("书签", "8", "", "", "", "")
        var local = KORecords(listOf(50), listOf(mine))
        suspend fun merge(data: KORecords): KORecords {
            local = local.merge(data)
            return local
        }
        store.race = true
        store.racePayload = first.toByteArray()
        val result = store.exchangeKO(source.sha, true, ::merge)
        assertTrue(result.sent)
        assertEquals(ReadingPoint(72, "KOReader"), result.position.point)
        assertEquals(setOf(35, 50), local.progress.toSet())
        assertEquals("笔记", local.notes.last().note)
        assertEquals(2, local.notes.size)
        assertFalse(store.exchangeKO(source.sha, true, ::merge).sent)
        local = KORecords()
        assertFalse(store.exchangeKO(source.sha, false, ::merge).sent)
        assertEquals(mine, local.notes.last())
        assertEquals(1, store.writes)
        assertEquals(1L, store.readPoint(source.sha).revision)
        val revision = path + "/000000000002.json"
        store.files[revision] = first.toByteArray()
        assertTrue(runCatching { store.exchangeKO(source.sha, true, ::merge) }.isFailure)
        assertEquals(1, store.writes)
    }

    @Test fun koRejectsUntrustedRecordsBeforeMerging() {
        val record = """{"version":1,"sha256":"${source.sha}","revision":1,"progress":[0,100],"notes":[]}"""
        assertEquals(listOf(0, 100), decodeKORevision(record.toByteArray(), source.sha, 1).progress)
        for (bad in listOf(record.replace(source.sha, device), record.replace("100", "101"),
            record.replace("[0,100]", "[true]"), record.replace("[]", "[[]]"), record.replace("version", "extra"))) {
            assertTrue(runCatching { decodeKORevision(bad.toByteArray(), source.sha, 1) }.isFailure)
        }
    }

    @Test fun progressUsesContentAndRejectsStaleOrConcurrentWrites() = runBlocking {
        val store = Disk()
        val start = store.readPoint(source.sha)
        val point = ReadingPoint(37, "第十二章", 33)
        val current = store.publishPoint(source.sha, start, point)
        assertEquals(1L, current.revision)
        assertEquals(current, store.readPoint(source.sha))
        assertEquals(start, store.readPoint(device))
        assertEquals(current, store.publishPoint(source.sha, start, point))
        assertThrows(Problem::class.java) { runBlocking { store.publishPoint(source.sha, start, ReadingPoint(44)) } }
        assertEquals(1, store.writes)
        store.race = true
        assertThrows(Problem::class.java) { runBlocking { store.publishPoint(source.sha, current, ReadingPoint(70)) } }
        assertEquals(1, store.writes)
    }

    @Test fun progressRejectsDifferentContentAndInvalidValues() {
        assertThrows(IllegalArgumentException::class.java) { ReadingPoint(110) }
        assertThrows(IllegalArgumentException::class.java) { ReadingPoint(1, "a\nb") }
        val store = Disk()
        runBlocking { store.publishPoint(source.sha, RemotePoint(0, null), ReadingPoint(20)) }
        val key = store.files.keys.single()
        store.files[key] = JSONObject(store.files[key]!!.decodeToString()).put("sha256", device).toString().toByteArray()
        assertThrows(IllegalArgumentException::class.java) { runBlocking { store.readPoint(source.sha) } }
    }

    @Test(timeout = 5000) fun longUnbrokenCjkLinePreservesAllCharactersAndBoundaries() {
        val line = "天地玄黄".repeat(300000)
        val list = mutableListOf<String>()
        splitText(line, list)
        assertEquals(7500, list.size)
        assertEquals(line, list.joinToString(""))
        list.clear()
        splitText("甲".repeat(159) + "😀" + "乙".repeat(120) + " " + "丙".repeat(40), list)
        assertEquals(listOf("甲".repeat(159), "😀" + "乙".repeat(120), "丙".repeat(40)), list)
    }

    @Test fun readerUsesEpubSpineAndResumesAtTheSameBlock() = runBlocking {
        val file = temp.newFile()
        file.writeBytes(sampleFile(sampleBooks.first()))
        val blocks = epubText(file) { it.replace(Regex("<[^>]+>"), "\n") }
        assertTrue(blocks.any { "范仲淹" in it })
        val list = mutableListOf<String>()
        splitText("正文😀".repeat(200), list)
        assertTrue(list.all { it.length <= 160 && !it.last().isHighSurrogate() })
        assertEquals("正文😀".repeat(200), list.joinToString(""))
        for (pct in 0..100) {
            val index = ReadingPoint(pct).index(1580)
            assertEquals(pct, textPoint(index, 1580).percent)
            assertEquals(index, textPoint(index, 1580).index(1580))
        }
    }
}
