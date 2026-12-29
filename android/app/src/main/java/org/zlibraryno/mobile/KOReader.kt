package org.zlibraryno.mobile

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract as Documents
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.edit
import androidx.core.net.toUri
import kotlinx.coroutines.*
import java.security.MessageDigest
import java.util.UUID

internal data class KODoc(val uri: Uri, val name: String, val folder: Boolean)

internal fun treeRoot(tree: Uri): Uri = Documents.buildDocumentUriUsingTree(tree, Documents.getTreeDocumentId(tree))

internal fun Context.koFiles(parent: Uri): List<KODoc> {
    val children = Documents.buildChildDocumentsUriUsingTree(parent, Documents.getDocumentId(parent))
    val columns = arrayOf(Documents.Document.COLUMN_DOCUMENT_ID, Documents.Document.COLUMN_DISPLAY_NAME,
        Documents.Document.COLUMN_MIME_TYPE)
    return requireNotNull(contentResolver.query(children, columns, null, null, null)).use { cursor ->
        buildList {
            while (cursor.moveToNext()) {
                require(size < 20000)
                add(KODoc(Documents.buildDocumentUriUsingTree(parent, cursor.getString(0)), cursor.getString(1),
                    cursor.getString(2) == Documents.Document.MIME_TYPE_DIR))
            }
        }
    }
}

internal suspend fun Context.koHash(uri: Uri, expected: Long? = null): String? {
    val digest = MessageDigest.getInstance("SHA-256")
    var total = 0L
    requireNotNull(contentResolver.openInputStream(uri)).use { input ->
        val buf = ByteArray(65536)
        while (true) {
            currentCoroutineContext().ensureActive()
            val n = input.read(buf)
            if (n < 0) break
            total += n
            if (expected != null && total > expected) return null
            digest.update(buf, 0, n)
        }
    }
    return if (expected == null || total == expected) digest.digest().hex() else null
}

internal fun koName(name: String, index: Int): String = if (index == 1) name
    else name.substringBeforeLast('.') + " ($index)." + name.substringAfterLast('.')

internal suspend fun LibraryApp.sendKO(row: Entry, root: Uri, files: MutableMap<String, KODoc>): Boolean {
    val source = inspect(row)
    for (i in 1..1000) {
        val name = koName(source.name, i)
        val old = files[name.lowercase()]
        if (old != null) {
            if (!old.folder && koHash(old.uri, source.bytes) == source.digest) {
                rememberKOSource(source.digest, root, old.name)
                return false
            }
            continue
        }
        // Do not attach another edition's remaining .sdr directory to a new file.
        if (files.containsKey(name.substringBeforeLast('.').lowercase() + ".sdr")) continue
        val temp = requireNotNull(Documents.createDocument(contentResolver, root, "application/octet-stream",
            "zlibraryno-" + UUID.randomUUID() + ".part"))
        var committed = false
        try {
            requireNotNull(contentResolver.openInputStream(source.uri)).use { input ->
                requireNotNull(contentResolver.openOutputStream(temp, "w")).use { output ->
                    require(copyStream(input, output) == source.bytes)
                }
            }
            require(koHash(temp, source.bytes) == source.digest)
            val sidecar = name.substringBeforeLast('.') + ".sdr"
            require(koFiles(root).none { it.name.equals(name, true) || it.name.equals(sidecar, true) })
            val saved = requireNotNull(Documents.renameDocument(contentResolver, temp, name))
            committed = true
            files[name.lowercase()] = KODoc(saved, name, false)
            rememberKOSource(source.digest, root, name)
            return true
        } finally {
            if (!committed) runCatching { Documents.deleteDocument(contentResolver, temp) }
        }
    }
    throw Problem("目录中重名文件过多")
}

internal fun koIntent(context: Context, row: Entry): Intent? {
    val uri = row.uri?.toUri() ?: return null
    val action = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime(row.book.format))
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    action.clipData = ClipData.newRawUri(row.book.title, uri)
    for (name in listOf("org.koreader.launcher", "org.koreader.launcher.fdroid")) {
        action.setPackage(name)
        if (action.resolveActivity(context.packageManager) != null) return action
    }
    return null
}

