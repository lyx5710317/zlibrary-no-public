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

@Composable
internal fun DeleteDownload(model: LibraryModel, row: Entry, dismiss: () -> Unit) {
    if (!row.isAppDownload()) return
    var confirm by remember(row.uri) { mutableStateOf(false) }
    val ready = !model.deleting && !model.importing && !model.cloud.busy
    TextButton({ confirm = true }, enabled = ready) {
        Text("删除本机文件", color = palette.error)
    }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false },
        title = { Text("删除本机文件？") },
        text = { Text("将永久删除本机中的《" + row.book.title + "》及其书库记录。电脑和 WebDAV 上的副本会保留。") },
        confirmButton = { TextButton({
            confirm = false
            model.deleteLocal(row)
            dismiss()
        }, enabled = ready) { Text("确认删除", color = palette.error) } },
        dismissButton = { TextButton({ confirm = false }) { Text("取消") } })
}

internal fun timeText(time: Long): String = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")
    .withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(time))

internal suspend fun openBook(context: Context, row: Entry, model: LibraryModel, choose: Boolean = false) {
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

@Composable
fun TransferPage(model: LibraryModel, rows: List<Entry>, progress: Progress?, download: (Book) -> Unit) {
    val current = model.preparing
    val context = LocalContext.current
    var retry by remember { mutableStateOf<Book?>(null) }
    retry?.let { book ->
        AlertDialog(onDismissRequest = { retry = null }, title = { Text("通过网页重试？") },
            text = { Text("《${book.title.take(80)}》上次未取得文件。再次请求可能占用下载额度，请确认后继续。") },
            confirmButton = { TextButton({ retry = null; model.download(book, true) }) { Text("网页重试") } },
            dismissButton = { TextButton({ retry = null }) { Text("取消") } })
    }
    val jobs = rows.filter { it.book.url.isNotBlank() && it.book.id != current?.id }
    val cloudRetries = jobs.filter(Entry::canRetryCloud)
    val networkPaused = cloudRetries.count { it.status == Status.NETWORK_PAUSED }
    val blocked = if (cloudRetries.isNotEmpty()) cloudBlock(model) else null
    val cloudActive = jobs.count { it.book.cloud && it.status in listOf(Status.RUNNING, Status.WAITING) }
    LazyColumn(Modifier.fillMaxSize(), state = model.downloadsList, contentPadding = PaddingValues(16.dp, 2.dp, 16.dp, 20.dp)) {
        if ((current != null || jobs.any { it.status in listOf(Status.RUNNING, Status.WAITING) }) &&
            !NotificationManagerCompat.from(context).areNotificationsEnabled()) item {
            Muted("系统通知已关闭，可在本页查看下载进度。")
        }
        if (current != null) item {
            Notice(current.title, "正在获取下载地址…") {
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
                    onClick = { model.cloud.retryDownloads(cloudRetries.asReversed(), model::message) },
                    enabled = !model.cloud.busy && blocked == null
                ) { Text("继续未完成的下载") }
            }
        }
        if (jobs.isEmpty() && current == null) item {
            Notice("暂无下载任务", "在搜索结果中选好版本，点「下载」就能在这里查看进度。") {
                FilledTonalButton(onClick = { model.page = Page.SEARCH }) { Text("去搜索") }
            }
        }
        items(jobs, key = { it.book.id }) { row ->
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
                    Column(Modifier.weight(1f).padding(start = 12.dp, end = 4.dp)) {
                        Text(book.title, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                        val source = if (book.cloud) " · 网盘" else ""
                        Text("$status · ${book.format}$source", fontSize = 12.sp, lineHeight = 18.sp, color = palette.onSurfaceVariant)
                        if (row.status != Status.SAVED) Text(timeText(row.added), fontSize = 12.sp,
                            lineHeight = 17.sp, color = palette.onSurfaceVariant)
                    }
                    if (row.status == Status.SAVED) {
                        TextButton(onClick = { model.selected = book }, contentPadding = PaddingValues(4.dp)) { Text("详情") }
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
                if (row.status != Status.NETWORK_PAUSED && row.error.isNotBlank())
                    Text(row.error, fontSize = 14.sp, color = palette.error)
                if (row.status != Status.SAVED) Row(Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    when (row.status) {
                        Status.RUNNING, Status.WAITING -> TextButton(onClick = { model.app.cancel(book.id) }) { Text("取消") }
                        else -> {
                            val viaPage = row.error.contains("HTTP 513") && !book.sample && !book.cloud
                            FilledTonalButton(onClick = { if (viaPage) retry = book else download(book) },
                                enabled = if (book.cloud) !model.cloud.busy && blocked == null else current == null) {
                                Text(if (viaPage) "网页重试" else if (book.cloud &&
                                    (row.status == Status.PAUSED || row.status == Status.NETWORK_PAUSED)) "继续" else "重试")
                            }
                            if (book.cloud) TextButton(onClick = { model.cloud.settings = true }) { Text("同步设置") }
                            else TextButton(onClick = { model.settings = true }) { Text("账号与站点") }
                            TextButton(onClick = { model.remove(book.id) }) { Text("移除") }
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
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val versions = model.result?.books.orEmpty().filter {
        it.title.equals(book.title, true) && it.author == book.author && it.id != book.id
    }
    var expandedTitle by remember(book.id) { mutableStateOf(false) }
    var remove by remember(book.id) { mutableStateOf(false) }
    if (remove) AlertDialog(onDismissRequest = { remove = false }, title = { Text("从书库移除记录？") },
        text = { Text("原文件将保留在原来的位置，需要时可再次导入。") },
        confirmButton = { TextButton({ model.remove(book.id); model.selected = null }) { Text("移除记录") } },
        dismissButton = { TextButton({ remove = false }) { Text("取消") } })
    ModalBottomSheet(onDismissRequest = { model.selected = null }, containerColor = palette.surface,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(22.dp, 4.dp, 22.dp, 28.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Cover(book, Modifier.size(67.dp, 94.dp))
                Column(Modifier.padding(start = 16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(book.title, fontSize = 21.sp, fontWeight = FontWeight.Bold,
                        maxLines = if (expandedTitle) Int.MAX_VALUE else 4, overflow = TextOverflow.Ellipsis)
                    if (book.title.length > 24) TextButton({ expandedTitle = !expandedTitle }) {
                        Text(if (expandedTitle) "收起书名" else "完整书名")
                    }
                    if (book.author.isNotBlank()) Muted(book.author)
                    Muted(listOf(book.format, book.language, book.year, book.size).filter(String::isNotBlank).joinToString(" · "))
                }
            }
            if (book.sample) Muted("离线样书 · 仅含原文节选")
            if (row?.status == Status.SAVED) {
                Muted("来源　" + row.book.sourceLabel())
                row.opened?.let { Muted("最近打开　${timeText(it)}") }
                Muted("添加时间　${timeText(row.added)}")
                row.downloaded?.let { Muted("下载时间　${timeText(it)}") }
                fun launchFile(choose: Boolean = false) {
                    scope.launch {
                        openBook(context, row, model, choose)
                        model.selected = null
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Button(onClick = { launchFile() }, Modifier.weight(1f)) { Text("打开阅读") }
                    OutlinedButton(onClick = {
                        model.selected = null
                        model.sharing.show(row)
                    }, Modifier.weight(1f)) { Text("传书") }
                }
                model.sharing.last(row.book)?.let { record ->
                    RecordStatus(record, model.sharing)
                }
                ReadingActions(model, row) { model.selected = null }
                if (model.cloud.saved != null) OutlinedButton({
                    model.selected = null
                    model.cloud.requestUpload(row)
                }, Modifier.fillMaxWidth(), enabled = !model.cloud.busy) { Text("上传到 WebDAV") }
                else TextButton({ model.selected = null; model.cloud.settings = true }) { Text("连接 WebDAV 书库") }
                if (row.book.format == "EPUB") Muted("阅读器首次导入时，请按提示选择保存目录。若目录为空，可换阅读器再试。")
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    TextButton(onClick = { launchFile(true) }) { Text("换阅读器") }
                    TextButton(onClick = relink, enabled = !model.importing) { Text("重新关联文件") }
                }
                FlowRow {
                    TextButton(onClick = { remove = true }) { Text("移除记录，保留文件") }
                    DeleteDownload(model, row) { model.selected = null }
                }
            } else if (row?.status == Status.RUNNING || row?.status == Status.WAITING) {
                Button(onClick = { model.page = Page.TRANSFERS; model.selected = null }) { Text("查看进度") }
            } else if (book.format in formats) {
                Button(onClick = { download(book) }, Modifier.fillMaxWidth()) { Text("下载此版本") }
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
