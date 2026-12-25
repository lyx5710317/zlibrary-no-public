package org.zlibraryno.mobile

import android.content.Context
import androidx.compose.runtime.mutableStateOf
import androidx.core.content.edit
import java.util.Base64
import org.json.JSONObject

// A locator refers to a text block in the built-in text view, never a fragment of the book.
internal data class ReadingPoint(val percent: Int, val label: String = "", val block: Int? = null, val offset: Int = 0) {
    init {
        require(percent in 0..100 && label.length <= 100 && label.none { it.isISOControl() })
        require(block == null || block in 0..99999)
        require(offset in 0..159 && (offset == 0 || block != null))
    }
    val summary get() = listOf("$percent%", label).filter { it.isNotBlank() }.joinToString(" · ")
    // A percentage alone must not discard a precise location at the same progress.
    fun canAdoptOver(local: ReadingPoint?): Boolean =
        local == null || percent != local.percent || (block != null && (block != local.block || offset != local.offset))
    fun json() = JSONObject().put("percent", percent).put("label", label).put("block", block)
        .also { if (offset > 0) it.put("offset", offset) }

    companion object {
        fun parse(obj: JSONObject): ReadingPoint {
            val percent = obj.get("percent") as Int
            return ReadingPoint(percent, obj.getString("label"), if (obj.isNull("block")) null else obj.get("block") as Int,
                if (obj.has("offset")) obj.get("offset") as Int else 0)
        }
    }
}

internal val Entry.bookDigest: String? get() = fingerprint?.let { input ->
    runCatching { Base64.getUrlDecoder().decode(input).takeIf { it.size == 32 }?.hex() }.getOrNull()
}

internal data class ReadingSession(val entry: Entry, val fromShelf: Boolean = false)

internal val Entry.canReadText get() = book.format in listOf("TXT", "EPUB") && bookDigest != null

internal fun Entry.resumeInTextReader(usedTextReader: Boolean?, point: ReadingPoint?, paper: Boolean = false): Boolean =
    canReadText && (usedTextReader ?: (point?.block != null ||
        (point == null && opened == null && (paper || book.format == "TXT"))))

internal fun LibraryModel.preferText(row: Entry): Boolean {
    val digest = row.bookDigest ?: return false
    return row.resumeInTextReader(reading.lastReader(digest), reading.load(digest), paper)
}

internal class ReadingHistory(context: Context) {
    private val prefs = context.getSharedPreferences("reading", Context.MODE_PRIVATE)
    private val lastSaved = mutableStateOf<Pair<String, ReadingPoint>?>(null)
    fun load(digest: String): ReadingPoint? {
        lastSaved.value?.takeIf { it.first == digest }?.let { return it.second }
        return prefs.getString(digest, null)?.let {
            runCatching { ReadingPoint.parse(JSONObject(it)) }.getOrNull()
        }
    }
    fun save(digest: String, point: ReadingPoint) {
        require(davHash.matches(digest))
        prefs.edit { putString(digest, point.json().toString()) }
        lastSaved.value = digest to point
    }

    // Reader choice is local to this device. Older versions only recorded text positions.
    fun rememberReader(digest: String, builtIn: Boolean) {
        prefs.edit { putBoolean("text-$digest", builtIn) }
    }
    fun lastReader(digest: String): Boolean? =
        if (prefs.contains("text-$digest")) prefs.getBoolean("text-$digest", false) else null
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
