package org.zlibraryno.mobile

import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption

internal val Book.cloud get() = id.startsWith("dav-")
data class CloudItem(val name: String, val bytes: Long, val etag: String, val digest: String,
                     val book: Book, val date: Long, val coverHash: String, val publisher: String, val isbn: String,
                     val hasMetadata: Boolean = false) {
    val localHash = digest.takeIf { davHash.matches(it) }?.let(::localDigest)
    fun json() = JSONObject().put("name", name).put("bytes", bytes).put("etag", etag).put("digest", digest)
        .put("title", book.title).put("author", book.author).put("year", book.year).put("language", book.language)
        .put("date", date).put("cover", coverHash).put("publisher", publisher).put("isbn", isbn)
        .put("hasMetadata", hasMetadata)
}

private val manifestName = Regex("""(\d{13})-(m?c?d?j?)-([a-f0-9]{64})\.json""")
private const val maxBooks = 3000
private val controlCharacters = Regex("""[\p{Cc}\p{Cf}]""")
private fun String.clean() = replace(controlCharacters, " ").trim().take(500)

internal fun cloudItem(config: DavConfig, dir: File, info: JSONObject): CloudItem {
    val name = info.getString("name")
    val format = name.substringAfterLast('.', "").uppercase()
    require(safeSegment(name) && format in davFormats)
    val bytes = info.getLong("bytes")
    val etag = info.optString("etag")
    val digest = info.optString("digest")
    require(digest.isEmpty() || davHash.matches(digest))
    val id = "dav-" + listOf(config.scope(), name, digest.ifEmpty { "$bytes/$etag" }).joinToString("\u0000").toByteArray().sha()
    val cover = info.optString("cover").takeIf { config.covers && davHash.matches(it) }.orEmpty()
    val picture = if (cover.isEmpty()) "" else File(dir, "$cover.jpg").toURI().toString()
    val book = Book(id, info.optString("title").clean().ifBlank { name.substringBeforeLast('.') },
        info.optString("author").clean(), format, "webdav:$id", info.optString("language").clean(),
        info.optString("year").clean(), cover = picture)
    return CloudItem(name, bytes, etag, digest, book, info.optLong("date"), cover,
        info.optString("publisher").clean(), info.optString("isbn").clean(), info.optBoolean("hasMetadata"))
}

internal fun Entry.restoreCloudRequest(config: DavConfig, root: File): CloudItem? {
    val request = cloudRequest ?: return null
    return runCatching { cloudItem(config, File(root, config.scope()), JSONObject(request)) }
        .getOrNull()?.takeIf { it.book.id == book.id }
}

private data class Snapshot(val date: Long, val digest: String, val flags: String, val data: JSONObject)

private fun atomic(file: File, data: ByteArray) {
    file.parentFile?.mkdirs()
    val tmp = File.createTempFile("dav", ".tmp", file.parentFile)
    try {
        tmp.writeBytes(data)
        Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } finally { tmp.delete() }
}

internal data class CatalogChanges(val added: Int, val changed: Int, val removed: Int) {
    fun summary() = listOfNotNull(
        if (added > 0) "新增 $added" else null,
        if (changed > 0) "更新 $changed" else null,
        if (removed > 0) "移出 $removed" else null
    ).joinToString(" · ").ifEmpty { "书目无变化" }
}

internal fun catalogChanges(previous: List<CloudItem>, next: List<CloudItem>): CatalogChanges {
    val old = previous.associateByTo(hashMapOf()) { it.name }
    var added = 0
    var changed = 0
    for (item in next) {
        val before = old.remove(item.name)
        if (before == null) added++ else if (before != item) changed++
    }
    return CatalogChanges(added, changed, old.size)
}

// A collection ETag is a hint. Some servers leave it unchanged after a child is added.
// Bound staleness by the last actual PROPFIND, never by the most recent cache hit.
private const val checkInterval = 24 * 60 * 60 * 1000L
private const val maxSnapshots = 8
private const val maxListingBytes = 4L * 1024 * 1024

private class ManifestListings(private val file: File, full: Boolean, private val now: Long) {
    private val previous = if (full || file.length() !in 65..maxListingBytes) null else runCatching {
        // Verify the exact bytes on disk, independent of JSON object key order.
        file.inputStream().use { input ->
            val checksum = ByteArray(64)
            require(input.read(checksum) == checksum.size)
            val bytes = input.readBytes()
            require(bytes.sha() == checksum.decodeToString())
            JSONObject(bytes.decodeToString())
        }
    }.getOrNull()
    private val next = JSONObject()
    private var dirty = false

