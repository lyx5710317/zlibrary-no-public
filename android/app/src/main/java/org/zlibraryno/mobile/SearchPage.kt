package org.zlibraryno.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.*
import androidx.compose.ui.graphics.*
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage

@Composable
private fun FilterMenu(selected: String, values: Map<String, String>, choose: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        FilterChip(selected = selected.isNotEmpty(), onClick = { expanded = true },
            label = { Text(values.getValue(selected)) }, trailingIcon = { Icon(Icons.Default.ArrowDropDown, null) },
            shape = RoundedCornerShape(12.dp))
        DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
            values.forEach { (id, text) ->
                DropdownMenuItem(text = { Text(text) }, onClick = { choose(id); expanded = false })
            }
        }
    }
}

internal enum class SearchNotice { NONE, ERROR, INCOMPLETE, EMPTY }

internal fun searchNotice(searching: Boolean, problem: Problem?, result: SearchResult?) = when {
    searching -> SearchNotice.NONE
    problem != null -> SearchNotice.ERROR
    result == null -> SearchNotice.NONE
    result.incomplete -> SearchNotice.INCOMPLETE
    result.books.isEmpty() -> SearchNotice.EMPTY
    else -> SearchNotice.NONE
}

@Composable
fun SearchPage(model: LibraryModel, rows: List<Entry>, download: (Book) -> Unit) {
    val focus = LocalFocusManager.current
    val list = model.searchList
    val request = model.query
    val result = model.result
    val lookup = remember(rows) { rows.associateBy { it.book.id } }
    var filtersVisible by rememberSaveable { mutableStateOf(false) }
    var chooseYear by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf(false) }
    BrowseKeys(model, list, !editing && !chooseYear && result != null)
    val filters = model.filters
    val submit = {
        focus.clearFocus()
        model.search()
    }
    if (chooseYear) {
        var year by remember { mutableStateOf(filters.year) }
        AlertDialog(onDismissRequest = { chooseYear = false }, title = { Text("出版年份") },
            text = { OutlinedTextField(year, { year = it.filter { c -> c in '0'..'9' }.take(4) },
                keyboardOptions = KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Number),
                singleLine = true, placeholder = { Text("输入四位年份，留空不限") }) },
            confirmButton = { TextButton({
                chooseYear = false
                model.filterSearch(filters.copy(year = year))
            }, enabled = year.isEmpty() || year.matches(Regex("[12][0-9]{3}"))) { Text("应用") } },
            dismissButton = { TextButton({ chooseYear = false }) { Text("取消") } })
    }
    LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(16.dp, 2.dp, 16.dp, 20.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp)) {
        item {
            BoxWithConstraints(Modifier.fillMaxWidth()) {
                val compact = maxWidth < 320.dp || LocalDensity.current.fontScale > 1.15f
                OutlinedTextField(model.input, model::editSearch,
                    modifier = Modifier.fillMaxWidth().onFocusChanged { editing = it.isFocused }, singleLine = true, shape = RoundedCornerShape(14.dp),
                    colors = OutlinedTextFieldDefaults.colors(unfocusedContainerColor = palette.surfaceContainer,
                        focusedContainerColor = palette.surfaceContainer, unfocusedBorderColor = Color.Transparent),
                    placeholder = { Text("书名、作者或 ISBN", fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { submit() }),
                    trailingIcon = {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            if (model.input.isNotBlank()) IconButton(onClick = { model.editSearch(""); model.resetSearch() }) {
                                Icon(Icons.Default.Clear, "清空")
                            }
                            val arrow = if (filtersVisible) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown
                            val toggle = { filtersVisible = !filtersVisible }
                            val state = Modifier.semantics { stateDescription = if (filtersVisible) "已展开" else "已收起" }
                            if (compact) IconButton(toggle, state) {
                                BadgedBox(badge = {
                                    if (filters.active) Badge(Modifier.clearAndSetSemantics {}) { Text(filters.count.toString()) }
                                }) { Icon(arrow, filters.label) }
                            } else TextButton(toggle, state, contentPadding = PaddingValues(horizontal = 4.dp)) {
                                Text(filters.label, fontSize = 13.sp)
                                Icon(arrow, null, Modifier.size(20.dp))
                            }
                            IconButton(onClick = submit, modifier = Modifier.padding(end = 3.dp)) {
                                Icon(Icons.Default.Search, "开始搜索")
                            }
                        }
                    })
            }
            if (filtersVisible) Row(horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.horizontalScroll(rememberScrollState()).padding(top = 6.dp)) {
                if (filters.active) TextButton({ model.filterSearch(SearchFilters()) }) { Text("清除筛选") }
                FilterMenu(filters.format, mapOf("" to "全部格式") + formats.associateWith { it }) {
                    model.filterSearch(filters.copy(format = it))
                }
                FilterMenu(filters.language, languages) {
                    model.filterSearch(filters.copy(language = it))
                }
                if (!model.samples) FilterChip(filters.year.isNotEmpty(), { chooseYear = true },
                    label = { Text(filters.year.ifEmpty { "出版年份" }) })
            }
        }
        if (request == null) {
            if (model.recent.isNotEmpty()) item {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("最近搜索", fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                    TextButton(onClick = model::clearHistory) { Text("清除") }
                }
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    model.recent.forEach { term ->
                        InputChip(selected = false, onClick = { model.editSearch(term); submit() },
                            label = { Text(term.take(24)) }, trailingIcon = {
                                Icon(Icons.Default.Close, "删除搜索记录 " + term.take(24),
                                    Modifier.clickable { model.forgetTerm(term) }.padding(5.dp).size(16.dp))
                            })
                    }
                }
            }
            val visible = sampleBooks.filterNot { it.id in model.hiddenSamples }
            if (visible.isNotEmpty()) item {
                SamplePanel(model, visible, rows, preview = { focus.clearFocus(); model.selected = it }) {
                    focus.clearFocus()
                    model.search(filters.copy(year = "").request("离线样书"), true)
                }
            }
        } else {
            item {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(if (model.samples) "离线样书 · 古文节选"
                        else if (model.cachedResults) "上次结果 · 第 ${request.page} 页" else "搜索结果 · 第 ${request.page} 页",
                        modifier = Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                    if (model.cachedResults && !model.samples)
                        TextButton(model::retrySearch, enabled = !model.searching) { Text("刷新") }
                    TextButton(onClick = model::resetSearch) { Text("收起") }
                }
                if (model.cachedResults && !model.samples) Muted("缓存于 " + timeText(model.cachedAt))
                if (model.searching) LoadingLine("正在搜索…")
            }
            val problem = model.problem
            val status = searchNotice(model.searching, problem, result)
            if (status == SearchNotice.ERROR && problem != null) item {
                val redirect = (problem as? MirrorProblem)?.redirect
                val detail = redirect?.labelFor(model.registry) ?: problem.hint
                val hint = if (result?.books?.isNotEmpty() == true) detail + "\n下方为上次搜索结果。" else detail
                Notice("搜索遇到问题", hint) {
                    if (redirect != null) MirrorActions(model, redirect)
                    TextButton(onClick = model::retrySearch) { Text("重试") }
                    if (problem.account != null) TextButton(onClick = { model.openLogin() }) {
                        Text(when (problem.account) {
                            SIGN_IN -> "重新登录"
                            ACCESS_DENIED -> "查看站点"
                            else -> "去验证"
                        })
                    } else TextButton(onClick = { model.settingsPage = SettingsSection.ACCOUNT }) { Text("检查账号") }
                }
            }
            if (status == SearchNotice.INCOMPLETE) item {
                Notice("结果尚未载入完整", "已保留当前版本和筛选条件。") {
                    TextButton(onClick = model::retrySearch) { Text("重新加载") }
                }
            }
            if (status == SearchNotice.EMPTY) item {
                if (request.page > 1) {
                    Notice("第 ${request.page} 页没有更多结果", "已保留原搜索条件，可返回上一页继续浏览。") {
                        TextButton(onClick = model::retrySearch) { Text("重新加载本页") }
                    }
                } else if (filters.canClearAndRetry(request, model.input, model.samples)) {
                    Notice("没有匹配的书籍") {
                        TextButton({ model.filterSearch(SearchFilters()) }) { Text("清除筛选并重试") }
                    }
                } else Notice("没有匹配的书籍", "试试更短的关键词。")
            }
            if (result == null && request.page > 1) item {
                TextButton(model::previousPage) { Text("返回上一页") }
            }
            if (result != null) {
                items(result.books, key = { it.id }) { book ->
                    val entry = lookup[book.id]
                    BookRow(book, entry, model.preparing?.id == book.id,
                        onDetail = { model.selected = book }, onAction = {
                            when (entry?.status) {
                                Status.SAVED -> model.selected = book
                                Status.RUNNING, Status.WAITING -> model.visitDownloads()
                                else -> download(book)
                            }
                        }, bookmark = if (book.sample) null else { { LaterButton(model, book) } })
                }
                if (result.next != null || request.page > 1) item {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        TextButton(onClick = model::previousPage,
                            enabled = request.page > 1) { Text("上一页") }
                        TextButton(onClick = { model.search(request.copy(page = request.page + 1, pageLink = result.next), model.samples) },
                            enabled = result.next != null && !model.searching) { Text("下一页") }
                    }
                }
            }
        }
    }
}

