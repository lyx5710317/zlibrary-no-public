package org.zlibraryno.mobile

import android.content.Context
import androidx.compose.runtime.*
import androidx.core.content.edit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject

// A bookmark contains the book page only. Never store cover links, query strings or download tickets.
internal fun Book.laterCopy(): Book? {
    val origin = originOf(url) ?: return null
    if (sample || validBookId(origin, url) != id || url.length > 4096 || title.isBlank()) return null
    val clean = url.toHttpUrlOrNull()?.newBuilder()?.query(null)?.fragment(null)?.build() ?: return null
    return copy(title = title.take(400), author = author.take(240), language = language.take(50),
        format = format.take(20), size = size.take(40), year = year.take(20), url = clean.toString(), cover = "")
}

internal fun Book.laterJson(time: Long) = JSONObject().put("url", url).put("title", title).put("author", author)
    .put("format", format).put("year", year).put("language", language).put("size", size).put("time", time)

internal fun laterBook(obj: JSONObject): Book? {
    val url = obj.optString("url")
    val id = validBookId(originOf(url) ?: return null, url) ?: return null
    return Book(id, obj.optString("title"), obj.optString("author"), obj.optString("format"), url,
        obj.optString("language"), obj.optString("year"), obj.optString("size")).laterCopy()
}

internal class ReadingList(context: Context, scope: CoroutineScope) {
    private val prefs = context.getSharedPreferences("read-later", Context.MODE_PRIVATE)
    var books by mutableStateOf(emptyMap<String, Book>())
        private set
    var ready by mutableStateOf(false)
        private set

    init {
        scope.launch {
            books = withContext(Dispatchers.IO) {
                prefs.all.values.mapNotNull { raw ->
                    runCatching {
                        val obj = JSONObject(raw as String)
                        obj.getLong("time") to requireNotNull(laterBook(obj))
                    }.getOrNull()
                }.sortedByDescending { it.first }.take(500).map { it.second }.associateBy { it.id }
            }
            ready = true
        }
    }

    fun toggle(book: Book): String {
        if (!ready) return "正在读取收藏，请稍候"
        if (book.id in books) {
            prefs.edit { remove(book.id) }
            books = books - book.id
            return "已取消收藏"
        }
        val clean = book.laterCopy() ?: return "无法收藏此书"
        if (books.size >= 500) return "稍后下载最多保留 500 本"
        prefs.edit { putString(clean.id, clean.laterJson(System.currentTimeMillis()).toString()) }
        books = mapOf(clean.id to clean) + books
        return "已收藏到书库的「稍后下载」"
    }

    fun addMissing(items: List<Book>) {
        val additions = items.filterNot { it.id in books }.take(500 - books.size)
        prefs.edit {
            additions.forEach { putString(it.id, it.laterJson(System.currentTimeMillis()).toString()) }
        }
        books = books + additions.associateBy { it.id }
    }
}
