package org.zlibraryno.mobile

import android.text.Html
import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.activity.compose.LocalActivity
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.net.toUri
import kotlinx.coroutines.*
import java.io.File

internal val maxText = if (Runtime.getRuntime().maxMemory() < 192L * 1024 * 1024) 4 * 1024 * 1024 else 8 * 1024 * 1024

// Read a line at a time from the already validated private copy. On invalid UTF-8
// restart with GB18030 so a partial first pass can never duplicate the prefix.
internal suspend fun plainDocument(file: File): ReaderDocument {
    val head = file.inputStream().use { input -> ByteArray(2).also { input.read(it) } }
    suspend fun read(charset: java.nio.charset.Charset): ReaderDocument {
        val builder = ReaderBuilder()
        val decoder = charset.newDecoder()
        java.io.InputStreamReader(file.inputStream(), decoder).buffered().use { reader ->
            var first = true
            while (true) {
                kotlinx.coroutines.currentCoroutineContext().ensureActive()
                val line = reader.readLine() ?: break
                builder.append(if (first && charset == Charsets.UTF_8) line.removePrefix("\uFEFF") else line)
                first = false
            }
        }
        return builder.build()
    }
    if (head.hasUtf16Bom()) return read(Charsets.UTF_16)
    return try { read(Charsets.UTF_8) } catch (_: java.nio.charset.CharacterCodingException) {
        read(charset("GB18030"))
    }
}

internal fun pageDirection(code: Int, volume: Boolean): Boolean? = when (code) {
    KeyEvent.KEYCODE_PAGE_DOWN -> true
    KeyEvent.KEYCODE_PAGE_UP -> false
    KeyEvent.KEYCODE_VOLUME_DOWN -> true.takeIf { volume }
    KeyEvent.KEYCODE_VOLUME_UP -> false.takeIf { volume }
    else -> null
}

internal fun splitText(text: String, out: MutableList<String>, joins: MutableList<String>? = null) {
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
            joins?.add(when {
                out.isEmpty() -> ""
                start == 0 -> "\n"
                value[start - 1] == ' ' -> " "
                else -> ""
            })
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

internal suspend fun epubText(file: File, decode: (String) -> String): List<String> = epubDocument(file, decode).blocks

private suspend fun LibraryApp.readDocument(row: Entry): ReaderDocument = withContext(Dispatchers.IO) {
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
        val document = if (row.book.format == "TXT") {
            plainDocument(temp)
        } else epubDocument(temp) { Html.fromHtml(it, Html.FROM_HTML_MODE_COMPACT).toString() }
        if (document.blocks.isEmpty()) throw Problem("未找到可读文字，请使用外部阅读器")
        document
    } finally { temp.delete() }
}

@Composable
private fun readerColors(theme: ReaderTheme) = when (theme) {
    ReaderTheme.AUTO -> palette
    ReaderTheme.PAPER -> paperColors()
    ReaderTheme.DAY -> lightColorScheme(surface = Color(0xFFFCFCFA), onSurface = Color(0xFF212C32),
        surfaceContainer = Color(0xFFEBF1F5), primary = Color(0xFF12688F), onPrimary = Color.White)
    ReaderTheme.NIGHT -> darkColorScheme(surface = Color(0xFF14191F), onSurface = Color(0xFFD0D5DB),
        surfaceContainer = Color(0xFF232D35), primary = Color(0xFFA7D5EC), onPrimary = Color(0xFF132E3D))
    ReaderTheme.WARM -> lightColorScheme(surface = Color(0xFFF6EEDB), onSurface = Color(0xFF433B2F),
        surfaceContainer = Color(0xFFEAE0C9), primary = Color(0xFF75542B), onPrimary = Color.White,
        onSurfaceVariant = Color(0xFF665943), outlineVariant = Color(0xFFD3C7AA))
}

@Composable
private fun ReaderWindow(full: Boolean) {
    val window = LocalActivity.current?.window ?: return
    val light = palette.surface.luminance() > .5f
    DisposableEffect(window, full, light) {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        val oldStatus = controller.isAppearanceLightStatusBars
        val oldNav = controller.isAppearanceLightNavigationBars
        val oldBehavior = controller.systemBarsBehavior
        controller.isAppearanceLightStatusBars = light
        controller.isAppearanceLightNavigationBars = light
        if (full) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        }
        onDispose {
            if (full) controller.show(WindowInsetsCompat.Type.systemBars())
            controller.systemBarsBehavior = oldBehavior
            controller.isAppearanceLightStatusBars = oldStatus
            controller.isAppearanceLightNavigationBars = oldNav
        }
    }
}

