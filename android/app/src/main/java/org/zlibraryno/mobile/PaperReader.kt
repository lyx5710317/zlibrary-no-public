package org.zlibraryno.mobile

import android.util.Log
import android.view.View
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.onClick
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
internal const val sectionSize = 64

internal class PaperSection(private val blocks: List<String>, val first: Int, joins: List<String>? = null,
                            val end: Int = minOf(first + sectionSize, blocks.size)) {
    private val starts = IntArray(end - first)
    val content = buildString {
        for (i in first until end) {
            if (i != first) append(joins?.get(i) ?: "\n")
            starts[i - first] = length
            append(blocks[i])
        }
    }

    fun position(block: Int, offset: Int): Int {
        val i = block - first
        val last = starts[i] + blocks[block].lastIndex
        return minOf(starts[i] + offset, last)
    }

    fun anchor(start: Int, count: Int): ReadingPoint {
        val i = starts.indexOfLast { it <= start }
        val offset = minOf(start - starts[i], blocks[first + i].lastIndex)
        return paperPoint(first + i, count).copy(offset = offset)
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
                              height: Int, val count: Int, gap: Float) {
    val extra = FloatArray(layout.lineCount).also { y ->
        for (i in 1 until y.size) {
            val start = layout.getLineStart(i)
            y[i] = y[i - 1] + if (start > 0 && section.content[start - 1] == '\n') gap else 0f
        }
    }
    fun top(line: Int) = layout.getLineTop(line) + extra[line]
    fun bottom(line: Int) = layout.getLineBottom(line) + extra[line]
    val pages = pageStarts(layout.lineCount, height, ::top, ::bottom, section.end < count)

    fun pointAt(page: Int, columns: Int): ReadingPoint =
        section.anchor(layout.getLineStart(pages[page]), count).let {
            if (page + columns >= pages.size && section.end == count) it.copy(percent = 100) else it
        }
}

internal class ClearCadence {
    private var previous = 0
    private var count = 0

    fun reset() { count = 0 }
    fun turned(interval: Int): Boolean {
        if (previous != interval) reset()
        previous = interval
        if (interval <= 0 || interval !in clearIntervals) return false
        if (++count < interval) return false
        reset()
        return true
    }
}

// Restrict the vendor override to the reader's view, never change a system-wide
// refresh mode. Older firmware can lack some or all of these operations.
internal class PaperRefresh(private val view: View) {
    private val cadence = ClearCadence()
    private val automatic = Runnable {
        if (view.isShown && view.hasWindowFocus()) refresh()
    }
    private val previous = runCatching { EpdController.getViewDefaultUpdateMode(view) }.getOrNull()
    private val applied = runCatching {
        val regal = runCatching { EpdController.supportRegal() }.getOrDefault(false)
        fun apply(mode: UpdateMode) = runCatching { EpdController.setViewDefaultUpdateMode(view, mode) }.getOrDefault(false)
        val mode = if (regal && apply(UpdateMode.REGAL)) "REGAL" else if (apply(UpdateMode.GU)) "GU" else "default"
        Log.d("PaperReader", "View refresh mode: $mode")
        mode != "default"
    }.getOrDefault(false)

    private fun refresh() = clearPaperScreen(view)

    fun clear() {
        view.removeCallbacks(automatic)
        cadence.reset()
        refresh()
    }

    fun turned(interval: Int) {
        if (cadence.turned(interval)) {
            view.removeCallbacks(automatic)
            view.postOnAnimationDelayed(automatic, 80)
        }
    }

    fun restore() {
        view.removeCallbacks(automatic)
        if (!applied) return
        val restored = previous != null && runCatching {
            EpdController.setViewDefaultUpdateMode(view, previous)
        }.getOrDefault(false)
        if (!restored) runCatching { EpdController.resetViewUpdateMode(view) }
    }
}

internal fun clearPaperScreen(view: android.view.View) {
    runCatching { EpdController.refreshScreen(view, UpdateMode.GC) }.onFailure { view.invalidate() }
}

@Composable
internal fun rememberRefresh(onyx: Boolean): PaperRefresh? {
    val view = LocalView.current
    var refresh by remember { mutableStateOf<PaperRefresh?>(null) }
    DisposableEffect(view, onyx) {
        val controller = if (onyx) runCatching { PaperRefresh(view) }.getOrNull() else null
        refresh = controller
        onDispose { controller?.restore() }
    }
    return refresh
}

@Composable
internal fun Modifier.readerInput(dialog: Boolean, turn: (Boolean) -> Unit, toggle: () -> Unit): Modifier {
    val activity = LocalActivity.current as? MainActivity
    val paper = LocalPaper.current
    val latestTurn by rememberUpdatedState(turn)
    val latestToggle by rememberUpdatedState(toggle)
    DisposableEffect(activity, dialog, paper) {
        activity?.paperReader = paper && !dialog
        activity?.turnPage = if (dialog) null else { forward -> latestTurn(forward) }
        onDispose {
            activity?.turnPage = null
            activity?.paperReader = false
        }
    }
    if (dialog) return this
    return pointerInput(Unit) {
        detectTapGestures { tap ->
            when {
                tap.x < size.width * .3f -> latestTurn(false)
                tap.x > size.width * .7f -> latestTurn(true)
                else -> latestToggle()
            }
        }
    }.semantics { onClick("显示或隐藏阅读工具") { latestToggle(); true } }
}

internal fun ReaderStyle.textStyle(color: androidx.compose.ui.graphics.Color) =
    TextStyle(color = color, fontSize = size.sp, lineHeight = (size + leading).sp)

@Composable
internal fun annotatedSection(document: ReaderDocument, section: PaperSection, hit: ReaderHit?): AnnotatedString {
    val bg = palette.primary
    val fg = palette.onPrimary
    return remember(section, hit, bg, fg) {
        buildAnnotatedString {
            append(section.content)
            if (hit != null) {
                val start = document.absolute(hit.point) - document.absolute(document.point(section.first))
                val end = minOf(length, start + hit.length)
                if (end > maxOf(0, start)) addStyle(SpanStyle(color = fg, background = bg), maxOf(0, start), end)
            }
        }
    }
}

internal fun pageColumns(wide: Boolean, width: Float, height: Float, margin: Int, font: Float): Int =
    if (wide && width >= 840 && width > height && width - margin * 2 - 32 >= 32 * font) 2 else 1

internal data class Spread(val section: Int, val page: Int) {
    fun move(forward: Boolean, columns: Int, total: Int, pages: (Int) -> Int): Spread? {
        val next = page + if (forward) columns else -columns
        if (next in 0 until pages(section)) return copy(page = next)
        val adjacent = section + if (forward) 1 else -1
        if (adjacent !in 0 until total) return null
        return Spread(adjacent, if (forward) 0 else (pages(adjacent) - 1) / columns * columns)
    }
}

@Composable
internal fun PaperReader(document: ReaderDocument, point: ReadingPoint?, dialog: Boolean, style: ReaderStyle,
                         hit: ReaderHit?, toggle: () -> Unit, save: (ReadingPoint) -> Unit) {
    val blocks = document.blocks
    val measurer = rememberTextMeasurer(cacheSize = 3)
    val textStyle = style.textStyle(palette.onSurface)
    val position = document.locate(point)
    val block = requireNotNull(position.block)
    val index = document.section(block)
    val section = remember(document, index) { document.sectionAt(index) }
    val annotated = annotatedSection(document, section, hit)
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val density = LocalDensity.current
        val font = with(density) { style.size.sp.toDp().value }
        val columns = pageColumns(style.widePages, maxWidth.value, maxHeight.value, style.margin, font)
        val gutter = if (columns == 2) 32.dp else 0.dp
        val padding = maxOf(style.margin.dp, (maxWidth - 740.dp * columns - gutter) / 2)
        val gap = with(density) { style.gap.dp.toPx() }
        val vertical = minOf(14.dp, maxHeight / 12)
        val center = with(density) { gutter.roundToPx() }
        val width = ((constraints.maxWidth - with(density) { padding.roundToPx() * 2 } - center) / columns).coerceAtLeast(1)
        val height = (constraints.maxHeight - with(density) { vertical.roundToPx() * 2 }).coerceAtLeast(1)
        fun measure(part: PaperSection, text: AnnotatedString): MeasuredSection {
            val layout = measurer.measure(text, textStyle, constraints = Constraints(maxWidth = width))
            return MeasuredSection(part, layout, height, blocks.size, gap)
        }
        val measured = remember(section, annotated, textStyle, width, height, gap, measurer) { measure(section, annotated) }
        val layout = measured.layout
        val pages = measured.pages
        val line = layout.getLineForOffset(section.position(block, position.offset))
        val page = pages.indexOfLast { it <= line } / columns * columns
        val start = layout.getLineStart(pages[page])
        val end = layout.getLineEnd((pages.getOrNull(page + columns) ?: layout.lineCount) - 1)
        // Multiple hardware releases can arrive before the next composition on a slow panel.
        // Keep advancing from the last requested spread until the new layout is committed.
        var cursor = Spread(index, page)
        var active = measured
        fun partAt(i: Int): MeasuredSection {
            if (i == index) return measured
            if (active.section.first == document.sections[i]) return active
            val part = document.sectionAt(i)
            return measure(part, AnnotatedString(part.content)).also { active = it }
        }
        val input = Modifier.readerInput(dialog, turn = turn@{ forward ->
            val next = cursor.move(forward, columns, document.sections.size) { partAt(it).pages.size } ?: return@turn
            cursor = next
            save(partAt(next.section).pointAt(next.page, columns))
        }, toggle = toggle)
        val divider = palette.outlineVariant
        Canvas(Modifier.fillMaxSize().then(input).padding(padding, vertical)
            .semantics { text = AnnotatedString(section.content.substring(start, end)) }) {
            if (columns == 2) drawLine(divider, Offset(size.width / 2, 0f), Offset(size.width / 2, size.height))
            repeat(columns) { column ->
                val p = page + column
                if (p >= pages.size) return@repeat
                val top = measured.top(pages[p])
                val limit = pages.getOrNull(p + 1) ?: layout.lineCount
                translate(left = column * (width + center).toFloat()) {
                    var i = pages[p]
                    while (i < limit) {
                        var last = i
                        while (last + 1 < limit && measured.extra[last + 1] == measured.extra[i]) last++
                        clipRect(top = measured.top(i) - top, right = width.toFloat(),
                            bottom = minOf(size.height, measured.bottom(last) - top)) {
                            drawText(layout, topLeft = Offset(0f, measured.extra[i] - top))
                        }
                        i = last + 1
                    }
                }
            }
        }
    }
}
