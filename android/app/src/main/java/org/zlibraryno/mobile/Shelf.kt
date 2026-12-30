package org.zlibraryno.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.Collator
import java.util.Locale

enum class ShelfView(val label: String, val columns: Int) {
    COVERS("封面", 4), GRID("网格", 3), LIST("列表", 1);

    fun rowFor(books: List<Entry>, firstId: String?): Int =
        books.indexOfFirst { it.book.id == firstId }.coerceAtLeast(0) / columns

    companion object {
        fun restore(value: String?): ShelfView = when (value) {
            "TABLE", "GRID" -> GRID
            "LIST" -> LIST
            else -> COVERS
        }
    }
}

internal fun ShelfView.columnCount(width: Int, adaptive: Boolean): Int {
    if (!adaptive || width < 600 || this == ShelfView.LIST) return columns
    return (width.coerceAtMost(880) / if (this == ShelfView.COVERS) 108 else 142).coerceAtLeast(columns)
}

enum class ShelfColumn(val label: String) { TITLE("书名"), AUTHOR("作者"), FORMAT("格式"), ADDED("加入时间") }

enum class ShelfSource(val label: String) { ALL("全部来源"), DOWNLOADED("下载"), IMPORTED("本地导入"), CLOUD("WebDAV"), OPDS("OPDS") }

data class ShelfFilter(val format: String = "", val source: ShelfSource = ShelfSource.ALL,
                       val recent: Boolean = false, val reading: ReadingState = ReadingState.ALL) {
    // WebDAV does not expose local-only filters. Keep them when applying its draft.
    fun forShelf(remote: Boolean, previous: ShelfFilter) =
        if (remote) copy(source = previous.source, reading = previous.reading) else this

    fun applyTo(rows: List<Entry>, status: (Entry) -> ReadingState = { readingState(it.opened, null) }): List<Entry> {
        val matches = rows.filter { row ->
            (format.isEmpty() || format == row.book.format) &&
                (source == ShelfSource.ALL || source == when {
                    row.book.opds -> ShelfSource.OPDS
                    row.book.cloud -> ShelfSource.CLOUD
                    row.book.url.isEmpty() -> ShelfSource.IMPORTED
                    else -> ShelfSource.DOWNLOADED
                }) &&
                (!recent || row.opened != null) && (reading == ReadingState.ALL || status(row) == reading)
        }
        return if (recent) matches.sortedByDescending { it.opened } else matches
    }
}

data class ShelfOrder(val column: ShelfColumn = ShelfColumn.ADDED, val descending: Boolean = true) {
    fun select(next: ShelfColumn) = ShelfOrder(next, if (column == next) !descending else next == ShelfColumn.ADDED)

    fun matching(saved: List<Entry>, query: String): List<Entry> {
        val key = query.trim()
        return if (key.isEmpty()) saved else saved.filter { row ->
            with(row.book) { title.contains(key, true) || author.contains(key, true) || format.contains(key, true) }
        }
    }

    fun arrange(saved: List<Entry>, query: String): List<Entry> {
        val filtered = matching(saved, query)
        val collator = Collator.getInstance(Locale.CHINA)
        val order = when (column) {
            ShelfColumn.TITLE -> Comparator<Entry> { a, b -> collator.compare(a.book.title, b.book.title) }
            ShelfColumn.AUTHOR -> Comparator { a, b -> collator.compare(a.book.author, b.book.author) }
            ShelfColumn.FORMAT -> compareBy { it.book.format }
            ShelfColumn.ADDED -> compareBy { it.downloaded ?: it.added }
        }
        val primary = if (descending) order.reversed() else order
        return filtered.sortedWith(primary.thenComparing { a, b -> collator.compare(a.book.title, b.book.title) }
            .thenBy { it.book.id })
    }
}

