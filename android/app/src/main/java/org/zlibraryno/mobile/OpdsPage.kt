package org.zlibraryno.mobile

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.google.zxing.*
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

@Composable
internal fun OpdsSettings(model: LibraryModel, session: SettingsSession) {
    val library = model.opds
    var name by session.opdsName
    var url by session.opdsUrl
    var user by session.opdsUser
    var password by session.password
    SideEffect { session.dirty = name.isNotBlank() || url.isNotBlank() || user != "reader" || password.isNotEmpty() }
    var forget by remember { mutableStateOf<Catalog?>(null) }
    var replaceDraft by remember { mutableStateOf<(() -> Unit)?>(null) }
    fun replace(action: () -> Unit) {
        if (session.dirty) replaceDraft = action else action()
    }
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicturePreview()) { image ->
        if (image == null) return@rememberLauncherForActivityResult
        try {
            val w = image.width
            val h = image.height
            require(w.toLong() * h <= 4_000_000)
            val pixels = IntArray(w * h)
            image.getPixels(pixels, 0, w, 0, 0, w, h)
            val code = QRCodeReader().decode(BinaryBitmap(HybridBinarizer(RGBLuminanceSource(w, h, pixels))))
            val address = Catalog.from("", code.text, "").url.toString()
            if (url != address) {
                url = address
                password = ""
            }
        } catch (_: Exception) { model.message("无法识别书目地址，请靠近二维码或手动填写") }
    }
    @Composable fun input(label: String, text: String, type: KeyboardType, change: (String) -> Unit) {
        OutlinedTextField(text, { change(it.take(2048)) }, Modifier.fillMaxWidth(), singleLine = true,
            enabled = !library.busy, label = { Text(label) }, shape = panelShape,
            keyboardOptions = KeyboardOptions(keyboardType = type),
            visualTransformation = if (type == KeyboardType.Password) PasswordVisualTransformation() else VisualTransformation.None)
    }
    fun show() {
        model.settingsPage = null
        model.page = Page.SHELF
        model.cloud.visible = false
        library.visible = true
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (library.saved.isNotEmpty()) Text("已保存", fontWeight = FontWeight.Bold)
        library.saved.forEach { catalog ->
            Row(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(8.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).clickable(enabled = !library.busy) {
                    replace {
                        library.select(catalog)
                        show()
                    }
                }.padding(6.dp)) {
                    Text(catalog.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Muted(catalog.url.host)
                }
                TextButton({
                    replace {
                        name = catalog.name; url = catalog.url.toString(); user = catalog.user; password = ""
                    }
                }, enabled = !library.busy) { Text("填入") }
                IconButton({ forget = catalog }, enabled = !library.busy) { Icon(Icons.Default.Delete, "移除书库") }
            }
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("添加书库", Modifier.weight(1f), fontWeight = FontWeight.Bold)
            TextButton({
                try { camera.launch(null) } catch (_: Exception) { model.message("相机不可用，请手动填写地址") }
            }, enabled = !library.busy) { Text("拍摄二维码") }
        }
        input("书库名称", name, KeyboardType.Text) { name = it.take(60) }
        input("书目地址", url, KeyboardType.Uri) { url = it; password = "" }
        input("账号", user, KeyboardType.Text) { user = it.take(160); password = "" }
        input("专用密码", password, KeyboardType.Password) { password = it }
        Muted("电脑端在「设置 → 同步 → OPDS」开启共享。HTTP 未加密，仅限可信局域网。")
        if (library.error.isNotBlank()) Text(library.error, color = palette.error)
        Button({
            if (library.busy) library.stop()
            else library.connect(name, url, user, password) { if (model.settingsSession === session) show() }
        }, Modifier.fillMaxWidth(), enabled = library.busy || url.isNotBlank()) {
            Text(if (library.busy) "取消连接" else "验证并打开")
        }
    }
    replaceDraft?.let { proceed ->
        AlertDialog({ replaceDraft = null }, title = { Text("放弃未保存的更改？") },
            confirmButton = { TextButton({ replaceDraft = null; proceed() }) { Text("放弃更改") } },
            dismissButton = { TextButton({ replaceDraft = null }) { Text("继续编辑") } })
    }
    forget?.let { item ->
        AlertDialog({ forget = null }, title = { Text("移除 " + item.name + "？") },
            text = { Text("移除连接和专用密码，保留已下载的书。") },
            confirmButton = { TextButton({ library.forget(item); forget = null }) { Text("移除") } },
            dismissButton = { TextButton({ forget = null }) { Text("取消") } })
    }
}

private val coverSlots = Semaphore(3)

internal fun catalogNotice(busy: Boolean, canRetry: Boolean, error: String): String? = when {
    busy -> "正在加载书目…"
    error.isNotBlank() -> error
    canRetry -> "已停止加载"
    else -> null
}

@Composable
private fun OpdsCover(item: OpdsItem, client: OpdsClient?) {
    val image = item.image
    val data by produceState<ByteArray?>(null, client, image) {
        value = null
        if (image != null && client != null) try {
            value = coverSlots.withPermit { client.bytes(image, 1024 * 1024L) }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* The catalog remains usable without artwork. */ }
    }
    item.book?.let { Cover(it, listCover, image = data) }
}

