package org.zlibraryno.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

internal enum class ReaderPanel(val label: String) {
    CHAPTERS("目录"), BOOKMARKS("书签"), SEARCH("搜索"), TYPE("排版"), PROGRESS("进度")
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReaderSheet(panel: ReaderPanel, dismiss: () -> Unit, content: @Composable () -> Unit) {
    val paper = LocalPaper.current
    val body: @Composable () -> Unit = {
        val height = if (panel == ReaderPanel.TYPE) Modifier.wrapContentHeight() else Modifier.fillMaxHeight(.78f)
        Column(Modifier.fillMaxWidth().then(height).imePadding().padding(horizontal = 18.dp)) {
            Row(Modifier.fillMaxWidth().padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(if (panel == ReaderPanel.SEARCH) "书内搜索" else panel.label, Modifier.weight(1f),
                    fontWeight = FontWeight.Bold, fontSize = 18.sp)
                TextButton(dismiss) { Text("完成") }
            }
            content()
        }
    }
    if (paper) {
        // Keep the ink panel stationary rather than replaying a sheet transition on every turn.
        Dialog(dismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            val window = (LocalView.current.parent as? DialogWindowProvider)?.window
            DisposableEffect(window) {
                window?.setWindowAnimations(0)
                window?.setDimAmount(0f)
                onDispose { }
            }
            Surface(Modifier.padding(12.dp).widthIn(max = 580.dp).border(1.dp, palette.onSurface),
                color = palette.surface, content = body)
        }
    } else {
        ModalBottomSheet(onDismissRequest = dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            containerColor = palette.surface, dragHandle = null) { body() }
    }
}

internal fun readerOptionColumns(width: Float, textSize: Float, labels: List<String>): Int {
    val minimum = maxOf(48f, textSize * labels.maxOf { it.length } + 12f)
    val fit = ((width + 6) / (minimum + 6)).toInt().coerceIn(1, labels.size)
    // Split five themes 3 + 2, instead of leaving one on its own.
    val rows = (labels.size + fit - 1) / fit
    return (labels.size + rows - 1) / rows
}

internal fun compactReaderTools(width: Float, paged: Boolean, textSize: Float): Boolean {
    val arrows = if (paged) 96f else 0f
    return width - arrows < 4 * maxOf(60f, textSize * 2 + 20)
}

@Composable
private fun Options(labels: List<String>, selected: Int, change: (Int) -> Unit) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val textSize = with(LocalDensity.current) { 13.sp.toDp().value }
        val columns = readerOptionColumns(maxWidth.value, textSize, labels)
        Column(Modifier.fillMaxWidth().selectableGroup(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            labels.chunked(columns).forEachIndexed { row, items ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    items.forEachIndexed { col, label ->
                        val i = row * columns + col
                        val active = i == selected
                        Box(Modifier.weight(1f).heightIn(min = 48.dp)
                            .background(if (active) palette.primary else palette.surfaceContainer, RoundedCornerShape(10.dp))
                            .selectable(active, role = Role.RadioButton, onClick = { change(i) }),
                            contentAlignment = Alignment.Center) {
                            Text(label, color = if (active) palette.onPrimary else palette.onSurface, fontSize = 13.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Stepper(label: String, value: Int, limits: IntRange, step: Int, change: (Int) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f), fontSize = 15.sp)
        IconButton({ change(maxOf(limits.first, value - step)) }, enabled = value > limits.first,
            modifier = Modifier.semantics { contentDescription = "减小" + label }) { Text("−", fontSize = 21.sp) }
        Box(Modifier.widthIn(min = 42.dp), contentAlignment = Alignment.Center) {
            Text(value.toString(), fontWeight = FontWeight.SemiBold)
        }
        IconButton({ change(minOf(limits.last, value + step)) }, enabled = value < limits.last,
            modifier = Modifier.semantics { contentDescription = "增大" + label }) { Text("+", fontSize = 21.sp) }
    }
}

@Composable
internal fun TypographyControls(style: ReaderStyle, appPaper: Boolean, change: (ReaderStyle) -> Unit) {
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 14.dp)) {
        Options(ReaderTheme.entries.map { it.label }, style.theme.ordinal) {
            change(style.copy(theme = ReaderTheme.entries[it]))
        }
        Spacer(Modifier.height(10.dp))
        Options(listOf("上下滚动", "左右翻页"), if (style.paged(appPaper)) 1 else 0) {
            change(style.copy(pages = it == 1))
        }
        Spacer(Modifier.height(8.dp))
        Muted("轻点左右两侧翻屏，点中央进入或退出全屏。")
        Stepper("字号", style.size, 14..32, 1) { change(style.copy(size = it)) }
        Stepper("行距", style.leading, 4..20, 1) { change(style.copy(leading = it)) }
        Stepper("段距", style.gap, 0..24, 2) { change(style.copy(gap = it)) }
        Stepper("页边距", style.margin, 8..40, 2) { change(style.copy(margin = it)) }
        if (style.paged(appPaper)) {
            SettingSwitch("宽屏时自动双页", style.widePages, { change(style.copy(widePages = it)) })
        }
        HorizontalDivider()
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Box(Modifier.heightIn(min = 48.dp), contentAlignment = Alignment.CenterStart) {
                Text("排版自动保存", fontSize = 13.sp, color = palette.onSurfaceVariant)
            }
            TextButton({ change(ReaderStyle()) }) { Text("恢复默认排版") }
        }
    }
}

@Composable
internal fun Chapters(doc: ReaderDocument, point: ReadingPoint?, go: (ReadingPoint) -> Unit) {
    if (doc.chapters.isEmpty()) {
        Muted("未识别到章节。可使用书签、书内搜索或阅读进度跳转。")
        return
    }
    val current = doc.chapter(point)
    val state = rememberLazyListState((current - 1).coerceAtLeast(0))
    LazyColumn(state = state) {
        itemsIndexed(doc.chapters) { index, chapter ->
            val active = index == current
            Row(Modifier.fillMaxWidth().heightIn(min = 54.dp)
                .clickable { go(doc.point(chapter.block, chapter.offset)) }.padding(vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text(chapter.title, Modifier.weight(1f), fontSize = 16.sp,
                    color = if (active) palette.primary else palette.onSurface,
                    fontWeight = if (active) FontWeight.Bold else FontWeight.Normal)
                if (active) Text("当前", color = palette.primary, fontSize = 12.sp)
            }
            HorizontalDivider()
        }
    }
}

@Composable
private fun LocationRow(doc: ReaderDocument, point: ReadingPoint, go: () -> Unit, remove: (() -> Unit)? = null) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).clickable(onClick = go).padding(vertical = 11.dp)) {
            val heading = doc.chapters.getOrNull(doc.chapter(point))?.title ?: point.label
            Text(point.percent.toString() + "% · " + heading, fontSize = 12.sp, lineHeight = 18.sp,
                color = palette.primary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(doc.excerpt(point), fontSize = 15.sp, lineHeight = 22.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (remove != null) IconButton(remove) { Icon(Icons.Default.Close, "删除书签", Modifier.size(19.dp)) }
    }
    HorizontalDivider()
}

@Composable
internal fun Bookmarks(doc: ReaderDocument, point: ReadingPoint?, digest: String, prefs: ReaderPreferences,
                       go: (ReadingPoint) -> Unit) {
    var marks by remember(digest) {
        mutableStateOf(prefs.bookmarks(digest).filter { it.block in doc.blocks.indices }.map(doc::locate))
    }
    val here = doc.locate(point)
    val marked = marks.any { it.block == here.block && it.offset == here.offset }
    fun update(next: List<ReadingPoint>) {
        marks = next
        prefs.save(digest, next)
    }
    OutlinedButton({ update((marks + here).sortedBy(doc::absolute)) }, Modifier.fillMaxWidth(),
        enabled = !marked && marks.size < maxBookmarks) {
        Text(when {
            marked -> "当前位置已有书签"
            marks.size >= maxBookmarks -> "已达本书书签上限"
            else -> "添加当前位置书签"
        })
    }
    if (marks.isEmpty()) Muted("书签保存在本机，点书签可返回对应段落。")
    LazyColumn {
        items(marks) { mark -> LocationRow(doc, mark, { go(mark) }) { update(marks - mark) } }
    }
}

@Composable
internal fun FindText(doc: ReaderDocument, query: String, change: (String) -> Unit, go: (ReaderHit) -> Unit) {
    val focus = LocalFocusManager.current
    OutlinedTextField(query, { change(it.take(100)) }, Modifier.fillMaxWidth(), singleLine = true,
        placeholder = { Text("输入书中关键词") }, keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
        trailingIcon = { if (query.isNotEmpty()) IconButton({ change("") }) { Icon(Icons.Default.Close, "清空关键词") } })
    val needle = query.trim()
    if (needle.isEmpty()) return
    var from by remember(needle) { mutableIntStateOf(0) }
    var hits by remember(needle) { mutableStateOf(emptyList<ReaderHit>()) }
    var more by remember(needle) { mutableStateOf(false) }
    var busy by remember(needle) { mutableStateOf(true) }
    LaunchedEffect(needle, from) {
        busy = true
        if (from == 0) delay(200)
        val matches = withContext(Dispatchers.Default) { doc.find(needle, from, 101) }
        hits = hits + matches.take(100)
        more = matches.size > 100
        busy = false
    }
    Spacer(Modifier.height(8.dp))
    Muted(when {
        busy -> "搜索中…"
        hits.isEmpty() -> "没有找到匹配的文字"
        more -> "已显示 " + hits.size + " 处匹配"
        else -> "找到 " + hits.size + " 处匹配"
    })
    key(needle) {
        LazyColumn {
            items(hits) { match -> LocationRow(doc, match.point, { go(match) }) }
            if (more) item {
                TextButton({
                    val last = hits.last()
                    from = doc.absolute(last.point) + last.length
                }, modifier = Modifier.fillMaxWidth(), enabled = !busy) { Text("查看更多") }
            }
        }
    }
}
