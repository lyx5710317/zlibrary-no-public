package org.zlibraryno.mobile

import android.util.AtomicFile
import java.io.File
import kotlinx.coroutines.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject

private const val MAX_PAGE_BYTES = 384 * 1024
private const val MAX_AGE_MS = 24 * 60 * 60 * 1000L

// Cache a single result page. Rebuild pagination from filters instead of storing
// arbitrary URL parameters, session data, image requests or download tickets.
internal data class SavedSearch(
    val site: String, val request: Search, val result: SearchResult, val time: Long,
    val index: Int, val offset: Int
) {
    fun encode(): ByteArray {
        require(result.books.size in 1..150)
        val books = JSONArray()
        for (book in result.books) {
            val url = book.url.toHttpUrl().newBuilder().query(null).fragment(null).build().toString()
            require(validBookId(site, url) == book.id)
            books.put(JSONObject().put("url", url).put("title", book.title).put("author", book.author)
                .put("format", book.format).put("language", book.language).put("year", book.year).put("size", book.size))
        }
        return JSONObject().put("site", site).put("time", time).put("term", request.text)
                .put("format", request.format).put("language", request.language).put("page", request.page).put("year", request.year)
            .put("next", result.next != null).put("incomplete", result.incomplete)
            .put("index", index).put("offset", offset).put("books", books)
            .toString().toByteArray().also { require(it.size <= MAX_PAGE_BYTES) }
    }

    companion object {
        fun decode(data: ByteArray, verifiedSite: String?, now: Long): SavedSearch? = runCatching {
            require(data.size in 1..MAX_PAGE_BYTES)
            val obj = JSONObject(data.decodeToString(throwOnInvalidSequence = true))
            val site = obj.getString("site")
            require(site == SAMPLE_SITE || site == verifiedSite)
            val time = obj.getLong("time")
            require(time in (now - MAX_AGE_MS)..now)
            val query = Search(obj.getString("term"), obj.getString("format"), obj.getString("language"), obj.getInt("page"),
                year = obj.optString("year"))
            require(query.text.length in 1..200 && query.page in 1..100000 &&
                (query.format.isEmpty() || query.format in formats) && query.language in languages)
            query.url(site)
            val items = obj.getJSONArray("books")
            require(items.length() in 1..150)
            val books = List(items.length()) { i ->
                val book = items.getJSONObject(i)
                val url = book.getString("url")
                require(url.length <= 4096 && '?' !in url && '#' !in url)
                val id = requireNotNull(validBookId(site, url))
                Book(id, book.getString("title").take(400), book.getString("author").take(240),
                    book.getString("format"), url, book.getString("language"), book.getString("year"), book.getString("size"))
            }
            require(books.distinctBy { it.id }.size == books.size)
            val next = if (obj.getBoolean("next")) query.copy(page = query.page + 1).url(site) else null
            val prev = if (query.page > 1) query.copy(page = query.page - 1).url(site) else null
            SavedSearch(site, query, SearchResult(books, next, prev, obj.getBoolean("incomplete")), time,
                obj.optInt("index").coerceIn(0, books.size + 2), obj.optInt("offset").coerceIn(0, 16384))
        }.getOrNull()
    }
}

internal class SearchCache(private val app: LibraryApp) {
    @OptIn(ExperimentalCoroutinesApi::class)
    private val io = Dispatchers.IO.limitedParallelism(1)
    private val file by lazy { AtomicFile(File(app.cacheDir, "last-search.json")) }

    suspend fun size(): Long = withContext(io) { file.baseFile.length() }

    suspend fun read(verifiedSite: String?): SavedSearch? = withContext(io) {
        runCatching {
            require(file.baseFile.length() in 1L..MAX_PAGE_BYTES.toLong())
            SavedSearch.decode(file.readFully(), verifiedSite, System.currentTimeMillis())
        }.getOrNull().also { if (it == null) file.delete() }
    }

    fun replace(page: SavedSearch?) {
        app.scope.launch(io) {
            // Losing a cache entry must never break the foreground search.
            runCatching {
                if (page == null) return@runCatching file.delete()
                val bytes = page.encode()
                val stream = file.startWrite()
                try {
                    stream.write(bytes)
                    file.finishWrite(stream)
                } catch (e: Exception) {
                    file.failWrite(stream)
                    throw e
                }
            }.onFailure { file.delete() }
        }
    }
}