internal fun openKOReader(context: Context, row: Entry, model: LibraryModel) {
    try {
        val intent = koIntent(context, row) ?: return model.message("请安装 KOReader 或更换阅读器")
        context.startActivity(intent)
        model.opened(row, builtIn = false)
    } catch (_: Exception) { model.message("无法打开，请检查原文件或发送到 KOReader 目录") }
}

@Composable
internal fun KODirectory(model: LibraryModel, transfer: Boolean) {
    val prefs = model.app.prefs
    val context = LocalContext.current
    var folder by remember { mutableStateOf(prefs.getString("ko.folder", null)?.toUri()) }
    var sendAfter by rememberSaveable { mutableStateOf(false) }
    var folderError by remember { mutableStateOf("") }
    val sharing = model.sharing
    val ready = model.canManageBooks && !sharing.busy
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) try {
            context.contentResolver.takePersistableUriPermission(uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            prefs.edit { putString("ko.folder", uri.toString()) }
            if (folder != uri) sharing.resetDirectoryResult()
            folder = uri
            if (sendAfter && transfer && model.canManageBooks) sharing.sendToDirectory(uri)
        } catch (_: Exception) { folderError = "请选择支持长期读写的目录" }
        sendAfter = false
    }
    fun chooseFolder(initial: Uri?, send: Boolean) {
        folderError = ""
        sendAfter = send
        picker.openDocuments(initial, model) { folderError = it }
    }
    Text(if (transfer) "KOReader · 目录传书" else "传书目录")
    Muted(folder?.let { runCatching { Documents.getTreeDocumentId(it) }.getOrDefault("请重新选择目录") }
        ?: "首次发送时选择书籍目录")
    if (folderError.isNotEmpty()) Text(folderError, color = palette.error)
    if (folder != null || !transfer) {
        OutlinedButton({ chooseFolder(folder, false) }, Modifier.fillMaxWidth(), enabled = ready) {
            Text(if (folder == null) "选择目录…" else "更换目录…")
        }
    }
    Muted("同名同内容跳过，内容不同另存。保留原有阅读记录。")
    if (transfer) {
        if (sharing.sending) LoadingLine(sharing.directoryResult)
        else if (sharing.directoryResult.isNotBlank()) Text(sharing.directoryResult)
        Button({
            val dir = folder
            if (dir == null) chooseFolder(null, true) else sharing.sendToDirectory(dir)
        }, Modifier.fillMaxWidth(), enabled = ready) {
            Text(if (folder == null) "选择目录并发送…" else "发送")
        }
    }
}

@Composable
internal fun KOReading(model: LibraryModel, row: Entry) {
    var visible by remember { mutableStateOf(false) }
    var showRecords by remember { mutableStateOf(false) }
    if (showRecords) KORecordDialog(model, row) { showRecords = false }
    TextButton({ visible = true }, enabled = model.canManageBooks) { Text("KOReader") }
    if (!visible) return
    val prefs = model.app.prefs
    val context = LocalContext.current
    var preferred by remember { mutableStateOf(prefs.getBoolean("ko.default", false)) }
    AlertDialog({ visible = false }, title = { Text("KOReader") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            val installed = remember(row) { koIntent(context, row) != null }
            if (installed) Button({ visible = false; openKOReader(context, row, model) }) { Text("用 KOReader 阅读") }
            else TextButton({
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, "https://koreader.rocks/".toUri())) }
                    .onFailure { model.message("请访问 koreader.rocks 安装 KOReader") }
            }) { Text("安装 KOReader · 官网") }
            Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                Checkbox(preferred, {
                    preferred = it
                    prefs.edit { putBoolean("ko.default", it) }
                }, enabled = installed || preferred)
                Text("默认外部阅读器")
            }
            if (row.bookDigest != null) TextButton({ visible = false; showRecords = true }) {
                Text("阅读记录")
            }
        }
    }, confirmButton = { TextButton({ visible = false }) { Text("关闭") } })
}