internal class ShelfIndex(private val records: List<Entry>, private val cloud: List<CloudItem>?,
                          private val order: ShelfOrder) {
    class Result(val index: ShelfIndex, val query: String, val filter: ShelfFilter, val entries: List<Entry>,
                 val available: Set<String>, val latest: Entry?)

    val catalog by lazy { cloud.orEmpty().associateBy { it.book.id } }
    private val badges = mutableMapOf<String, String>()
    fun badge(entry: Entry) = badges[entry.book.id]

    // Build once per source/order on a worker. Search only filters the already sorted rows.
    private val sorted by lazy {
        val saved = records.filter { it.status == Status.SAVED }
        val shelf = if (cloud == null) saved else {
            val savedByHash = saved.mapNotNull { row -> row.reservedHash()?.let { it to row } }.toMap()
            val activeByHash = records.filter { it.status == Status.RUNNING || it.status == Status.WAITING }
                .mapNotNull { row -> row.reservedHash()?.let { it to row } }.toMap()
            val byId = records.associateBy { it.book.id }
            catalog.values.map { item ->
                val job = byId[item.book.id]
                val copy = job?.takeIf { it.status == Status.SAVED } ?: savedByHash[item.localHash]
                val status = copy?.status ?: activeByHash[item.localHash]?.status ?: job?.status
                val badge = when (status) {
                    Status.SAVED -> localCopyLabel(null)
                    Status.WAITING -> "排队中"
                    Status.RUNNING -> "下载中"
                    Status.PAUSED, Status.NETWORK_PAUSED -> "已暂停"
                    Status.FAILED -> "下载失败"
                    else -> null
                }
                if (badge != null) badges[item.book.id] = badge
                val book = if (item.book.cover.isBlank() && copy != null) item.book.copy(cover = copy.book.cover) else item.book
                Entry(book, added = item.date, uri = copy?.uri, opened = copy?.opened, status = status ?: Status.WAITING)
            }
        }
        order.arrange(shelf, "")
    }

    fun prepare(query: String, filter: ShelfFilter, status: (Entry) -> ReadingState = { readingState(it.opened, null) }): Result {
        val entries = filter.applyTo(order.matching(sorted, query), status)
        val available = if (cloud == null) entries.mapTo(linkedSetOf()) { it.book.id }
            else availableBooks(entries.mapNotNull { catalog[it.book.id] }, records).mapTo(linkedSetOf()) { it.book.id }
        return Result(this, query, filter, entries, available, recentBook(records, cloud != null, query, filter))
    }
}

@Composable
private fun ShelfSwitcher(view: ShelfView, change: (ShelfView) -> Unit) {
    val paper = LocalPaper.current
    Box(contentAlignment = Alignment.Center) {
        Spacer(Modifier.matchParentSize().padding(vertical = 6.dp)
            .background(palette.surfaceContainer, RoundedCornerShape(12.dp)))
        Row(Modifier.selectableGroup().padding(horizontal = 2.dp)) {
            ShelfView.entries.forEach { option ->
                val selected = view == option
                Box(Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp)
                    .selectable(selected, role = Role.Tab, onClick = { change(option) })
                    .padding(vertical = 9.dp, horizontal = 2.dp)
                    .then(if (selected && paper) Modifier.background(palette.primary, RoundedCornerShape(9.dp))
                        else if (selected) Modifier.shadow(1.dp, RoundedCornerShape(9.dp))
                        .background(palette.surface) else Modifier)
                    .widthIn(min = 44.dp).heightIn(min = 30.dp),
                    contentAlignment = Alignment.Center) {
                    Text(option.label, fontSize = 13.sp, maxLines = 1,
                        color = if (selected && paper) palette.onPrimary else if (selected) palette.primary else palette.onSurfaceVariant,
                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal)
                }
            }
        }
    }
}

internal fun recentBook(rows: List<Entry>, remote: Boolean, query: String, filter: ShelfFilter): Entry? {
    if (remote || query.isNotBlank() || filter != ShelfFilter()) return null
    return rows.asSequence().filter {
        it.status == Status.SAVED && !it.uri.isNullOrBlank() && it.opened != null
    }.maxByOrNull { requireNotNull(it.opened) }
}