@Composable
private fun SamplePanel(model: LibraryModel, books: List<Book>, rows: List<Entry>, preview: (Book) -> Unit, open: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Text("离线样书", Modifier.weight(1f).clickable(onClick = open), fontWeight = FontWeight.SemiBold)
        TextButton(onClick = open) { Text("查看全部", fontSize = 13.sp) }
        SampleDeleteButton(model, books, rows) {}
    }
    books.forEach { book ->
        Row(Modifier.fillMaxWidth().clickable { preview(book) }.padding(vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Cover(book, listCover)
            Column(Modifier.weight(1f).padding(horizontal = bookTextGap)) {
                BookListTitle(book.title)
                BookListMeta("${book.author} · ${book.format}")
            }
            Text("预览", color = palette.primary, fontSize = 13.sp, modifier = Modifier.padding(end = 8.dp))
        }
        HorizontalDivider(thickness = .5.dp, color = palette.outlineVariant)
    }
}

@Composable
private fun PaintedCover(title: String, index: Int) {
    val paper = listOf(0xFFE1E7D7, 0xFFF4E4C9, 0xFFFFE2D9, 0xFFD9ECF0, 0xFFE0E1F0, 0xFFEAE2D0)[index].let { Color(it) }
    val ink = listOf(0xFF22555F, 0xFF79512E, 0xFF843E4D, 0xFF1E546B, 0xFF40476A, 0xFF4E5439)[index].let { Color(it) }
    BoxWithConstraints(Modifier.fillMaxSize().background(paper)) {
        Canvas(Modifier.fillMaxSize()) {
            val w = size.width
            val h = size.height
            drawCircle(Color(0xFFD37757), w * .108f, Offset(.69f * w, .49f * h))
            for (i in 0..2) {
                val y = (.55f + i * .13f) * h
                val ridge = Path().apply {
                    moveTo(0f, y)
                    cubicTo(w * .22f, y - h * .27f, w * .64f, y + h * .29f, w, y - h * .04f)
                    lineTo(w, h)
                    lineTo(0f, h)
                    close()
                }
                drawPath(ridge, ink.copy(alpha = .28f + i * .23f))
            }
            drawRect(Brush.horizontalGradient(listOf(Color.Black.copy(.16f), Color.Transparent), endX = w * .11f))
        }
        // The lettering is part of the jacket. The enclosing book supplies the full accessible title.
        val type = with(androidx.compose.ui.platform.LocalDensity.current) {
            (maxWidth * .15f).coerceIn(7.dp, 16.dp).toSp()
        }
        Text(title, Modifier.padding(start = maxWidth * .08f, top = maxHeight * .07f, end = maxWidth * .05f),
            fontWeight = FontWeight.Bold, fontSize = type, lineHeight = type * 1.18f,
            color = ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun Cover(book: Book, modifier: Modifier, image: Any? = book.cover.takeIf { it.isNotBlank() }) {
    val ink = LocalPaper.current
    val strong = LocalStrongCovers.current
    val filter = remember(ink, strong) {
        if (ink) ColorFilter.colorMatrix(ColorMatrix().apply {
            setToSaturation(0f)
            if (strong) for (channel in 0..2) {
                for (index in 0..2) this[channel, index] = this[channel, index] * 1.35f
                this[channel, 4] = -44.625f
            }
        }) else null
    }
    Box(modifier.clip(RoundedCornerShape(3.dp)).clearAndSetSemantics {}
        .then(if (ink) Modifier.border(1.dp, Color.Black, RoundedCornerShape(3.dp)) else Modifier)) {
        val index = if (book.sample) ((book.id.substringAfterLast('/').toIntOrNull() ?: 1) - 1).mod(6)
            else book.title.hashCode().mod(6)
        var loaded by remember(image) { mutableStateOf(false) }
        if (!loaded && ink) {
            BoxWithConstraints(Modifier.fillMaxSize().background(Color.White)) {
                val size = with(androidx.compose.ui.platform.LocalDensity.current) {
                    (maxWidth * .16f).coerceIn(7.dp, 17.dp).toSp()
                }
                Text(book.title, Modifier.padding(maxWidth * .08f), fontSize = size, fontWeight = FontWeight.Bold,
                    color = Color.Black, lineHeight = size * 1.25f, maxLines = 4, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(maxHeight * .09f).background(Color.Black))
            }
        } else if (!loaded) PaintedCover(book.title, index)
        if (image != null) {
            AsyncImage(image, null, Modifier.fillMaxSize()
                .then(if (loaded) Modifier.background(palette.surfaceContainer) else Modifier),
                onSuccess = { loaded = true }, onError = { loaded = false },
                colorFilter = filter, contentScale = ContentScale.Fit)
        }
    }
}

@Composable
fun BookRow(book: Book, entry: Entry?, busy: Boolean, onDetail: () -> Unit, onAction: () -> Unit,
            bookmark: (@Composable () -> Unit)? = null) {
    val status = entry?.status
    Row(Modifier.fillMaxWidth().clip(panelShape).background(palette.surface).clickable(onClick = onDetail)
        .padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Cover(book, listCover)
        Column(Modifier.padding(start = bookTextGap).weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            BookListTitle(book.title)
            BookListMeta(listOf(book.author, book.year).filter(String::isNotBlank).joinToString(" · ").ifBlank { "作者未知" })
            Row(verticalAlignment = Alignment.CenterVertically) {
                BookListMeta(listOf(book.format, book.language, book.size).filter(String::isNotBlank).joinToString(" · "),
                    Modifier.weight(1f), lines = 2)
                bookmark?.invoke()
                if (book.format in formats) {
                    val label = when {
                        busy -> "准备中"
                        entry?.status == Status.SAVED -> localCopyLabel(localCopyReadable(entry))
                        status == Status.RUNNING || status == Status.WAITING -> "已入队"
                        else -> "下载"
                    }
                    FilledTonalButton(onClick = onAction, enabled = !busy, contentPadding = PaddingValues(13.dp, 5.dp)) {
                        Text(label, fontSize = 13.sp)
                    }
                }
            }
        }
    }
}

@Composable
internal fun LaterButton(model: LibraryModel, book: Book) {
    val saved = book.id in model.later.books
    IconButton({ model.message(model.later.toggle(book)) }, enabled = model.later.ready) {
        Icon(if (saved) Icons.Default.Favorite else Icons.Default.FavoriteBorder,
            if (saved) "取消收藏" else "收藏到稍后下载", Modifier.size(19.dp))
    }
}

@Composable
internal fun LaterDialog(model: LibraryModel, rows: List<Entry>, close: () -> Unit) {
    val saved = remember(rows) { rows.associateBy { it.book.id } }
    val books = model.later.books.values.toList()
    androidx.compose.ui.window.Dialog(onDismissRequest = close,
        properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize().systemBarsPadding(), color = palette.background) {
            Column(Modifier.padding(horizontal = 14.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("稍后下载 · " + books.size, Modifier.weight(1f), fontWeight = FontWeight.Bold)
                    TextButton(close) { Text("关闭") }
                }
                if (books.isEmpty()) Muted("点搜索结果中的爱心，收藏到这里。")
                LazyColumn(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    items(books, key = { it.id }) { book ->
                        val entry = saved[book.id]
                        val local = entry?.takeIf { it.status == Status.SAVED }
                        val stale = local == null && originOf(book.url) != model.site
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f).clickable {
                                close()
                                if (stale) model.findAgain(book) else model.selected = entry?.book ?: book
                            }.padding(vertical = 10.dp)) {
                                Text(book.title, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                Muted(listOf(book.author, book.format, book.year).filter { it.isNotBlank() }.joinToString(" · "))
                                Text(when { local != null -> localCopyLabel(localCopyReadable(local)); stale -> "来自其他站点 · 按书名重新搜索"
                                    else -> "查看详情" }, color = palette.primary, fontSize = 13.sp)
                            }
                            LaterButton(model, book)
                        }
                        HorizontalDivider()
                    }
                }
            }
        }
    }
}
