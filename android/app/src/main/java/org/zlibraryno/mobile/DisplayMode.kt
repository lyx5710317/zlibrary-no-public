package org.zlibraryno.mobile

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
            Muted("启动时进入书库。纯文字阅读支持屏幕按钮和翻页键。")
            Row(Modifier.fillMaxWidth().toggleable(model.volumePages, role = Role.Switch,
                onValueChange = model::changeVolumePages), verticalAlignment = Alignment.CenterVertically) {
                Text("用音量键翻页", Modifier.weight(1f))
                Switch(model.volumePages, null)
            }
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
