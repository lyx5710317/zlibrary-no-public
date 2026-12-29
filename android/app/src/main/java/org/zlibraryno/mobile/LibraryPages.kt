package org.zlibraryno.mobile

import android.content.ClipData
import android.text.format.Formatter
import androidx.core.app.NotificationManagerCompat
import android.content.Context
import android.content.Intent
import androidx.core.net.toUri
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

internal fun timeText(time: Long): String = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")
    .withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(time))

internal suspend fun openBook(context: Context, row: Entry, model: LibraryModel, choose: Boolean = false) {
    if (!choose && model.app.prefs.getBoolean("ko.default", false) && koIntent(context, row) != null) {
        openKOReader(context, row, model)
        return
    }
    val uri = row.uri?.toUri()
    val accessible = uri != null && withContext(Dispatchers.IO) {
        runCatching { context.contentResolver.openFileDescriptor(uri, "r")?.use { true } ?: false }.getOrDefault(false)
    }
    if (!accessible) {
        model.sharing.show(row)
        return
    }
    val type = mime(row.book.format)
    val action = Intent(Intent.ACTION_VIEW).setDataAndType(uri, type)
    action.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    action.clipData = ClipData.newRawUri(row.book.title, uri)
    try {
        context.startActivity(if (choose) Intent.createChooser(action, "选择阅读器") else action)
        model.opened(row, builtIn = false)
    } catch (_: android.content.ActivityNotFoundException) {
        if (!choose && row.canReadText) {
            model.readingBook = ReadingSession(row, fromShelf = model.page == Page.SHELF)
            model.message("未找到外部阅读器，已切换为纯文字阅读")
        } else model.message("未找到可用阅读器，请先安装或尝试传书")
    } catch (e: Exception) {
        model.message("没有可打开 ${row.book.format} 的应用，请尝试分享或安装阅读器")
    }
}

@Composable
internal fun cloudBlock(model: LibraryModel): String? {
    val config = model.cloud.saved ?: return "请先连接原 WebDAV 目录"
    val link by model.app.davNetwork.state.collectAsState()
    return link.blocked(config.route)
}

internal enum class DownloadFilter(val label: String) {
    ALL("全部"), ACTIVE("进行中"), ATTENTION("待处理"), SAVED("已保存");

    fun matches(status: Status) = when (this) {
        ALL -> true
        ACTIVE -> status == Status.RUNNING || status == Status.WAITING
        ATTENTION -> status == Status.FAILED || status == Status.PAUSED || status == Status.NETWORK_PAUSED
        SAVED -> status == Status.SAVED
    }
}

