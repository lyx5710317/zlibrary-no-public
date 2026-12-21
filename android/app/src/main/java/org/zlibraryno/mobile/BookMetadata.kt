package org.zlibraryno.mobile

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.core.net.toUri
import androidx.core.graphics.createBitmap
import kotlinx.coroutines.*
import org.w3c.dom.Document
import org.w3c.dom.Element
import org.xml.sax.InputSource
import java.io.File
import java.io.StringReader
import java.net.URI
import java.security.MessageDigest
import java.util.Base64
import java.util.zip.ZipFile
import javax.xml.parsers.DocumentBuilderFactory

internal data class EpubInfo(val title: String, val author: String, val picture: ByteArray?)

internal fun ZipFile.part(path: String, limit: Int): ByteArray? {
    val entry = getEntry(path) ?: return null
    if (entry.isDirectory || entry.size !in 1L..limit.toLong()) return null
    return getInputStream(entry).use { input ->
        val bytes = ByteArray(entry.size.toInt())
        java.io.DataInputStream(input).readFully(bytes)
        if (input.read() == -1) bytes else null
    }
}

internal fun ZipFile.xml(path: String): Document = parseBookXml(requireNotNull(part(path, 1024 * 1024)).decodeBookText())

internal fun parseBookXml(text: String): Document {
    require(!text.contains("<!DOCTYPE", true) && !text.contains("<!ENTITY", true))
    val factory = DocumentBuilderFactory.newInstance().apply {
        isNamespaceAware = true
        isExpandEntityReferences = false
    }
    return factory.newDocumentBuilder().parse(InputSource(StringReader(text)))
}

internal fun Document.tags(name: String): Sequence<Element> = sequence {
    val nodes = getElementsByTagNameNS("*", name)
    for (i in 0 until nodes.length) yield(nodes.item(i) as Element)
}

internal fun readEpub(file: File): EpubInfo = ZipFile(file).use { zip ->
    val opf = zip.xml("META-INF/container.xml").tags("rootfile").first().getAttribute("full-path")
    val doc = zip.xml(opf)
    val title = doc.tags("title").firstOrNull()?.textContent.orEmpty().trim().take(400)
    val author = doc.tags("creator").map { it.textContent.trim() }.filter { it.isNotBlank() }
        .distinct().take(5).joinToString("、").take(240)
    val coverId = doc.tags("meta").firstOrNull { it.getAttribute("name") == "cover" }?.getAttribute("content")
    val pictures = doc.tags("item").filter { it.getAttribute("media-type").startsWith("image/") }.toList()
    val cover = pictures.firstOrNull { it.getAttribute("properties").split(" ").contains("cover-image") }
        ?: pictures.firstOrNull { !coverId.isNullOrBlank() && it.getAttribute("id") == coverId }
        ?: pictures.firstOrNull { it.getAttribute("id").equals("cover", true) }
    val bytes = cover?.let {
        runCatching {
            val base = URI(null, null, "/$opf", null)
            val ref = URI(it.getAttribute("href").replace(" ", "%20"))
            require(!ref.isAbsolute && ref.authority == null)
            // Only read a member of this archive. No filesystem extraction or remote image requests.
            val path = base.resolve(ref).normalize().path.removePrefix("/")
            require(".." !in path.split('/'))
            zip.part(path, 6 * 1024 * 1024)
        }.getOrNull()
    }
    EpubInfo(title, author, bytes)
}

private fun thumbnail(bytes: ByteArray): Bitmap? {
    val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    if (opts.outWidth <= 0 || opts.outHeight <= 0 || opts.outWidth.toLong() * opts.outHeight > 50_000_000) return null
    opts.inJustDecodeBounds = false
    opts.inSampleSize = 1
    while (maxOf(opts.outWidth, opts.outHeight) / opts.inSampleSize > 600) opts.inSampleSize *= 2
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
}

private fun pdfCover(file: File): Bitmap? {
    ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { descriptor ->
        PdfRenderer(descriptor).use { pdf ->
            if (pdf.pageCount == 0) return null
            pdf.openPage(0).use { page ->
                val scale = 520f / maxOf(1, page.width, page.height)
                val cover = createBitmap((page.width * scale).toInt().coerceIn(1, 520),
                    (page.height * scale).toInt().coerceIn(1, 520))
                cover.eraseColor(Color.WHITE)
                page.render(cover, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                return cover
            }
        }
    }
}

internal fun encodeHash(digest: MessageDigest): String =
    Base64.getUrlEncoder().encodeToString(digest.digest())

internal suspend fun fingerprint(file: File): String = file.inputStream().use { fingerprint(it) }

internal suspend fun fingerprint(input: java.io.InputStream): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(65536)
    while (true) {
        currentCoroutineContext().ensureActive()
        val n = input.read(buf)
        if (n < 0) break
        digest.update(buf, 0, n)
    }
    return encodeHash(digest)
}

internal fun LibraryApp.coverFile(book: Book): File {
    val hash = MessageDigest.getInstance("SHA-256").apply { update(book.id.toByteArray()) }
    return File(File(filesDir, "covers"), encodeHash(hash) + ".jpg")
}

internal fun LibraryApp.dropCover(book: Book) { coverFile(book).delete() }

internal fun LibraryApp.describe(book: Book, source: File): Book {
    val info = if (book.format == "EPUB") runCatching { readEpub(source) }.getOrNull() else null
    val file = coverFile(book)
    val picture = runCatching {
        val bitmap = when (book.format) {
            "EPUB" -> info?.picture?.let { thumbnail(it) }
            "PDF" -> pdfCover(source)
            else -> null
        } ?: if (book.cloud && book.cover.isNotEmpty()) {
            val cached = File(URI(book.cover))
            if (cached.isFile && cached.length() <= 4 * 1024 * 1024) thumbnail(cached.readBytes()) else null
        } else null
        if (bitmap == null) return@runCatching null
        try {
            file.parentFile?.mkdirs()
            val tmp = File.createTempFile("cover", ".tmp", file.parentFile)
            try {
                tmp.outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.JPEG, 86, it)) }
                check(tmp.renameTo(file))
                file.toUri().toString()
            } finally { tmp.delete() }
        } finally { bitmap.recycle() }
    }.getOrNull()
    return book.copy(
        title = info?.title?.takeIf { book.url.isEmpty() && it.isNotBlank() } ?: book.title,
        author = book.author.ifBlank { info?.author.orEmpty() },
        cover = picture ?: book.cover
    )
}

// Migrate existing records one by one. Never block startup or replace a newer file association.
internal suspend fun LibraryApp.indexExistingBooks() {
    for (row in dao.unindexed()) {
        val location = row.uri ?: continue
        try {
            val uri = location.toUri()
            val length = contentResolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: continue
            if (length !in 1..minOf(96L * 1024 * 1024, cacheDir.usableSpace / 2)) continue
            val tmp = File.createTempFile("index", ".part", cacheDir)
            try {
                contentResolver.openInputStream(uri)?.use { input ->
                    tmp.outputStream().use { out -> copyStream(input, out) { require(it <= length) } }
                } ?: continue
                if (tmp.length() != length) continue
                val hash = fingerprint(tmp)
                val oldId = row.book.id
                if (oldId.startsWith("local-") && oldId != "local-$hash") continue
                val book = describe(row.book, tmp)
                dao.index(oldId, location, hash, book.title, book.author, book.cover)
            } finally { tmp.delete() }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* A document can become unavailable. Leave the saved entry intact. */ }
    }
}
