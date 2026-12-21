package org.zlibraryno.mobile

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.*
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch

@Composable
internal fun ScrollingReader(document: ReaderDocument, point: ReadingPoint?, jump: Int, dialog: Boolean,
                             style: ReaderStyle, hit: ReaderHit?, toggle: () -> Unit, save: (ReadingPoint) -> Unit) {
    val blocks = document.blocks
    val paragraphs = document.paragraphs
    val measurer = rememberTextMeasurer(cacheSize = 24)
    val textStyle = style.textStyle(palette.onSurface)
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val latestSave by rememberUpdatedState(save)
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val margin = maxOf(style.margin.dp, (maxWidth - 740.dp) / 2)
        val width = (constraints.maxWidth - with(density) { margin.roundToPx() * 2 }).coerceAtLeast(1)
        val height = constraints.maxHeight
        fun section(i: Int) = PaperSection(blocks, paragraphs[i], document.joins, paragraphs.getOrNull(i + 1) ?: blocks.size)
        fun measure(value: AnnotatedString) = measurer.measure(value, textStyle, constraints = Constraints(maxWidth = width))
        // Recreate only on a jump or reflow. A position saved during a drag must not reset the drag.
        val list = remember(document, jump, style, width, height, measurer) {
            val target = document.locate(point)
            val block = requireNotNull(target.block)
            val i = document.paragraph(block)
            val part = section(i)
            val layout = measure(AnnotatedString(part.content))
            val line = layout.getLineForOffset(part.position(block, target.offset))
            LazyListState(i, layout.getLineTop(line).toInt())
        }
        LaunchedEffect(list) {
            var previous = 0
            var part = section(0)
            var layout = measure(AnnotatedString(part.content))
            snapshotFlow {
                if (list.layoutInfo.totalItemsCount == 0) null else {
                    val i = list.firstVisibleItemIndex
                    if (previous != i) {
                        previous = i
                        part = section(i)
                        layout = measure(AnnotatedString(part.content))
                    }
                    val y = list.firstVisibleItemScrollOffset.toFloat()
                    val line = layout.getLineForVerticalPosition(y)
                    val anchor = part.anchor(layout.getLineStart(line), blocks.size)
                    if (!list.canScrollForward && list.canScrollBackward) anchor.copy(percent = 100) else anchor
                }
            }.filterNotNull().drop(1).collect { latestSave(it) }
        }
        val input = Modifier.readerInput(dialog, { forward ->
            scope.launch { list.scrollBy(height * if (forward) .88f else -.88f) }
        }, toggle)
        LazyColumn(Modifier.fillMaxSize().then(input), state = list, contentPadding = PaddingValues(margin, 12.dp)) {
            items(paragraphs.size) { i ->
                val part = remember(document, i) { section(i) }
                val value = annotatedSection(document, part, hit)
                val layout = remember(value, textStyle, width, measurer) { measure(value) }
                val gap = if (part.end < blocks.size && document.joins[part.end] == "\n") style.gap.dp else 0.dp
                Canvas(Modifier.fillMaxWidth().height(with(density) { layout.size.height.toDp() })
                    .semantics { text = value }) {
                    drawText(layout)
                }
                if (gap > 0.dp) Spacer(Modifier.height(gap))
            }
        }
    }
}
