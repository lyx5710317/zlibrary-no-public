package org.zlibraryno.mobile

import kotlinx.coroutines.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody
import okhttp3.ResponseBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest

internal typealias DavReport = (String, Long, Long) -> Unit
internal data class DavCheck(val same: Boolean, val tag: String?)
internal interface DavStore : DavCatalogSource {
    suspend fun ensureFolder(relative: String)
    suspend fun matches(relative: String, payload: DavPayload): Boolean?
    suspend fun create(relative: String, payload: DavPayload, report: DavReport): Boolean
    suspend fun getProgress(relative: String): ByteArray
    suspend fun getKORecords(relative: String): ByteArray
    suspend fun getReadingExtras(relative: String): ByteArray
}

// Reopen the content URI instead of materialising the book in memory or copying it into the cache.
internal class DavPayload(val size: Long, val sha: String, val open: () -> InputStream) {
    constructor(bytes: ByteArray) : this(bytes.size.toLong(), bytes.sha(), { bytes.inputStream() })

    init { require(size in 1..maxDavBytes && davHash.matches(sha)) }

    suspend fun body(report: DavReport): RequestBody {
        val job = currentCoroutineContext().job
        return object : RequestBody() {
            override fun contentType() = "application/octet-stream".toMediaType()
            override fun contentLength() = size
            override fun isOneShot() = true
            override fun writeTo(sink: BufferedSink) {
                val digest = MessageDigest.getInstance("SHA-256")
                val buffer = ByteArray(65536)
                var bytes = 0L
                open().use { stream ->
                    while (true) {
                        job.ensureActive()
                        val n = stream.read(buffer)
                        if (n < 0) break
                        bytes += n
                        if (bytes > size) throw IOException("Source changed")
                        digest.update(buffer, 0, n)
                        sink.write(buffer, 0, n)
                        report("上传", bytes, size)
                    }
                }
                if (bytes != size || digest.digest().hex() != sha) throw IOException("Source changed")
            }
        }
    }

    suspend fun matches(body: ResponseBody, report: (Long) -> Unit): Boolean {
        if (body.contentLength() >= 0 && body.contentLength() != size) return false
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(65536)
        var bytes = 0L
        val input = body.byteStream()
        while (true) {
            currentCoroutineContext().ensureActive()
            val n = input.read(buffer)
            if (n < 0) break
            bytes += n
            if (bytes > size) return false
            digest.update(buffer, 0, n)
            report(bytes)
        }
        return bytes == size && digest.digest().hex() == sha
    }
}

internal fun uploadName(original: String, index: Int): String {
    val ext = original.substringAfterLast('.', "")
    if (ext.uppercase() !in davFormats || original.startsWith('.') || original.startsWith(' ') ||
        !safeSegment(original) || original.any { it in "<>:\"|?*" } ||
        Regex("""(?i)^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *\.""").containsMatchIn(original))
        throw Problem("文件名与桌面书库不兼容，请先重命名")
    if (index == 0) return original
    val suffix = " (" + (index + 1) + ")." + ext
    var stem = original.substringBeforeLast('.')
    while ((stem + suffix).toByteArray().size > 255) stem = stem.substring(0, stem.offsetByCodePoints(stem.length, -1))
    return stem + suffix
}

internal data class Uploaded(val name: String, val reused: Boolean)

private suspend fun DavStore.putAsset(path: String, bytes: ByteArray) {
    val data = DavPayload(bytes)
    ensureFolder(path.substringBeforeLast('/'))
    when (matches(path, data)) {
        true -> return
        false -> throw Problem("网盘同名附属文件校验失败，未覆盖")
        null -> if (!create(path, data) { _, _, _ -> } && matches(path, data) != true)
            throw Problem("无法确认附属文件已保存，请重试")
    }
}

internal suspend fun DavStore.upload(config: DavConfig, device: String, name: String, book: Book,
                                     data: DavPayload, cover: ByteArray?, known: CloudItem?, report: DavReport): Uploaded {
    require(davHash.matches(device))
    uploadName(name, 0)
    if (config.managed) ensureFolder("Books")
    val dir = if (config.managed) "Books/" else ""
    // Reuse only verified bytes, including after a previous interruption between MOVE and manifest.
    val verified = known?.takeIf { it.digest == data.sha && it.book.format == book.format &&
        it.date > 0 && matches(dir + it.name, data) == true }
    // A desktop managed upload may have published only a book digest, without metadata.
    if (verified?.hasMetadata == true && (cover == null || verified.coverHash.isNotBlank()))
        return Uploaded(verified.name, true)
    suspend fun place(): Uploaded {
        val names = list(config.books).associateBy { it.name }
        for (i in 0 until 100) {
            val target = uploadName(name, i)
            val existing = names[target]
            val path = dir + target
            if (existing != null) {
                if (existing.folder || existing.size >= 0 && existing.size != data.size) continue
                if (matches(path, data) == true) return Uploaded(target, true)
                continue
            }
            if (create(path, data, report)) return Uploaded(target, false)
            // A different client may have just reserved this exact name.
            when (matches(path, data)) {
                true -> return Uploaded(target, true)
                null -> throw Problem("网盘未提交文件，请检查 MOVE 支持和目录权限")
                false -> continue
            }
        }
        throw Problem("重名版本过多，请先重命名")
    }
    val result = if (verified != null) Uploaded(verified.name, true) else place()
    report("同步书目", 0, 0)
    try {
        val assets = JSONObject()
        suspend fun attach(kind: String, path: String, bytes: ByteArray, ext: String) {
            val sha = bytes.sha()
            putAsset(config.assets + "$path/$sha.$ext", bytes)
            assets.put(kind, JSONObject().put("sha256", sha).put("bytes", bytes.size))
        }
        val original = verified?.takeIf { it.hasMetadata }?.book ?: book
        val metadata = JSONObject().put("title", original.title.take(500)).put("author", original.author.take(500))
            .put("year", original.year.take(32)).put("language", original.language.take(80))
            .put("publisher", verified?.publisher).put("isbn", verified?.isbn).toString().toByteArray()
        attach("metadata", "Metadata", metadata, "json")
        if (cover != null) attach("covers", "Covers", cover, "jpg")
        val manifest = JSONObject().put("version", 1).put("device", device)
            .put("book", JSONObject().put("sha256", data.sha).put("bytes", data.size).put("relative", result.name))
            .put("assets", assets).toString().toByteArray()
        val directory = ".zlibraryno/manifests/" + data.sha
        ensureFolder(directory)
        val suffix = (if (cover == null) "-m-" else "-mc-") + manifest.sha() + ".json"
        val previous = list(directory).firstOrNull { it.name.endsWith(suffix) && !it.folder }
        putAsset(directory + "/" + (previous?.name ?: (System.currentTimeMillis().toString() + suffix)), manifest)
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        throw Problem("原书已在网盘，书目未同步完成。请重试以补齐书目。")
    }
    return result
}
