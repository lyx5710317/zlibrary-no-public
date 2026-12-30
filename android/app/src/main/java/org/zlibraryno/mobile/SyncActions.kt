package org.zlibraryno.mobile

import androidx.compose.foundation.clickable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.ui.Alignment
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import javax.net.ssl.SSLException

@Composable
internal fun UploadDialog(cloud: CloudLibrary, entry: Entry) {
    fun dismiss() { if (!cloud.busy) cloud.uploadTarget = null }
    val config = cloud.saved ?: return
    AlertDialog(onDismissRequest = ::dismiss, title = { Text("上传到 WebDAV") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(entry.book.title, fontWeight = FontWeight.SemiBold)
            Muted(config.root().host + " · " + config.folder.trimEnd('/') + "/" + config.books)
            if (cloud.note.isEmpty()) {
                Muted(if (config.covers) "上传原书、书目和可用封面。" else "上传原书和书目。")
                Muted("同名同内容会跳过，内容不同会另存。请保持应用打开。")
            } else Text(cloud.note, color = if (cloud.issue) palette.error else palette.onSurface)
            if (cloud.busy) {
                if (cloud.fraction >= 0f) LinearProgressIndicator({ cloud.fraction }, Modifier.fillMaxWidth())
                else LoadingLine()
            }
        }
    }, confirmButton = {
        when {
            cloud.busy -> TextButton({ cloud.cancel() }) { Text("停止") }
            cloud.uploadDone -> TextButton({ dismiss() }) { Text("完成") }
            else -> Button({ cloud.upload() }) { Text(if (cloud.note.isEmpty()) "确认上传" else "重试") }
        }
    }, dismissButton = {
        if (!cloud.busy && !cloud.uploadDone) TextButton({ dismiss() }) { Text("取消") }
    })
}

@Composable
internal fun SavedBookActions(model: LibraryModel, entry: Entry, dismiss: () -> Unit,
                              relink: (() -> Unit)? = null) {
    val digest = entry.bookDigest
    val point = digest?.let(model.reading::load)
    val builtIn = model.preferText(entry)
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var more by remember(entry.book.id) { mutableStateOf(false) }
    var progress by remember(entry.book.id) { mutableStateOf(false) }
    fun readText() {
        dismiss()
        model.readingBook = ReadingSession(entry, fromShelf = model.page == Page.SHELF)
    }
    fun external(choose: Boolean) {
        scope.launch {
            openBook(context, entry, model, choose)
            dismiss()
        }
    }
    val padding = PaddingValues(horizontal = 6.dp, vertical = 8.dp)
    val readable = localCopyReadable(entry)
    if (readable == false) {
        Text("本机文件暂时无法读取，请检查权限或重新关联。", color = palette.error)
        if (relink != null) OutlinedButton(relink, enabled = !model.importing) { Text("重新关联文件") }
    } else if (relink == null) Text(localCopyLabel(readable), color = palette.primary)
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Button({ if (builtIn) readText() else external(false) }, Modifier.weight(1f),
            enabled = readable != false, contentPadding = padding) {
            Text(when {
                entry.opened != null || point != null -> "继续阅读"
                builtIn -> "纯文字阅读"
                else -> "打开阅读"
            })
        }
        OutlinedButton({ dismiss(); model.sharing.show(entry) }, Modifier.weight(1f), contentPadding = padding) { Text("传书") }
    }
    if (!builtIn && entry.book.format == "EPUB" && entry.opened == null) {
        Muted("首次打开可能需选择保存目录。")
    }
    if (digest != null) {
        Row(Modifier.fillMaxWidth().clickable { progress = true }.heightIn(min = 48.dp),
            verticalAlignment = Alignment.CenterVertically) {
            if (LocalDensity.current.fontScale > 1.4f) {
                Column(Modifier.weight(1f)) {
                    Text("阅读进度", fontSize = 14.sp)
                    Text(point?.summary ?: "设置进度", fontSize = 14.sp, color = palette.primary,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            } else {
                Text("阅读进度", fontSize = 14.sp)
                Text(point?.summary ?: "设置进度", Modifier.weight(1f).padding(start = 10.dp),
                    textAlign = TextAlign.End, color = palette.primary, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    fontSize = 14.sp)
            }
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = palette.onSurfaceVariant)
        }
        if (progress) ReadingDialog(model, digest, { progress = false }) { }
    }
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        KOReading(model, entry)
        if (!builtIn && entry.canReadText) TextButton({ readText() }) { Text("纯文字阅读") }
        if (relink == null) TextButton({ dismiss(); model.selected = entry.book }) { Text("本机详情") }
        else if (model.cloud.saved != null) TextButton({ dismiss(); model.cloud.requestUpload(entry) },
            enabled = !model.cloud.busy) { Text("上传到 WebDAV") }
        TextButton({ more = !more }) {
            Text(if (more) "收起操作" else "更多操作")
            Icon(if (more) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown, null)
        }
    }
    if (more) {
        HorizontalDivider()
        if (digest != null && model.cloud.saved != null) {
            var merge by remember { mutableStateOf(false) }
            TextButton({ merge = true }, enabled = !model.cloud.busy) { Text("合并书签与阅读状态") }
            if (model.cloud.note.isNotEmpty()) Muted(model.cloud.note)
            if (merge) AlertDialog({ merge = false }, title = { Text("与 WebDAV 合并本书记录？") },
                text = { Text("同一版本的书签按位置合并，不同步删除。手动标记有冲突时使用本机状态，阅读进度另行比较。网盘以明文保留历史版本，请使用私人目录。") },
                confirmButton = { TextButton({ merge = false; model.syncMarks(digest) }) { Text("合并") } },
                dismissButton = { TextButton({ merge = false }) { Text("取消") } })
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton({ external(true) }) { Text("换阅读器") }
            if (relink != null && readable != false) TextButton(relink, enabled = !model.importing) { Text("重新关联文件") }
            if (model.cloud.saved == null) TextButton({ dismiss(); model.settingsPage = SettingsSection.WEBDAV }) { Text("连接 WebDAV 书库") }
        }
        Muted("来源　" + entry.book.sourceLabel())
        entry.opened?.let { Muted("最近打开　" + timeText(it)) }
        Muted("添加时间　" + timeText(entry.added))
        entry.downloaded?.let { Muted("下载时间　" + timeText(it)) }
        model.sharing.last(entry.book)?.let { RecordStatus(it, model.sharing) }
        HorizontalDivider()
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            RemovalButtons(model, listOf(entry), dismiss = dismiss)
        }
    }
}

