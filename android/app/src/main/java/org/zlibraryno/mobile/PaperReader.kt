package org.zlibraryno.mobile

import android.util.Log
import android.view.View
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.*
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.onyx.android.sdk.api.device.epd.EpdController
import com.onyx.android.sdk.api.device.epd.UpdateMode

// Measure a bounded section. Its page boundaries are identical in both directions
// and a jump to a saved location never requires laying out the preceding book.
private const val sectionSize = 64

internal class PaperSection(blocks: List<String>, val first: Int) {
    val end = minOf(first + sectionSize, blocks.size)
    private val starts = IntArray(end - first)
    val content = buildString {
        for (i in first until end) {
            if (i != first) append('\n')
            starts[i - first] = length
            append(blocks[i])
        }
    }

    fun position(block: Int, offset: Int): Int {
        val i = block - first
        val last = if (i == starts.lastIndex) content.lastIndex else starts[i + 1] - 2
        return minOf(starts[i] + offset, last)
    }

    fun anchor(start: Int, count: Int): ReadingPoint {
        val i = starts.indexOfLast { it <= start }
        return paperPoint(first + i, count).copy(offset = start - starts[i])
    }
}

// The last paragraph can occupy several screens. Only its final screen is 100%.
internal fun paperPoint(block: Int, count: Int, finished: Boolean = false): ReadingPoint {
    val point = textPoint(block, count)
    return point.copy(percent = if (finished) 100 else minOf(point.percent, 99))
}

internal fun pageStarts(lines: Int, height: Int, top: (Int) -> Float, bottom: (Int) -> Float,
                        balance: Boolean = false): List<Int> {
    val starts = mutableListOf(0)
    for (line in 1 until lines) {
        if (bottom(line) - top(starts.last()) > height) starts.add(line)
    }
    // Keep section boundaries invisible when possible. For variable-height
    // lines, only accept the balanced partition if every page still fits.
    if (balance && starts.size > 1) {
        val even = List(starts.size) { it * lines / starts.size }
        if (even.indices.all { i ->
                val end = even.getOrNull(i + 1) ?: lines
                bottom(end - 1) - top(even[i]) <= height
            }) return even
    }
    return starts
}

private class MeasuredSection(val section: PaperSection, val layout: TextLayoutResult,
                              height: Int, val count: Int) {
    val pages = pageStarts(layout.lineCount, height, layout::getLineTop, layout::getLineBottom, section.end < count)

    fun pointAt(page: Int): ReadingPoint =
        if (page == pages.lastIndex && section.end == count) paperPoint(count - 1, count, finished = true)
        else section.anchor(layout.getLineStart(pages[page]), count)
}

// Restrict the vendor override to the reader's view, never change a system-wide
// refresh mode. Older firmware can lack some or all of these operations.
private class PaperRefresh(private val view: View) {
    private val previous = runCatching { EpdController.getViewDefaultUpdateMode(view) }.getOrNull()
    private val applied = runCatching {
        val regal = runCatching { EpdController.supportRegal() }.getOrDefault(false)
        val mode = if (regal && EpdController.setViewDefaultUpdateMode(view, UpdateMode.REGAL)) "REGAL"
            else if (EpdController.setViewDefaultUpdateMode(view, UpdateMode.GU)) "GU" else "default"
        Log.d("PaperReader", "View refresh mode: $mode")
        mode != "default"
    }.getOrDefault(false)

    fun clear() {
        runCatching { EpdController.refreshScreen(view, UpdateMode.GC) }
            .onFailure { view.invalidate() }
    }

    fun restore() {
        if (applied) runCatching {
            if (previous == null || !EpdController.setViewDefaultUpdateMode(view, previous))
                EpdController.resetViewUpdateMode(view)
        }
    }
}

