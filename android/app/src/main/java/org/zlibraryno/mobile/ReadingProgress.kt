package org.zlibraryno.mobile

import android.content.Context
import java.util.Base64
import org.json.JSONObject

// A locator refers to a text block in the built-in text view, never a fragment of the book.
internal data class ReadingPoint(val percent: Int, val label: String = "", val block: Int? = null) {
    init {
        require(percent in 0..100 && label.length <= 100 && label.none { it.isISOControl() })
        require(block == null || block in 0..99999)
    }
    val summary get() = listOf("$percent%", label).filter { it.isNotBlank() }.joinToString(" · ")
    fun json() = JSONObject().put("percent", percent).put("label", label).put("block", block)

    companion object {
        fun parse(obj: JSONObject): ReadingPoint {
            val percent = obj.get("percent") as Int
            return ReadingPoint(percent, obj.getString("label"), if (obj.has("block")) obj.get("block") as Int else null)
        }
    }
}

internal val Entry.bookDigest: String? get() = fingerprint?.let { input ->
    runCatching { Base64.getUrlDecoder().decode(input).takeIf { it.size == 32 }?.hex() }.getOrNull()
}

internal class ReadingHistory(context: Context) {
    private val prefs = context.getSharedPreferences("reading", Context.MODE_PRIVATE)
    fun load(digest: String): ReadingPoint? = prefs.getString(digest, null)?.let {
        runCatching { ReadingPoint.parse(JSONObject(it)) }.getOrNull()
    }
    fun save(digest: String, point: ReadingPoint) {
        require(davHash.matches(digest))
        prefs.edit().putString(digest, point.json().toString()).apply()
    }
}

internal data class RemotePoint(val revision: Long, val point: ReadingPoint?)

private val revisionFile = Regex("""[0-9]{12}\.json""")
private fun readingFolder(digest: String): String {
    require(davHash.matches(digest))
    return ".zlibraryno/progress/$digest"
}

internal suspend fun DavStore.readPoint(digest: String): RemotePoint {
    val folder = readingFolder(digest)
    val files = try { list(folder) } catch (_: DavMissing) { emptyList() }
    val current = files.filter { !it.folder && revisionFile.matches(it.name) }.maxByOrNull { it.name }
        ?: return RemotePoint(0, null)
    val revision = current.name.substringBefore('.').toLong()
    val json = JSONObject(getProgress("$folder/" + current.name).decodeToString())
    require(json.getInt("version") == 1 && revision > 0 && json.getLong("revision") == revision &&
        json.getString("sha256") == digest)
    return RemotePoint(revision, ReadingPoint.parse(json))
}

// Claim the next revision with MOVE Overwrite:F. A competing writer must reload and compare.
internal suspend fun DavStore.publishPoint(digest: String, compared: RemotePoint, point: ReadingPoint): RemotePoint {
    val folder = readingFolder(digest)
    val latest = readPoint(digest)
    if (latest.point == point) return latest
    if (latest != compared) throw Problem("另一台设备已更新进度，请重新读取后选择")
    val next = latest.revision + 1
    require(next in 1..999999999999L)
    val bytes = point.json().put("version", 1).put("revision", next).put("sha256", digest).toString().toByteArray()
    ensureFolder(folder)
    val path = folder + "/" + next.toString().padStart(12, '0') + ".json"
    if (!create(path, DavPayload(bytes)) { _, _, _ -> }) throw Problem("另一台设备刚保存了进度，请重新读取")
    return RemotePoint(next, point)
}
