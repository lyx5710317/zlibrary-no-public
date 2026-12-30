package org.zlibraryno.mobile

import android.view.KeyEvent

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal enum class DisplayMode(val label: String) {
    AUTO("自动识别"), STANDARD("手机模式"), PAPER("墨水屏模式");

    fun paper(device: Boolean) = this == PAPER || (this == AUTO && device)

    companion object {
        fun restore(value: String?) = entries.firstOrNull { it.name == value } ?: AUTO
    }
}

internal fun paperDevice(vararg names: String) = names.any {
    it.contains("onyx", ignoreCase = true) || it.contains("boox", ignoreCase = true)
}

internal val LocalPaper = staticCompositionLocalOf { false }
internal val LocalStrongCovers = staticCompositionLocalOf { false }

internal val clearIntervals = listOf(0, 5, 10, 20)

internal data class InkControls(val volume: Boolean = false, val arrows: Boolean = false,
                                val reverse: Boolean = false, val interval: Int = 0,
                                val strongCovers: Boolean = false, val adaptive: Boolean = false,
                                val browse: Boolean = false) {
    fun direction(code: Int, paper: Boolean): Boolean? {
        val normal = pageDirection(code, paper && volume) ?: if (paper && arrows) when (code) {
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_UP -> false
            KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_DPAD_DOWN -> true
            else -> null
        } else null
        return normal?.let { if (paper && reverse) !it else it }
    }
}

@Composable
internal fun SettingSwitch(label: String, checked: Boolean, change: (Boolean) -> Unit,
                           enabled: Boolean = true, summary: String? = null) {
    val container = if (summary == null) Modifier else Modifier.clip(panelShape).background(palette.surface)
    val padding = if (summary == null) 0.dp else 16.dp
    Row(container.fillMaxWidth().heightIn(min = 48.dp)
        .toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = change).padding(padding),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(Modifier.weight(1f)) {
            Text(label, color = if (enabled) palette.onSurface else palette.onSurface.copy(alpha = .5f),
                fontWeight = if (summary == null) FontWeight.Normal else FontWeight.SemiBold)
            if (summary != null) Muted(summary)
        }
        Switch(checked, onCheckedChange = null, enabled = enabled)
    }
}

@Composable
private fun InkSettings(model: LibraryModel) {
    val controls = model.inkControls
    @Composable fun option(label: String, checked: Boolean, change: (Boolean) -> InkControls) {
        SettingSwitch(label, checked, { model.changeInkControls(change(it)) })
    }
    option("音量键翻页", controls.volume) { controls.copy(volume = it) }
    option("方向键翻页", controls.arrows) { controls.copy(arrows = it) }
    option("反转翻页方向", controls.reverse) { controls.copy(reverse = it) }
    option("书库和搜索结果按键翻屏", controls.browse) { controls.copy(browse = it) }
    option("增强封面对比度", controls.strongCovers) { controls.copy(strongCovers = it) }
    option("大屏书库自动增加列数", controls.adaptive) { controls.copy(adaptive = it) }
    if (model.app.inkDevice) {
        Text("分页清屏频率", fontWeight = FontWeight.SemiBold)
        Row(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            for (step in clearIntervals) {
                val active = controls.interval == step
                Box(Modifier.weight(1f).heightIn(min = 48.dp)
                    .background(if (active) palette.primary else palette.surfaceContainer, RoundedCornerShape(8.dp))
                    .selectable(active, role = Role.RadioButton) { model.changeInkControls(controls.copy(interval = step)) },
                    contentAlignment = Alignment.Center) {
                    Text(if (step == 0) "手动" else "每 $step 屏", fontSize = 13.sp,
                        color = if (active) palette.onPrimary else palette.onSurface)
                }
            }
        }
        Muted("清屏可能短暂闪烁。仅在本机墨水屏分页阅读时自动清屏。")
    }
}

internal fun paperColors() = lightColorScheme(
    primary = Color.Black, onPrimary = Color.White, primaryContainer = Color.Black,
    onPrimaryContainer = Color.White, secondary = Color.Black, onSecondary = Color.White,
    secondaryContainer = Color.Black, onSecondaryContainer = Color.White,
    background = Color.White, onBackground = Color.Black, surface = Color.White, onSurface = Color.Black,
    surfaceTint = Color.White, surfaceVariant = Color(0xffeeeeee), onSurfaceVariant = Color.Black,
    surfaceContainerLowest = Color.White, surfaceContainerLow = Color.White,
    surfaceContainer = Color(0xffeeeeee), surfaceContainerHigh = Color.White,
    surfaceContainerHighest = Color(0xffdddddd), outline = Color.Black, outlineVariant = Color.DarkGray,
    error = Color.Black, onError = Color.White, errorContainer = Color.Black, onErrorContainer = Color.White,
    inverseSurface = Color.Black, inverseOnSurface = Color.White, inversePrimary = Color.White
)

@Composable
internal fun DisplaySettings(model: LibraryModel) {
    Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("显示模式", fontWeight = FontWeight.Bold)
        Column(Modifier.fillMaxWidth().selectableGroup()) {
            DisplayMode.entries.forEach { mode ->
                val chosen = mode == model.app.displayMode
                Row(Modifier.fillMaxWidth().heightIn(min = 50.dp)
                    .selectable(chosen, role = Role.RadioButton) { model.changeDisplay(mode) },
                    verticalAlignment = Alignment.CenterVertically) {
                    Text(mode.label, Modifier.weight(1f))
                    RadioButton(chosen, onClick = null)
                }
            }
        }
        if (model.paper) {
            HorizontalDivider()
            Text("墨水屏设置", fontWeight = FontWeight.Bold)
            Muted("默认仅在阅读正文时翻页。开启翻屏后，也可在本机书库和搜索结果中使用。")
            InkSettings(model)
        } else if (model.app.displayMode == DisplayMode.AUTO) {
            Muted("自动识别 BOOX，其他设备跟随系统明暗主题。")
        }
    }
}

@Composable
internal fun LoadingLine(label: String? = null) {
    if (!LocalPaper.current) LinearProgressIndicator(Modifier.fillMaxWidth())
    else if (label != null) Muted(label, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
}
