package org.zlibraryno.mobile

import org.junit.Assert.*
import org.junit.Test
import java.io.File

class UpdateFeedTest {
    @Test fun cachedProgressTracksTheCommittedApkOrAValidPrefix() {
        assertEquals(true to 20L, cachedUpdateBytes(20, 20, 0))
        assertEquals(false to 8L, cachedUpdateBytes(20, 0, 8))
        assertEquals(false to 20L, cachedUpdateBytes(20, 0, 20))
        assertEquals(false to 0L, cachedUpdateBytes(20, 0, 21))
    }
    @Test fun sharedManifestAndTampering() {
        val root = File("../..")
        val text = File(root, "updates.json").readText()
        val key = File(root, "src/update-key.txt").readText()
        val update = verifyUpdateFeed(text, key)
        assertTrue(update.code > 0)
        assertEquals(update, update.newerThan(update.code - 5))
        assertNull(update.newerThan(update.code))
        assertNull(update.newerThan(update.code + 1))
        assertFalse(update.samePackage(update.copy(code = update.code - 3)))
        assertFalse(update.samePackage(update.copy(hash = "a".repeat(64))))
        assertTrue(update.samePackage(update.copy(sequence = update.sequence + 1)))
        assertTrue(update.url.endsWith("android-validation.apk"))
        assertThrows(IllegalArgumentException::class.java) {
            verifyUpdateFeed(text.replace("android", "tampered"), key)
        }
    }

    @Test fun acceptFullRestartOrExactRangeOnly() {
        assertTrue(invalidateUpdatePrefix(416, 8))
        assertTrue(invalidateUpdatePrefix(206, 8))
        assertFalse(invalidateUpdatePrefix(503, 8))
        assertEquals(0L, updateOffset(8, 20, 200, null, 20))
        assertEquals(8L, updateOffset(8, 20, 206, "bytes 8-19/20", 12))
        assertThrows(IllegalArgumentException::class.java) { updateOffset(8, 20, 206, "bytes 7-19/20", 13) }
        assertThrows(IllegalArgumentException::class.java) { updateOffset(8, 20, 206, "bytes 8-19/20", 10) }
        assertThrows(IllegalArgumentException::class.java) { updateOffset(0, 20, 404, null, -1) }
    }
}
