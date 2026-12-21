package org.zlibraryno.mobile

import android.view.KeyEvent
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class InkReaderTest {
    @Test fun keysFollowTheReadingThemeAndExplicitOptIns() {
        val default = InkControls()
        assertNull(default.direction(KeyEvent.KEYCODE_VOLUME_DOWN, true))
        assertNull(default.direction(KeyEvent.KEYCODE_DPAD_RIGHT, true))
        val custom = InkControls(volume = true, arrows = true, reverse = true)
        assertNull(custom.direction(KeyEvent.KEYCODE_VOLUME_DOWN, false))
        assertNull(custom.direction(KeyEvent.KEYCODE_DPAD_LEFT, false))
        assertEquals(true, custom.direction(KeyEvent.KEYCODE_PAGE_DOWN, false))
        assertEquals(false, custom.direction(KeyEvent.KEYCODE_VOLUME_DOWN, true))
        assertEquals(true, custom.direction(KeyEvent.KEYCODE_DPAD_LEFT, true))
        assertEquals(false, custom.direction(KeyEvent.KEYCODE_DPAD_DOWN, true))
        assertEquals(false, custom.direction(KeyEvent.KEYCODE_PAGE_DOWN, true))
        assertNull(custom.direction(KeyEvent.KEYCODE_BACK, true))
    }

    @Test fun automaticClearIsOptionalAndResetsOnChangesOrManualClear() {
        val counter = ClearCadence()
        repeat(30) { assertFalse(counter.turned(0)) }
        repeat(10) { assertEquals((it + 1) % 5 == 0, counter.turned(5)) }
        repeat(4) { assertFalse(counter.turned(5)) }
        repeat(9) { assertFalse(counter.turned(10)) }
        counter.reset()
        repeat(9) { assertFalse(counter.turned(10)) }
        assertTrue(counter.turned(10))
        assertFalse(counter.turned(1))
    }

    @Test fun columnsDependOnFontAndWindowAndRememberPreference() {
        assertTrue(ReaderStyle.parse(JSONObject()).widePages)
        val setting = ReaderStyle(widePages = false)
        assertEquals(setting, ReaderStyle.parse(setting.json()))
        assertEquals(2, pageColumns(true, 896f, 550f, 20, 19f))
        assertEquals(1, pageColumns(true, 896f, 550f, 20, 32f))
        assertEquals(1, pageColumns(true, 674f, 810f, 20, 19f))
        assertEquals(1, pageColumns(true, 900f, 1120f, 20, 19f))
        assertEquals(1, pageColumns(false, 1200f, 800f, 20, 19f))
    }

    @Test fun spreadsAreReversibleAcrossOddAndEvenSections() {
        val lengths = listOf(1, 2, 7, 11, 20, 3)
        for (columns in 1..2) {
            val first = Spread(0, 0)
            val visited = generateSequence(first) { it.move(true, columns, lengths.size, lengths::get) }
                .take(100).toList()
            val expected = lengths.indices.flatMap { section ->
                (0 until lengths[section] step columns).map { Spread(section, it) }
            }
            assertEquals(expected, visited)
            val back = generateSequence(visited.last()) { it.move(false, columns, lengths.size, lengths::get) }
                .take(100).toList()
            assertEquals(expected.reversed(), back)
        }
    }
}
