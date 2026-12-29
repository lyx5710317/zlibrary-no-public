package org.zlibraryno.mobile

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal fun Entry.canDeleteFile(confirmedDocuments: Set<String>): Boolean =
    isAppDownload() || (isLocalDocument() && uri in confirmedDocuments)

internal data class BookRemoval(
    val rows: List<Entry>,
    val deleteFiles: Boolean,
    val samples: List<Book> = emptyList()
) {
    val targets = if (!deleteFiles) rows else rows.filter {
        it.isAppDownload() || (samples.isEmpty() && it.isLocalDocument())
    }
    val originals = targets.filter { deleteFiles && it.isLocalDocument() }
    val skipped = rows.size - targets.size
    val canProceed get() = samples.isNotEmpty() || targets.isNotEmpty()

    fun visibleRows(current: List<Entry>): List<Entry> {
        val hidden = targets.associateBy { it.book.id }
        return current.filterNot { hidden[it.book.id]?.matchesSaved(it) == true }
    }

    companion object {
        // A sample relinked to a user's document is never an app-owned sample file.
        fun samples(books: List<Book>, records: List<Entry>): BookRemoval {
            val selected = sampleBooks.filter { sample -> books.any { it.sample && it.id == sample.id } }
            val ids = selected.map { it.id }.toSet()
            val rows = records.filter { it.book.sample && it.book.id in ids && it.status == Status.SAVED }
            return BookRemoval(rows, true, selected)
        }
    }

    fun removedSamples(success: Set<String>): Set<String> {
        if (!deleteFiles) return emptySet()
        val failed = targets.map { it.book.id }.toSet() - success
        val saved = targets.filter { it.book.sample && it.book.id in success }.map { it.book.id }
        return (samples.map { it.id } + saved).toSet() - failed
    }
}

internal data class DeleteResult(val success: Set<String>, val failed: List<String>)

internal suspend fun BookRemoval.deleteSelected(
    confirmedDocuments: Set<String>,
    delete: suspend (Entry) -> Unit
): DeleteResult {
    require(deleteFiles && targets.all { it.canDeleteFile(confirmedDocuments) })
    val success = mutableSetOf<String>()
    val failed = mutableListOf<String>()
    for (row in targets.distinctBy { it.book.id }) {
        currentCoroutineContext().ensureActive()
        try {
            delete(row)
            success += row.book.id
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            failed += row.book.title
        }
    }
    return DeleteResult(success, failed)
}

internal fun DeleteResult.summary(request: BookRemoval, hidden: Int): String {
    val parts = mutableListOf<String>()
    if (request.samples.isNotEmpty() && hidden > 0) parts += "已移除 $hidden 本样书入口"
    if (success.isNotEmpty()) parts += "已删除 " + success.size + " 个本机文件"
    if (request.skipped > 0) parts += "保留 " + request.skipped + " 本关联书籍"
    if (failed.isNotEmpty()) {
        parts += "《" + failed.first().take(20) + "》" + (if (failed.size > 1) "等 " + failed.size + " 本" else "") +
            "未能删除，记录已保留。请检查原文件和权限"
    }
    return parts.joinToString("，")
}

internal fun SearchResult.withoutSamples(excluded: Set<String>): SearchResult =
    if (excluded.isEmpty()) this else copy(books = books.filterNot { it.sample && it.id in excluded })
