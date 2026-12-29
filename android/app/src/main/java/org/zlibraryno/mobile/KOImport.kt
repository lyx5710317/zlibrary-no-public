package org.zlibraryno.mobile

import android.content.Intent
import android.net.Uri
import androidx.core.net.toUri
import android.util.AtomicFile
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import androidx.core.content.edit
import org.json.JSONObject
import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.io.File

private val koLock = Mutex()

private fun LibraryApp.recordFile(digest: String): AtomicFile {
    require(davHash.matches(digest))
    return AtomicFile(File(filesDir, "ko-reading/$digest.json"))
}

private fun AtomicFile.loadKO(): KORecords {
    val data = try { JSONObject(openRead().bufferedReader().use { it.readText() }) }
        catch (_: java.io.FileNotFoundException) { return KORecords() }
    val points = data.getJSONArray("progress")
    val notes = data.getJSONArray("notes")
    return KORecords(List(points.length()) { points.getInt(it) }, List(notes.length()) {
        val n = notes.getJSONArray(it)
        KONote(n.getString(0), n.getString(1), n.getString(2), n.getString(3), n.getString(4), n.getString(5))
    })
}

private suspend fun LibraryApp.mergeKO(digest: String, record: KORecords): KORecords = koLock.withLock {
    val file = recordFile(digest)
    val before = file.loadKO()
    val result = before.merge(record)
    if (before == result) return@withLock before
    val bytes = result.asDocument().toString().toByteArray()
    require(bytes.size <= koRecordLimit)
    val output = file.startWrite()
    try { output.write(bytes); file.finishWrite(output) }
    catch (e: Exception) { file.failWrite(output); throw e }
    result
}

private suspend fun LibraryApp.koRecord(uri: Uri, filename: String): KORecords {
    val data = ByteArrayOutputStream()
    requireNotNull(contentResolver.openInputStream(uri)).use { stream ->
        copyStream(stream, data) { if (it > 4194304) throw Problem("阅读记录超过 4 MiB") }
    }
    return parseKORecords(data.toByteArray().decodeToString(throwOnInvalidSequence = true), filename)
}

// Only reopen the last folder the user explicitly imported from or sent this book to.
internal fun LibraryApp.rememberKOSource(digest: String, parent: Uri, filename: String) {
    require(davHash.matches(digest))
    prefs.edit { putString("ko.source.$digest", JSONArray(listOf(parent.toString(), filename)).toString()) }
}

private suspend fun LibraryApp.readLatestKO(digest: String): KORecords? {
    val origin = prefs.getString("ko.source.$digest", null) ?: return null
    val source = JSONArray(origin)
    val dir = source.getString(0).toUri()
    val name = source.getString(1)
    val entries = koFiles(dir)
    val book = entries.singleOrNull { !it.folder && it.name == name } ?: throw Problem("原书已移走，请重新导入目录")
    val folder = entries.singleOrNull { it.folder && it.name == name.substringBeforeLast('.') + ".sdr" } ?: return null
    val file = koFiles(folder.uri).singleOrNull {
        !it.folder && it.name == "metadata." + name.substringAfterLast('.').lowercase() + ".lua"
    } ?: return null
    val record = koRecord(file.uri, name)
    if (koHash(book.uri) != digest) throw Problem("目录中的原书已变化，未合并记录")
    return mergeKO(digest, record)
}

private suspend fun LibraryApp.importKOFolder(tree: Uri): String = withContext(Dispatchers.IO) {
    contentResolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION)
    val pending = ArrayDeque<Uri>()
    val visited = mutableSetOf<Uri>()
    pending.add(treeRoot(tree))
    var added = 0
    var repeated = 0
    var reading = 0
    var failed = 0
    while (pending.isNotEmpty()) {
        ensureActive()
        val dir = pending.removeLast()
        if (!visited.add(dir)) continue
        if (visited.size > 2000) throw Problem("子目录过多，请选择更小的书籍目录")
        val files = try { koFiles(dir) } catch (_: Exception) { failed++; continue }
        val sidecars = files.filter { it.folder && it.name.endsWith(".sdr") }.associateBy { it.name }
        for (file in files) {
            ensureActive()
            if (file.name.startsWith('.')) continue
            if (file.folder) {
                if (!file.name.endsWith(".sdr")) pending.add(file.uri)
                continue
            }
            val format = file.name.substringAfterLast('.', "").uppercase()
            if (format !in davFormats) continue
            try {
                val result = importDocument(file.uri, fromTree = true)
                if (result.duplicate) repeated++ else added++
                rememberKOSource(result.digest, dir, file.name)
                val side = sidecars[file.name.substringBeforeLast('.') + ".sdr"] ?: continue
                val metadata = koFiles(side.uri).singleOrNull {
                    !it.folder && it.name == "metadata.${format.lowercase()}.lua"
                } ?: continue
                mergeKO(result.digest, koRecord(metadata.uri, file.name))
                reading++
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { failed++ }
        }
    }
    importSummary(added, repeated, reading, failed)
}