    suspend fun names(dir: DavFile, fetch: suspend () -> List<DavFile>): List<String> {
        val strong = strongTag.matches(dir.etag)
        val row = previous?.optJSONObject(dir.name)
        if (strong && row != null && row.optString("tag") == dir.etag &&
            now - row.optLong("checked") in 0 until checkInterval) {
            val entries = row.optJSONArray("names")
            if (entries != null && entries.length() in 1..maxSnapshots) {
                val names = List(entries.length()) { entries.optString(it) }
                if (names.all(manifestName::matches)) {
                    next.put(dir.name, row)
                    return names
                }
            }
        }
        val names = fetch().filter { !it.folder && manifestName.matches(it.name) }.map { it.name }.sortedDescending()
        if (strong && names.size in 1..maxSnapshots) {
            next.put(dir.name, JSONObject().put("tag", dir.etag).put("checked", now).put("names", JSONArray(names)))
            dirty = true
        }
        return names
    }

    fun save() {
        if (next.length() == 0) {
            file.delete()
        } else if (dirty || previous?.length() != next.length()) {
            val bytes = next.toString().toByteArray()
            if (bytes.size + 64 > maxListingBytes) file.delete() else atomic(file, bytes.sha().toByteArray() + bytes)
        }
    }
}

// Collect only request counts. Never keep the remote paths, credentials or book names.
internal class MeasuredCatalog(private val source: DavCatalogSource) : DavCatalogSource {
    var directories = 0
        private set
    var assets = 0
        private set
    override suspend fun list(relative: String, children: Boolean): List<DavFile> {
        directories++
        return source.list(relative, children)
    }
    override suspend fun asset(relative: String, hash: String, limit: Int): ByteArray {
        assets++
        return source.asset(relative, hash, limit)
    }
    fun summary(elapsed: Long, full: Boolean): String =
        (if (full) "完整核对" else "普通刷新") + " $elapsed 毫秒 · 目录 $directories 次 · 书目与封面 $assets 次"
}

internal class CloudCatalog(private val config: DavConfig, root: File) {
    private val cache = File(root, config.scope())
    private val index = File(cache, "index.json")
    private val listings = File(cache, "manifest-listings.cache")

    fun read(): List<CloudItem> {
        if (!index.exists()) return emptyList()
        val list = JSONArray(index.readText())
        require(list.length() <= maxBooks)
        return List(list.length()) { cloudItem(config, cache, list.getJSONObject(it)) }
    }

