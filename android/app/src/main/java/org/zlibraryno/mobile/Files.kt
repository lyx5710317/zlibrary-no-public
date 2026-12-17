package org.zlibraryno.mobile

import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import android.provider.OpenableColumns
import androidx.core.net.toUri
import androidx.room.withTransaction
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.util.zip.ZipFile
import kotlinx.coroutines.*

fun mime(format: String) = when (format) {
    "EPUB" -> "application/epub+zip"
    "PDF" -> "application/pdf"
    "FB2" -> "application/x-fictionbook+xml"
    "MOBI" -> "application/x-mobipocket-ebook"
    "AZW3" -> "application/vnd.amazon.mobi8-ebook"
    "DJVU" -> "image/vnd.djvu"
    else -> "text/plain"
}

fun fileName(book: Book): String {
    val name = book.title.replace(Regex("""[\\/:*?"<>|\p{Cntrl}]"""), "_").trim(' ', '.').take(65)
    return name.dropLastWhile { it.isHighSurrogate() }.ifBlank { "电子书" } + "." + book.format.lowercase()
}

fun validateFile(file: File, format: String) {
    if (file.length() == 0L) throw Problem("文件为空")
    val prefix = file.inputStream().use { input ->
        val data = ByteArray(8192)
        val count = input.read(data)
        data.decodeToString(0, count.coerceAtLeast(0))
    }
    val valid = when (format) {
        "EPUB" -> runCatching {
            ZipFile(file).use { archive ->
                val type = archive.part("mimetype", 128)?.decodeToString()?.removePrefix("\uFEFF")?.trim()
                if (archive.getEntry("mimetype") != null && type != "application/epub+zip") return@use false
                val path = archive.xml("META-INF/container.xml").tags("rootfile").first().getAttribute("full-path")
                val packageFile = archive.getEntry(path) ?: return@use false
                if (packageFile.isDirectory || packageFile.size <= 0) return@use false
                if (type == "application/epub+zip") true else {
                    // Older EPUBs sometimes omit mimetype. Require the actual package and reading order.
                    val doc = archive.xml(path)
                    doc.documentElement.localName == "package" && doc.tags("manifest").any() &&
                        doc.tags("spine").any() && doc.tags("itemref").any()
                }
            }
        }.getOrDefault(false)
        "PDF" -> prefix.startsWith("%PDF-") && java.io.RandomAccessFile(file, "r").use {
            val length = minOf(it.length(), 4096L)
            it.seek(it.length() - length)
            val tail = ByteArray(length.toInt())
            it.readFully(tail)
            tail.decodeToString().contains("%%EOF")
        }
        "TXT" -> '\u0000' !in prefix && !prefix.startsWith("%PDF-") && !prefix.startsWith("PK\u0003\u0004") &&
            !Regex("""(?i)<(!doctype\s+html|html\b|head\b|body\b|form\b|script\b)""").containsMatchIn(prefix)
        "FB2" -> Regex("""<(?:\w+:)?FictionBook(?:\s|>)""").containsMatchIn(prefix)
        "MOBI", "AZW3" -> java.io.RandomAccessFile(file, "r").use {
            it.seek(60)
            it.length() >= 68 && it.readLong() == 0x424F4F4B4D4F4249L
        }
        "DJVU" -> prefix.startsWith("AT&TFORM")
        else -> false
    }
    if (!valid && format == "EPUB") throw Problem(when {
        prefix.startsWith("PK") -> "EPUB 压缩包不完整或缺少书目，请更换版本"
        prefix.trimStart().startsWith("<") -> "下载服务器返回网页，请检查账号、验证和额度"
        else -> "下载服务器未返回有效 EPUB（" + file.length() + " 字节），请更换版本"
    })
    if (!valid) throw Problem("文件与 $format 格式不符，请检查文件或重新登录")
}

suspend fun copyStream(input: InputStream, output: OutputStream, report: (Long) -> Unit = {}): Long {
    val buf = ByteArray(65536)
    var bytes = 0L
    while (true) {
        currentCoroutineContext().ensureActive()
        val read = input.read(buf)
        if (read < 0) break
        output.write(buf, 0, read)
        bytes += read
        report(bytes)
    }
    return bytes
}

// Once MediaStore has published the file, a failed database write must not
// replace the recoverable RUNNING entry (with its URI) with a retryable failure.
internal class PublishedFilePendingIndex(cause: Exception) : Exception(cause)

internal suspend fun Entry.recordPublication(put: suspend (Entry) -> Unit) {
    val saved = copy(status = Status.SAVED, downloaded = System.currentTimeMillis(), cloudRequest = null)
    try {
        put(saved)
    } catch (_: Exception) {
        // Only repeat the idempotent Room upsert, never the file or network operation.
        try { put(saved) } catch (e: Exception) { throw PublishedFilePendingIndex(e) }
    }
}