@Composable
internal fun TextReader(model: LibraryModel, session: ReadingSession) {
    val row = session.entry
    val digest = requireNotNull(row.bookDigest)
    val prefs = model.readerPreferences
    var document by remember(row) { mutableStateOf<ReaderDocument?>(null) }
    var error by remember(row) { mutableStateOf("") }
    var panel by remember(row) { mutableStateOf<ReaderPanel?>(null) }
    var more by remember(row) { mutableStateOf(false) }
    val initialPoint = rememberSaveable(digest) { model.reading.load(digest)?.json()?.toString().orEmpty() }
    var current by remember(row) { mutableStateOf(model.reading.load(digest)) }
    var style by remember { mutableStateOf(prefs.style()) }
    var full by rememberSaveable(digest) { mutableStateOf(false) }
    var jump by remember(row) { mutableIntStateOf(0) }
    var hit by remember(row) { mutableStateOf<ReaderHit?>(null) }
    var query by remember(row) { mutableStateOf("") }
    val activity = LocalActivity.current as? MainActivity
    val paper = style.paper(model.paper)
    val paged = style.paged(model.paper)
    LaunchedEffect(row) {
        try {
            document = model.app.readDocument(row)
            model.opened(row, builtIn = true)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            full = false
            error = (e as? Problem)?.hint ?: "暂不支持这本书的纯文字阅读，请用外部阅读器打开"
        }
    }
    fun close() {
        if (document != null) model.pushOnClose(digest, initialPoint.takeIf { it.isNotEmpty() }?.let {
            ReadingPoint.parse(org.json.JSONObject(it))
        })
        model.readingBook = null
        if (!session.fromShelf || error.isNotEmpty()) model.selected = row.book
    }
    fun save(point: ReadingPoint) {
        if (point == current) return
        current = point
        model.reading.save(digest, point)
    }
    fun seek(point: ReadingPoint, match: ReaderHit? = null) {
        hit = match
        save(point)
        jump++
        panel = null
    }
    BackHandler { if (full) full = false else close() }
    CompositionLocalProvider(LocalPaper provides paper) {
        MaterialTheme(colorScheme = readerColors(style.theme)) {
            ReaderWindow(full)
            val refresh = rememberRefresh(paper && model.app.inkDevice)
            Surface(Modifier.fillMaxSize()) {
                Column(Modifier.fillMaxSize().displayCutoutPadding().then(if (full) Modifier else Modifier.systemBarsPadding())) {
                    val doc = document
                    if (!full) {
                        Row(Modifier.fillMaxWidth().padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                            IconButton({ close() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
                            val chapter = doc?.let { it.chapters.getOrNull(it.chapter(current)) }
                            Column(Modifier.weight(1f)) {
                                Text(row.book.title, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                if (chapter != null && chapter.title != row.book.title) {
                                    Text(chapter.title, fontSize = 12.sp, maxLines = 1, lineHeight = 16.sp,
                                        color = palette.onSurfaceVariant, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            if (refresh != null) IconButton({ refresh.clear() }) { Icon(Icons.Default.Refresh, "清屏") }
                            if (doc != null) TextButton({ panel = ReaderPanel.PROGRESS }) {
                                Text("进度 " + (current?.percent ?: 0) + "%", maxLines = 1)
                            }
                        }
                        HorizontalDivider()
                    }
                    if (doc == null) {
                        Text(error.ifEmpty { "正在读取…" }, Modifier.padding(20.dp))
                    } else {
                        val toggle = { full = !full }
                        Box(Modifier.weight(1f).fillMaxWidth()) {
                            if (paged) PaperReader(doc, current, panel != null || more, style, hit, toggle) { target ->
                                save(target)
                                refresh?.turned(model.inkControls.interval)
                            }
                            else ScrollingReader(doc, current, jump, panel != null || more, style, hit, toggle, ::save)
                        }
                        if (!full) {
                            HorizontalDivider()
                            ReaderTools(paged, more, { more = it }, { panel = it }) { activity?.turnPage?.invoke(it) }
                        }
                        when (val open = panel) {
                            null -> Unit
                            ReaderPanel.PROGRESS -> ReadingDialog(model, digest, { panel = null }) { seek(it) }
                            else -> ReaderSheet(open, { panel = null }) {
                                when (open) {
                                    ReaderPanel.CHAPTERS -> Chapters(doc, current) { seek(it) }
                                    ReaderPanel.BOOKMARKS -> Bookmarks(doc, current, digest, prefs) { seek(it) }
                                    ReaderPanel.SEARCH -> FindText(doc, query, { query = it }) { seek(it.point, it) }
                                    ReaderPanel.TYPE -> TypographyControls(style, model.paper) {
                                        style = it
                                        prefs.save(it)
                                    }
                                    else -> Unit
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ReaderTools(paged: Boolean, more: Boolean, showMore: (Boolean) -> Unit,
                        open: (ReaderPanel) -> Unit, turn: (Boolean) -> Unit) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val compact = compactReaderTools(maxWidth.value, paged, with(LocalDensity.current) { 14.sp.toDp().value })
        LaunchedEffect(compact) { if (!compact) showMore(false) }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            if (paged) IconButton({ turn(false) }) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "上一屏") }
            val secondary = listOf(ReaderPanel.CHAPTERS, ReaderPanel.BOOKMARKS, ReaderPanel.SEARCH)
            val visible = if (compact) listOf(ReaderPanel.TYPE) else secondary + ReaderPanel.TYPE
            for (option in visible) {
                TextButton({ open(option) }, Modifier.weight(1f), contentPadding = PaddingValues(0.dp)) {
                    Text(option.label, fontSize = 14.sp)
                }
            }
            if (compact) Box {
                IconButton({ showMore(true) }) { Icon(Icons.Default.MoreVert, "更多阅读工具") }
                DropdownMenu(more, onDismissRequest = { showMore(false) }) {
                    secondary.forEach { option ->
                        DropdownMenuItem(text = { Text(if (option == ReaderPanel.SEARCH) "书内搜索" else option.label) },
                            onClick = { showMore(false); open(option) })
                    }
                }
            }
            if (paged) IconButton({ turn(true) }) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, "下一屏") }
        }
    }
}
