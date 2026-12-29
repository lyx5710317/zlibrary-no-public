package org.zlibraryno.mobile

import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import androidx.core.net.toUri
import androidx.room.withTransaction
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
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

internal fun ByteArray.hasUtf16Bom() = size >= 2 &&
    ((this[0] == 0xff.toByte() && this[1] == 0xfe.toByte()) ||
        (this[0] == 0xfe.toByte() && this[1] == 0xff.toByte()))

// UTF-16 consumes the BOM and selects its byte order. Legacy Chinese encodings
// are a TXT fallback only, never an alternative decoder for XML or XHTML.
internal fun ByteArray.decodeBookText(plainText: Boolean = false): String {
    if (hasUtf16Bom()) return Charsets.UTF_16.newDecoder().decode(ByteBuffer.wrap(this)).toString()
    return try {
        decodeToString(throwOnInvalidSequence = true).removePrefix("\uFEFF")
    } catch (e: CharacterCodingException) {
        if (!plainText) throw e
        toString(charset("GB18030"))
    }
}

// A bounded probe can end in the middle of a character. Decode strictly only
// when the reader has the complete file. Use the same rules for import and inspection.
internal fun ByteArray.validTextHeader(length: Long): Boolean {
    val utf16 = hasUtf16Bom()
    val prefix = if (utf16) toString(Charsets.UTF_16) else decodeToString().removePrefix("\uFEFF")
    return prefix.isNotEmpty() && (!utf16 || length % 2L == 0L) &&
        '\u0000' !in prefix && !prefix.startsWith("%PDF-") && !prefix.startsWith("PK\u0003\u0004") &&
        !Regex("""(?i)<(!doctype\s+html|html\b|head\b|body\b|form\b|script\b)""").containsMatchIn(prefix)
}

