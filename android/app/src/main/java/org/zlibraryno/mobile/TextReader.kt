package org.zlibraryno.mobile

import android.text.Html
import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filterNotNull
import java.io.File
import java.net.URI
import java.util.zip.ZipFile

private const val maxText = 4 * 1024 * 1024

internal fun pageDirection(code: Int, volume: Boolean): Boolean? = when (code) {
    KeyEvent.KEYCODE_PAGE_DOWN -> true
    KeyEvent.KEYCODE_PAGE_UP -> false
    KeyEvent.KEYCODE_VOLUME_DOWN -> true.takeIf { volume }
    KeyEvent.KEYCODE_VOLUME_UP -> false.takeIf { volume }
    else -> null
}

internal fun splitText(text: String, out: MutableList<String>) {
    for (line in text.lineSequence()) {
        val value = line.trim()
        var start = 0
        while (start < value.length) {
            var end = minOf(start + 160, value.length)
            if (end < value.length) {
                // Limit the backwards scan to this block, including on unbroken CJK lines.
                var boundary = end
                while (boundary > start + 96 && value[boundary] != ' ') boundary--
                if (boundary > start + 96) end = boundary
                if (Character.isHighSurrogate(value[end - 1])) end--
            }
            if (out.size >= 100000) throw Problem("段落过多，请使用外部阅读器")
            out.add(value.substring(start, end))
            start = end
            while (start < value.length && value[start] == ' ') start++
        }
    }
}

internal fun ReadingPoint?.index(count: Int): Int {
    if (this == null || count < 2) return 0
    return block?.takeIf { it in 0 until count } ?: ((count - 1) * percent + 50) / 100
}

internal fun textPoint(index: Int, count: Int): ReadingPoint {
    val percent = when {
        count <= 1 -> 0
        index >= count - 1 -> 100
        else -> ((index * 100 + (count - 1) / 2) / (count - 1)).coerceIn(0, 99)
    }
    return ReadingPoint(percent, "第 " + (index + 1) + " 段", index)
}

internal suspend fun epubText(file: File, decode: (String) -> String): List<String> = ZipFile(file).use { zip ->
    val opf = zip.xml("META-INF/container.xml").tags("rootfile").first().getAttribute("full-path")
    val base = URI(null, null, "/$opf", null)
    val doc = zip.xml(opf)
    val items = doc.tags("item").filter {
        it.getAttribute("media-type") in listOf("application/xhtml+xml", "text/html")
    }.associate { it.getAttribute("id") to it.getAttribute("href") }
    val out = mutableListOf<String>()
    var remaining = maxText
    for (node in doc.tags("itemref")) {
        currentCoroutineContext().ensureActive()
        if (node.getAttribute("linear") == "no") continue
        val href = items[node.getAttribute("idref")] ?: continue
        val ref = URI(href.replace(" ", "%20"))
        require(!ref.isAbsolute && ref.authority == null)
        val path = base.resolve(ref).normalize().path.removePrefix("/")
        require(".." !in path.split('/'))
        val bytes = zip.part(path, minOf(remaining, 768 * 1024)) ?: throw Problem("章节过大或缺失，请用外部阅读器打开")
        remaining -= bytes.size
        val html = bytes.decodeToString(throwOnInvalidSequence = true)
        val body = html.indexOf("<body", ignoreCase = true)
        // Parse plain text only. No WebView, embedded media, scripts, network access or extraction.
        splitText(decode(if (body < 0) html else html.substring(body)), out)
    }
    out
}

private suspend fun LibraryApp.readBlocks(row: Entry): List<String> = withContext(Dispatchers.IO) {
    ready.await()
    val limit = if (row.book.format == "TXT") maxText.toLong() else 64L * 1024 * 1024
    val temp = File.createTempFile("read", ".part", cacheDir)
    try {
        val stream = contentResolver.openInputStream(requireNotNull(row.uri).toUri()) ?: throw Problem("无法打开文件")
        stream.use { input ->
            temp.outputStream().use { output ->
                copyStream(input, output) {
                    if (it > limit) throw Problem("书籍过大，请用外部阅读器打开")
                }
            }
        }
        if (fingerprint(temp) != row.fingerprint) throw Problem("原件已更改，请重新关联文件")
        val blocks = if (row.book.format == "TXT") {
            val bytes = temp.readBytes()
            val text = try { bytes.decodeToString(throwOnInvalidSequence = true) }
                catch (_: java.nio.charset.CharacterCodingException) { bytes.toString(charset("GB18030")) }
            mutableListOf<String>().also { splitText(text.removePrefix("\uFEFF"), it) }
        } else epubText(temp) { Html.fromHtml(it, Html.FROM_HTML_MODE_COMPACT).toString() }
        if (blocks.isEmpty()) throw Problem("未找到可读文字，请使用外部阅读器")
        blocks
    } finally { temp.delete() }
}

@Composable
internal fun TextReader(model: LibraryModel, session: ReadingSession) {
    val row = session.entry
    val digest = requireNotNull(row.bookDigest)
    val history = model.reading
    var blocks by remember(row) { mutableStateOf<List<String>?>(null) }
    var error by remember(row) { mutableStateOf("") }
    var dialog by remember(row) { mutableStateOf(false) }
    var target by remember(row) { mutableStateOf(history.load(digest)) }
    var current by remember(row) { mutableStateOf(target) }
    LaunchedEffect(row) {
        try {
            blocks = model.app.readBlocks(row)
            model.opened(row, builtIn = true)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            error = (e as? Problem)?.hint ?: "暂不支持这本书的纯文字阅读，请用外部阅读器打开"
        }
    }
    fun close() {
        model.readingBook = null
        if (!session.fromShelf || error.isNotEmpty()) model.selected = row.book
    }
    BackHandler { close() }
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().systemBarsPadding()) {
            val text = blocks
            val list = remember(row, text) { LazyListState(target.index(text?.size ?: 0)) }
            val position by remember(list) { derivedStateOf {
                val count = text?.size ?: 0
                if (list.layoutInfo.totalItemsCount > 0 && !list.canScrollForward && list.canScrollBackward)
                    (count - 1).coerceAtLeast(0) else list.firstVisibleItemIndex
            } }
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 6.dp)) {
                TextButton({ close() }) { Text("返回") }
                Text(row.book.title, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (text != null) TextButton({ dialog = true }) { Text("进度 " + (current?.percent ?: 0) + "%") }
            }
            HorizontalDivider()
            if (text == null) {
                Text(error.ifEmpty { "正在读取…" }, Modifier.padding(20.dp))
            } else {
                if (model.paper) {
                    PaperReader(text, current, dialog, model.app.inkDevice, Modifier.weight(1f)) { point ->
                        current = point
                        history.save(digest, point)
                    }
                } else {
                    LaunchedEffect(list, target) {
                        if (target != null) list.scrollToItem(target.index(text.size))
                        // The first measured position can be clamped to fit the last screen.
                        // Do not replace a restored/manual percentage or chapter until the reader moves.
                        snapshotFlow { if (list.layoutInfo.totalItemsCount > 0) position else null }
                            .filterNotNull().drop(1).collect {
                                val point = textPoint(it, text.size)
                                current = point
                                history.save(digest, point)
                            }
                    }
                    LazyColumn(state = list, modifier = Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(20.dp, 16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        items(text.size) { i -> Text(text[i], fontSize = 19.sp, lineHeight = 32.sp) }
                    }
                }
                if (dialog) ReadingDialog(model, digest, { dialog = false }) { point ->
                    current = point
                    target = point
                }
            }
        }
    }
}
