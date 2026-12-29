package org.zlibraryno.mobile

import android.content.Intent
import android.text.format.Formatter
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
internal fun RecordStatus(record: ShareRecord, sharing: BookSharing) {
    Column(Modifier.fillMaxWidth().background(palette.surfaceContainer, panelShape).padding(12.dp)) {
        Text("${record.target.title} · ${record.result.label}", fontWeight = FontWeight.SemiBold)
        Muted(timeText(record.time))
        if (record.result in listOf(Delivery.FORWARDED, Delivery.CHOOSER, Delivery.UNKNOWN)) {
            Row {
                TextButton({ sharing.update(record, Delivery.IMPORTED) }) { Text("确认已导入") }
                TextButton({ sharing.update(record, Delivery.SKIPPED) }) { Text("未导入") }
            }
        }
    }
}

@Composable
internal fun ShareHistory(sharing: BookSharing, rows: List<Entry>) {
    var clear by remember { mutableStateOf(false) }
    val retryKeys = remember(sharing.records) {
        sharing.records.filter { it.result in setOf(Delivery.FAILED, Delivery.OFFLINE, Delivery.COPY_FAILED,
            Delivery.SKIPPED, Delivery.INTERRUPTED, Delivery.CANCELLED) }.mapTo(hashSetOf()) { it.id }
    }
    val local by produceState<Map<String, Entry>>(emptyMap(), rows, retryKeys) {
        value = emptyMap()
        if (retryKeys.isNotEmpty()) {
            val keys = sharing.records.filter { it.id in retryKeys }.mapTo(hashSetOf()) { it.key }
            value = withContext(Dispatchers.Default) {
                buildMap {
                    for (row in rows) {
                        if (row.status != Status.SAVED) continue
                        val key = row.book.shareKey()
                        if (key in keys) put(key, row)
                        if (size == keys.size) break
                    }
                }
            }
        }
    }
    LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(20.dp, 0.dp, 20.dp, 32.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item {
            Header("传书记录", if (sharing.records.isEmpty()) null else "清空") { clear = true }
            Muted("仅保留最近 $SHARE_HISTORY_LIMIT 条传书记录。")
        }
        if (sharing.records.isEmpty()) item { Text("暂无传书记录") }
        items(sharing.records, key = { it.id }) {
            Text(it.title, maxLines = 2, overflow = TextOverflow.Ellipsis)
            RecordStatus(it, sharing)
            val entry = local[it.key]
            if (entry != null && it.id in retryKeys)
                TextButton({ sharing.show(entry) }, enabled = !sharing.busy) { Text("重新传书") }
        }
    }
    if (clear) AlertDialog({ clear = false }, title = { Text("清空本机传书记录？") },
        text = { Text("书库和原文件都会保留。") },
        confirmButton = { TextButton({ sharing.clear(); clear = false }) { Text("清空") } },
        dismissButton = { TextButton({ clear = false }) { Text("取消") } })
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ShareSheet(model: LibraryModel, row: Entry, relink: () -> Unit) {
    val sharing = model.sharing
    val context = LocalContext.current
    val focus = LocalFocusManager.current
    val file = sharing.file
    val batch = sharing.batch
    var destination by rememberSaveable(row.book.id) { mutableStateOf<Destination?>(null) }
    val boox = destination == Destination.BOOX
    val ko = destination == Destination.KOREADER
    var confirmBatch by remember { mutableStateOf(false) }
    var duplicate by remember { mutableStateOf<Destination?>(null) }
    val last = sharing.last(row.book, destination)
    fun choose(target: Destination) {
        val previous = sharing.last(row.book, target)
        if (previous != null && previous.result !in listOf(Delivery.SKIPPED, Delivery.FAILED,
                Delivery.CANCELLED, Delivery.OFFLINE)) duplicate = target
        else sharing.send(context, target)
    }
    fun web(url: String) {
        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri())) }
            .onFailure { sharing.note = "没有可用的浏览器" }
    }
    ModalBottomSheet(sharing::dismiss, containerColor = palette.surface, sheetState = rememberModalBottomSheetState(
        skipPartiallyExpanded = true, confirmValueChange = { !sharing.sending || it != SheetValue.Hidden })) {
        Column(Modifier.fillMaxWidth().imePadding().verticalScroll(rememberScrollState())
            .padding(20.dp, 0.dp, 20.dp, 24.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            val back = destination != null
            Header(when {
                sharing.error.isNotBlank() -> "找回文件"
                boox -> "传到 BOOX"
                else -> "传书"
            }, if (sharing.sending || back && sharing.busy) null else if (back) "其他方式" else "关闭") {
                if (back) { destination = null; sharing.note = ""; focus.clearFocus() } else sharing.dismiss()
            }
            Text(if (batch.isEmpty()) row.book.title else "已选 ${batch.size} 本", fontWeight = FontWeight.SemiBold, fontSize = 19.sp,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (ko) {
                KODirectory(model, transfer = true)
                return@Column
            }
            if (batch.isNotEmpty() && !boox) {
                OutlinedButton({ destination = Destination.KOREADER }, Modifier.fillMaxWidth(), enabled = !sharing.busy) {
                    Text("KOReader · 目录传书")
                }
                OutlinedButton({ destination = Destination.BOOX }, Modifier.fillMaxWidth(), enabled = !sharing.busy) {
                    Text("BOOXDrop · 逐本发送")
                }
                return@Column
            }
            if (file == null && batch.isEmpty()) {
                if (sharing.error.isNotBlank()) {
                    Text(sharing.error, color = palette.error)
                    Button(relink) { Text("重新关联文件") }
                } else {
                    LoadingLine()
                    Muted("正在核对原文件…")
                }
                return@Column
            }
            if (file != null) {
                Muted("${file.format} · ${Formatter.formatFileSize(context, file.bytes)}")
                val location = if (row.isAppDownload()) "Download/ZlibraryNo" else "所选文件"
                Text("$location / ${file.name}", color = palette.onSurfaceVariant, fontSize = 13.sp,
                    maxLines = 3, overflow = TextOverflow.Ellipsis)
                if (last != null && !sharing.sending) RecordStatus(last, sharing)
            }
            if (sharing.note.isNotBlank()) Text(sharing.note, color = if (sharing.busy) palette.primary else palette.error)
            else if (boox) sharing.batchResult?.let { result ->
                Text(result.summary, color = if (result.problem == null) palette.primary else palette.error)
            }
            if (!boox && file != null) {
                val recent = sharing.records.firstOrNull { it.result in setOf(Delivery.RECEIVED, Delivery.COPIED,
                    Delivery.EXISTS, Delivery.FORWARDED, Delivery.IMPORTED) }?.target
                if (recent != null && recent != Destination.OTHER) FilledTonalButton({
                    when (recent) {
                        Destination.KOREADER, Destination.BOOX -> destination = recent
                        else -> choose(recent)
                    }
                }, enabled = !sharing.busy, modifier = Modifier.fillMaxWidth()) { Text("上次使用 · " + recent.title) }
                Text("阅读器", fontWeight = FontWeight.SemiBold)
                OutlinedButton({ sharing.resetDirectoryResult(); destination = Destination.KOREADER; sharing.note = "" },
                    Modifier.fillMaxWidth(), enabled = !sharing.busy && model.canManageBooks) {
                    Text("KOReader · 目录传书")
                }
                OutlinedButton({ destination = Destination.BOOX; sharing.note = "" }, Modifier.fillMaxWidth(), enabled = !sharing.busy) {
                    Text("BOOXDrop · 局域网")
                }
                HorizontalDivider()
                Text("系统分享", fontWeight = FontWeight.SemiBold)
                for (target in listOf(Destination.WEREAD, Destination.KINDLE)) {
                    val available = remember(file, target) {
                        file.intent(target).resolveActivity(context.packageManager) != null
                    }
                    OutlinedButton({ choose(target) }, Modifier.fillMaxWidth(), enabled = available && !sharing.busy) {
                        Text(if (available) "传到 ${target.title}" else "${target.title} · 无可用接收应用")
                    }
                    if (target == Destination.KINDLE && (!available || sharing.note.contains("Kindle"))) {
                        TextButton({ web("https://www.amazon.com/sendtokindle") }) { Text("在 Kindle 官网手动选书") }
                    }
                }
                OutlinedButton({ choose(Destination.OTHER) }, Modifier.fillMaxWidth(), enabled = !sharing.busy) { Text("其他分享") }
            } else {
                Muted("在阅读器上开启 BOOXDrop，填写设备显示的地址。局域网传输未加密，请仅使用可信 Wi-Fi。")
                OutlinedTextField(sharing.address, sharing::editAddress, Modifier.fillMaxWidth(), singleLine = true,
                    label = { Text("BOOXDrop 地址") }, placeholder = { Text("192.168.1.20:8085") }, enabled = !sharing.busy)
                if (sharing.rememberedAddress.isNotEmpty() && !sharing.busy)
                    TextButton(sharing::forgetAddress) { Text("忘记上次地址") }
                when {
                    sharing.sending -> {
                        if (file != null) {
                            val fraction = (sharing.sent.toFloat() / file.bytes).coerceIn(0f, 1f)
                            LinearProgressIndicator({ fraction }, Modifier.fillMaxWidth())
                            Muted(if (sharing.sent == file.bytes) "等待设备回执…" else "正在传书 · ${(fraction * 100).toInt()}%")
                        }
                        OutlinedButton(sharing::cancel) { Text("取消传书") }
                    }
                    sharing.device.isEmpty() -> Button({ focus.clearFocus(); sharing.identify() },
                        Modifier.fillMaxWidth(), enabled = !sharing.busy) { Text("识别设备") }
                    else -> {
                        Text("请核对设备 · ${sharing.device}", fontWeight = FontWeight.SemiBold)
                        Muted("请先检查同名文件，接收端可能覆盖或重命名。")
                        Button({ if (batch.isNotEmpty()) confirmBatch = true else choose(Destination.BOOX) },
                            Modifier.fillMaxWidth(), enabled = !sharing.busy) { Text("确认发送") }
                    }
                }
                if (!sharing.busy) {
                    Muted("连接不上时，可在 BOOX 助手中核对账号与服务区，再手动选取上面的文件。")
                    TextButton({ web("https://help.boox.com/653d4/f9a30/9884e") }) { Text("查看 BOOX 助手说明") }
                }
            }
        }
    }
    if (confirmBatch) {
        val previous = batch.count { sharing.last(it.book, Destination.BOOX) != null }
        AlertDialog({ confirmBatch = false }, title = { Text("发送到 " + sharing.device + "？") },
            text = { Text("共 " + batch.size + " 本，其中 " + previous + " 本有 BOOX 传书记录。请先核对接收端文件。本批同名文件仅发送第一本，未收到明确回执时停止。") },
            confirmButton = { TextButton({ confirmBatch = false; sharing.sendBatchToBoox() }) { Text("开始发送") } },
            dismissButton = { TextButton({ confirmBatch = false }) { Text("取消") } })
    }
    duplicate?.let { target ->
        AlertDialog({ duplicate = null }, title = { Text("再次传到${target.title}？") },
            text = { Text("上一次记录为「${sharing.last(row.book, target)?.result?.label}」。请先查收，避免重复导入。") },
            confirmButton = { TextButton({ duplicate = null; sharing.send(context, target) }) { Text("再次传书") } },
            dismissButton = { TextButton({ duplicate = null }) { Text("取消") } })
    }
}
