package org.zlibraryno.mobile

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun RemovalButtons(model: LibraryModel, rows: List<Entry>, compact: Boolean = false, dismiss: () -> Unit) {
    var request by remember { mutableStateOf<BookRemoval?>(null) }
    val enabled = rows.isNotEmpty() && model.canManageBooks
    val padding = PaddingValues(horizontal = 8.dp)
    TextButton({ request = BookRemoval(rows, false) }, enabled = enabled, contentPadding = padding) {
        Text("移出书库")
    }
    TextButton({ request = BookRemoval(rows, true) }, enabled = enabled, contentPadding = padding,
        colors = ButtonDefaults.textButtonColors(contentColor = palette.error)) {
        Text(if (compact) "删除文件" else "删除本机文件")
    }
    request?.let { action ->
        RemovalDialog(model, action, { request = null }, dismiss)
    }
}

@Composable
internal fun SampleDeleteButton(model: LibraryModel, books: List<Book>, rows: List<Entry>, dismiss: () -> Unit) {
    var request by remember { mutableStateOf<BookRemoval?>(null) }
    val active = model.preparing?.sample == true || rows.any {
        it.book.sample && (it.status == Status.WAITING || it.status == Status.RUNNING)
    }
    TextButton({ request = BookRemoval.samples(books, rows) }, enabled = model.canManageBooks && !active,
        colors = ButtonDefaults.textButtonColors(contentColor = palette.error)) {
        Text("删除样书", fontSize = 13.sp)
    }
    request?.let { action ->
        RemovalDialog(model, action, { request = null }, dismiss)
    }
}

@Composable
private fun RemovalDialog(model: LibraryModel, action: BookRemoval, close: () -> Unit, dismiss: () -> Unit) {
    // Keep the exact rows captured when the action was opened, including across picker callbacks.
    var approved by remember(action) { mutableStateOf(emptySet<String>()) }
    var hint by remember(action) { mutableStateOf("") }
    val next = action.originals.firstOrNull { it.uri !in approved }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null && next != null) {
            if (uri.toString() == next.uri) {
                approved = approved + uri.toString()
                hint = ""
            } else hint = "与导入时的原文件不一致，请重新选择。"
        }
    }
    val samples = action.samples.isNotEmpty()
    val delete = action.deleteFiles
    val count = action.targets.size
    val title = when {
        !delete -> "移出 " + count + " 本书？"
        samples -> "删除离线样书？"
        count == 0 -> "无法删除原文件"
        else -> "删除 " + count + " 个本机文件？"
    }
    AlertDialog(onDismissRequest = close, title = { Text(title) }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            val names = if (samples) action.samples else action.targets.take(3).map { it.book }
            if (names.isNotEmpty()) Text(names.joinToString("、") { "《" + it.title.take(48) + "》" } +
                if (!samples && count > 3) "等 " + count + " 本" else "")
            if (!delete) {
                Text("仅移出本机书库和对应的下载记录。原文件、阅读进度、书签和云端副本都会保留。")
            } else {
                if (samples || action.targets.any { it.book.sample }) {
                    Text("对应的样书将从搜索页移除，可在设置中恢复入口。")
                }
                if (count > 0) {
                    Text("将永久删除 " + count + " 个本机文件及对应记录，无法撤销。阅读进度、书签和云端副本保留。")
                }
                if (action.skipped > 0) Text(if (samples)
                    "保留 " + action.skipped + " 本重新关联或无法核实的书及其文件。"
                    else if (count == 0) "无法核实文件或存储位置不支持删除。文件和记录已保留，可以选择「移出书库」。"
                    else "跳过 " + action.skipped + " 本无法核实或不支持删除的书，保留文件和记录。")
                if (next != null) {
                    Text("包含导入的原件。请在系统文件选择器中选中《" + next.book.title.take(60) + "》的原文件，核对后再确认删除。")
                    if (hint.isNotBlank()) Text(hint, color = palette.error)
                } else if (approved.isNotEmpty()) {
                    Text("其中包括 " + approved.size + " 个导入原件。", color = palette.error)
                }
            }
        }
    }, confirmButton = {
        if (next != null) {
            TextButton({
                if (!picker.openDocuments(arrayOf("*/*"), model)) hint = "文件选择器不可用，请取消并改用移出书库。"
            }, enabled = model.canManageBooks) { Text("选择原文件") }
        } else if (action.canProceed) {
            TextButton({
                model.manageBooks(action, approved)
                close()
                dismiss()
            }, enabled = model.canManageBooks) {
                if (delete) Text("确认删除", color = palette.error) else Text("确认移出")
            }
        }
    }, dismissButton = { TextButton(close) { Text(if (action.canProceed) "取消" else "关闭") } })
}
