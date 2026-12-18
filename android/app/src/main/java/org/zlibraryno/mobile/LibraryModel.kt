package org.zlibraryno.mobile

import android.app.Application
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebStorage
import androidx.core.content.edit
import androidx.core.net.toUri
import androidx.compose.runtime.*
import androidx.compose.foundation.lazy.LazyListState
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.receiveAsFlow
import okhttp3.Request

enum class Page(val title: String) { SEARCH("搜索"), TRANSFERS("下载"), SHELF("书库") }

class LibraryModel(application: Application) : AndroidViewModel(application) {
    val app = application as LibraryApp
    private val reader = SiteReader(app)
    private val notices = Channel<String>(Channel.BUFFERED)
    val messages = notices.receiveAsFlow()
    val rows = app.dao.all()
    internal val sharing = BookSharing(app, viewModelScope)
    internal val cloud = CloudLibrary(app, viewModelScope)
    internal val reading = ReadingHistory(app)
    internal var readingBook by mutableStateOf<ReadingSession?>(null)
    internal val paper get() = app.paper
    internal var volumePages by mutableStateOf(app.prefs.getBoolean("volumePages", false))
        private set
    internal val homePage get() = if (paper) Page.SHELF else Page.SEARCH
    var page by mutableStateOf(homePage)
    internal var retryBook by mutableStateOf<Book?>(null)
    var settings by mutableStateOf(false)
    var login by mutableStateOf(false)
    var account by mutableStateOf(UNCONFIRMED)
    var network by mutableStateOf("未检测")
    var site by mutableStateOf(app.site)
    var registry by mutableStateOf<SiteList?>(null)
    var checking by mutableStateOf(false)
    var registryNotice by mutableStateOf("")
        private set
    var input by mutableStateOf("")
    var format by mutableStateOf(app.prefs.getString("searchFormat", "").orEmpty().takeIf { it in formats }.orEmpty())
        private set
    var language by mutableStateOf(app.prefs.getString("searchLanguage", "").orEmpty().takeIf { it in languages }.orEmpty())
        private set
    var searchList by mutableStateOf(LazyListState())
        private set
    val shelfList = LazyListState()
    val downloadsList = LazyListState()
    private data class SavedPage(val request: Search, val result: SearchResult, val list: LazyListState)
    private val previousPages = linkedMapOf<Int, SavedPage>()
    var shelfQuery by mutableStateOf("")
        private set
    var shelfFilter by mutableStateOf(ShelfFilter(
        app.prefs.getString("shelfFormat", "").orEmpty().takeIf { it in davFormats }.orEmpty(),
        ShelfSource.entries.find { it.name == app.prefs.getString("shelfSource", null) } ?: ShelfSource.ALL,
        app.prefs.getBoolean("shelfRecent", false)))
        private set
    var shelfView by mutableStateOf(ShelfView.restore(app.prefs.getString("shelfView", if (paper) "LIST" else null)))
        private set
    var shelfOrder by mutableStateOf(ShelfOrder(
        ShelfColumn.entries.find { it.name == app.prefs.getString("shelfColumn", null) } ?: ShelfColumn.ADDED,
        app.prefs.getBoolean("shelfDescending", true)))
        private set
    var query by mutableStateOf<Search?>(null)
    var samples by mutableStateOf(false)
    var result by mutableStateOf<SearchResult?>(null)
    var problem by mutableStateOf<Problem?>(null)
    var searching by mutableStateOf(false)
    var preparing by mutableStateOf<Book?>(null)
    var importing by mutableStateOf(false)
    var selected by mutableStateOf<Book?>(null)
    var recent by mutableStateOf(app.prefs.getString("recent", "").orEmpty().lines().filter { it.isNotBlank() })
    private var lookup: Job? = null
    private var preparation: Job? = null
    private var check: Job? = null
    private var session: Job? = null
    private var checkedAt = 0L

    init {
        if (app.prefs.getString("shelfView", null) == "TABLE") {
            app.prefs.edit { putString("shelfView", shelfView.name) }
        }
        viewModelScope.launch {
            app.ready.await()
            registry = app.registry.current
            restoreAccount()
        }
    }