@Composable
internal fun OpdsShelf(model: LibraryModel, records: List<Entry>, notify: () -> Unit) {
    val library = model.opds
    val current = library.current
    val page = library.page
    val focus = androidx.compose.ui.platform.LocalFocusManager.current
    fun settings() { model.settingsPage = SettingsSection.OPDS }
    if (current == null) {
        Column(Modifier.fillMaxSize().padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically)) {
            Icon(Icons.AutoMirrored.Filled.List, null, Modifier.size(40.dp))
            Text("添加共享书库", fontWeight = FontWeight.Bold)
            Muted("在电脑上开启 OPDS 共享，连接同一局域网。")
            Button(::settings) { Text("添加 OPDS 书库") }
        }
        return
    }
    LaunchedEffect(current) { if (library.page == null && !library.busy && !library.canRetry) library.open() }
    val states = remember(records) { records.associateBy { it.book.id } }
    val books = remember(page, states) {
        page?.items.orEmpty().mapNotNull { it.book }.filter {
            states[it.id]?.status !in setOf(Status.SAVED, Status.WAITING, Status.RUNNING)
        }
    }
    val eligibleIds = remember(books) { books.mapTo(hashSetOf()) { it.id } }
    var selecting by remember(page) { mutableStateOf(false) }
    var selected by remember(page) { mutableStateOf(emptySet<String>()) }
    var query by remember(current) { mutableStateOf("") }
    DisposableEffect(selecting) {
        model.multiSelect = selecting
        onDispose { model.multiSelect = false }
    }
    BackHandler(selecting || library.hasParent || library.busy) {
        when {
            selecting -> selecting = false
            library.busy -> library.stop()
            else -> library.open(back = true)
        }
    }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            if (library.hasParent && !selecting) TextButton({ library.open(back = true) }, enabled = !library.busy) { Text("上级") }
            TextButton(::settings, Modifier.weight(1f), enabled = !library.busy) {
                Text(current.name + " ▾", maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (books.isNotEmpty() || selecting) TextButton({ focus.clearFocus(); selecting = !selecting; selected = emptySet() }) {
                Text(if (selecting) "取消" else "多选")
            }
            IconButton({ if (library.busy) library.stop() else library.open() }) {
                if (library.busy) Icon(Icons.Default.Close, "停止加载")
                else Icon(Icons.Default.Refresh, "刷新书目")
            }
        }
        if (selecting) {
            val all = books.isNotEmpty() && books.all { it.id in selected }
            val chosen = books.filter { it.id in selected }
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                TextButton({ selected = if (all) emptySet() else eligibleIds }) {
                    Text(if (all) "取消全选" else "本页全选")
                }
                Button({
                    notify()
                    library.enqueue(chosen, model::message)
                    selecting = false
                }, enabled = chosen.isNotEmpty()) { Text("下载所选 · " + chosen.size) }
            }
        } else if (page != null && library.canSearch) {
            val submit = { focus.clearFocus(); if (query.isNotBlank()) library.open(query = query.trim()) }
            OutlinedTextField(query, { query = it.take(180) }, Modifier.fillMaxWidth(), singleLine = true,
                placeholder = { Text("搜索当前书库") }, shape = panelShape,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { submit() }),
                trailingIcon = { IconButton(submit) { Icon(Icons.Default.Search, "搜索书库") } })
        }
        catalogNotice(library.busy, library.canRetry, library.error)?.let { label ->
            if (library.busy) LoadingLine(label)
            else Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(label, Modifier.weight(1f), color = if (library.error.isBlank()) palette.onSurfaceVariant else palette.error)
                if (library.canRetry) TextButton(library::retry) { Text("重试") }
            }
        }
        if (page == null) return@Column
        if (page.items.isEmpty()) Muted("暂无可用书目")
        else if (library.hasParent) Muted(page.title.take(60))
        key(page) {
            LazyColumn {
                items(page.items, key = { it.href.toString() }) { item ->
                    val book = item.book
                    val saved = states[book?.id]?.takeIf { it.status == Status.SAVED }
                    val eligible = book != null && book.id in eligibleIds
                    Row(Modifier.fillMaxWidth().clickable(enabled = !library.busy && (!selecting || eligible)) {
                        when {
                            book == null -> library.open(item.href)
                            selecting -> selected = if (book.id in selected) selected - book.id else selected + book.id
                            else -> model.selected = book
                        }
                    }.padding(vertical = 10.dp), horizontalArrangement = Arrangement.spacedBy(bookTextGap),
                        verticalAlignment = Alignment.CenterVertically) {
                        if (book == null) Icon(Icons.AutoMirrored.Filled.List, null) else OpdsCover(item, library.client)
                        Column(Modifier.weight(1f)) {
                            BookListTitle(item.title)
                            if (book != null) BookListMeta(listOf(book.author, book.format).filter { it.isNotBlank() }.joinToString(" · "))
                        }
                        when {
                            book == null -> Text("›")
                            saved != null -> BookListMeta(localCopyLabel(localCopyReadable(saved)))
                            !eligible -> Muted("下载中")
                            selecting -> Checkbox(book.id in selected, null)
                            else -> IconButton({ notify(); model.download(book) }) {
                                Icon(androidx.compose.ui.res.painterResource(R.drawable.ic_transfer), "下载")
                            }
                        }
                    }
                    HorizontalDivider(thickness = .5.dp)
                }
                if (!selecting) page.next?.let { next -> item { TextButton({ library.open(next) }) { Text("下一页") } } }
            }
        }
    }
}
