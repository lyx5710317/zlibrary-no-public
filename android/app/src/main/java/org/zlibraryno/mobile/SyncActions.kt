package org.zlibraryno.mobile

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
                else LinearProgressIndicator(Modifier.fillMaxWidth())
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
internal fun ReadingActions(model: LibraryModel, entry: Entry, dismiss: () -> Unit) {
    val digest = entry.bookDigest ?: return
    var point by remember(digest) { mutableStateOf(model.reading.load(digest)) }
    var dialog by remember { mutableStateOf(false) }
    Column {
        if (point != null) Muted("阅读进度　" + point!!.summary)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (entry.book.format in listOf("TXT", "EPUB")) {
                OutlinedButton({
                    dismiss()
                    model.readingBook = entry
                }, Modifier.weight(1f)) { Text(if (point == null) "纯文字阅读" else "继续读文字") }
            }
            OutlinedButton({ dialog = true }, Modifier.weight(1f)) { Text("阅读进度") }
        }
    }
    if (dialog) ReadingDialog(model, digest, { dialog = false }) { point = it }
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
            Muted("纯文字阅读自动记住本机位置。使用外部阅读器时，请手动填写。")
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
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (notice.isNotEmpty()) Text(notice, color = palette.error)
            }
        }
    }, confirmButton = { Button({ draft?.let { save(it) } }, enabled = !busy && draft != null) { Text("保存到本机") } },
        dismissButton = { TextButton({ dismiss() }, enabled = !busy) { Text("取消") } })
}