    suspend fun refresh(client: DavCatalogSource, full: Boolean = false, now: Long = System.currentTimeMillis(),
                        report: (Int, Int) -> Unit): List<CloudItem> {
        val books = client.bookListing(config)
        if (books.size > maxBooks) throw Problem("书籍超过 3000 本，请按目录拆分后同步")
        val byName = books.associateBy { it.name }
        val manifests = ".zlibraryno/manifests"
        val directories = if (books.isEmpty()) emptyList() else try {
            client.list(manifests).filter { it.folder && davHash.matches(it.name) }
        } catch (e: DavMissing) { emptyList() }
        if (directories.size > maxBooks) throw Problem("清单数量过多，请按目录拆分后同步")
        val hints = ManifestListings(listings, full, now)
        val kept = mutableSetOf<String>()
        var cacheBytes = 0L
        suspend fun cached(path: String, hash: String, limit: Int, ext: String): ByteArray {
            require(davHash.matches(hash))
            val file = File(cache, "$hash.$ext")
            val fresh = kept.add(file.name)
            fun count(bytes: Long) {
                if (fresh) cacheBytes += bytes
                if (cacheBytes > 256L * 1024 * 1024) throw Problem("书目和封面超过 256 MB，请关闭封面或拆分目录")
            }
            if (file.isFile && file.length() in 1..limit.toLong()) {
                val bytes = file.readBytes()
                if (bytes.sha() == hash) {
                    count(bytes.size.toLong())
                    return bytes
                }
            }
            val bytes = client.asset(path, hash, limit)
            count(bytes.size.toLong())
            atomic(file, bytes)
            return bytes
        }
        val latest = mutableMapOf<String, MutableList<Snapshot>>()
        val total = directories.size + books.size
        for ((i, dir) in directories.withIndex()) {
            currentCoroutineContext().ensureActive()
            report(i, total)
            val folder = "$manifests/" + dir.name
            val snapshots = hints.names(dir) {
                try { client.list(folder) } catch (_: DavMissing) { emptyList() }
            }
            // Snapshots are immutable. A later export-only update need not contain earlier artwork.
            val pending = mutableSetOf('m')
            if (config.covers) pending.add('c')
            var identified = false
            var requests = 0
            for (entry in snapshots) {
                val (time, flags, hash) = manifestName.matchEntire(entry)!!.destructured
                if (identified && flags.none { it in pending }) continue
                if (++requests > 32) break
                val raw = try {
                    cached("$folder/$entry", hash, 16384, "json")
                } catch (_: DavMissing) {
                    // A snapshot can disappear between PROPFIND and GET. Try an older one.
                    continue
                }
                val json = JSONObject(raw.decodeToString())
                val book = json.getJSONObject("book")
                require(json.getInt("version") == 1 && book.getString("sha256") == dir.name)
                val name = book.getString("relative")
                val live = byName[name] ?: continue
                val length = book.getLong("bytes")
                if (length !in 1L..maxDavBytes || live.size >= 0 && live.size != length) continue
                latest.getOrPut(name) { mutableListOf() }.add(Snapshot(time.toLong(), dir.name, flags, json))
                identified = true
                flags.forEach { pending.remove(it) }
                if (pending.isEmpty()) break
            }
        }
        val result = books.mapIndexed { i, file ->
            currentCoroutineContext().ensureActive()
            report(i + directories.size, total)
            val matches = latest[file.name].orEmpty().sortedByDescending { it.date }
            val main = matches.firstOrNull()
            val info = JSONObject().put("name", file.name).put("etag", file.etag)
                .put("bytes", main?.data?.getJSONObject("book")?.getLong("bytes") ?: file.size)
                .put("digest", main?.digest.orEmpty()).put("date", main?.date ?: 0)
            for (kind in listOf("metadata", "covers")) {
                val cover = kind == "covers"
                if (cover && !config.covers) continue
                val snapshot = matches.firstOrNull { it.digest == main?.digest && it.flags.contains(if (cover) "c" else "m") } ?: continue
                val ref = snapshot.data.getJSONObject("assets").getJSONObject(kind)
                val limit = if (cover) 4 * 1024 * 1024 else 32768
                val sha = ref.getString("sha256")
                val length = ref.getLong("bytes")
                require(length in 1L..limit.toLong() && davHash.matches(sha))
                val ext = if (cover) "jpg" else "json"
                val folder = if (cover) "Covers" else "Metadata"
                val bytes = try {
                    cached(config.assets + "$folder/$sha.$ext", sha, length.toInt(), ext)
                } catch (_: DavMissing) {
                    // An independently deleted attachment must not hide the other books.
                    continue
                }
                require(bytes.size.toLong() == length)
                if (cover) {
                    require(bytes.size > 2 && bytes[0] == 0xff.toByte() && bytes[1] == 0xd8.toByte())
                    info.put("cover", sha)
                } else {
                    val metadata = JSONObject(bytes.decodeToString())
                    info.put("hasMetadata", true)
                    for (key in listOf("title", "author", "language", "year", "publisher", "isbn")) {
                        (metadata.opt(key) as? String)?.let { info.put(key, it.clean()) }
                    }
                }
            }
            cloudItem(config, cache, info)
        }
        currentCoroutineContext().ensureActive()
        val bytes = JSONArray().apply { result.forEach { put(it.json()) } }.toString().toByteArray()
        if (bytes.size > maxListingBytes || index.length() != bytes.size.toLong() ||
            !index.readBytes().contentEquals(bytes)) atomic(index, bytes)
        // Cache hints are optional. A full disk must not discard a successfully saved catalogue.
        try { hints.save() } catch (_: java.io.IOException) { listings.delete() }
        cache.listFiles()?.filter { it != index && it != listings && it.name !in kept }?.forEach { it.delete() }
        return result
    }

    fun clear() { cache.listFiles()?.forEach { it.delete() }; cache.delete() }
}
