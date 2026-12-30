package org.zlibraryno.mobile

import androidx.compose.runtime.*
import androidx.room.withTransaction
import androidx.core.content.edit
import kotlinx.coroutines.*
import okhttp3.HttpUrl
import org.json.JSONObject

private val LibraryApp.catalogPrefs get() = getSharedPreferences("opds", 0)

private data class CatalogRequest(val url: HttpUrl?, val back: Boolean, val query: String)

private fun LibraryApp.catalogs() = catalogPrefs.all.mapNotNull { (key, raw) ->
    if (!key.startsWith("catalog:")) return@mapNotNull null
    runCatching {
        val obj = JSONObject(raw.toString())
        Catalog.from(obj.getString("name"), obj.getString("url"), obj.getString("user"))
    }.getOrNull()
}.sortedBy { it.name }

internal fun LibraryApp.opdsClientFor(book: Book): OpdsClient {
    val catalog = catalogs().find { it.owns(book) }
        ?: throw Problem("请重新添加原 OPDS 书库")
    return clientFor(catalog)
}

private fun LibraryApp.clientFor(catalog: Catalog): OpdsClient {
    val secret = catalogPrefs.getString("password:" + catalog.key, null) ?: throw Problem("请重新添加书库")
    return OpdsClient(this, catalog, openSecret(catalog.scope, secret))
}

internal class OpdsLibrary(private val app: LibraryApp, private val scope: CoroutineScope) {
    var visible by mutableStateOf(false)
    var queueing by mutableStateOf(false)
        private set
    var saved by mutableStateOf(app.catalogs())
        private set
    var current by mutableStateOf(saved.find { it.key == app.catalogPrefs.getString("current", null) } ?: saved.firstOrNull())
        private set
    var page by mutableStateOf<OpdsPage?>(null)
        private set
    var client by mutableStateOf<OpdsClient?>(null)
        private set
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf("")
        private set
    private var unfinished by mutableStateOf<CatalogRequest?>(null)
    val canRetry get() = !busy && unfinished != null
    private var job: Job? = null
    private var history = listOf<HttpUrl>()
    val hasParent get() = page?.url != null && page?.url != current?.url
    private var searchTemplate by mutableStateOf<String?>(null)
    val canSearch get() = searchTemplate != null

    private fun work(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = ""
        job = scope.launch {
            try { block() }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                ensureActive()
                error = (e as? Problem)?.hint ?: "无法读取书目，请检查地址、网络和共享状态"
            } finally { busy = false }
        }
    }

    fun stop() { job?.cancel() }
    fun forget(catalog: Catalog) {
        if (busy) return
        if (queueing || app.activeOpdsBook?.let(catalog::owns) == true || app.pending.values.any { catalog.owns(it.book) }) {
            error = "OPDS 正在下载，请完成或取消任务后再移除连接"
            return
        }
        app.catalogPrefs.edit { remove("catalog:" + catalog.key); remove("password:" + catalog.key) }
        saved = saved - catalog
        if (current == catalog) select(saved.firstOrNull())
    }

    fun select(catalog: Catalog?) {
        if (busy) return
        unfinished = null
        current = catalog
        page = null
        client = null
        error = ""
        history = emptyList()
        searchTemplate = null
        app.catalogPrefs.edit { putString("current", catalog?.key) }
    }

    fun connect(name: String, address: String, user: String, password: String, done: () -> Unit) = work {
        unfinished = null
        val catalog = Catalog.from(name, address, user)
        val connection = OpdsClient(app, catalog, password)
        val result = connection.feed(catalog.url)
        val secret = withContext(Dispatchers.IO) { sealSecret(catalog.scope, password) }
        val json = JSONObject().put("name", catalog.name).put("url", catalog.url.toString()).put("user", catalog.user)
        app.catalogPrefs.edit {
            putString("catalog:" + catalog.key, json.toString())
            putString("password:" + catalog.key, secret)
            putString("current", catalog.key)
        }
        saved = app.catalogs()
        current = catalog
        history = emptyList()
        client = connection
        page = result
        searchTemplate = result.search
        done()
    }

    fun retry() {
        unfinished?.let { open(it.url, it.back, it.query) }
    }

    fun open(url: HttpUrl? = null, back: Boolean = false, query: String = "") = work {
        val catalog = current ?: return@work
        unfinished = CatalogRequest(url, back, query)
        val connection = client ?: withContext(Dispatchers.IO) { app.clientFor(catalog) }
        val target = when {
            query.isNotBlank() -> withContext(Dispatchers.IO) {
                val search = searchTemplate ?: throw Problem("此书库未提供搜索")
                val (base, template) = if ("{searchTerms}" in search) catalog.url to search else {
                    val description = catalog.resolve(catalog.url, search) ?: throw Problem("搜索地址不可用")
                    val doc = parseBookXml(connection.bytes(description, 65536).decodeBookText())
                    val supported = doc.tags("Url").map { it.getAttribute("template") }
                        .firstOrNull { catalog.searchTarget(description, it, query) != null }
                        ?: throw Problem("未找到同一书库的搜索入口")
                    description to supported
                }
                catalog.searchTarget(base, template, query)
                    ?: throw Problem("搜索地址与书库不匹配")
            }
            back -> history.lastOrNull() ?: catalog.url
            else -> url ?: page?.url ?: catalog.url
        }
        val result = connection.feed(target)
        val last = page?.url
        history = when {
            target == catalog.url -> emptyList()
            back -> history.dropLast(1)
            last != null && last != target -> (history + last).takeLast(24)
            else -> history
        }
        if (target == catalog.url) searchTemplate = result.search
        client = connection
        page = result
        unfinished = null
    }

    fun enqueue(books: List<Book>, message: (String) -> Unit) {
        if (queueing) return message("正在添加 OPDS 下载任务")
        queueing = true
        scope.launch {
            try {
                app.ready.await()
                val count = withContext(NonCancellable) {
                    val rows = app.db.withTransaction {
                        val distinct = books.filter { it.opds }.distinctBy { it.id }
                        val reserved = distinct.map { it.id }.chunked(500).flatMap { app.dao.reservedIds(it) }.toHashSet()
                        val new = distinct.filterNot { it.id in reserved }.map { Entry(it) }
                        if (new.isNotEmpty()) app.dao.putAll(new)
                        new
                    }
                    when {
                        rows.isEmpty() -> 0
                        app.enqueueBatch(rows.map { Ticket(it.book, it.book.url, "") }, rows) -> rows.size
                        else -> -1
                    }
                }
                message(when {
                    count < 0 -> "请在应用前台继续下载"
                    count > 0 -> "已加入下载队列 · $count 本"
                    else -> "未添加新任务，请查看下载页"
                })
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { message("无法加入下载队列") }
            finally { queueing = false }
        }
    }
}