fun validateFile(file: File, format: String) {
    if (file.length() == 0L) throw Problem("文件为空")
    val data = ByteArray(minOf(file.length(), 8192L).toInt())
    file.inputStream().use { java.io.DataInputStream(it).readFully(data) }
    val prefix by lazy { data.decodeToString() }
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
        "TXT" -> data.validTextHeader(file.length())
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

// Staging a download also needs room for the final MediaStore copy. Do not
// count reclaimable cache space as available, even when the size is unknown.
internal fun stagingLimit(available: Long, publish: Boolean): Long {
    val reserve = 32L * 1024 * 1024
    if (available <= reserve) throw Problem("可用存储空间不足")
    return if (publish) (available - reserve) / 2 else available - reserve
}

internal fun File.stagingLimit(publish: Boolean = true) = stagingLimit(usableSpace, publish)

suspend fun copyStream(input: InputStream, output: OutputStream, limit: Long = Long.MAX_VALUE,
    report: (Long) -> Unit = {}): Long {
    val buf = ByteArray(65536)
    var bytes = 0L
    while (true) {
        currentCoroutineContext().ensureActive()
        val read = input.read(buf)
        if (read < 0) break
        if (read > limit - bytes) throw Problem("文件大小异常或可用空间不足")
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

private val downloadUri = Regex("content://media/(external|external_primary)/downloads/[1-9][0-9]*")
// The same Downloads file may be exposed by a different provider in Recents.
private val localDocument = Regex("""content://com\.android\.(externalstorage|providers\.(downloads|media))\.documents/document/[^/?#]+""")

internal fun Entry.isAppDownload() = status == Status.SAVED && fingerprint != null && book.url.isNotBlank() &&
    uri?.matches(downloadUri) == true

internal fun Entry.isLocalDocument() = status == Status.SAVED && fingerprint != null &&
    uri?.matches(localDocument) == true

private fun LibraryApp.verifyDownload(uri: Uri) {
    val columns = arrayOf("relative_path", "owner_package_name", "is_pending")
    val cursor = checkNotNull(contentResolver.query(uri, columns, null, null, null))
    cursor.use {
        check(it.count == 1 && it.moveToFirst() && it.getString(0)?.trimEnd('/') == "Download/ZlibraryNo" &&
            it.getString(1) == packageName && it.getInt(2) == 0)
    }
}

private fun LibraryApp.verifyDocument(uri: Uri) {
    check(DocumentsContract.isDocumentUri(this, uri))
    val columns = arrayOf(DocumentsContract.Document.COLUMN_FLAGS, DocumentsContract.Document.COLUMN_MIME_TYPE)
    val cursor = checkNotNull(contentResolver.query(uri, columns, null, null, null))
    cursor.use {
        check(it.count == 1 && it.moveToFirst() &&
            it.getInt(0) and DocumentsContract.Document.FLAG_SUPPORTS_DELETE != 0 &&
            it.getString(1) != DocumentsContract.Document.MIME_TYPE_DIR)
    }
}

// Authorization is per action. An import never grants persistent write access.
internal suspend fun LibraryApp.deleteBookFile(row: Entry, confirmedDocuments: Set<String>) {
    require(row.canDeleteFile(confirmedDocuments))
    val location = requireNotNull(row.uri)
    val uri = location.toUri()
    val download = row.isAppDownload()
    if (download) verifyDownload(uri) else verifyDocument(uri)
    val actual = checkNotNull(contentResolver.openInputStream(uri)).use { fingerprint(it) }
    check(actual == row.fingerprint)
    currentCoroutineContext().ensureActive()
    withContext(NonCancellable) {
        db.withTransaction {
            val current = dao.get(row.book.id)
            check(current != null && row.matchesSaved(current) && dao.uriReferences(location) == 1)
            check(dao.removeSaved(listOf(row.book.id)) == 1)
            // If the provider refuses, Room rolls back this book only.
            if (download) {
                val filter = "relative_path IN (?,?) AND owner_package_name=? AND is_pending=0"
                val args = arrayOf("Download/ZlibraryNo/", "Download/ZlibraryNo", packageName)
                check(contentResolver.delete(uri, filter, args) == 1)
            } else {
                check(DocumentsContract.deleteDocument(contentResolver, uri))
            }
        }
        if (!download) releaseUnusedAccess(setOf(location))
        runCatching { dropCover(row.book) }
    }
}

// Serialize the last-reference check with imports. A late cleanup must never
// revoke access acquired by a book which has just been re-imported.
private suspend fun LibraryApp.releaseUnusedAccess(locations: Set<String>) = withContext(NonCancellable) {
    locations.chunked(400).forEach { chunk ->
        runCatching {
            db.withTransaction {
                val retained = dao.retainedUris(chunk).toSet()
                chunk.filterNot { it in retained }.forEach { releaseBookAccess(it.toUri()) }
            }
        }
    }
}

private fun LibraryApp.releaseBookAccess(uri: Uri) {
    runCatching { contentResolver.releasePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
}

// Match the exact saved record the user confirmed. A relink or a new download must survive.
internal fun Entry.matchesSaved(current: Entry) = status == Status.SAVED && current.status == Status.SAVED &&
    book.id == current.book.id && added == current.added && downloaded == current.downloaded &&
    uri == current.uri && fingerprint == current.fingerprint

internal fun unchangedSelection(expected: Map<String, Entry>, current: List<Entry>): List<Entry> =
    current.filter { expected[it.book.id]?.matchesSaved(it) == true }

internal suspend fun LibraryApp.removeFromShelf(selection: List<Entry>): Int = withContext(Dispatchers.IO) {
    val expected = selection.associateBy { it.book.id }
    val (removed, release) = db.withTransaction {
        // Stay under the bind parameter limit on older Android versions.
        val rows = expected.keys.chunked(400).flatMap { ids ->
            val matched = unchangedSelection(expected, dao.savedById(ids))
            if (matched.isNotEmpty()) check(dao.removeSaved(matched.map { it.book.id }) == matched.size)
            matched
        }
        val uris = rows.filterNot { it.isAppDownload() }.mapNotNull { it.uri }.toSet()
        rows to uris
    }
    releaseUnusedAccess(release)
    removed.forEach { runCatching { dropCover(it.book) } }
    removed.size
}

internal fun Entry.currentForRelink(current: Entry?): Entry {
    if (current == null || !matchesSaved(current)) throw Problem("原记录已变化，请重新选择")
    return current
}

internal data class ImportedDocument(val digest: String, val duplicate: Boolean)

suspend fun LibraryApp.importFile(uri: Uri, replace: String? = null): String {
    if (importDocument(uri, replace).duplicate) return if (replace == null) "书库中已存在" else "文件已关联到其他书籍"
    return if (replace == null) "已导入书库" else "文件已重新关联"
}

internal suspend fun LibraryApp.importDocument(uri: Uri, replace: String? = null, fromTree: Boolean = false,
    expectedRow: Entry? = null):
    ImportedDocument = withContext(Dispatchers.IO) {
    ready.await()
    val old = if (replace != null) dao.get(replace) ?: throw Problem("原记录已移除") else null
    expectedRow?.currentForRelink(old)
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
                java.security.DigestInputStream(stream, digest).use {
                    copyStream(it, target, temp.stagingLimit(publish = false))
                }
            }
        }
        validateFile(temp, format)
        val hash = encodeHash(digest)
        val sha = java.util.Base64.getUrlDecoder().decode(hash).hex()
        val id = "local-$hash"
        if (old != null) {
            if (old.status != Status.SAVED || old.book.format != format) throw Problem("请重新选择同格式的原文件")
            val expected = old.fingerprint ?: old.book.id.takeIf { it.startsWith("local-") }?.removePrefix("local-")
            if (expected != null && expected != hash) throw Problem("与原文件内容不同，请从书库选择「导入 → 本地文件」")
            if (expected == null && name != fileName(old.book)) throw Problem("旧记录缺少校验信息，请选取原文件名")
        }
        val location = uri.toString()
        val duplicate = ImportedDocument(sha, duplicate = true)
        if (dao.match(hash, id, location, replace) != null) return@withContext duplicate
        val base = old?.book ?: Book(id, name.substringBeforeLast('.'), "", format, "")
        val book = describe(base, temp)
        currentCoroutineContext().ensureActive()
        var acquired = false
        val imported = withContext(NonCancellable) {
            try {
                db.withTransaction {
                    val latest = old?.currentForRelink(dao.get(old.book.id))
                    if (dao.match(hash, id, location, replace) != null) return@withTransaction false
                    val hadAccess = contentResolver.persistedUriPermissions.any { it.uri == uri && it.isReadPermission }
                    if (!fromTree) {
                        contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        acquired = !hadAccess
                    }
                    val row = latest ?: Entry(book, status = Status.SAVED)
                    dao.put(row.copy(book = book, uri = location, fingerprint = hash))
                    true
                }
            } catch (e: Exception) {
                if (acquired) releaseUnusedAccess(setOf(location))
                throw e
            }
        }
        if (!imported) return@withContext duplicate
        old?.uri?.takeIf { it != location }?.let { releaseUnusedAccess(setOf(it)) }
        ImportedDocument(sha, duplicate = false)
    } finally {
        temp.delete()
    }
}
