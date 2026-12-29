package org.zlibraryno.mobile

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
private fun Group(title: String? = null, content: @Composable ColumnScope.() -> Unit) {
    if (title != null) Text(title, Modifier.padding(start = 4.dp, top = 10.dp).semantics { heading() },
        fontSize = 13.sp, fontWeight = FontWeight.Medium, color = palette.onSurfaceVariant)
    Column(Modifier.fillMaxWidth().clip(panelShape).background(palette.surface), content = content)
}

@Composable
private fun DividerLine() {
    HorizontalDivider(Modifier.padding(start = 50.dp), thickness = .5.dp, color = palette.outlineVariant)
}

@Composable
internal fun SettingsHome(model: LibraryModel, scroll: ScrollState) {
    @Composable fun option(section: SettingsSection, icon: Int, summary: String = "", attention: Boolean = false) {
        Row(Modifier.fillMaxWidth().clickable(role = Role.Button) { model.settingsPage = section }
            .heightIn(min = 54.dp).padding(horizontal = 14.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Icon(painterResource(icon), null, Modifier.size(21.dp), tint = palette.primary)
            Spacer(Modifier.width(14.dp))
            Text(section.title, Modifier.weight(1f), fontSize = 16.sp, lineHeight = 22.sp)
            if (summary.isNotEmpty()) Text(summary, Modifier.padding(start = 6.dp).widthIn(max = 98.dp),
                fontSize = 13.sp, lineHeight = 18.sp, color = if (attention) palette.primary else palette.onSurfaceVariant)
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.padding(start = 4.dp).size(19.dp),
                tint = palette.onSurfaceVariant)
        }
    }
    val account = accountLabel(model.registry?.check(model.site), model.account)
    Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Group {
            option(SettingsSection.ACCOUNT, R.drawable.ic_profile, if (account == "登录") "未登录" else account, account != SIGNED_IN)
            DividerLine()
            option(SettingsSection.DISPLAY, R.drawable.ic_display, model.app.displayMode.label)
        }
        Group("书库与同步") {
            option(SettingsSection.WEBDAV, R.drawable.ic_cloud, if (model.cloud.saved != null) "已配置" else "未配置")
            DividerLine()
            val count = model.opds.saved.size
            option(SettingsSection.OPDS, R.drawable.ic_shelf, if (count == 0) "未添加" else "$count 个")
            DividerLine()
            option(SettingsSection.KO, R.drawable.ic_reader,
                if (model.app.prefs.contains("ko.folder")) "已配置" else "未配置")
        }
        Group("系统") {
            option(SettingsSection.STORAGE, R.drawable.ic_transfer)
            DividerLine()
            option(SettingsSection.NETWORK, R.drawable.ic_network)
            DividerLine()
            option(SettingsSection.ABOUT, R.drawable.ic_about,
                if (model.updates.dot) "有新版本" else BuildConfig.VERSION_NAME, model.updates.dot)
        }
    }
}

@Composable
internal fun SettingsPage(model: LibraryModel, session: SettingsSession) {
    when (session.section) {
        SettingsSection.ACCOUNT -> AccountSettings(model) { session.dirty = it }
        SettingsSection.WEBDAV -> CloudSettings(model, session)
        SettingsSection.OPDS -> OpdsSettings(model, session)
        SettingsSection.ABOUT -> UpdatePage(model)
        SettingsSection.NETWORK -> NetworkSettings(model)
        SettingsSection.DISPLAY -> SettingsContent { DisplaySettings(model) }
        SettingsSection.KO -> SettingsContent {
            Group {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    KODirectory(model, transfer = false)
                }
            }
        }
        SettingsSection.STORAGE -> SettingsContent {
            Notice("下载位置", "Download / ZlibraryNo") {
                TextButton({
                    model.cloud.visible = false
                    model.opds.visible = false
                    model.opds.stop()
                    model.settingsPage = null
                    model.switchTab(Page.SHELF)
                }) { Text("管理本机书籍") }
            }
            StorageTools(model)
            if (model.hiddenSamples.isNotEmpty()) {
                Notice("离线样书", "在搜索页重新显示已隐藏的样书。") {
                    OutlinedButton(model::restoreSamples, enabled = !model.deleting) { Text("恢复离线样书") }
                }
            }
        }
    }
}

@Composable
private fun SettingsContent(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
}
