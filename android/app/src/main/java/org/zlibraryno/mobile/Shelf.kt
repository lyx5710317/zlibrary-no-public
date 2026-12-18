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
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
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

enum class ShelfColumn(val label: String) { TITLE("书名"), AUTHOR("作者"), FORMAT("格式"), ADDED("加入时间") }

enum class ShelfSource(val label: String) { ALL("全部来源"), DOWNLOADED("下载"), IMPORTED("本地导入"), CLOUD("WebDAV") }

data class ShelfFilter(val format: String = "", val source: ShelfSource = ShelfSource.ALL, val recent: Boolean = false) {
    fun applyTo(rows: List<Entry>): List<Entry> {
        val matches = rows.filter { row ->
            (format.isEmpty() || format == row.book.format) &&
                (source == ShelfSource.ALL || source == when {
                    row.book.cloud -> ShelfSource.CLOUD
                    row.book.url.isEmpty() -> ShelfSource.IMPORTED
                    else -> ShelfSource.DOWNLOADED
                }) &&
                (!recent || row.opened != null)
        }
        return if (recent) matches.sortedByDescending { it.opened } else matches
    }
}

data class ShelfOrder(val column: ShelfColumn = ShelfColumn.ADDED, val descending: Boolean = true) {
    fun select(next: ShelfColumn) = ShelfOrder(next, if (column == next) !descending else next == ShelfColumn.ADDED)