@Composable
private fun RowScope.PageButton(label: String, enabled: Boolean, click: () -> Unit) {
    Box(Modifier.weight(1f).heightIn(min = 52.dp)
        .clickable(remember { MutableInteractionSource() }, indication = null, enabled = enabled,
            role = Role.Button, onClick = click), contentAlignment = Alignment.Center) {
        Text(label, color = if (enabled) Color.Black else Color.Gray)
    }
}

@Composable
internal fun PaperReader(blocks: List<String>, point: ReadingPoint?, dialog: Boolean, onyx: Boolean,
                         modifier: Modifier, save: (ReadingPoint) -> Unit) {
    val view = LocalView.current
    val activity = LocalActivity.current as? MainActivity
    var refresh by remember { mutableStateOf<PaperRefresh?>(null) }
    DisposableEffect(view, onyx) {
        val controller = if (onyx) runCatching { PaperRefresh(view) }.getOrNull() else null
        refresh = controller
        onDispose { controller?.restore() }
    }
    val measurer = rememberTextMeasurer(cacheSize = 2)
    val style = remember { TextStyle(color = Color.Black, fontSize = 19.sp, lineHeight = 32.sp) }
    val block = point.index(blocks.size)
    val first = block / sectionSize * sectionSize
    val section = remember(blocks, first) { PaperSection(blocks, first) }
    BoxWithConstraints(modifier.fillMaxWidth()) {
        val padding = 18.dp
        val footer = 54.dp
        val inset = with(LocalDensity.current) { padding.roundToPx() * 2 }
        val width = (constraints.maxWidth - inset).coerceAtLeast(1)
        val height = (constraints.maxHeight - with(LocalDensity.current) { footer.roundToPx() } - inset).coerceAtLeast(1)
        fun layoutOf(part: PaperSection) =
            measurer.measure(part.content, style, constraints = Constraints(maxWidth = width))
        val layout = layoutOf(section)
        val measured = remember(section, layout, height) { MeasuredSection(section, layout, height, blocks.size) }
        val pages = measured.pages
        val offset = if (point?.percent == 100) section.content.lastIndex
            else section.position(block, point?.offset ?: 0)
        val line = layout.getLineForOffset(offset)
        val page = pages.indexOfLast { it <= line }
        val start = layout.getLineStart(pages[page])
        val limit = pages.getOrNull(page + 1) ?: layout.lineCount
        val end = layout.getLineEnd(limit - 1)
        val top = layout.getLineTop(pages[page])
        val bottom = layout.getLineBottom(limit - 1)
        val canBack = page > 0 || first > 0
        val canNext = page < pages.lastIndex || section.end < blocks.size
        fun turn(forward: Boolean) {
            if (dialog || !(if (forward) canNext else canBack)) return
            val next = if (forward) page + 1 else page - 1
            val target = if (next in pages.indices) measured.pointAt(next) else {
                val part = PaperSection(blocks, if (forward) section.end else first - sectionSize)
                val neighbor = MeasuredSection(part, layoutOf(part), height, blocks.size)
                neighbor.pointAt(if (forward) 0 else neighbor.pages.lastIndex)
            }
            save(target)
        }
        // Install the closure from the latest committed layout, including after
        // touch turns, a change of section or a manual progress jump.
        SideEffect {
            activity?.turnPage = if (dialog) null else { forward -> turn(forward) }
        }
        DisposableEffect(activity) {
            onDispose { activity?.turnPage = null }
        }
        // Draw exactly the measured lines without re-wrapping or a scrolling phase.
        Canvas(Modifier.fillMaxSize().padding(bottom = footer).padding(padding)
            .semantics { text = AnnotatedString(section.content.substring(start, end)) }) {
            clipRect(bottom = minOf(size.height, bottom - top)) {
                drawText(layout, topLeft = Offset(0f, -top))
            }
        }
        Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(footer)) {
            HorizontalDivider()
            Row(Modifier.fillMaxSize()) {
                PageButton("上一屏", canBack) { turn(false) }
                refresh?.let { PageButton("清屏", true, it::clear) }
                PageButton("下一屏", canNext) { turn(true) }
            }
        }
    }
}
