package org.zlibraryno.mobile

import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import kotlin.system.measureTimeMillis

class CatalogSyncTest {
    @get:Rule val temp = TemporaryFolder()
    private val config = DavConfig(server = "https://test.invalid", user = "test", covers = false)

    private class Library(size: Int) : DavCatalogSource {
        val files = linkedMapOf<String, DavFile>()
        val directories = linkedMapOf<String, DavFile>()
        private val snapshots = mutableMapOf<String, DavFile>()
        private val data = mutableMapOf<String, ByteArray>()
        var lists = 0
        var gets = 0
        private val manifests = ".zlibraryno/manifests"
        init { repeat(size) { publish(it) } }

        fun publish(id: Int, version: Int = 1, tag: String = "\"v$version\"") {
            val hash = id.toString().toByteArray().sha()
            val name = "测试$id.epub"
            files[hash] = DavFile(name, false, 100, "\"file\"")
            directories[hash] = DavFile(hash, true, -1, tag)
            val book = JSONObject().put("sha256", hash).put("relative", name).put("bytes", 100)
            val raw = JSONObject().put("version", 1).put("book", book).toString().toByteArray()
            val path = (1700000000000L + version).toString() + "--" + raw.sha() + ".json"
            snapshots["$manifests/$hash"] = DavFile(path, false, raw.size.toLong(), "")
            data[raw.sha()] = raw
        }

        override suspend fun list(relative: String, children: Boolean): List<DavFile> {
            lists++
            return when (relative) {
                "Books" -> files.values.toList()
                manifests -> directories.values.toList()
                else -> listOf(snapshots.getValue(relative))
            }
        }

        override suspend fun asset(relative: String, hash: String, limit: Int): ByteArray {
            gets++
            return data.getValue(hash)
        }
    }

    @Test fun thousandBooks() = runBlocking {
        val source = Library(1000)
        val cold = measureTimeMillis {
            assertEquals(1000, CloudCatalog(config, temp.root).refresh(source) { _, _ -> }.size)
        }
        println("cold ms=$cold lists=${source.lists} gets=${source.gets}")
        assertEquals(1002, source.lists)
        assertEquals(1000, source.gets)
        source.lists = 0
        source.gets = 0
        val warm = measureTimeMillis {
            assertEquals(1000, CloudCatalog(config, temp.root).refresh(source) { _, _ -> }.size)
        }
        println("warm ms=$warm lists=${source.lists} gets=${source.gets}")
        assertEquals(2, source.lists)
        assertEquals(0, source.gets)
        source.publish(42, 2)
        source.lists = 0
        val catalog = CloudCatalog(config, temp.root)
        val before = catalog.read()
        val after = catalog.refresh(source) { _, _ -> }
        assertEquals(3, source.lists)
        assertEquals(CatalogChanges(0, 1, 0), catalogChanges(before, after))
        assertEquals(CatalogChanges(0, 0, 0), catalogChanges(after, after.reversed()))
    }

    @Test fun measuresCachedAndFullListingWithoutRetainingPaths() = runBlocking {
        val source = Library(4)
        val catalog = CloudCatalog(config, temp.root)
        val cold = MeasuredCatalog(source)
        catalog.refresh(cold) { _, _ -> }
        assertEquals(6, cold.directories)
        assertEquals(4, cold.assets)
        val cached = MeasuredCatalog(source)
        catalog.refresh(cached) { _, _ -> }
        assertEquals("普通刷新 20 毫秒 · 目录 2 次 · 书目与封面 0 次", cached.summary(20, false))
        val full = MeasuredCatalog(source)
        catalog.refresh(full, true) { _, _ -> }
        assertEquals(6, full.directories)
        assertEquals(0, full.assets)
    }

    @Test fun expiredMissingAndWeakTagsDoNotHideNewSnapshots() = runBlocking {
        val source = Library(3)
        source.publish(1, tag = "")
        source.publish(2, tag = "W/\"weak\"")
        val catalog = CloudCatalog(config, temp.root)
        suspend fun sync(hour: Int, full: Boolean = false): List<CloudItem> {
            source.lists = 0
            return catalog.refresh(source, full, hour * 3600000L) { _, _ -> }
        }
        val before = sync(10)
        assertEquals(5, source.lists)
        source.publish(0, 2, "\"v1\"")
        source.publish(1, 2, "")
        source.publish(2, 2, "W/\"weak\"")
        val partial = sync(33)
        assertEquals(4, source.lists)
        assertEquals(CatalogChanges(0, 2, 0), catalogChanges(before, partial))
        val corrected = sync(34)
        assertEquals(5, source.lists)
        assertEquals(CatalogChanges(0, 1, 0), catalogChanges(partial, corrected))
        source.publish(0, 3, "\"v1\"")
        val forced = sync(35, true)
        assertEquals(5, source.lists)
        assertEquals(CatalogChanges(0, 1, 0), catalogChanges(corrected, forced))
        sync(1)
        assertEquals(5, source.lists)
    }

    @Test fun additionsRemovalsAndCacheDamage() = runBlocking {
        val source = Library(3)
        val catalog = CloudCatalog(config, temp.root)
        val previous = catalog.refresh(source) { _, _ -> }
        val dir = temp.root.resolve(config.scope())
        val hints = dir.resolve("manifest-listings.cache")
        hints.writeBytes(hints.readBytes().apply { this[0] = 0 })
        dir.listFiles()!!.first { it.name.length == 69 }.writeText("damaged")
        source.lists = 0
        source.gets = 0
        assertEquals(previous, catalog.refresh(source) { _, _ -> })
        assertEquals(5, source.lists)
        assertEquals(1, source.gets)
        val hash = source.files.keys.first()
        source.files.remove(hash)
        source.directories.remove(hash)
        source.publish(4)
        source.lists = 0
        val changed = catalog.refresh(source) { _, _ -> }
        assertEquals(3, source.lists)
        assertEquals(CatalogChanges(1, 0, 1), catalogChanges(previous, changed))
        assertEquals(changed, catalog.read())
        catalog.clear()
        assertFalse(dir.exists())
    }
}