@Composable
fun TransferPage(model: LibraryModel, rows: List<Entry>, progress: Progress?, download: (Book) -> Unit,
                 requestNotifications: () -> Unit) {
    val history = model.sharing.history
    SectionTabs(listOf("下载任务", "传书记录"), if (history) 1 else 0) { model.sharing.history = it == 1 }
    if (history) {
        androidx.activity.compose.BackHandler { model.sharing.history = false }
        ShareHistory(model.sharing, rows)
        return
    }
    val current = model.preparing
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val filter = model.downloadFilter
    val jobs = remember(rows, current, model.archiveBefore) {
        rows.filter { it.book.url.isNotBlank() && it.book.id != current?.id &&
            (it.status != Status.SAVED || (it.downloaded ?: it.added) > model.archiveBefore) }
    }
    val failed = remember(jobs) { jobs.filter(Entry::canClearFailure) }
    var confirm by remember { mutableStateOf<List<Entry>?>(null) }
    confirm?.let { snapshot ->
        AlertDialog({ confirm = null }, title = { Text("移除 " + snapshot.size + " 条失败记录？") },
            text = { Text("已暂停的任务、需确认额度的记录、书库和原文件都会保留。") },
            confirmButton = { TextButton({ confirm = null; model.clearFailed(snapshot) }) { Text("移除记录") } },
            dismissButton = { TextButton({ confirm = null }) { Text("取消") } })
    }
    val visible = remember(jobs, filter) { jobs.filter { filter.matches(it.status) } }
    val preparing = current?.takeIf { filter.matches(Status.WAITING) }
    val cloudRetries = remember(visible) { visible.filter(Entry::canRetryCloud) }
    val networkPaused = cloudRetries.count { it.status == Status.NETWORK_PAUSED }
    val blocked = if (cloudRetries.isNotEmpty()) cloudBlock(model) else null
    val cloudActive = visible.count { it.book.cloud && DownloadFilter.ACTIVE.matches(it.status) }
    val waiting = remember(visible) { visible.filter { it.book.cloud && it.status == Status.WAITING }.map { it.book.id } }
    if (filter != DownloadFilter.ALL || jobs.isNotEmpty() || current != null || model.archiveBefore > 0) {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            DownloadFilter.entries.forEach { choice ->
                val count = jobs.count { choice.matches(it.status) } +
                    if (current != null && choice.matches(Status.WAITING)) 1 else 0
                if (count > 0 || choice == filter || choice == DownloadFilter.ALL)
                    FilterChip(selected = choice == filter, onClick = { model.filterDownloads(choice) },
                        label = { Text(choice.label + " " + count, fontSize = 13.sp) })
            }
            if (jobs.any { it.status == Status.SAVED }) TextButton({ model.archiveFinished(System.currentTimeMillis()) }) {
                Text("隐藏已完成")
            }
            if (model.archiveBefore > 0) TextButton({ model.archiveFinished(0) }) { Text("恢复已隐藏记录") }
            if (failed.isNotEmpty()) TextButton({ confirm = failed }) { Text("移除失败记录") }
        }
    }
    LazyColumn(Modifier.fillMaxSize(), state = model.downloadsList, contentPadding = PaddingValues(16.dp, 2.dp, 16.dp, 20.dp)) {
        if ((preparing != null || visible.any { DownloadFilter.ACTIVE.matches(it.status) }) &&
            !NotificationManagerCompat.from(context).areNotificationsEnabled()) item {
            Muted("系统通知已关闭，可在本页查看下载进度。")
        }
        if (preparing != null) item {
            Notice(preparing.title, "正在获取下载地址…") {
                TextButton(onClick = model::stopPreparing) { Text("取消") }
            }
        }
        if (cloudRetries.isNotEmpty() || cloudActive > 0) item {
            val summary = listOfNotNull(
                blocked ?: "本机网络已连接".takeIf { networkPaused > 0 },
                cloudActive.takeIf { it > 0 }?.let { "进行中或等待 $it 本" },
                cloudRetries.size.takeIf { it > 0 }?.let { "待继续 $it 本" }
            ).joinToString(" · ")
            Notice(if (networkPaused > 0 && cloudActive == 0) "网盘下载已暂停" else "网盘下载", summary) {
                if (cloudRetries.isNotEmpty()) FilledTonalButton(
                    onClick = {
                        requestNotifications()
                        model.cloud.retryDownloads(cloudRetries.asReversed(), model::message)
                        model.filterDownloads(DownloadFilter.ALL)
                    },
                    enabled = !model.cloud.busy && blocked == null
                ) { Text("继续未完成的下载") }
                if (waiting.isNotEmpty()) TextButton({ model.pauseWaiting(waiting) }) {
                    Text("暂停等待中的任务")
                }
            }
        }
        if (jobs.isEmpty() && current == null) item {
            Notice("暂无下载任务", "从搜索结果下载后，在这里查看进度。") {
                FilledTonalButton(onClick = { model.page = Page.SEARCH }) { Text("去搜索") }
            }
        } else if (visible.isEmpty() && preparing == null) item {
            Notice("当前分类没有任务", "切换到全部查看其他下载。") {
                TextButton({ model.filterDownloads(DownloadFilter.ALL) }) { Text("查看全部") }
            }
        }
        items(visible, key = { it.book.id }) { row ->
            val book = row.book
            val status = when (row.status) {
                Status.SAVED -> "已保存"
                Status.CANCELLED -> "已取消"
                Status.WAITING -> "等待下载"
                Status.FAILED -> "下载失败"
                Status.PAUSED -> "已暂停"
                Status.NETWORK_PAUSED -> if (blocked == null) "待继续" else "等待网络"
                Status.RUNNING -> "下载中"
            }
            Column(Modifier.fillMaxWidth().padding(vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Cover(book, Modifier.width(46.dp).aspectRatio(5f / 7f))
                    val details = if (row.status == Status.SAVED)
                        Modifier.clickable(onClickLabel = "查看详情") { model.selected = book } else Modifier
                    Column(Modifier.weight(1f).then(details).padding(start = 12.dp, end = 4.dp)) {
                        Text(book.title, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                        val source = if (book.cloud) " · 网盘" else if (book.opds) " · OPDS" else ""
                        Text("$status · ${book.format}$source", fontSize = 12.sp, lineHeight = 18.sp, color = palette.onSurfaceVariant)
                        if (row.status != Status.SAVED) Text(timeText(row.added), fontSize = 12.sp,
                            lineHeight = 17.sp, color = palette.onSurfaceVariant)
                    }
                    if (row.status == Status.SAVED) {
                        TextButton(onClick = {
                            if (model.preferText(row)) model.readingBook = ReadingSession(row, fromShelf = true)
                            else scope.launch { openBook(context, row, model) }
                        }, contentPadding = PaddingValues(4.dp)) { Text("阅读") }
                        TextButton(onClick = { model.sharing.show(row) }, contentPadding = PaddingValues(4.dp)) { Text("传书") }
                    }
                }
                if (progress?.id == book.id) {
                    if (progress.total > 0) {
                        val fraction = (progress.bytes.toFloat() / progress.total).coerceIn(0f, 1f)
                        LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
                        Muted(if (progress.bytes == progress.total) "正在校验并保存文件…"
                            else "${(fraction * 100).toInt()}% · ${Formatter.formatFileSize(context, progress.bytes)} / ${Formatter.formatFileSize(context, progress.total)}")
                    } else {
                        LoadingLine()
                        Muted(if (progress.bytes > 0) "已接收 ${Formatter.formatFileSize(context, progress.bytes)}" else "正在连接…")
                    }
                }
                if (progress?.id == book.id && progress.speed > 0 && progress.bytes != progress.total) {
                    val left = progress.secondsLeft
                    Muted(Formatter.formatFileSize(context, progress.speed) + "/秒" + when {
                        left == null -> ""
                        left < 60 -> " · 约剩 " + left + " 秒"
                        else -> " · 约剩 " + ((left - 1) / 60 + 1) + " 分钟"
                    })
                }
                if (row.status != Status.NETWORK_PAUSED && row.error.isNotBlank())
                    Text(row.error, fontSize = 14.sp,
                        color = if (row.status == Status.PAUSED) palette.onSurfaceVariant else palette.error)
                if (row.status != Status.SAVED) Row(Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    when (row.status) {
                        Status.RUNNING, Status.WAITING -> TextButton(onClick = { model.app.cancel(book.id) }) { Text("取消") }
                        else -> {
                            val viaPage = row.needsRetryConfirmation()
                            val oldSource = !book.cloud && !book.opds && !book.sample && originOf(book.url) != model.site
                            FilledTonalButton(onClick = { if (oldSource) model.findAgain(book) else download(book) },
                                enabled = when {
                                    book.cloud -> !model.cloud.busy && blocked == null
                                    book.opds -> !model.opds.queueing
                                    else -> current == null
                                }) {
                                Text(if (oldSource) "按书名重新查找" else if (viaPage) "网页重试" else if ((book.cloud || book.opds) &&
                                    (row.status == Status.PAUSED || row.status == Status.NETWORK_PAUSED)) "继续" else "重试")
                            }
                            if (book.opds) TextButton({ model.settingsPage = SettingsSection.OPDS }) { Text("OPDS 设置") }
                            else if (book.cloud) TextButton(onClick = { model.settingsPage = SettingsSection.WEBDAV }) { Text("同步设置") }
                            else if (row.httpStatus in listOf(401, 403, 517) && model.registry?.check(model.site) == SiteState.VERIFIED &&
                                originOf(book.url) == model.site) {
                                TextButton(onClick = { model.openLogin() }) {
                                    Text(if (row.httpStatus == 401) "重新登录" else "去验证")
                                }
                            } else if (!book.sample) TextButton(onClick = { model.settingsPage = SettingsSection.ACCOUNT }) { Text("账号与站点") }
                            TextButton(onClick = { model.removeTask(row) }) { Text("移除") }
                        }
                    }
                }
            }
            HorizontalDivider(color = palette.outlineVariant, thickness = .5.dp)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BookSheet(model: LibraryModel, book: Book, rows: List<Entry>, download: (Book) -> Unit, relink: () -> Unit) {
    val row = rows.firstOrNull { it.book.id == book.id }
    val versions = model.result?.books.orEmpty().filter {
        !book.opds && it.title.equals(book.title, true) && it.author == book.author && it.id != book.id
    }
    var expandedTitle by remember(book.id) { mutableStateOf(false) }
    ModalBottomSheet(onDismissRequest = { model.selected = null }, containerColor = palette.surface,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(22.dp, 4.dp, 22.dp, 28.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                Cover(book, Modifier.size(102.dp, 144.dp))
                Column(Modifier.padding(top = 12.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Text(book.title, fontSize = 19.sp, fontWeight = FontWeight.Bold, textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        maxLines = if (expandedTitle) Int.MAX_VALUE else 4, overflow = TextOverflow.Ellipsis)
                    if (book.title.length > 24) TextButton({ expandedTitle = !expandedTitle }) {
                        Text(if (expandedTitle) "收起书名" else "完整书名")
                    }
                    if (book.author.isNotBlank()) Muted(book.author)
                    Muted(listOf(book.format, book.language, book.year, book.size).filter(String::isNotBlank).joinToString(" · "))
                }
            }
            if (book.sample) Muted("离线样书 · 仅含原文节选")
            if (!book.sample && !book.opds && !book.cloud && book.laterCopy() != null) {
                TextButton({ model.message(model.later.toggle(book)) }) {
                    Text(if (book.id in model.later.books) "取消收藏" else "收藏到稍后下载")
                }
            }
            if (row?.status == Status.SAVED) {
                row.bookDigest?.let { digest ->
                    var menu by remember(digest) { mutableStateOf(false) }
                    val status = remember(row, model.reading.revision) { model.reading.state(row) }
                    Box {
                        TextButton({ menu = true }) {
                            Text("阅读状态 · " + status.label + if (model.reading.override(digest) == null) "（自动）" else "（手动）")
                        }
                        DropdownMenu(menu, { menu = false }) {
                            ReadingState.entries.forEach { state ->
                                DropdownMenuItem(text = { Text(if (state == ReadingState.ALL) "跟随阅读进度" else state.label) },
                                    onClick = { model.reading.mark(digest, state.takeUnless { it == ReadingState.ALL }); menu = false })
                            }
                        }
                    }
                }
                SavedBookActions(model, row, dismiss = { model.selected = null }, relink = relink)
            } else if (row?.status == Status.RUNNING || row?.status == Status.WAITING) {
                Button(onClick = model::visitDownloads) { Text("查看进度") }
            } else if (book.opds || book.format in formats) {
                Button(onClick = { download(book) }, Modifier.fillMaxWidth()) { Text("下载此版本") }
                if (book.sample) SampleDeleteButton(model, listOf(book), rows) { model.selected = null }
            } else Muted("支持下载 EPUB、PDF 和 TXT，请选择其他版本。")
            if (versions.isNotEmpty()) {
                Text("同名版本", fontWeight = FontWeight.SemiBold)
                versions.forEach { edition ->
                    OutlinedButton(onClick = { model.selected = edition }) {
                        Text(listOf(edition.format, edition.language, edition.year, edition.size)
                            .filter(String::isNotBlank).joinToString(" · ").ifBlank { "查看版本" })
                    }
                }
            }
        }
    }
}
