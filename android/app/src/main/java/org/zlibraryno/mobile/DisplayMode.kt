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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

internal enum class DisplayMode(val label: String) {
    AUTO("自动"), STANDARD("普通"), PAPER("墨水屏");

    fun paper(device: Boolean) = this == PAPER || (this == AUTO && device)

    companion object {
        fun restore(value: String?) = entries.firstOrNull { it.name == value } ?: AUTO
    }
}

internal fun paperDevice(vararg names: String) = names.any {
    it.contains("onyx", ignoreCase = true) || it.contains("boox", ignoreCase = true)
}

internal val LocalPaper = staticCompositionLocalOf { false }

internal val clearIntervals = listOf(0, 5, 10, 20)

internal data class InkControls(val volume: Boolean = false, val arrows: Boolean = false,
                                val reverse: Boolean = false, val interval: Int = 0) {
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
internal fun InkSettings(model: LibraryModel) {
    val controls = model.inkControls
    @Composable fun option(label: String, checked: Boolean, change: (Boolean) -> InkControls) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(checked, role = Role.Switch,
            onValueChange = { model.changeInkControls(change(it)) }), verticalAlignment = Alignment.CenterVertically) {
            Text(label, Modifier.weight(1f))
            Switch(checked, null)
        }
    }
    option("用音量键翻页", controls.volume) { controls.copy(volume = it) }
    option("用方向键翻页", controls.arrows) { controls.copy(arrows = it) }
    option("反转实体翻页键", controls.reverse) { controls.copy(reverse = it) }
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
        Row(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            DisplayMode.entries.forEach { mode ->
                val chosen = mode == model.app.displayMode
                Box(Modifier.weight(1f).heightIn(min = 48.dp)
                    .background(if (chosen) palette.primary else palette.surfaceContainer, RoundedCornerShape(10.dp))
                    .selectable(chosen, role = Role.RadioButton) { model.changeDisplay(mode) },
                    contentAlignment = Alignment.Center) {
                    Text(mode.label, fontSize = 14.sp, color = if (chosen) palette.onPrimary else palette.onSurface)
                }
            }
        }
        if (model.paper) {
            Muted("以下按键设置只在墨水屏阅读正文时生效。")
            InkSettings(model)
        } else if (model.app.displayMode == DisplayMode.AUTO) {
            Muted("自动识别 BOOX，其他设备跟随系统明暗主题。")
        }
    }
}

@Composable
internal fun LoadingLine(label: String? = null) {
    if (!LocalPaper.current) LinearProgressIndicator(Modifier.fillMaxWidth())
    else if (label != null) Muted(label)
}