    fun restoreAccount(force: Boolean = false) {
        val target = site
        if (login || account == "正在清除会话…" || registry?.check(target) != SiteState.VERIFIED || session?.isActive == true) return
        val now = android.os.SystemClock.elapsedRealtime()
        if (!force && checkedAt > 0 && now - checkedAt < 15 * 60_000L) return
        val hasSession = try {
            force || !webComponent { CookieManager.getInstance().getCookie(target) }.isNullOrBlank()
        } catch (e: WebProblem) {
            account = e.hint
            return
        }
        if (!hasSession) {
            if (account == SIGNED_IN || account == UNCONFIRMED || account == WEB_UNAVAILABLE) account = SIGN_IN
            return
        }
        checkedAt = now
        session = viewModelScope.launch {
            account = "检查登录中…"
            val state = try {
                reader.restore(target)
            } catch (e: CancellationException) { throw e }
            catch (e: WebProblem) { e.hint }
            catch (_: Exception) { UNCONFIRMED }
            if (isActive && !login && site == target && app.permitted(target)) {
                account = state
                if (state == UNCONFIRMED) checkedAt = 0
            }
        }
    }

    fun openLogin() {
        session?.cancel()
        if (account == "检查登录中…") account = UNCONFIRMED
        login = true
    }

    fun visitDownloads() {
        readingBook = null
        cloud.settings = false
        cloud.selection = null
        settings = false
        login = false
        selected = null
        page = Page.TRANSFERS
    }

    fun message(text: String) { notices.trySend(text) }

    fun searchShelf(text: String) {
        if (shelfQuery == text) return
        shelfQuery = text
        shelfList.requestScrollToItem(0)
    }

    fun filterShelf(filter: ShelfFilter, order: ShelfOrder = shelfOrder) {
        if (filter == shelfFilter && order == shelfOrder) return
        shelfList.requestScrollToItem(0)
        shelfFilter = filter
        shelfOrder = order
        app.prefs.edit {
            putString("shelfColumn", order.column.name)
            putBoolean("shelfDescending", order.descending)
            putString("shelfFormat", filter.format)
            putString("shelfSource", filter.source.name)
            putBoolean("shelfRecent", filter.recent)
        }
    }

    fun searchFilters(format: String = this.format, language: String = this.language) {
        this.format = format
        this.language = language
        app.prefs.edit {
            putString("searchFormat", format)
            putString("searchLanguage", language)
        }
    }

    fun showShelf(view: ShelfView, entries: List<Entry>) {
        if (shelfView == view) return
        val firstRow = shelfList.firstVisibleItemIndex
        val firstId = shelfList.layoutInfo.visibleItemsInfo.firstOrNull { it.index == firstRow }?.key as? String
        shelfList.requestScrollToItem(view.rowFor(entries, firstId))
        shelfView = view
        app.prefs.edit { putString("shelfView", view.name) }
    }

    internal fun changeDisplay(mode: DisplayMode) {
        app.setDisplay(mode)
        if (!app.prefs.contains("shelfView")) {
            shelfView = if (paper) ShelfView.LIST else ShelfView.COVERS
            shelfList.requestScrollToItem(0)
        }
    }

    internal fun changeVolumePages(enabled: Boolean) {
        volumePages = enabled
        app.prefs.edit { putBoolean("volumePages", enabled) }
    }

    fun clearHistory() {
        recent = emptyList()
        app.prefs.edit { remove("recent") }
    }

    fun resetSearch() {
        lookup?.cancel()
        searching = false
        samples = false
        previousPages.clear()
        searchList = LazyListState()
        query = null
        result = null
        problem = null
        selected = null
    }

    fun previousPage() {
        val current = query ?: return
        if (current.page <= 1) return
        val cached = previousPages.remove(current.page - 1)
        if (cached == null) {
            search(current.copy(page = current.page - 1, pageLink = result?.previous), samples)
            return
        }
        lookup?.cancel()
        searching = false
        problem = null
        query = cached.request
        result = cached.result
        searchList = cached.list
    }