internal fun importSummary(added: Int, repeated: Int, reading: Int, failed: Int): String =
    buildList {
        if (added > 0) add("新增 $added 本")
        if (repeated > 0) add("重复 $repeated 本")
        if (reading > 0) add("阅读记录 $reading 本")
        if (failed > 0) add("失败 $failed 项")
    }.joinToString(" · ").ifEmpty { "未找到可导入的书籍" }

@Composable
private fun ImportOption(icon: Int, title: String, detail: String? = null, enabled: Boolean, choose: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(enabled = enabled, role = Role.Button, onClick = choose)
        .heightIn(min = 62.dp).padding(horizontal = 22.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Icon(painterResource(icon), null, Modifier.size(22.dp), tint = palette.primary)
        Column(Modifier.weight(1f).padding(horizontal = 14.dp)) {
            Text(title, fontWeight = FontWeight.Medium)
            if (detail != null) Muted(detail)
        }
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = palette.onSurfaceVariant)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun rememberKOImport(model: LibraryModel, importFile: () -> Unit): () -> Unit {
    var visible by remember { mutableStateOf(false) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null && model.canManageBooks) model.viewModelScope.launch {
            model.importing = true
            try { model.message(model.app.importKOFolder(uri)) }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) { model.message((e as? Problem)?.hint ?: "请选择可长期读取的 KOReader 书籍目录") }
            finally { model.importing = false }
        }
    }
    if (visible) ModalBottomSheet(
        onDismissRequest = { visible = false },
        containerColor = palette.surface,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
            Text("导入书籍", Modifier.padding(horizontal = 22.dp, vertical = 6.dp),
                style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
            ImportOption(R.drawable.ic_document, "本地文件", enabled = !model.importing && !model.deleting) {
                visible = false
                importFile()
            }
            ImportOption(R.drawable.ic_folder, "KOReader 目录", "同时导入阅读记录", model.canManageBooks) {
                visible = false
                picker.openDocuments(null, model)
            }
            HorizontalDivider(color = palette.outlineVariant)
            TextButton({ visible = false }, Modifier.fillMaxWidth().heightIn(min = 54.dp)) { Text("取消") }
        }
    }
    return { visible = true }
}

@Composable
private fun KOProgressMenu(values: List<Int>, selected: Int, enabled: Boolean, onSelect: (Int) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        OutlinedButton({ open = true }, enabled = enabled) {
            Text("历史进度 $selected%")
            Icon(Icons.Default.ArrowDropDown, null)
        }
        DropdownMenu(open, { open = false }) {
            values.forEach { value ->
                DropdownMenuItem(text = { Text("$value%") }, onClick = { onSelect(value); open = false })
            }
        }
    }
}

