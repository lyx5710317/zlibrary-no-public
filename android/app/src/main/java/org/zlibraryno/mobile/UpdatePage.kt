package org.zlibraryno.mobile

import android.content.Intent
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import java.text.DateFormat
import java.util.Date

private fun megabytes(bytes: Long) = "%.1f MB".format(bytes / 1048576.0)

@Composable
internal fun UpdatePage(model: LibraryModel) {
    val updates = model.updates
    val context = LocalContext.current
    val item = updates.item
    val downloading = updates.task == "download"
    val idle = updates.task.isEmpty()
    var ask by remember(item) { mutableStateOf(false) }
    fun open(url: String) {
        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri())) }
            .onFailure { model.message("没有可用的浏览器") }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Brand()
            Muted("当前版本 " + BuildConfig.VERSION_NAME)
            if (updates.last > 0) Muted("上次检查　" + DateFormat.getDateTimeInstance(
                DateFormat.SHORT, DateFormat.SHORT).format(Date(updates.last)))
            if (updates.message.isNotBlank()) Text(updates.message)
            OutlinedButton({ updates.check() }, enabled = idle) {
                Text(if (updates.task == "check") "检查中…" else "检查更新")
            }
        }
        if (item != null) {
            Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("新版本 " + item.version, fontWeight = FontWeight.Bold)
                Muted(item.date + "　·　" + megabytes(item.size))
                Text(item.notes)
                if (downloading) {
                    LinearProgressIndicator(progress = { updates.bytes.toFloat() / item.size }, modifier = Modifier.fillMaxWidth())
                    Muted(megabytes(updates.bytes) + " / " + megabytes(item.size))
                }
                Button({
                    when {
                        downloading -> updates.pause()
                        updates.ready -> updates.install(context) {
                            model.importing || model.deleting || model.preparing != null || model.app.pending.isNotEmpty() ||
                                model.app.activeTransfer != null || model.cloud.busy || model.sharing.busy || model.opds.busy || model.opds.queueing
                        }
                        updates.metered() -> ask = true
                        else -> updates.download()
                    }
                }, enabled = idle || downloading, modifier = Modifier.fillMaxWidth()) {
                    Text(when {
                        downloading -> "暂停下载"
                        updates.task == "install" -> "正在校验…"
                        updates.ready -> "安装更新"
                        updates.bytes > 0 -> "继续下载"
                        else -> "下载更新"
                    })
                }
                if (updates.dot && idle && !updates.ready) TextButton(updates::ignore) { Text("跳过此版本") }
                if (item.mirror.isNotEmpty()) TextButton({ open(item.mirror) }) { Text("国内下载 ↗") }
            }
            if (ask) AlertDialog(onDismissRequest = { ask = false },
                title = { Text("使用计费网络下载？") },
                text = { Text("安装包大小 " + megabytes(item.size)) },
                confirmButton = { TextButton({ ask = false; updates.download() }) { Text("下载") } },
                dismissButton = { TextButton({ ask = false }) { Text("取消") } })
        }
        Row(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("自动检查更新", fontWeight = FontWeight.SemiBold)
                Muted("每天检查一次，手动下载")
            }
            Switch(updates.automatic, updates::setAuto)
        }
        val project = "https://github.com/$updateRepository"
        TextButton({ open(project) }) { Text("GitHub 项目主页 ↗") }
        TextButton({ open("$project/issues") }) { Text("问题反馈 ↗") }
        TextButton({ open("$project/blob/main/LICENSE") }) { Text("开源协议 ↗") }
        TextButton({ open("https://github.com/lcyy052/Zlib-downloader-public") }) { Text("致谢 · 原始下载项目 ↗") }
        TextButton({ open(item?.let { releasePage + "/tag/" + it.tag } ?: releasePage) }) { Text("查看发布记录 ↗") }
    }
}