    fun arrange(saved: List<Entry>, query: String): List<Entry> {
        val key = query.trim()
        val filtered = if (key.isEmpty()) saved else saved.filter { row ->
            with(row.book) { title.contains(key, true) || author.contains(key, true) || format.contains(key, true) }
        }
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
    val builtIn = row.resumeInTextReader(previous, point)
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
    val saved = remember(records) { records.filter { it.status == Status.SAVED } }
    val cloud = model.cloud
    val remote = cloud.visible
    val catalog = remember(cloud.items) { cloud.items.associateBy { it.book.id } }
    val local = remember(saved) { saved.mapNotNull { row -> row.fingerprint?.let { it to row } }.toMap() }
    val stored = remember(saved) { saved.associateBy { it.book.id } }
    val shelf = remember(saved, remote, catalog) {
        if (!remote) saved else catalog.values.map { item ->
            val copy = stored[item.book.id] ?: local[item.localHash]
            val book = if (item.book.cover.isBlank() && copy != null) item.book.copy(cover = copy.book.cover) else item.book
            Entry(book, added = item.date, uri = copy?.uri, opened = copy?.opened,
                status = if (copy == null) Status.WAITING else Status.SAVED)
        }
    }
    val view = model.shelfView
    val order = model.shelfOrder
    val filter = if (remote) model.shelfFilter.copy(source = ShelfSource.ALL) else model.shelfFilter
    val entries = remember(shelf, model.shelfQuery, order, filter) {
        filter.applyTo(order.arrange(shelf, model.shelfQuery))
    }
    val latest = remember(saved, remote, model.shelfQuery, filter) {
        recentBook(saved, remote, model.shelfQuery, filter)
    }
    var filtersOpen by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val available = remember(entries, catalog, records, remote) {
        if (!remote) emptyMap() else availableBooks(entries.mapNotNull { catalog[it.book.id] }, records).associateBy { it.book.id }
    }
    var choosing by remember(remote, catalog) { mutableStateOf(false) }
    var selected by remember(remote, catalog, model.shelfQuery, filter) { mutableStateOf(emptySet<String>()) }
    val picked = selected.mapNotNull { available[it] }
    androidx.activity.compose.BackHandler(choosing) { choosing = false }
    fun longPress(entry: Entry): (() -> Unit)? =
        if (!remote || entry.book.id !in available || choosing) null else ({
            focus.clearFocus()
            choosing = true
            selected = setOf(entry.book.id)
        })
    val details: (Entry) -> Unit = { row ->
        focus.clearFocus()
        val id = row.book.id
        if (choosing) {
            if (id in available) selected = if (id in selected) selected - id else selected + id
        } else if (remote) cloud.selection = catalog[id] else model.selected = row.book
    }
    MainBar(model, switcher = {
        ShelfSwitcher(view) { focus.clearFocus(); model.showShelf(it, entries) }
    }) { compact ->
        Spacer(Modifier.weight(1f))
        if (remote && catalog.isNotEmpty()) TextButton({
            focus.clearFocus()
            choosing = !choosing
            selected = emptySet()
        }) { Text(if (choosing) "取消" else "多选") }
        else
        Row(Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp)
            .clickable(enabled = !model.importing, role = Role.Button, onClick = importFile)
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
    CloudTabs(model, saved.size)
    if (choosing) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            val all = available.isNotEmpty() && picked.size == available.size
            TextButton({ selected = if (all) emptySet() else available.keys }, enabled = available.isNotEmpty()) {
                Text(if (all) "取消全选" else "全选")
            }
            val bytes = if (picked.any { it.bytes < 0 }) "" else " · " +
                android.text.format.Formatter.formatFileSize(context, picked.sumOf { it.bytes })
            Text("已选 " + picked.size + " 本" + bytes, Modifier.weight(1f), fontSize = 13.sp)
            Button({
                requestNotifications()
                cloud.enqueueSelected(picked, model::message)
                choosing = false
            }, enabled = picked.isNotEmpty() && !cloud.busy) { Text("下载所选") }
        }
    }
    if (shelf.isNotEmpty()) {
        ShelfSearch(model.shelfQuery, model::searchShelf, entries.size,
            filter != ShelfFilter() || order != ShelfOrder()) {
            focus.clearFocus()
            filtersOpen = true
        }
    }
    if (filtersOpen) {
        ShelfOptions(filter, order, remote, dismiss = { filtersOpen = false }) { newFilter, newOrder ->
            model.filterShelf(if (remote) newFilter.copy(source = model.shelfFilter.source) else newFilter, newOrder)
            filtersOpen = false
        }
    }
    if (entries.isEmpty()) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
            if (remote && shelf.isEmpty() && cloud.busy) {
                return@Column
            } else if (remote && shelf.isEmpty()) {
                Notice(if (cloud.saved == null) "连接桌面书库" else "暂无云端书籍",
                    if (cloud.saved == null) "同步书目与封面，选好书再下载。已下载的书可在本机离线阅读。"
                    else "在桌面端上传书籍后，点右上角刷新。") {
                    FilledTonalButton({ cloud.settings = true }) { Text("WebDAV 设置") }
                }
            } else if (saved.isEmpty() && !remote) {
                Notice("书库里还没有书", "下载的书会自动加入，也可以从本机导入电子书。") {
                    FilledTonalButton(onClick = importFile, enabled = !model.importing) { Text("选择本地文件") }
                }
            } else {
                Notice("没有找到匹配的书籍", "可以试试书名、作者或文件格式。") {
                    TextButton(onClick = {
                        model.searchShelf("")
                        model.filterShelf(ShelfFilter(source = if (remote) model.shelfFilter.source else ShelfSource.ALL))
                        focus.clearFocus()
                    }) { Text("清空筛选") }
                }
            }
        }
        return
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        // Match the jacket size across both views, with room for metadata on three-column cards.
        val coverWidth = ((maxWidth - 22.dp) / 4 - 10.dp).coerceIn(40.dp, 135.dp)
        val side = when (view) {
            ShelfView.COVERS -> 11.dp
            ShelfView.GRID -> 13.dp
            ShelfView.LIST -> 16.dp
        }
        val rows = (entries.size + view.columns - 1) / view.columns
        LazyColumn(Modifier.fillMaxSize(), state = model.shelfList,
            contentPadding = PaddingValues(side, if (view == ShelfView.LIST) 0.dp else 10.dp, side, 20.dp),
            verticalArrangement = Arrangement.spacedBy(if (view == ShelfView.LIST) 0.dp else 10.dp)) {
            items(rows, key = { entries[it * view.columns].book.id }, contentType = { view }) { row ->
                // Keep the first book's key and row index when changing shelf layouts.
                if (row == 0 && latest != null) ContinueReading(model, latest)
                val start = row * view.columns
                if (view == ShelfView.LIST) {
                    val entry = entries[start]
                    ListBook(entry, remote, longPress(entry), choosing, entry.book.id in available,
                        entry.book.id in selected, { details(entry) }) {
                        focus.clearFocus()
                        if (remote) details(entry) else scope.launch { openBook(context, entry, model) }
                    }
                } else {
                    Column {
                        Row(Modifier.fillMaxWidth().then(if (view == ShelfView.GRID) Modifier.height(IntrinsicSize.Min) else Modifier),
                            horizontalArrangement = Arrangement.spacedBy(if (view == ShelfView.GRID) 8.dp else 0.dp)) {
                            repeat(view.columns) { col ->
                                val entry = entries.getOrNull(start + col)
                                val cell = Modifier.weight(1f)
                                when {
                                    entry == null -> Spacer(cell)
                                    else -> Box(cell) {
                                        if (view == ShelfView.COVERS) CoverBook(entry.book, Modifier.fillMaxWidth(), coverWidth, longPress(entry)) { details(entry) }
                                        else GridBook(entry.book, Modifier.fillMaxWidth(), coverWidth, longPress(entry)) { details(entry) }
                                        if (choosing && entry.book.id in available) Checkbox(entry.book.id in selected, null,
                                            Modifier.align(Alignment.TopStart).background(palette.surface, RoundedCornerShape(5.dp)))
                                        if (remote && entry.uri != null) Text("已下载", Modifier.align(Alignment.TopEnd)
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
    Column(modifier.fillMaxHeight().clip(shape).border(1.dp, palette.outlineVariant, shape)
        .combinedClickable(onLongClick = hold, onClick = detail).padding(horizontal = 7.dp, vertical = 9.dp)) {
        Cover(book, Modifier.align(Alignment.CenterHorizontally).size(width, width / BookRatio)
            .then(if (LocalPaper.current) Modifier else Modifier.shadow(2.dp, RoundedCornerShape(4.dp))))
        Text(book.title, Modifier.padding(top = 6.dp), fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
            lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Spacer(Modifier.weight(1f))
        if (LocalDensity.current.fontScale > 1.35f) {
            Text(book.author, fontSize = 11.sp, lineHeight = 15.sp, color = palette.onSurfaceVariant,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(book.format, fontSize = 11.sp, lineHeight = 15.sp, maxLines = 1, color = palette.primary)
        } else Row(Modifier.fillMaxWidth().padding(top = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            if (book.author.isNotBlank()) Text(book.author, Modifier.weight(1f, fill = false).padding(end = 3.dp),
                fontSize = 11.sp, color = palette.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
                lineHeight = 15.sp)
            Text(book.format, fontSize = 11.sp, lineHeight = 15.sp, maxLines = 1, color = palette.primary)
        }
    }
}

@Composable
private fun ListBook(entry: Entry, remote: Boolean, hold: (() -> Unit)?, choosing: Boolean,
                     available: Boolean, checked: Boolean, detail: () -> Unit, open: () -> Unit) {
    val book = entry.book
    Row(Modifier.fillMaxWidth().combinedClickable(onLongClick = hold, onClick = detail)
        .padding(vertical = 11.dp), verticalAlignment = Alignment.CenterVertically) {
        Cover(book, Modifier.width(46.dp).aspectRatio(BookRatio))
        Column(Modifier.weight(1f).padding(start = 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(book.title, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(listOf(book.author, book.format).filter(String::isNotBlank).joinToString(" · "),
                color = palette.onSurfaceVariant, fontSize = 12.sp, lineHeight = 17.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            val date = (entry.downloaded ?: entry.added).takeIf { it > 0 }?.let { timeText(it).take(10) }
            val source = if (remote) (if (entry.uri == null) "仅云端" else "已下载") else book.sourceLabel()
            Text(listOfNotNull(source, date).joinToString(" · "), fontSize = 12.sp, lineHeight = 17.sp, color = palette.onSurfaceVariant)
        }
        if (choosing) Checkbox(checked && available, null, enabled = available)
        else TextButton(onClick = open, contentPadding = PaddingValues(horizontal = 5.dp)) { Text(if (remote) "详情" else "打开") }
    }
    HorizontalDivider(color = palette.outlineVariant, thickness = .5.dp)
}

@Composable
private fun ShelfSearch(query: String, change: (String) -> Unit, count: Int, active: Boolean, filters: () -> Unit) {
    val focus = LocalFocusManager.current
    val color = if (active) palette.primary else palette.onSurface
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically) {
        BasicTextField(query, change, Modifier.weight(1f)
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
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("筛选与排序", Modifier.weight(1f), fontWeight = FontWeight.Bold, fontSize = 19.sp)
                TextButton(onClick = { apply(ShelfFilter(), ShelfOrder()) }) { Text("清空筛选") }
            }
            Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(bottom = 10.dp)) {
                Muted("格式")
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (format in listOf("") + davFormats) {
                        FilterChip(draft.format == format, { draft = draft.copy(format = format) },
                            label = { Text(format.ifBlank { "全部" }) })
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
