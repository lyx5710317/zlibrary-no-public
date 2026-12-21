package org.zlibraryno.mobile

import android.text.format.Formatter
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal fun Book.sourceLabel() = when {
    cloud -> "WebDAV"
    url.isBlank() -> "本地导入"
    else -> "下载"
}

@Composable
private fun CloudStatus(cloud: CloudLibrary, compact: Boolean = false) {
    val stamp = cloud.updated.takeIf { !cloud.busy && it > 0 }?.let {
        (if (cloud.issue && cloud.items.isNotEmpty()) "显示缓存 · " else "") + "上次同步 " +
            if (compact) timeText(it).drop(5) else timeText(it)
    }
    val summary = listOfNotNull(cloud.note.takeIf { it.isNotBlank() }, stamp).joinToString(" · ")
    if (summary.isNotBlank()) Text(summary, fontSize = 12.sp, lineHeight = 17.sp,
        maxLines = if (compact && !cloud.issue) 1 else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis,
        color = if (cloud.issue) palette.error else palette.onSurfaceVariant)
}

@Composable
internal fun CloudTabs(model: LibraryModel, count: Int, localActions: @Composable () -> Unit) {
    val cloud = model.cloud
    Column(Modifier.padding(horizontal = 14.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            for (remote in listOf(false, true)) {
                val active = remote == cloud.visible
                val label = if (remote) "云端" else "本机"
                val number = if (remote) cloud.items.size else count
                Column(Modifier.clickable(role = Role.Tab) {
                    if (!active) {
                        cloud.visible = remote
                        model.searchShelf("")
                        model.resetShelfPosition()
                    }
                }.padding(end = 16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(label + if (number > 0) " $number" else "", Modifier.padding(vertical = 9.dp),
                        color = if (active) palette.primary else palette.onSurfaceVariant,
                        fontWeight = if (active) FontWeight.Bold else FontWeight.Normal, fontSize = 14.sp, maxLines = 1)
                    Spacer(Modifier.width(22.dp).height(2.dp).then(if (active) Modifier.background(palette.primary) else Modifier))
                }
            }
            Spacer(Modifier.weight(1f))
            if (!cloud.visible) localActions()
            if (cloud.visible && cloud.saved != null) {
                IconButton(onClick = { if (cloud.busy) cloud.cancel() else cloud.refresh() }) {
                    if (cloud.busy) Icon(Icons.Default.Close, "停止刷新")
                    else Icon(Icons.Default.Refresh, "刷新云端书库")
                }
                IconButton(onClick = { cloud.settings = true }) { Icon(Icons.Default.Edit, "WebDAV 设置", Modifier.size(19.dp)) }
            }
        }
        if (cloud.visible) {
            if (cloud.busy) LoadingLine()
            CloudStatus(cloud, compact = true)
        }
    }
}

@Composable
internal fun CloudSettings(model: LibraryModel) {
    val cloud = model.cloud
    val saved = cloud.saved
    var form by remember(saved) { mutableStateOf(saved ?: DavConfig(managed = false)) }
    var password by remember { mutableStateOf("") }
    var forget by remember { mutableStateOf(false) }
    val candidate = form.copy(server = form.server.trim(), folder = form.folder.trim(), user = form.user.trim(),
        pin = form.pin.replace(Regex("[:\\s]"), "").lowercase())
    val previous = saved?.sameConnection(candidate) == true
    var edited by remember(cloud.busy, saved) { mutableStateOf(false) }
    @Composable fun field(label: String, text: String, type: KeyboardType = KeyboardType.Text, change: (String) -> Unit) {
        OutlinedTextField(text, { edited = true; change(it.take(2048)) }, Modifier.fillMaxWidth(), singleLine = true,
            enabled = !cloud.busy, label = { Text(label) }, keyboardOptions = KeyboardOptions(keyboardType = type),
            visualTransformation = if (type == KeyboardType.Password) PasswordVisualTransformation() else VisualTransformation.None)
    }
    @Composable fun toggle(label: String, value: Boolean, change: (Boolean) -> Unit) {
        Row(Modifier.fillMaxWidth().clickable(enabled = !cloud.busy) { edited = true; change(!value) },
            verticalAlignment = Alignment.CenterVertically) {
            Text(label, Modifier.weight(1f))
            Switch(value, { edited = true; change(it) }, enabled = !cloud.busy)
        }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(9.dp)) {
            Text("WebDAV", fontWeight = FontWeight.Bold, fontSize = 18.sp)
            Muted("直接连接 WebDAV。请在各设备上使用相同的服务器、目录和托管模式。")
            field("HTTPS 服务器", form.server, KeyboardType.Uri) { form = form.copy(server = it, pin = ""); password = "" }
            field("远程书籍目录", form.folder) { form = form.copy(folder = it) }
            if (DavConfig.isLan(form.server.trim().toHttpUrlOrNull()?.host.orEmpty())) {
                field("NAS 证书指纹（可选）", form.pin) { form = form.copy(pin = it); password = "" }
                Muted("使用私有证书时，填写从 NAS 独立核实的 SHA-256 指纹。")
            }
            field("用户名", form.user) { form = form.copy(user = it); password = "" }
            field(if (previous) "应用密码（已保存）" else "应用密码", password, KeyboardType.Password) { password = it }
            toggle("使用托管目录", form.managed) { form = form.copy(managed = it) }
            Muted(if (form.managed) "选择 Books 的上一级目录。首次上传可创建 Books。" else "只列出所选目录当前层的电子书。")
            HorizontalDivider()
            toggle("同步封面", form.covers) { form = form.copy(covers = it) }
            Muted(if (form.covers) "刷新只同步书目和封面，原书按需下载。" else "刷新只同步书目，原书按需下载。")
            Muted("在书籍详情手动上传书籍或进度时才需要写入权限。")
            if (!edited) {
                CloudStatus(cloud)
                if (cloud.syncStats.isNotEmpty() && !cloud.busy) Muted("上次成功同步 · " + cloud.syncStats)
                if (saved?.covers == true && cloud.items.isNotEmpty()) {
                    val covered = remember(cloud.items) { cloud.items.count { it.coverHash.isNotBlank() } }
                    Muted(if (covered == 0) "未发现封面，请在电脑端开启封面同步并重新同步书籍。"
                        else "云端共 " + cloud.items.size + " 本，其中 $covered 本有封面。")
                }
            }
            if (cloud.busy) LoadingLine()
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton({ edited = false; cloud.connect(candidate, password, false) {} }, enabled = !cloud.busy) { Text("测试连接") }
                Button({
                    edited = false
                    cloud.connect(candidate, password, true) {
                        password = ""
                        cloud.settings = false
                        model.settings = false
                        model.page = Page.SHELF
                        model.searchShelf("")
                        model.resetShelfPosition()
                        cloud.visible = true
                    }
                }, enabled = !cloud.busy) { Text("保存并同步") }
            }
        }
        if (saved != null) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton({ cloud.refresh(full = true) }, enabled = !cloud.busy && !edited && candidate == saved && password.isEmpty()) { Text("完整核对书目") }
            TextButton({ forget = true }, enabled = !cloud.busy) { Text("断开 WebDAV", color = palette.error) }
        }
    }
    if (forget) AlertDialog({ forget = false }, title = { Text("断开 WebDAV？") },
        text = { Text("清除本机的同步设置、应用密码和书目缓存。已下载的书与网盘文件都会保留。") },
        confirmButton = { TextButton({ forget = false; password = ""; cloud.disconnect() }) { Text("断开") } },
        dismissButton = { TextButton({ forget = false }) { Text("取消") } })
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CloudDetail(model: LibraryModel, item: CloudItem, rows: List<Entry>, progress: Progress?, download: (Book) -> Unit) {
    val book = item.book
    val job = rows.find { it.book.id == book.id }
    val sameContentQueued = remember(rows, item) {
        item.localHash != null && rows.any { it.book.id != book.id &&
            it.status in listOf(Status.WAITING, Status.RUNNING) && it.reservedHash() == item.localHash }
    }
    val local = rows.find { it.status == Status.SAVED && (it.book.id == book.id || item.localHash != null && it.fingerprint == item.localHash) }
    val context = LocalContext.current
    val dismiss = { model.cloud.selection = null }
    ModalBottomSheet(onDismissRequest = dismiss, containerColor = palette.surface,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp, 4.dp, 20.dp, 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Cover(book, Modifier.size(76.dp, 106.dp))
                Column(Modifier.weight(1f).padding(start = 14.dp)) {
                    Text(book.title, fontSize = 20.sp, fontWeight = FontWeight.Bold, maxLines = 4, overflow = TextOverflow.Ellipsis)
                    if (book.author.isNotBlank()) Muted(book.author)
                    Muted(listOf(book.format, book.language, book.year,
                        if (item.bytes > 0) Formatter.formatFileSize(context, item.bytes) else "").filter { it.isNotEmpty() }.joinToString(" · "))
                }
            }
            if (item.publisher.isNotEmpty()) Muted(item.publisher)
            if (item.isbn.isNotEmpty()) Muted("ISBN " + item.isbn)
            Muted("WebDAV · " + item.name)
            when {
                local != null -> {
                    Text("已下载到本机", color = palette.primary)
                    SavedBookActions(model, local, dismiss)
                }
                job?.status == Status.RUNNING || job?.status == Status.WAITING -> {
                    val p = progress?.takeIf { it.id == book.id && it.total > 0 }
                    if (p == null) LoadingLine("正在等待下载…")
                    else LinearProgressIndicator({ (p.bytes.toFloat() / p.total).coerceIn(0f, 1f) }, Modifier.fillMaxWidth())
                    TextButton({ model.app.cancel(book.id) }) { Text("取消下载") }
                }
                sameContentQueued -> Muted("相同内容的书籍已在下载队列中")
                else -> {
                    val paused = job?.status == Status.NETWORK_PAUSED
                    val blocked = if (paused) cloudBlock(model) else null
                    if (paused) Muted(blocked ?: "网盘下载已暂停，可手动继续")
                    else if (!job?.error.isNullOrBlank()) Text(job!!.error, color = palette.error)
                    if (!item.downloadableSize()) Muted(if (item.bytes > maxDavBytes) "单本书籍上限为 2 GiB。" else "网盘文件为空或大小无效。")
                    else if (item.digest.isBlank()) Muted("未找到桌面端清单，下载后将检查文件格式。")
                    Button({ download(book) }, Modifier.fillMaxWidth(),
                        enabled = !model.cloud.busy && blocked == null && item.downloadableSize()) {
                        Text(if (paused) "继续下载" else "下载到本机")
                    }
                }
            }
        }
    }
}