    fun search(request: Search = Search(searchTerm(input), format, language), sample: Boolean = false) {
        if (request.text.isBlank() || request.text in listOf(".", "..")) return message("请输入书名、作者或 ISBN")
        if (!sample && registry?.check(site) != SiteState.VERIFIED) {
            settings = true
            return message("请核验站点")
        }
        val current = query
        val previous = result
        val sameSearch = current != null && sample == samples &&
            current.copy(page = request.page, pageLink = request.pageLink) == request
        if (!sameSearch) resetSearch() else {
            lookup?.cancel()
            if (request.page != current.page) {
                if (request.page > current.page && previous != null) {
                    previousPages[current.page] = SavedPage(current, previous, searchList)
                    if (previousPages.size > 4) previousPages.remove(previousPages.keys.first())
                }
                result = null
                searchList = LazyListState()
            }
        }
        query = request
        samples = sample
        problem = null
        if (!sample) {
            recent = (listOf(request.text) + recent).distinct().take(6)
            app.prefs.edit { putString("recent", recent.joinToString("\n")) }
        }
        lookup = viewModelScope.launch {
            searching = true
            try {
                val found = reader.search(if (sample) SAMPLE_SITE else site, request)
                ensureActive()
                val earlier = previousPages[request.page - 1]?.result?.books
                if (found.books.isNotEmpty() && earlier?.map { it.id } == found.books.map { it.id })
                    throw Problem("站点重复返回了上一页的书籍，请返回或稍后重试")
                result = found
                if (!sample) network = "连接正常"
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                problem = e as? Problem ?: Problem("读取结果失败，请重试")
                if (!sample) problem?.account?.let { session?.cancel(); account = it }
            } finally {
                if (isActive) searching = false
            }
        }
    }

    fun retrySearch() { query?.let { search(it, samples) } }

    fun download(book: Book, confirmedRetry: Boolean = false) {
        if (book.cloud) {
            cloud.enqueue(book, ::message)
            return
        }
        if (preparing != null) return message("正在获取下载地址，请稍候")
        if (book.format !in formats) return message("请选择 EPUB、PDF 或 TXT 版本")
        selected = null
        preparation = viewModelScope.launch {
            preparing = book
            val row = Entry(book)
            var registered = false
            val useBrowser = !book.sample && (confirmedRetry || app.site != SAMPLE_SITE)
            try {
                app.ready.await()
                val existing = app.dao.get(book.id)
                if (existing?.status in listOf(Status.WAITING, Status.RUNNING, Status.SAVED)) return@launch
                if (!confirmedRetry && existing?.needsRetryConfirmation() == true) {
                    retryBook = book
                    return@launch
                }
                withContext(NonCancellable) {
                    app.dao.put(row)
                    registered = true
                }
                val ticket = reader.prepare(book).copy(viaPage = useBrowser, confirmedRetry = confirmedRetry)
                withContext(NonCancellable) {
                    if (app.enqueue(ticket, row)) message("已加入下载")
                    else message("下载已暂停，请到下载页查看")
                }
            } catch (e: CancellationException) {
                if (registered) withContext(NonCancellable) { app.dao.cancelWaiting(book.id) }
                throw e
            } catch (e: Exception) {
                val failure = e as? Problem ?: Problem("获取文件失败，请稍后重试")
                if (failure.hold) app.hold("队列已暂停，请检查账号和网络后手动重试")
                failure.account?.let { session?.cancel(); account = it }
                val hint = downloadFailure(failure, confirmedRetry)
                if (registered) app.dao.put(row.copy(status = Status.FAILED, error = hint, httpStatus = failure.httpStatus))
                message(hint)
            } finally {
                preparing = null
            }
        }
    }

    fun stopPreparing() { preparation?.cancel() }

    fun import(uri: Uri, replace: String? = null) {
        if (importing) return
        viewModelScope.launch {
            importing = true
            try {
                message(app.importFile(uri, replace))
            } catch (e: Exception) {
                message((e as? Problem)?.hint ?: "无法导入，请选择可长期访问的本地文件")
            } finally {
                importing = false
            }
        }
    }