@Composable
internal fun KORecordDialog(model: LibraryModel, row: Entry, dismiss: () -> Unit) {
    val digest = row.bookDigest ?: return
    var data by remember(digest) { mutableStateOf(KORecords()) }
    var pending by remember(digest) { mutableStateOf<KORecords?>(null) }
    var busy by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf("") }
    var proposed by remember(digest) { mutableStateOf<ReadingPoint?>(null) }
    val scope = rememberCoroutineScope()
    val app = model.app
    val config = model.cloud.saved
    val account = config?.scope()
    val autoKey = "ko.auto.$digest"
    var automatic by remember(account, digest) { mutableStateOf(account != null && app.prefs.getString(autoKey, null) == account) }
    var compared by remember(account, digest) { mutableStateOf<RemotePoint?>(null) }
    var publish by remember(account, digest) { mutableStateOf<Int?>(null) }
    suspend fun exchange(upload: Boolean) {
        val target = account ?: return
        compared = null
        val network = app.davNetwork.state
        if (model.paper && config?.route == DavRoute.LAN && network.value.handle == null) {
            notice = "等待 Wi-Fi 恢复…"
            if (!network.awaitLocalNetwork()) throw Problem("Wi-Fi 未连接，请联网后重试。")
            notice = ""
        }
        val result = try {
            withContext(Dispatchers.IO) {
                val client = app.cloudClient(target)
                app.davNetwork.state.value.blocked(client.config.route)?.let { throw Problem(it) }
                client.exchangeKO(digest, upload) { app.mergeKO(digest, it) }
            }
        } catch (_: javax.net.ssl.SSLException) {
            throw Problem("证书验证失败，请核对网盘地址和指纹。")
        } catch (_: java.io.IOException) {
            throw Problem("同步中断，已保留本机记录。请重试。")
        }
        data = result.data
        compared = result.position
        notice = when {
            !upload -> "已读取，未上传。"
            result.sent -> "已双向合并。"
            else -> "记录已一致。"
        }
    }
    fun work(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        scope.launch {
            notice = ""
            try { block() }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                compared = null
                notice = (e as? Problem)?.hint ?: "操作失败，请检查文件或连接。"
            }
            finally { busy = false }
        }
    }
    val linked = app.prefs.contains("ko.source.$digest")
    fun refresh() = work {
        data = withContext(Dispatchers.IO) { koLock.withLock { app.recordFile(digest).loadKO() } }
        if (linked) {
            try {
                val latest = withContext(Dispatchers.IO) { app.readLatestKO(digest) }
                if (latest != null) {
                    val added = latest.notes.size - data.notes.size
                    data = latest
                    notice = if (added > 0) "已新增 $added 条记录" else "已核对本地记录"
                } else notice = "未找到记录，请先在 KOReader 关闭本书。"
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                notice = (e as? Problem)?.hint ?: "目录不可读，已保留原记录。"
                return@work
            }
        }
        if (automatic) exchange(true)
    }
    LaunchedEffect(digest) { refresh() }
    val export = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/markdown")) { uri ->
        if (uri != null) work {
            try {
                withContext(Dispatchers.IO) {
                    val md = data.markdown(row.book.title, row.book.author)
                    requireNotNull(app.contentResolver.openOutputStream(uri, "wt")).bufferedWriter().use { it.write(md) }
                }
                notice = "已导出 Markdown"
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { notice = "导出失败，请检查空间和保存位置。" }
        }
    }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) work {
            val source = app.inspect(row)
            require(source.digest == digest)
            pending = withContext(Dispatchers.IO) { app.koRecord(uri, source.name) }
        }
    }
    val local = model.reading.load(digest)
    var expanded by remember(account, digest) { mutableStateOf(false) }
    var selected by remember(digest) { mutableStateOf<Int?>(null) }
    val point = (selected ?: local?.percent)?.takeIf { it in data.progress } ?: data.progress.lastOrNull()
    AlertDialog(dismiss, containerColor = palette.surface, title = { Text("KOReader 阅读记录", style = MaterialTheme.typography.titleMedium, color = palette.onSurface) }, text = {
        LazyColumn(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item {
                Text(row.book.title, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.titleMedium, color = palette.onSurface)
                Muted("${data.notes.size} 条记录 · 本机 " + (local?.summary ?: "未设置"))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton({ picker.openDocuments(arrayOf("*/*"), model) { notice = it } }, enabled = !busy) { Text("导入记录…") }
                    if (linked) TextButton({ refresh() }, enabled = !busy) { Text("刷新记录") }
                    TextButton({ export.openDocuments(fileName(row.book).substringBeforeLast('.') + " - KOReader.md", model) { notice = it } },
                        enabled = !busy && (data.notes.isNotEmpty() || data.progress.isNotEmpty())) { Text("导出 Markdown…") }
                }
                if (busy) LoadingLine()
                if (notice.isNotBlank()) Muted(notice)
            }
            if (point != null) item {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    KOProgressMenu(data.progress, point, !busy) { selected = it }
                    TextButton({ proposed = ReadingPoint(point, "KOReader") },
                        enabled = !busy && local?.percent != point) { Text("本机采用") }
                }
            }
            if (config != null) item {
                HorizontalDivider()
                TextButton({ expanded = !expanded }, modifier = Modifier.fillMaxWidth()) {
                    Text(if (automatic) "WebDAV · 自动合并" else "WebDAV", Modifier.weight(1f))
                    Icon(if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
                        if (expanded) "收起同步设置" else "展开同步设置")
                }
                if (expanded) {
                    Muted(config.root().let { it.host + it.encodedPath })
                    FlowRow {
                        TextButton({ work { exchange(false) } }, enabled = !busy) { Text("从网盘读取") }
                        TextButton({ work { exchange(true) } }, enabled = !busy) { Text("双向合并") }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(automatic, { enabled ->
                            app.prefs.edit { putString(autoKey, if (enabled) account else null) }
                            automatic = enabled
                            if (enabled) work { exchange(true) }
                        }, enabled = !busy)
                        Text("本书自动合并")
                    }
                    Muted("合并上传批注、书签和历史进度。续读位置另设。")
                }
                compared?.let { remote ->
                    Muted("网盘续读 · " + (remote.point?.summary ?: "未设置"))
                    FlowRow {
                        if (remote.point != null && remote.point.canAdoptOver(local)) {
                            TextButton({ proposed = remote.point }, enabled = !busy) { Text("采用网盘进度") }
                        }
                        if (expanded && point != null && remote.point?.percent != point) {
                            TextButton({ publish = point }, enabled = !busy) { Text("网盘续读设为 $point%") }
                        }
                    }
                }
            }
            items(data.notes) { item ->
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    HorizontalDivider()
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Surface(color = palette.secondaryContainer, shape = MaterialTheme.shapes.extraSmall) {
                            Text(item.kind, Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                style = MaterialTheme.typography.labelMedium, color = palette.onSecondaryContainer)
                        }
                        if (item.location.isNotEmpty()) Muted(item.location)
                    }
                    if (item.text.isNotEmpty()) Text(item.text, color = palette.onSurface)
                    if (item.note.isNotEmpty()) Text("笔记 · " + item.note, color = palette.primary)
                }
            }
        }
    }, confirmButton = { TextButton(dismiss) { Text("关闭") } })
    pending?.let { record ->
        AlertDialog({ pending = null }, title = { Text("合并到当前书籍？") },
            text = { Text("《${row.book.title}》 · ${record.notes.size} 条记录。保留已有进度。") },
            confirmButton = { TextButton({
                pending = null
                work {
                    val before = data.notes.size
                    data = withContext(Dispatchers.IO) { app.mergeKO(digest, record) }
                    val added = data.notes.size - before
                    notice = if (added > 0) "已新增 $added 条记录" else "记录已合并"
                    if (automatic) exchange(true)
                }
            }) { Text("合并") } },
            dismissButton = { TextButton({ pending = null }) { Text("取消") } })
    }
    publish?.let { point ->
        val previous = compared ?: return@let
        AlertDialog({ publish = null }, title = { Text("网盘续读设为 $point%？") },
            text = { Text("当前网盘进度 · " + (previous.point?.summary ?: "未设置") + "。采用后按百分比定位。") },
            confirmButton = { TextButton({
                publish = null
                work {
                    compared = withContext(Dispatchers.IO) {
                        app.cloudClient(requireNotNull(account)).publishPoint(digest, previous, ReadingPoint(point, "KOReader"))
                    }
                    notice = "网盘进度已更新。"
                }
            }) { Text("更新网盘") } },
            dismissButton = { TextButton({ publish = null }) { Text("取消") } })
    }
    proposed?.let { point ->
        AlertDialog({ proposed = null }, title = { Text("本机采用 ${point.percent}%？") },
            text = { Text(if (point.block != null) "仅替换本机阅读位置。" else "仅替换本机进度，按百分比近似定位。") },
            confirmButton = { TextButton({
                model.reading.save(digest, point)
                notice = "本机进度已更新。"
                proposed = null
            }) { Text("采用") } },
            dismissButton = { TextButton({ proposed = null }) { Text("保留本机") } })
    }
}