@Composable
private fun ContinueReading(model: LibraryModel, row: Entry) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val digest = row.bookDigest
    val point = digest?.let(model.reading::load)
    val previous = digest?.let(model.reading::lastReader)
    val builtIn = model.preferText(row)
    val caption = when {
        builtIn -> point?.summary ?: "纯文字阅读"
        previous == null -> point?.summary ?: "最近打开"
        else -> "外部阅读器"
    }
    Row(Modifier.fillMaxWidth().padding(bottom = 10.dp).clip(RoundedCornerShape(12.dp))
        .background(palette.surfaceContainer).clickable(role = Role.Button) {
            when {
                builtIn -> model.readingBook = ReadingSession(row, fromShelf = true)
                previous == null -> model.selected = row.book
                else -> scope.launch { openBook(context, row, model) }
            }
        }.padding(horizontal = 12.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Cover(row.book, Modifier.size(30.dp, 42.dp))
        Column(Modifier.weight(1f)) {
            Text(row.book.title, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(row.book.format + " · " + caption, fontSize = 12.sp, lineHeight = 17.sp,
                color = palette.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Text("继续阅读", fontSize = 13.sp, color = palette.primary, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
fun ShelfPage(model: LibraryModel, records: List<Entry>, importFile: () -> Unit, requestNotifications: () -> Unit) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        if (model.opds.visible) {
            Column(Modifier.fillMaxSize()) {
                MainBar(model)
                CloudTabs(model)
                OpdsShelf(model, records, requestNotifications)
            }
            return@BoxWithConstraints
        }
        // Keep a usable book viewport when the navigation bars and large type fill a short window.
        val panel = if (maxHeight < 340.dp && maxWidth >= 600.dp) {
            val preferred = if (LocalDensity.current.fontScale > 1.25f) 412.dp else 328.dp
            preferred.coerceAtMost(maxWidth - 312.dp)
        } else 0.dp
        ShelfContent(model, records, importFile, requestNotifications, (maxWidth - panel).value.toInt(), panel, maxHeight)
    }
}

@Composable
private fun ShelfContent(model: LibraryModel, records: List<Entry>, importFile: () -> Unit,
                         requestNotifications: () -> Unit, screenWidth: Int, panel: Dp, height: Dp) {
    val cloud = model.cloud
    val remote = cloud.visible
    val items = if (remote) cloud.items else null
    val count = remember(records) { records.count { it.status == Status.SAVED } }
    val hasBooks = if (remote) !items.isNullOrEmpty() else count > 0
    val view = model.shelfView
    val adaptive = model.paper && model.inkControls.adaptive
    val columns = view.columnCount(screenWidth, adaptive)
    val order = model.shelfOrder
    val filter = if (remote) model.shelfFilter.copy(source = ShelfSource.ALL, reading = ReadingState.ALL) else model.shelfFilter
    val query = model.shelfQuery
    val index = remember(records, items, order) { ShelfIndex(records, items, order) }
    var prepared by remember(remote, cloud.saved) { mutableStateOf<ShelfIndex.Result?>(null) }
    LaunchedEffect(index, query, filter, model.reading.revision) {
        prepared = withContext(Dispatchers.Default) { index.prepare(query, filter, model.reading::state) }
    }
    val result = prepared
    val ready = result != null && result.index === index && result.query == query && result.filter == filter
    val entries = result?.entries.orEmpty()
    val latest = result?.latest
    var filtersOpen by remember { mutableStateOf(false) }
    var showLater by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf(false) }
    if (showLater) LaterDialog(model, records) { showLater = false }
    val focus = LocalFocusManager.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val available = if (ready) result?.available.orEmpty() else emptySet()
    var choosing by remember(remote, items, hasBooks) { mutableStateOf(false) }
    BrowseKeys(model, model.shelfList, ready && !choosing && !remote && !editing &&
        !filtersOpen && !showLater && entries.isNotEmpty())
    var selected by remember(remote, items, query, filter) { mutableStateOf(emptySet<String>()) }
    val chosen = remember(selected, available) { selected.intersect(available) }
    val picked = remember(chosen, index) {
        if (remote) chosen.mapNotNull { index.catalog[it] } else emptyList()
    }
    androidx.activity.compose.BackHandler(choosing) { choosing = false }
    fun longPress(entry: Entry): (() -> Unit)? =
        if (entry.book.id !in available || choosing) null else ({
            focus.clearFocus()
            choosing = true
            selected = setOf(entry.book.id)
        })
    val details: (Entry) -> Unit = { row ->
        focus.clearFocus()
        val id = row.book.id
        if (ready) {
            if (choosing) {
                if (id in available) selected = if (id in chosen) chosen - id else chosen + id
            } else if (remote) cloud.selection = index.catalog[id] else model.selected = row.book
        }
    }
    val koImport = rememberKOImport(model, importFile)
    val controls: @Composable () -> Unit = {
        MainBar(model) { compact ->
            if (remote) {
                if (cloud.saved != null) IconButton(onClick = { if (cloud.busy) cloud.cancel() else cloud.refresh() }) {
                    if (cloud.busy) Icon(Icons.Default.Close, "停止刷新")
                    else Icon(Icons.Default.Refresh, "刷新云端书库")
                }
                if (cloud.saved != null) TextButton({ model.settingsPage = SettingsSection.WEBDAV }) {
                    Text(if (compact) "管理" else "管理连接")
                }
            } else
            Row(Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp)
                .clickable(enabled = model.canManageBooks && !choosing, role = Role.Button, onClick = koImport)
                .padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center) {
                if (model.importing && model.paper) Text("导入中", fontSize = 12.sp)
                else if (model.importing) {
                    CircularProgressIndicator(Modifier.size(16.dp).semantics { contentDescription = "导入中" }, strokeWidth = 2.dp)
                } else {
                    Icon(Icons.Default.Add, "导入文件", Modifier.size(18.dp), tint = palette.primary)
                    if (!compact) Text("导入", Modifier.clearAndSetSemantics {}, color = palette.primary, fontSize = 13.sp)
                }
            }
        }
        if (!choosing) CloudTabs(model)
        if (hasBooks || choosing || !remote && model.later.books.isNotEmpty()) FlowRow(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp), horizontalArrangement = Arrangement.SpaceBetween
        ) {
            if (hasBooks) ShelfSwitcher(view) { focus.clearFocus(); model.showShelf(it, entries, it.columnCount(screenWidth, adaptive)) }
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (!remote && !choosing) TextButton({ showLater = true }, enabled = model.later.ready) {
                    Text("稍后下载", fontSize = 13.sp)
                }
                if (hasBooks || choosing) TextButton({
                    focus.clearFocus()
                    choosing = !choosing
                    selected = emptySet()
                }) { Text(if (choosing) "取消" else "多选") }
            }
        }
        if (model.deleting) LoadingLine("正在处理书库…")
        if (hasBooks) {
            ShelfSearch(model.shelfQuery, model::searchShelf, entries.size,
                filter != ShelfFilter() || order != ShelfOrder(), { editing = it }) {
                focus.clearFocus()
                filtersOpen = true
            }
        }
    }
    DisposableEffect(choosing) {
        model.multiSelect = choosing
        onDispose { model.multiSelect = false }
    }
    val selectionBar: @Composable () -> Unit = {
        HorizontalDivider()
        val largeText = !remote && LocalDensity.current.fontScale > 1.25f
        FlowRow(Modifier.fillMaxWidth().padding(horizontal = 10.dp), horizontalArrangement = Arrangement.SpaceBetween,
            maxItemsInEachRow = if (largeText) 2 else 4) {
            val all = available.isNotEmpty() && chosen.size == available.size
            TextButton({ selected = if (all) emptySet() else available }, enabled = available.isNotEmpty()) {
                Text(if (all) "取消全选" else "全选")
            }
            val bytes = if (picked.isEmpty() || picked.any { it.bytes < 0 }) "" else " · " +
                android.text.format.Formatter.formatFileSize(context, picked.sumOf { it.bytes })
            Box(Modifier.heightIn(min = 48.dp).widthIn(min = 56.dp).weight(1f),
                contentAlignment = if (largeText) Alignment.CenterEnd else Alignment.CenterStart) {
                Text("已选 " + chosen.size + " 本" + bytes, fontSize = 13.sp)
            }
            if (remote) Button({
                requestNotifications()
                cloud.enqueueSelected(picked, model::message)
                choosing = false
            }, enabled = picked.isNotEmpty() && !cloud.busy) { Text("下载所选") }
            else {
                val selectedBooks = remember(entries, chosen) { entries.filter { it.book.id in chosen } }
                TextButton({
                    if (selectedBooks.size > 50) model.message("传书每批最多选择 50 本")
                    else model.sharing.showBatch(selectedBooks)
                }, enabled = selectedBooks.isNotEmpty() && model.canManageBooks && !model.sharing.busy) { Text("传书") }
                RemovalButtons(model, selectedBooks, compact = true) { choosing = false }
            }
        }
    }
    if (filtersOpen) {
        ShelfOptions(filter, order, remote, dismiss = { filtersOpen = false }) { newFilter, newOrder ->
            model.filterShelf(newFilter.forShelf(remote, model.shelfFilter), newOrder)
            filtersOpen = false
        }
    }
    ShelfLayout(panel, height, controls, if (choosing) selectionBar else null) {
        if (!ready && entries.isEmpty()) return@ShelfLayout
        if (entries.isEmpty()) {
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
                verticalArrangement = if (!remote && !hasBooks) Arrangement.Center else Arrangement.Top) {
                if (remote && !hasBooks && cloud.busy) {
                    return@Column
                } else if (remote && !hasBooks) {
                    Notice(if (cloud.saved == null) "连接桌面书库" else "暂无云端书籍",
                        if (cloud.saved == null) "同步书目和封面，按需下载。"
                        else "在桌面端上传书籍后，点右上角刷新。") {
                        if (cloud.saved == null) FilledTonalButton({ model.settingsPage = SettingsSection.WEBDAV }) {
                            Text("连接 WebDAV")
                        }
                    }
                } else if (!hasBooks && !remote) {
                    Column(Modifier.fillMaxWidth().padding(20.dp), horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Icon(painterResource(R.drawable.ic_shelf), null, Modifier.size(36.dp), tint = palette.primary)
                        Text("暂无书籍", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                        Muted("下载或导入书籍后在这里查看")
                        FilledTonalButton(onClick = koImport, enabled = !model.importing && !model.deleting) { Text("导入书籍") }
                    }
                } else {
                    Notice("没有找到匹配的书籍", "可以试试书名、作者或文件格式。") {
                        TextButton(onClick = {
                            model.searchShelf("")
                            model.filterShelf(ShelfFilter().forShelf(remote, model.shelfFilter))
                            focus.clearFocus()
                        }) { Text("清除搜索和筛选") }
                    }
                }
            }
            return@ShelfLayout
        }

        LaunchedEffect(result, columns) { if (ready) model.restoreShelfAnchor(entries, columns) }
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val coverWidth = if (view == ShelfView.GRID) ((maxWidth - 32.dp) / columns - 8.dp).coerceIn(40.dp, 155.dp)
                else ((maxWidth - 22.dp) / columns - 10.dp).coerceIn(40.dp, 135.dp)
            val side = when (view) {
                ShelfView.COVERS -> 11.dp
                ShelfView.GRID -> 13.dp
                ShelfView.LIST -> 16.dp
            }
            val rows = (entries.size + columns - 1) / columns
            LazyColumn(Modifier.fillMaxSize(), state = model.shelfList,
                contentPadding = PaddingValues(side, if (view == ShelfView.LIST) 0.dp else 10.dp, side, 20.dp),
                verticalArrangement = Arrangement.spacedBy(if (view == ShelfView.LIST) 0.dp else 10.dp)) {
                items(rows, key = { entries[it * columns].book.id }, contentType = { view }) { row ->
                    // Keep the first book's key and row index when changing shelf layouts.
                    if (row == 0 && latest != null && !choosing) ContinueReading(model, latest)
                    val start = row * columns
                    if (view == ShelfView.LIST) {
                        val entry = entries[start]
                        val badge = if (remote && entry.status == Status.SAVED) localCopyLabel(localCopyReadable(entry))
                            else result?.index?.badge(entry)
                        ListBook(entry, remote, badge, longPress(entry), choosing, entry.book.id in available,
                            entry.book.id in chosen, { details(entry) }) {
                            focus.clearFocus()
                            if (!ready) return@ListBook
                            if (remote) details(entry)
                            else if (model.preferText(entry)) model.readingBook = ReadingSession(entry, fromShelf = true)
                            else scope.launch { openBook(context, entry, model) }
                        }
                    } else {
                        Column {
                            Row(Modifier.fillMaxWidth().then(if (view == ShelfView.GRID) Modifier.height(IntrinsicSize.Min) else Modifier),
                                horizontalArrangement = Arrangement.spacedBy(if (view == ShelfView.GRID) 8.dp else 0.dp)) {
                                repeat(columns) { col ->
                                    val entry = entries.getOrNull(start + col)
                                    val cell = Modifier.weight(1f)
                                    when {
                                        entry == null -> Spacer(cell)
                                        else -> Box(cell) {
                                            if (view == ShelfView.COVERS) CoverBook(entry.book, Modifier.fillMaxWidth(), coverWidth, longPress(entry)) { details(entry) }
                                            else GridBook(entry.book, Modifier.fillMaxWidth(), coverWidth, longPress(entry)) { details(entry) }
                                            val corner = if (view == ShelfView.COVERS) Alignment.BottomStart else Alignment.TopStart
                                            if (choosing && entry.book.id in available) Checkbox(entry.book.id in chosen, null,
                                                Modifier.align(corner).background(palette.surface, RoundedCornerShape(5.dp)))
                                            val badge = if (remote && entry.status == Status.SAVED) localCopyLabel(localCopyReadable(entry))
                                                else result?.index?.badge(entry)
                                            if (badge != null && (!choosing || entry.book.id !in available)) Text(badge, Modifier.align(
                                                if (view == ShelfView.COVERS) Alignment.BottomEnd else Alignment.TopEnd)
                                                .background(palette.primary, RoundedCornerShape(5.dp)).padding(3.dp, 1.dp),
                                                color = palette.onPrimary, fontSize = 10.sp, maxLines = 1)
                                        }
                                    }
                                }
                            }
                            if (view == ShelfView.COVERS) {
                                Spacer(Modifier.height(2.dp))
                                if (LocalPaper.current) HorizontalDivider()
                                else Spacer(Modifier.fillMaxWidth().height(4.dp).shadow(2.dp).background(palette.outlineVariant))
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ShelfLayout(panel: Dp, height: Dp, controls: @Composable () -> Unit,
                        selection: (@Composable () -> Unit)?, books: @Composable () -> Unit) {
    val scroll = rememberScrollState()
    Row(Modifier.fillMaxSize()) {
        if (panel > 0.dp) {
            Column(Modifier.width(panel).verticalScroll(scroll)) { controls() }
            VerticalDivider()
        }
        Column(Modifier.weight(1f).fillMaxHeight()) {
            if (panel == 0.dp) {
                val limit = height * if (selection == null) .68f else .46f
                Column(Modifier.heightIn(max = limit).verticalScroll(scroll)) { controls() }
            }
            Box(Modifier.weight(1f)) { books() }
            if (selection != null) {
                val limit = height * if (panel > 0.dp) .55f else .30f
                Column(Modifier.heightIn(max = limit).verticalScroll(rememberScrollState())) { selection() }
            }
        }
    }
}

private val BookRatio = 5f / 7f

@Composable
private fun CoverBook(book: Book, modifier: Modifier, width: Dp, hold: (() -> Unit)?, detail: () -> Unit) {
    Box(modifier.combinedClickable(role = Role.Button, onLongClick = hold, onClick = detail)
        .semantics { contentDescription = listOf(book.title, book.author, book.format)
            .filter(String::isNotBlank).joinToString("，") }, contentAlignment = Alignment.Center) {
        Cover(book, Modifier.width(width).aspectRatio(BookRatio)
            .then(if (LocalPaper.current) Modifier else Modifier.shadow(3.dp, RoundedCornerShape(4.dp))))
    }
}

@Composable
private fun GridBook(book: Book, modifier: Modifier, width: Dp, hold: (() -> Unit)?, detail: () -> Unit) {
    val shape = RoundedCornerShape(10.dp)
    Column(modifier.fillMaxHeight().clip(shape)
        .combinedClickable(onLongClick = hold, onClick = detail).padding(vertical = 7.dp)) {
        Cover(book, Modifier.align(Alignment.CenterHorizontally).size(width, width / BookRatio)
            .then(if (LocalPaper.current) Modifier else Modifier.shadow(2.dp, RoundedCornerShape(4.dp))))
        Text(book.title, Modifier.padding(top = 6.dp), fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
            lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun ListBook(entry: Entry, remote: Boolean, badge: String?, hold: (() -> Unit)?, choosing: Boolean,
                     available: Boolean, checked: Boolean, detail: () -> Unit, open: () -> Unit) {
    val book = entry.book
    Row(Modifier.fillMaxWidth().combinedClickable(onLongClick = hold, onClick = detail)
        .padding(vertical = 11.dp), verticalAlignment = Alignment.CenterVertically) {
        Cover(book, listCover)
        Column(Modifier.weight(1f).padding(start = bookTextGap), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            BookListTitle(book.title)
            BookListMeta(listOf(book.author, book.format).filter(String::isNotBlank).joinToString(" · "))
            val date = (entry.downloaded ?: entry.added).takeIf { it > 0 }?.let { timeText(it).take(10) }
            val source = if (remote) badge ?: "仅云端" else book.sourceLabel()
            BookListMeta(listOfNotNull(source, date).joinToString(" · "), lines = 2)
        }
        if (choosing) Checkbox(checked && available, null, enabled = available)
        else TextButton(onClick = open, contentPadding = PaddingValues(horizontal = 5.dp)) { Text(if (remote) "详情" else "打开") }
    }
    HorizontalDivider(color = palette.outlineVariant, thickness = .5.dp)
}

@Composable
private fun ShelfSearch(query: String, change: (String) -> Unit, count: Int, active: Boolean,
                        editing: (Boolean) -> Unit, filters: () -> Unit) {
    val focus = LocalFocusManager.current
    val color = if (active) palette.primary else palette.onSurface
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically) {
        BasicTextField(query, change, Modifier.weight(1f).onFocusChanged { editing(it.isFocused) }
            .semantics { contentDescription = "搜索书名、作者或格式" },
            textStyle = MaterialTheme.typography.bodyMedium.copy(color = palette.onSurface),
            singleLine = true, cursorBrush = SolidColor(palette.primary),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() })) { input ->
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 2.dp)
                .background(palette.surfaceContainer, RoundedCornerShape(12.dp))
                .padding(start = 12.dp, end = 10.dp, top = 3.dp, bottom = 3.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Search, null, Modifier.size(20.dp), tint = palette.onSurfaceVariant)
                Box(Modifier.weight(1f).padding(horizontal = 7.dp)) {
                    if (query.isEmpty()) Text(if (LocalDensity.current.fontScale > 1.15f) "搜索书库" else "搜索书名、作者或格式",
                        Modifier.clearAndSetSemantics {}, fontSize = 13.sp, maxLines = 1,
                        overflow = TextOverflow.Ellipsis, color = palette.onSurfaceVariant)
                    input()
                }
                if (query.isNotEmpty()) {
                    IconButton(onClick = { change("") }, modifier = Modifier.size(38.dp)) {
                        Icon(Icons.Default.Close, "清空搜索", Modifier.size(18.dp))
                    }
                }
                Text("$count 本", fontSize = 12.sp, maxLines = 1, color = palette.onSurfaceVariant)
            }
        }
        Spacer(Modifier.width(4.dp))
        IconButton(onClick = filters, modifier = Modifier.semantics {
            contentDescription = "筛选与排序"
            if (active) stateDescription = "已启用"
        }) {
            BadgedBox(badge = { if (active) Badge(containerColor = palette.primary) }) {
                Canvas(Modifier.size(20.dp)) {
                    val u = size.width / 20
                    for ((x, y) in listOf(7 to 6, 13 to 14)) {
                        drawLine(color, Offset(2 * u, y * u), Offset(18 * u, y * u), 1.5f * u)
                        drawCircle(color, 2.5f * u, Offset(x * u, y * u))
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun ShelfOptions(filter: ShelfFilter, order: ShelfOrder, remote: Boolean, dismiss: () -> Unit,
                         apply: (ShelfFilter, ShelfOrder) -> Unit) {
    var draft by remember { mutableStateOf(filter) }
    var sort by remember { mutableStateOf(order) }
    ModalBottomSheet(onDismissRequest = dismiss, containerColor = palette.surface,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp).padding(bottom = 18.dp)) {
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Box(Modifier.heightIn(min = 48.dp), contentAlignment = Alignment.CenterStart) {
                    Text("筛选与排序", fontWeight = FontWeight.Bold, fontSize = 19.sp)
                }
                TextButton(onClick = { draft = ShelfFilter(); sort = ShelfOrder() }) { Text("重置筛选与排序") }
            }
            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(bottom = 10.dp)) {
                Muted("格式")
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (format in listOf("") + davFormats) {
                        FilterChip(draft.format == format, { draft = draft.copy(format = format) },
                            label = { Text(format.ifBlank { "全部" }) })
                    }
                }
                if (!remote) {
                    Muted("阅读状态")
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (state in ReadingState.entries) FilterChip(draft.reading == state,
                            { draft = draft.copy(reading = state) }, label = { Text(state.label) })
                    }
                }
                if (!remote) Muted("来源")
                if (!remote) FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (source in ShelfSource.entries) {
                        FilterChip(draft.source == source, { draft = draft.copy(source = source) },
                            label = { Text(source.label) })
                    }
                }
                HorizontalDivider(Modifier.padding(vertical = 8.dp))
                Muted("排序")
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    FilterChip(draft.recent, { draft = draft.copy(recent = !draft.recent) },
                        label = { Text("最近打开") })
                    for (field in ShelfColumn.entries) {
                        FilterChip(!draft.recent && sort.column == field, {
                            draft = draft.copy(recent = false)
                            if (sort.column != field) sort = sort.select(field)
                        }, label = { Text(field.label) })
                    }
                }
                if (draft.recent) {
                    Muted("只显示打开过的书，按最近打开时间从新到旧排列。")
                } else {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        FilterChip(!sort.descending, { sort = sort.copy(descending = false) }, label = { Text("升序 ↑") })
                        FilterChip(sort.descending, { sort = sort.copy(descending = true) }, label = { Text("降序 ↓") })
                    }
                }
            }
            Button(onClick = { apply(draft, sort) }, modifier = Modifier.fillMaxWidth()) { Text("应用") }
        }
    }
}
