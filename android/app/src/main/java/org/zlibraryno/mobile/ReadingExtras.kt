package org.zlibraryno.mobile

import org.json.JSONArray
import org.json.JSONObject

internal const val extrasLimit = 1024 * 1024
private val revisionFileName = Regex("""[0-9]{12}\.json""")

// Like reading progress, each collection is append-only. Two devices cannot overwrite one revision.
internal suspend fun DavStore.mergeExtras(key: String, local: JSONArray,
                                          combine: (JSONArray, JSONArray) -> JSONArray): JSONArray {
    require(key == "later" || key == "history" || davHash.matches(key))
    val folder = ".zlibraryno/reader/" + key
    val files = try { list(folder) } catch (_: DavMissing) { emptyList() }
    val name = files.filter { !it.folder && revisionFileName.matches(it.name) }.maxOfOrNull { it.name }
    val revision = name?.take(12)?.toLong() ?: 0
    val remote = if (name == null) JSONArray() else {
        val bytes = getReadingExtras("$folder/$name")
        require(bytes.size in 1..extrasLimit)
        val data = JSONObject(bytes.decodeToString(throwOnInvalidSequence = true))
        require(data.getInt("version") == 1 && data.getString("key") == key && data.getLong("revision") == revision)
        data.getJSONArray("items")
    }
    val merged = combine(remote, local)
    if (merged.toString() == remote.toString()) return merged
    val next = revision + 1
    require(next in 1..999999999999L)
    val bytes = JSONObject().put("version", 1).put("key", key).put("revision", next)
        .put("items", merged).toString().toByteArray()
    if (bytes.size > extrasLimit) throw Problem("记录过大，未写入网盘")
    ensureFolder(folder)
    if (!create(folder + "/" + next.toString().padStart(12, '0') + ".json", DavPayload(bytes)) { _, _, _ -> })
        throw Problem("其他设备刚更新记录，请重新合并")
    return merged
}

internal fun mergeHistory(remote: JSONArray, local: JSONArray): JSONArray {
    fun terms(input: JSONArray): List<String> {
        require(input.length() <= 6)
        return List(input.length()) { input.getString(it).also { term ->
            require(term.length in 1..200 && term.none(Char::isISOControl))
        } }
    }
    // Repeated merges must not cause two devices to alternate the order indefinitely.
    val previous = terms(remote)
    val fresh = terms(local).filterNot { it in previous }
    return JSONArray((fresh + previous).distinct().take(6))
}

internal fun mergeLater(remote: JSONArray, local: JSONArray): JSONArray {
    val seen = mutableSetOf<String>()
    val merged = JSONArray()
    for (input in listOf(remote, local)) {
        require(input.length() <= 500)
        for (i in 0 until input.length()) {
            val item = input.getJSONObject(i)
            val book = requireNotNull(laterBook(item))
            if (seen.add(book.id)) merged.put(book.laterJson(0))
        }
    }
    if (merged.length() > 500) throw Problem("合并后将超过 500 本，未改变已有收藏")
    return merged
}

internal data class ReaderExtras(val marks: List<ReadingPoint>, val state: ReadingState?) {
    fun array() = JSONArray().put(state?.name.orEmpty()).put(JSONArray().apply { marks.forEach { put(it.json()) } })
    companion object {
        fun parse(value: JSONArray): ReaderExtras {
            if (value.length() == 0) return ReaderExtras(emptyList(), null)
            require(value.length() == 2)
            val state = value.getString(0).takeIf { it.isNotEmpty() }?.let { ReadingState.valueOf(it) }
            require(state != ReadingState.ALL)
            val marks = value.getJSONArray(1)
            require(marks.length() <= maxBookmarks)
            val parsed = List(marks.length()) { ReadingPoint.parse(marks.getJSONObject(it)).also { p -> require(p.block != null) } }
            return ReaderExtras(parsed, state)
        }
    }
}

internal fun mergeReaderExtras(remote: JSONArray, local: JSONArray): JSONArray {
    val old = ReaderExtras.parse(remote)
    val current = ReaderExtras.parse(local)
    val marks = (old.marks + current.marks).distinctBy { it.block to it.offset }.sortedWith(compareBy({ it.block }, { it.offset }))
    if (marks.size > maxBookmarks) throw Problem("合并后超过 500 个书签，未写入")
    return ReaderExtras(marks, current.state ?: old.state).array()
}

internal fun canPublishProgress(previous: ReadingPoint?, current: ReadingPoint, remote: ReadingPoint?): Boolean {
    if (remote != null && remote != previous) return false
    if (previous == null) return true
    if (current.percent != previous.percent) return current.percent > previous.percent
    val block = current.block ?: return false
    val old = previous.block ?: return true
    return block > old || (block == old && current.offset > previous.offset)
}