@Composable
internal fun ReadingDialog(model: LibraryModel, digest: String, dismiss: () -> Unit, changed: (ReadingPoint) -> Unit) {
    val local = remember(digest) { model.reading.load(digest) }
    var number by remember { mutableStateOf(local?.percent?.toString().orEmpty()) }
    var label by remember { mutableStateOf(local?.label.orEmpty()) }
    var compared by remember { mutableStateOf<RemotePoint?>(null) }
    var notice by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val config = model.cloud.saved
    val valid = number.toIntOrNull()?.takeIf { it in 0..100 }
    val draft = valid?.let {
        if (local?.percent == it && local.label == label) local else ReadingPoint(it, label.trim())
    }
    fun save(point: ReadingPoint) {
        model.reading.save(digest, point)
        changed(point)
        dismiss()
    }
    fun exchange(write: ReadingPoint?) {
        if (busy || config == null) return
        val previous = compared
        busy = true
        notice = ""
        scope.launch {
            try {
                val result = withContext(Dispatchers.IO) {
                    val client = model.app.cloudClient(config.scope())
                    if (write == null) client.readPoint(digest)
                    else client.publishPoint(digest, requireNotNull(previous), write)
                }
                compared = result
                if (write != null) {
                    save(write)
                    model.message("进度已保存到本机和网盘")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                compared = null
                notice = when (e) {
                    is Problem -> e.hint
                    is SSLException -> "证书验证失败，请核对网盘地址和指纹"
                    else -> "无法同步进度。可先保存到本机，稍后重试。"
                }
            } finally { busy = false }
        }
    }
    AlertDialog(onDismissRequest = { if (!busy) dismiss() }, title = { Text("阅读进度") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Muted("纯文字阅读自动保存。KOReader 进度可在「阅读记录」采用。")
            OutlinedTextField(number, { if (it.length <= 3 && it.all { c -> c in '0'..'9' }) {
                if (label == local?.label && local.block != null) label = ""
                number = it
            } }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true, label = { Text("已读百分比（0–100）") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), isError = number.isNotEmpty() && valid == null)
            OutlinedTextField(label, { label = it.filterNot { c -> c.isISOControl() }.take(100) },
                Modifier.fillMaxWidth(), enabled = !busy, singleLine = true, label = { Text("章节或页码（选填）") })
            if (config != null) {
                HorizontalDivider()
                Muted("WebDAV · " + config.root().host + config.folder)
                TextButton({ exchange(null) }, enabled = !busy) { Text(if (compared == null) "读取网盘进度" else "重新读取") }
                compared?.let { remote ->
                    Text("网盘　" + (remote.point?.summary ?: "暂无进度"))
                    if (remote.point != null) OutlinedButton({ save(remote.point) }, Modifier.fillMaxWidth(), enabled = !busy) {
                        Text("采用网盘进度")
                    }
                    if (draft != null && remote.point != draft) {
                        if (remote.point != null && draft.percent < remote.point.percent) Muted("上传后，网盘将回到较早的阅读位置。")
                        OutlinedButton({ exchange(draft) }, Modifier.fillMaxWidth(), enabled = !busy) {
                            Text("上传本机进度 · " + draft.percent + "%")
                        }
                    }
                }
                if (busy) LoadingLine("正在同步进度…")
                if (notice.isNotEmpty()) Text(notice, color = palette.error)
            }
        }
    }, confirmButton = { Button({ draft?.let { save(it) } }, enabled = !busy && draft != null) { Text("保存到本机") } },
        dismissButton = { TextButton({ dismiss() }, enabled = !busy) { Text("取消") } })
}
