package org.zlibraryno.mobile

import android.net.Uri
import android.text.format.Formatter
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import coil.imageLoader
import kotlinx.coroutines.*

internal data class FileIssue(val row: Entry, val reason: String, val unavailable: Boolean)

// A filename alone is insufficient for auto-matching files from a multi-select picker.
internal fun repairCandidates(issues: List<FileIssue>): Map<String, Entry> =
    issues.filter { it.unavailable && it.row.fingerprint != null }.groupBy { it.row.fingerprint!! }
        .mapNotNull { (hash, rows) -> rows.singleOrNull()?.let { hash to it.row } }.toMap()

internal data class StorageSummary(val free: Long, val covers: Long, val images: Long,
                                  val search: Long, val temporary: Long)

@OptIn(coil.annotation.ExperimentalCoilApi::class)
internal class ShelfMaintenance(private val app: LibraryApp, private val scope: CoroutineScope) {
    var summary by mutableStateOf<StorageSummary?>(null)
        private set
    var issues by mutableStateOf(emptyList<FileIssue>())
        private set
    var notice by mutableStateOf("")
        private set
    var busy by mutableStateOf(false)
        private set
    private var work: Job? = null
    suspend fun measure() {
        summary = try {
            withContext(Dispatchers.IO) {
                val parts = app.cacheDir.listFiles().orEmpty()
                val covers = java.io.File(app.filesDir, "covers").listFiles().orEmpty()
                StorageSummary(android.os.StatFs(app.filesDir.absolutePath).availableBytes, covers.sumOf { it.length() },
                    app.imageLoader.diskCache?.size ?: 0L, app.searchCache.size(),
                    parts.filter { it.name.endsWith(".part") }.sumOf { it.length() })
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            notice = "无法统计存储空间，请稍后再试"
            null
        }
    }
    fun cancel() { work?.cancel() }
    private fun runJob(action: suspend () -> Unit) {
        if (busy) return
        busy = true
        work = scope.launch {
            try {
                action()
                measure()
            } catch (e: CancellationException) {
                notice = "已停止，请重新检查当前书库"
                throw e
            } catch (_: Exception) {
                notice = "未能完成，请检查文件和权限后重试"
            } finally { busy = false }
        }
    }
    fun clearImages() = runJob {
        withContext(Dispatchers.IO) { app.imageLoader.diskCache?.clear() }
        app.imageLoader.memoryCache?.clear()
        notice = "已清理图片缓存，本机书籍封面保留"
    }
    fun checkShelf() = runJob {
        app.ready.await()
        val books = app.dao.reserved().filter { it.status == Status.SAVED }
        val seen = mutableSetOf<String>()
        val problems = mutableListOf<FileIssue>()
        var bytes = 0L
        issues = emptyList()
        for ((index, row) in books.withIndex()) {
            currentCoroutineContext().ensureActive()
            if (index % (if (app.paper) 20 else 5) == 0) notice = "检查中 " + (index + 1) + " / " + books.size
            try {
                val file = app.inspect(row)
                bytes += file.bytes
                if (!seen.add(file.digest)) problems.add(FileIssue(row, "内容重复，保留原件", false))
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                val reason = when (e) {
                    is SecurityException -> "读取权限已失效"
                    is Problem -> e.hint
                    else -> "文件已移动或暂时无法读取"
                }
                problems.add(FileIssue(row, reason, true))
            }
        }
        issues = problems
        notice = "共检查 " + books.size + " 本 · 通过校验 " + Formatter.formatFileSize(app, bytes) +
            " · 需检查 " + problems.size + " 本"
    }
    fun repair(files: List<Uri>) = runJob {
        val targets = repairCandidates(issues).toMutableMap()
        var fixed = 0
        for ((i, uri) in files.withIndex()) {
            currentCoroutineContext().ensureActive()
            notice = "正在匹配 " + (i + 1) + " / " + files.size
            try {
                val hash = withContext(Dispatchers.IO) {
                    app.contentResolver.openInputStream(uri)?.use { fingerprint(it) }
                } ?: continue
                val row = targets[hash] ?: continue
                if (!app.importDocument(uri, row.book.id, expectedRow = row).duplicate) {
                    targets.remove(hash)
                    issues = issues.filterNot { it.row == row }
                    fixed++
                }
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { /* Keep failed rows for manual verification. */ }
        }
        notice = "已重新关联 " + fixed + " 本 · 未匹配或无法关联 " + (files.size - fixed) + " 个文件"
    }
}

@Composable
internal fun StorageTools(model: LibraryModel) {
    val tools = model.maintenance
    val rows by model.rows.collectAsState(initial = emptyList())
    val issues = remember(rows, tools.issues) {
        val current = rows.associateBy { it.book.id }
        tools.issues.filter { current[it.row.book.id]?.matchesSaved(it.row) == true }
    }
    var confirm by remember { mutableStateOf(false) }
    var clear by remember { mutableStateOf("") }
    var shown by remember(issues) { mutableIntStateOf(8) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { files ->
        if (files.isNotEmpty() && model.canManageBooks) tools.repair(files)
    }
    LaunchedEffect(tools, clear) {
        if (clear.isEmpty()) {
            model.app.ready.await()
            tools.measure()
        }
    }
    val size = tools.summary
    if (size != null) {
        fun format(n: Long) = Formatter.formatFileSize(model.app, n)
        Notice("可用空间 " + format(size.free), "本机封面 " + format(size.covers) + " · 图片缓存 " + format(size.images) +
            "\n搜索缓存 " + format(size.search) + " · 临时文件 " + format(size.temporary) + "\n临时文件由应用自动清理。") {
            TextButton({ clear = "图片缓存" }, enabled = !tools.busy) { Text("清理图片缓存") }
            TextButton({ clear = "搜索缓存" }, enabled = !tools.busy && !model.searching) { Text("清理搜索缓存") }
        }
    }
    if (clear.isNotEmpty()) AlertDialog({ clear = "" }, title = { Text("清理" + clear + "？") },
        text = { Text("原书、阅读进度、收藏和登录状态保留。" + if (clear == "搜索缓存") "将收起当前搜索结果。" else "") },
        confirmButton = { TextButton({
            if (clear == "图片缓存") tools.clearImages() else model.resetSearch()
            clear = ""
        }) { Text("清理") } },
        dismissButton = { TextButton({ clear = "" }) { Text("取消") } })
    Notice("书库检查", tools.notice.ifEmpty { "逐本读取文件，检查权限、格式和重复内容。大书库需要一些时间，云端文件可能消耗流量。" }) {
        if (tools.busy) TextButton(tools::cancel) { Text("停止") }
        else OutlinedButton(tools::checkShelf, enabled = model.canManageBooks) { Text("检查本机书库") }
    }
    if (!tools.busy && issues.isNotEmpty()) {
        val missing = issues.filter { it.unavailable }.map { it.row }
        if (missing.isNotEmpty()) {
            Muted("选择一份或多份原文件，内容和格式均匹配时才重新关联。暂时离线的文件请先恢复连接。")
            OutlinedButton({ picker.openDocuments(arrayOf("*/*"), model) }, enabled = model.canManageBooks) { Text("批量重新关联") }
            TextButton({ confirm = true }, enabled = model.canManageBooks) { Text("移出异常记录（" + missing.size + "）") }
        }
        for (issue in issues.take(shown)) {
            TextButton({ model.selected = issue.row.book }) { Text(issue.row.book.title + " · " + issue.reason) }
        }
        if (issues.size > shown) TextButton({ shown += 12 }) { Text("查看更多") }
        if (confirm) AlertDialog({ confirm = false }, title = { Text("移出 " + missing.size + " 条异常记录？") },
            text = { Text("包括文件暂时不可读或内容变化的记录。保留原文件和阅读记录，重复书籍不会被移出。") },
            confirmButton = { TextButton({
                model.manageBooks(BookRemoval(missing, false), emptySet())
                confirm = false
            }, enabled = model.canManageBooks) { Text("仅移出记录") } },
            dismissButton = { TextButton({ confirm = false }) { Text("取消") } })
    }
}
