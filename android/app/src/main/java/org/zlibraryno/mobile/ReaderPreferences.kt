package org.zlibraryno.mobile

import android.content.Context
import androidx.core.content.edit
import org.json.JSONArray
import org.json.JSONObject

internal enum class ReaderTheme(val label: String) {
    AUTO("跟随"), DAY("白天"), NIGHT("夜间"), WARM("护眼"), PAPER("墨水屏")
}

internal data class ReaderStyle(val size: Int = 19, val leading: Int = 13, val gap: Int = 10, val margin: Int = 20,
                                val theme: ReaderTheme = ReaderTheme.AUTO, val pages: Boolean? = null,
                                val widePages: Boolean = true) {
    fun paper(appPaper: Boolean) = theme == ReaderTheme.PAPER || (theme == ReaderTheme.AUTO && appPaper)
    fun paged(appPaper: Boolean) = pages ?: paper(appPaper)
    fun json(): JSONObject = JSONObject().put("size", size).put("leading", leading).put("gap", gap)
        .put("margin", margin).put("theme", theme.name).put("pages", pages).put("widePages", widePages)

    companion object {
        fun parse(json: JSONObject) = ReaderStyle(json.optInt("size", 19).coerceIn(14, 32),
            json.optInt("leading", 13).coerceIn(4, 20), json.optInt("gap", 10).coerceIn(0, 24),
            json.optInt("margin", 20).coerceIn(8, 40),
            ReaderTheme.entries.firstOrNull { it.name == json.optString("theme") } ?: ReaderTheme.AUTO,
            json.opt("pages") as? Boolean, json.optBoolean("widePages", true))
    }
}

internal const val maxBookmarks = 500

internal fun decodeBookmarks(value: String): List<ReadingPoint> {
    val array = runCatching { JSONArray(value) }.getOrNull() ?: return emptyList()
    return (0 until minOf(maxBookmarks, array.length())).mapNotNull { i ->
        runCatching { ReadingPoint.parse(array.getJSONObject(i)) }.getOrNull()?.takeIf { it.block != null }
    }.distinctBy { it.block to it.offset }.sortedWith(compareBy({ it.block }, { it.offset }))
}

internal class ReaderPreferences(context: Context) {
    private val prefs = context.getSharedPreferences("reader-preferences", Context.MODE_PRIVATE)
    fun style() = runCatching { ReaderStyle.parse(JSONObject(prefs.getString("style", "{}")!!)) }
        .getOrDefault(ReaderStyle())

    fun save(style: ReaderStyle) = prefs.edit { putString("style", style.json().toString()) }

    // Only store local coordinates, never the search text or an excerpt of the book.
    fun bookmarks(digest: String) = decodeBookmarks(prefs.getString(digest, null).orEmpty())
    fun save(digest: String, marks: List<ReadingPoint>) {
        require(davHash.matches(digest) && marks.size <= maxBookmarks)
        prefs.edit {
            if (marks.isEmpty()) remove(digest)
            else putString(digest, JSONArray().apply { marks.forEach { put(it.json()) } }.toString())
        }
    }
}
