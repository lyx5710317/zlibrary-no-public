package org.zlibraryno.mobile

import org.junit.Assert.*
import org.junit.Test

class ShelfIndexTest {
    private fun row(i: Int, format: String = "EPUB") = Entry(
        Book("id$i", "书目 $i", "作者 " + i % 10, format, ""), Status.SAVED,
        added = i.toLong(), uri = "content://test/$i", fingerprint = "hash-$i")

    @Test fun selectionFollowsSearchFilterAndSourceInLargeLibrary() {
        val rows = List(3000) { row(it, if (it % 2 == 0) "TXT" else "EPUB") }
        val index = ShelfIndex(rows + row(3001).copy(status = Status.RUNNING), null, ShelfOrder())
        val all = index.prepare("", ShelfFilter())
        assertEquals(3000, all.available.size)
        assertEquals("id2999", all.entries.first().book.id)
        val result = index.prepare("作者 2", ShelfFilter(format = "TXT", source = ShelfSource.IMPORTED))
        assertEquals(300, result.available.size)
        assertEquals(result.entries.map { it.book.id }.toSet(), result.available)
        assertTrue(result.entries.all { it.book.author == "作者 2" })
        assertTrue(index.prepare("作者 2", ShelfFilter(format = "EPUB")).available.isEmpty())
        for (view in ShelfView.entries) assertEquals(10 / view.columns, view.rowFor(result.entries, "id2892"))
    }

    @Test fun relinkedReplacedAndInFlightRecordsSurviveBulkRemoval() {
        val expected = List(7) { row(it) }.associateBy { it.book.id }
        val current = listOf(row(0).copy(opened = 10), row(1).copy(uri = "content://changed"),
            row(2).copy(fingerprint = "other"), row(3).copy(status = Status.WAITING),
            row(4).copy(status = Status.RUNNING), row(5).copy(added = 0), row(6).copy(downloaded = 1), row(7))
        assertEquals(listOf(current.first()), unchangedSelection(expected, current))
        assertTrue(unchangedSelection(emptyMap(), current).isEmpty())
        val removal = BookRemoval(expected.values.toList(), deleteFiles = false)
        assertEquals(current.drop(1), removal.visibleRows(current))
        assertEquals(current.drop(1), removal.visibleRows(current.drop(1)))
    }

    @Test fun cloudDistinguishesLocalCopiesAndActiveTransfersByContent() {
        fun item(i: Int, digest: Int = i) = CloudItem("$i.epub", 100L, "", digest.toString().toByteArray().sha(),
            row(i).book.copy(id = "dav-$i"), i.toLong(), "", "", "")
        val cloud = listOf(item(0), item(1), item(2, 1), item(3), item(4), item(5), item(6, 5))
        val local = row(0).copy(fingerprint = cloud[0].localHash)
        fun job(i: Int, status: Status) = Entry(cloud[i].book, status, cloudRequest = cloud[i].json().toString())
        val index = ShelfIndex(listOf(local, job(1, Status.RUNNING), job(3, Status.WAITING),
            job(4, Status.NETWORK_PAUSED)), cloud, ShelfOrder())
        val result = index.prepare("", ShelfFilter())
        assertEquals(listOf("本机记录", "下载中", "下载中", "排队中", "已暂停", null, null),
            result.entries.reversed().map(index::badge))
        assertEquals(setOf("dav-4", "dav-6"), result.available)
        assertEquals(setOf("dav-5"), index.prepare("书目 5", ShelfFilter()).available)
        assertEquals(local.uri, result.entries.last().uri)
    }
}
