package org.zlibraryno.mobile

import android.text.format.Formatter
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.KeyboardOptions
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
    opds -> "OPDS"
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
internal fun SectionTabs(titles: List<String>, selected: Int, choose: (Int) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)
        .background(palette.surfaceContainer, panelShape).padding(3.dp).selectableGroup()) {
        titles.forEachIndexed { index, title ->
            val active = index == selected
            val paper = LocalPaper.current && active
            Box(Modifier.weight(1f).heightIn(min = 48.dp)
                .background(if (paper) palette.primary else if (active) palette.surface else palette.surfaceContainer, panelShape)
                .selectable(active, role = Role.Tab) { if (!active) choose(index) }
                .padding(vertical = 7.dp), contentAlignment = Alignment.Center) {
                Text(title, fontWeight = if (active) FontWeight.Bold else FontWeight.Normal, fontSize = 14.sp,
                    color = if (paper) palette.onPrimary else if (active) palette.primary else palette.onSurfaceVariant)
            }
        }
    }
}

@Composable
internal fun CloudTabs(model: LibraryModel) {
    val cloud = model.cloud
    val opds = model.opds
    val selected = if (opds.visible) 2 else if (cloud.visible) 1 else 0
    SectionTabs(listOf("本机", "WebDAV", "OPDS"), selected) { index ->
        cloud.visible = index == 1
        opds.visible = index == 2
        if (!opds.visible) opds.stop()
        model.searchShelf("")
        model.resetShelfPosition()
    }
    if (cloud.visible) {
        if (cloud.busy) LoadingLine()
        Box(Modifier.padding(horizontal = 16.dp)) { CloudStatus(cloud, compact = true) }
    }
}

@Composable
internal fun CloudSettings(model: LibraryModel, session: SettingsSession) {
    val cloud = model.cloud
    val saved = cloud.saved
    var draft by session.dav
    val form = draft ?: saved ?: DavConfig(managed = false)
    var password by session.password
    var forget by remember { mutableStateOf(false) }
    val candidate = form.copy(server = form.server.trim(), folder = form.folder.trim(), user = form.user.trim(),
        pin = form.pin.replace(Regex("[:\\s]"), "").lowercase())
    SideEffect { session.dirty = form != (saved ?: DavConfig(managed = false)) || password.isNotEmpty() }
    val previous = cloud.hasPassword && saved?.sameConnection(candidate) == true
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
            Muted("各设备的服务器、目录和托管模式需一致。")
            field("HTTPS 服务器", form.server, KeyboardType.Uri) { draft = form.copy(server = it, pin = ""); password = "" }
            field("远程书籍目录", form.folder) { draft = form.copy(folder = it) }
            if (DavConfig.isLan(form.server.trim().toHttpUrlOrNull()?.host.orEmpty())) {
                field("NAS 证书指纹（可选）", form.pin) { draft = form.copy(pin = it); password = "" }
                Muted("私有证书请填经 NAS 核实的 SHA-256 指纹。")
            }
            field("用户名", form.user) { draft = form.copy(user = it); password = "" }
            field(if (previous && password.isEmpty()) "应用密码（已保存）" else "应用密码", password, KeyboardType.Password) { password = it }
            toggle("使用托管目录", form.managed) { draft = form.copy(managed = it) }
            val folder = form.folder.trim().trim('/')
            Muted("将读取 /" + listOf(folder, if (form.managed) "Books" else "").filter { it.isNotEmpty() }.joinToString("/"))
            HorizontalDivider()
            toggle("同步封面", form.covers) { draft = form.copy(covers = it) }
            Muted("原书按需下载，上传和双向合并需写入权限。")
            if (!edited) {
                CloudStatus(cloud)
                if (cloud.syncStats.isNotEmpty() && !cloud.busy) Muted("上次成功同步 · " + cloud.syncStats)
                if (saved?.covers == true && cloud.items.isNotEmpty()) {
                    val covered = remember(cloud.items) { cloud.items.count { it.coverHash.isNotBlank() } }
                    Muted(if (covered == 0) "暂无封面，请在电脑端同步封面。"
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
                        if (model.settingsSession !== session) return@connect
                        model.settingsPage = null
                        model.page = Page.SHELF
                        model.searchShelf("")
                        model.resetShelfPosition()
                        model.opds.visible = false
                        cloud.visible = true
                    }
                }, enabled = !cloud.busy) { Text("保存并同步") }
            }
        }
        if (saved != null && !edited && previous && candidate == saved && password.isEmpty()) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("退出内置阅读器时上传新进度", Modifier.weight(1f))
                Switch(cloud.pushProgress, cloud::enableProgress, enabled = !cloud.busy)
            }
            Muted("仅向此网盘上传进度。出现冲突时保留两端原值，需手动比较。")
            var collection by remember { mutableStateOf("") }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton({ collection = "收藏" }, enabled = !cloud.busy && model.later.ready) { Text("合并收藏") }
                OutlinedButton({ collection = "最近搜索" }, enabled = !cloud.busy) { Text("合并最近搜索") }
            }
            if (collection.isNotEmpty()) AlertDialog({ collection = "" }, title = { Text("与当前网盘合并" + collection + "？") },
                text = { Text((if (collection == "收藏") "上传书名、作者、版本和书籍页地址，取回当前来源的收藏。"
                    else "上传最近的搜索词，合并后保留 6 条。") + "记录以明文存放在网盘中，历史版本保留。仅在可信的私人目录中使用。") },
                confirmButton = { TextButton({
                    if (collection == "收藏") model.syncFavorites() else model.syncRecent()
                    collection = ""
                }) { Text("确认合并") } },
                dismissButton = { TextButton({ collection = "" }) { Text("取消") } })
        }
        if (saved != null) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton({ cloud.refresh(full = true) }, enabled = previous && !cloud.busy && !edited && candidate == saved && password.isEmpty()) { Text("完整核对书目") }
            TextButton({ forget = true }, enabled = !cloud.busy) { Text("断开 WebDAV", color = palette.error) }
        }
    }
    if (forget) AlertDialog({ forget = false }, title = { Text("断开 WebDAV？") },
        text = { Text("清除本机的同步设置、应用密码和书目缓存。已下载的书与网盘文件都会保留。") },
        confirmButton = { TextButton({ forget = false; password = ""; draft = null; cloud.disconnect() }) { Text("断开") } },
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
