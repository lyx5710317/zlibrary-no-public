package org.zlibraryno.mobile

import android.view.KeyEvent
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class DisplayModeTest {
    @Test fun autoAndManualDisplayModes() {
        assertTrue(paperDevice("Onyx", "Leaf"))
        assertTrue(paperDevice("BOOX Note"))
        assertFalse(paperDevice("Sony", "XQ-BC72"))
        assertTrue(DisplayMode.restore(null).paper(true))
        assertFalse(DisplayMode.restore("unknown").paper(false))
        assertTrue(DisplayMode.restore("PAPER").paper(false))
        assertFalse(DisplayMode.restore("STANDARD").paper(true))
    }

    @Test fun volumeKeysAreOptIn() {
        assertEquals(true, pageDirection(KeyEvent.KEYCODE_PAGE_DOWN, false))
        assertEquals(false, pageDirection(KeyEvent.KEYCODE_PAGE_UP, false))
        assertNull(pageDirection(KeyEvent.KEYCODE_VOLUME_UP, false))
        assertNull(pageDirection(KeyEvent.KEYCODE_VOLUME_DOWN, false))
        assertEquals(false, pageDirection(KeyEvent.KEYCODE_VOLUME_UP, true))
        assertEquals(true, pageDirection(KeyEvent.KEYCODE_VOLUME_DOWN, true))
        assertNull(pageDirection(KeyEvent.KEYCODE_BACK, true))
    }

    @Test fun sectionOffsetsAreBoundedAndRoundTrip() {
        val blocks = List(130) { "第${it + 1}段😀下半段" }
        val part = PaperSection(blocks, 64)
        assertEquals(128, part.end)
        assertEquals(blocks.subList(64, 128).joinToString("\n"), part.content)
        for (i in 64..127) {
            val offset = blocks[i].indexOf("下")
            val start = part.position(i, offset)
            val point = part.anchor(start, blocks.size)
            assertEquals(i, point.block)
            assertEquals(offset, point.offset)
            assertEquals(point, ReadingPoint.parse(point.json()))
            assertEquals('段', part.content[part.position(i, 159)])
        }
        assertEquals("第129段😀下半段\n第130段😀下半段", PaperSection(blocks, 128).content)
    }

    @Test fun legacyAndInvalidOffsets() {
        val old = JSONObject().put("percent", 40).put("block", 23).put("label", "摘要")
        assertEquals(ReadingPoint(40, "摘要", 23), ReadingPoint.parse(old))
        assertFalse(ReadingPoint.parse(old).json().has("offset"))
        assertThrows(IllegalArgumentException::class.java) { ReadingPoint.parse(old.put("offset", 160)) }
        assertThrows(IllegalArgumentException::class.java) { ReadingPoint(40, offset = 1) }
        assertEquals(99, paperPoint(199, 200).percent)
        assertEquals(100, paperPoint(199, 200, true).percent)
        assertEquals(100, paperPoint(0, 1, true).percent)
    }

    @Test fun fullLinesAcrossPageBoundaries() {
        val top = { i: Int -> i * 10f }
        val bottom = { i: Int -> top(i + 1) }
        assertEquals(listOf(0, 3, 6), pageStarts(7, 30, top, bottom))
        assertEquals(listOf(0, 2, 4, 6), pageStarts(7, 29, top, bottom))
        assertEquals(listOf(0, 1, 2), pageStarts(3, 4, top, bottom))
        assertEquals(listOf(0, 16, 32, 48, 64, 80, 96, 112), pageStarts(128, 180, top, bottom, true))
    }

    @Test fun variableLineHeightsStayOnScreen() {
        val y = listOf(0f, 20f, 40f, 50f, 60f, 70f)
        val pages = pageStarts(5, 30, { y[it] }, { y[it + 1] }, true)
        val lines = pages.indices.flatMap { p ->
            val last = pages.getOrNull(p + 1) ?: 5
            assertTrue(y[last] - y[pages[p]] <= 30)
            (pages[p] until last).toList()
        }
        assertEquals((0..4).toList(), lines)
    }
}