    fun saveSite(value: String) {
        val address = siteAddress(value) ?: return
        if (registry?.check(address) != SiteState.VERIFIED) return
        if (site == address) return
        if (preparing != null || app.activeTransfer != null || app.pending.isNotEmpty()) {
            message("请在当前下载结束后更改站点")
            return
        }
        resetSearch()
        check?.cancel()
        session?.cancel()
        checkedAt = 0
        network = "未检测"
        account = "登录状态待确认"
        site = address
        app.prefs.edit { putString("site", address) }
        message("已保存站点")
        restoreAccount()
    }

    fun refresh(local: Uri? = null) {
        if (checking) return
        viewModelScope.launch {
            checking = true
            registryNotice = ""
            val previousVersion = registry?.version
            try {
                withContext(Dispatchers.IO) {
                    app.ready.await()
                    if (local == null) app.registry.refresh(app.client)
                    else {
                        val file = app.contentResolver.openInputStream(local) ?: throw Problem("无法打开名单文件")
                        app.registry.install(registryBytes(file))
                    }
                }
                registry = app.registry.current
                if (registry?.check(site) != SiteState.VERIFIED) {
                    resetSearch()
                    login = false
                    session?.cancel()
                    preparation?.cancel()
                    if (app.progress.value?.id?.startsWith("dav-") != true) {
                        app.activeTransfer?.cancel()
                        app.activeCall?.cancel()
                    }
                    app.hold("站点已失效，请重新核验地址")
                    account = "请重新核验站点"
                }
                registryNotice = when {
                    local != null -> "已核验本地签名文件 · 名单 v${registry?.version}"
                    previousVersion == registry?.version -> "已在线核验 · 本机已是 v${registry?.version}"
                    else -> "已在线更新至 v${registry?.version}"
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                registryNotice = (e as? Problem)?.hint ?: "名单更新失败，已保留本机名单"
            } finally {
                checking = false
            }
        }
    }

    fun testNetwork() {
        val target = site
        if (!app.permitted(target)) return
        check?.cancel()
        network = "检测中…"
        check = viewModelScope.launch {
            network = withContext(Dispatchers.IO) {
                runCatching {
                    val request = Request.Builder().url(target).head().build()
                    app.client.newCall(request).execute().use {
                        when (it.code) {
                            in 200..299 -> "连接正常"
                            401 -> "网站要求登录"
                            403, 517 -> "请在登录页检查网页验证"
                            429 -> "请求受限，请稍后再试"
                            in 300..399 -> "站点有跳转，请在登录页确认"
                            else -> "站点响应异常（HTTP ${it.code}）"
                        }
                    }
                }.getOrDefault("无法连接")
            }
        }
    }

    fun logout() {
        resetSearch()
        session?.cancel()
        checkedAt = 0
        account = "正在清除会话…"
        try {
            webComponent {
                val cookies = CookieManager.getInstance()
                cookies.removeAllCookies {
                    account = try {
                        webComponent {
                            cookies.flush()
                            WebStorage.getInstance().deleteAllData()
                        }
                        "本机会话已清除"
                    } catch (e: WebProblem) { e.hint }
                }
            }
        } catch (e: WebProblem) {
            account = e.hint
        }
    }

    fun opened(row: Entry, builtIn: Boolean) {
        row.bookDigest?.let { reading.rememberReader(it, builtIn) }
        app.scope.launch { app.dao.markOpened(row.book.id, System.currentTimeMillis()) }
    }

    var deleting by mutableStateOf(false)
        private set

    fun deleteLocal(row: Entry) {
        if (deleting || importing || cloud.busy) return
        deleting = true
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { app.deleteDownload(row) }
                message("已删除本机文件，云端书籍不受影响")
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                message("无法删除，请检查文件是否已更改或移走。书库记录已保留")
            } finally { deleting = false }
        }
    }

    fun remove(id: String) {
        viewModelScope.launch {
            val entry = app.dao.get(id) ?: return@launch
            app.dao.remove(id)
            if (entry.status == Status.SAVED) {
                entry.uri?.let { app.releaseBookAccess(it.toUri()) }
                withContext(Dispatchers.IO) { app.dropCover(entry.book) }
            }
            message("已移除记录，文件保留在原位置")
        }
    }

}