suspend fun LibraryApp.publish(row: Entry, source: File, verifiedHash: String? = null) {
    val hash = verifiedHash ?: fingerprint(source)
    val book = describe(row.book, source)
    val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, fileName(row.book))
        put(MediaStore.MediaColumns.MIME_TYPE, mime(row.book.format))
        put(MediaStore.MediaColumns.RELATIVE_PATH, "Download/ZlibraryNo")
        put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw Problem("无法在下载目录中创建文件")
    val writing = row.copy(book = book, fingerprint = hash, uri = uri.toString())
    var published = false
    try {
        dao.put(writing)
        source.inputStream().use { input ->
            val output = contentResolver.openOutputStream(uri) ?: throw Problem("无法写入下载目录")
            output.use { copyStream(input, it) }
        }
        currentCoroutineContext().ensureActive()
        withContext(NonCancellable) {
            val done = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
            check(contentResolver.update(uri, done, null, null) == 1)
            published = true
            writing.recordPublication(dao::put)
        }
    } finally {
        if (!published) runCatching { deletePending(uri) }
    }
}

internal fun Entry.isAppDownload(): Boolean = status == Status.SAVED && fingerprint != null &&
    uri?.matches(Regex("content://media/external/downloads/[1-9][0-9]*")) == true

internal suspend fun LibraryApp.deleteDownload(row: Entry) {
    require(row.isAppDownload())
    val uri = requireNotNull(row.uri).toUri()
    val filter = "relative_path=? AND owner_package_name=? AND is_pending=0"
    val args = arrayOf("Download/ZlibraryNo/", packageName)
    contentResolver.query(uri, arrayOf("_id"), filter, args, null).use { check(it?.moveToFirst() == true) }
    val digest = MessageDigest.getInstance("SHA-256")
    requireNotNull(contentResolver.openInputStream(uri)).use { stream ->
        val buffer = ByteArray(65536)
        while (true) {
            currentCoroutineContext().ensureActive()
            val n = stream.read(buffer)
            if (n < 0) break
            digest.update(buffer, 0, n)
        }
    }
    check(encodeHash(digest) == row.fingerprint)
    db.withTransaction {
        val current = dao.get(row.book.id)
        check(current?.uri == row.uri && current?.fingerprint == row.fingerprint && current?.status == Status.SAVED)
        check(contentResolver.delete(uri, filter, args) == 1)
        dao.remove(row.book.id)
    }
    runCatching { dropCover(row.book) }
}

fun LibraryApp.releaseBookAccess(uri: Uri) {
    runCatching { contentResolver.releasePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
}

suspend fun LibraryApp.importFile(uri: Uri, replace: String? = null): String = withContext(Dispatchers.IO) {
    ready.await()
    val name = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0) else null
    } ?: throw Problem("无法读取文件名")
    val format = name.substringAfterLast('.', "").uppercase()
    if (format !in davFormats) throw Problem("请选择支持的电子书格式")
    val temp = File.createTempFile("import", ".part", cacheDir)
    try {
        val digest = MessageDigest.getInstance("SHA-256")
        val input = contentResolver.openInputStream(uri) ?: throw Problem("无法打开所选文件")
        input.use { stream ->
            temp.outputStream().use { target ->
                java.security.DigestInputStream(stream, digest).use { copyStream(it, target) }
            }
        }
        validateFile(temp, format)
        val hash = encodeHash(digest)
        val id = "local-$hash"
        val old = if (replace != null) dao.get(replace) ?: throw Problem("原记录已移除") else null
        if (old != null) {
            if (old.status != Status.SAVED || old.book.format != format) throw Problem("请重新选择同格式的原文件")
            val expected = old.fingerprint ?: old.book.id.takeIf { it.startsWith("local-") }?.removePrefix("local-")
            if (expected != null && expected != hash) throw Problem("与原文件内容不同，请改用「导入文件」")
            if (expected == null && name != fileName(old.book)) throw Problem("旧记录缺少校验信息，请选取原文件名")
        }
        val existing = dao.match(hash, id, uri.toString())
        if (existing != null && existing.book.id != old?.book?.id) {
            return@withContext "书库中已有这本书，请在详情中重新关联"
        }
        val base = old?.book ?: Book(id, name.substringBeforeLast('.'), "", format, "")
        val book = describe(base, temp)
        val replacing = old ?: Entry(book, status = Status.SAVED)
        contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
            dao.put(replacing.copy(book = book, uri = uri.toString(), fingerprint = hash))
        } catch (e: Exception) {
            if (old?.uri != uri.toString()) releaseBookAccess(uri)
            throw e
        }
        old?.uri?.takeIf { it != uri.toString() }?.let { releaseBookAccess(it.toUri()) }
        if (old == null) "已加入书库" else "文件已重新关联"
    } finally {
        temp.delete()
    }
}
