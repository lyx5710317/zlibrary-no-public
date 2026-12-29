package org.zlibraryno.mobile

import android.app.Application
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebStorage
import androidx.core.content.edit
import androidx.compose.runtime.*
import androidx.compose.foundation.lazy.LazyListState
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.receiveAsFlow
import okhttp3.Request

enum class Page(val title: String) { SEARCH("搜索"), TRANSFERS("下载"), SHELF("书库"), SETTINGS("设置") }

internal enum class SettingsSection(val title: String) {
    ACCOUNT("账号与站点"), DISPLAY("阅读与显示"), WEBDAV("WebDAV"), OPDS("OPDS"),
    KO("KOReader"), STORAGE("下载与存储"), NETWORK("网络与诊断"), ABOUT("关于 ZlibraryNo")
}

internal enum class SettingsExit { BACK, DOWNLOADS }

// Owned by the ViewModel for one visit only. Credentials survive rotation
// without entering the Activity's saved state, preferences or navigation history.
internal class SettingsSession(val section: SettingsSection) {
    var dirty = false
    var pendingExit by mutableStateOf<SettingsExit?>(null)
    val password = mutableStateOf("")
    val dav = mutableStateOf<DavConfig?>(null)
    val opdsName = mutableStateOf("")
    val opdsUrl = mutableStateOf("")
    val opdsUser = mutableStateOf("reader")

    fun needsConfirmation(target: SettingsExit): Boolean {
        if (!dirty) return false
        pendingExit = target
        return true
    }
}

internal fun previousTab(saved: String?, home: Page): Page =
    Page.entries.firstOrNull { it != Page.SETTINGS && it.name == saved } ?: home

class LibraryModel(application: Application) : AndroidViewModel(application) {
    val app = application as LibraryApp
    private val reader = SiteReader(app)
    private val notices = Channel<String>(Channel.BUFFERED)
    val messages = notices.receiveAsFlow()
    // Opening Room must not block the first frame.
    val rows = flow { emitAll(app.dao.all()) }.flowOn(Dispatchers.IO)
    internal val updates = app.updates
    internal val sharing = BookSharing(app, viewModelScope)
    internal val opds = OpdsLibrary(app, viewModelScope)
    // A detail sits above the current tab. Direct links from a task or shelf
    // return to that tab without passing through the settings home.
    internal var settingsSession by mutableStateOf<SettingsSession?>(null)
        private set
    internal var settingsPage: SettingsSection?
        get() = settingsSession?.section
        set(value) {
            if (value != settingsPage) settingsSession = value?.let(::SettingsSession)
        }
    internal val inDetail get() = settingsPage != null || login
    internal val cloud = CloudLibrary(app, viewModelScope)
    internal val reading = ReadingHistory(app)
    internal val readerPreferences = ReaderPreferences(app)
    internal var readingBook by mutableStateOf<ReadingSession?>(null)
    private var resumeJob: Job? = null
    internal val paper get() = app.paper
    internal var inkControls by mutableStateOf(InkControls(
        volume = app.prefs.getBoolean("volumePages", false),
        arrows = app.prefs.getBoolean("arrowPages", false),
        reverse = app.prefs.getBoolean("reversePages", false),
        interval = app.prefs.getInt("clearPages", 0).takeIf { it in clearIntervals } ?: 0
    ))
        private set
    internal val homePage get() = if (paper) Page.SHELF else Page.SEARCH
    var page by mutableStateOf(Page.entries.find { it.name == app.prefs.getString("lastTab", null) } ?: homePage)
    internal var retryBook by mutableStateOf<Book?>(null)
    internal var multiSelect by mutableStateOf(false)
    private var beforeSettings = previousTab(app.prefs.getString("beforeSettings", null), homePage)
    internal fun switchTab(target: Page) {
        if (target == Page.SETTINGS && page != target) beforeSettings = page
        page = target
    }

    internal fun leaveSettings(discard: Boolean = false) {
        when {
            login -> login = false
            !discard && settingsSession?.needsConfirmation(SettingsExit.BACK) == true -> return
            settingsPage != null -> {
                if (settingsPage == SettingsSection.OPDS) opds.stop()
                if (settingsPage == SettingsSection.WEBDAV) cloud.cancelConnection()
                settingsPage = null
            }
            page == Page.SETTINGS -> page = beforeSettings
        }
    }
    var login by mutableStateOf(false)
    var account by mutableStateOf(UNCONFIRMED)
    var network by mutableStateOf("未检测")
    var site by mutableStateOf(app.site)
    var registry by mutableStateOf<SiteList?>(null)
    var checking by mutableStateOf(false)
    var autoSites by mutableStateOf(app.prefs.getBoolean("autoSites", true))
        private set
    var sitesChecked by mutableLongStateOf(app.prefs.getLong("sitesChecked", 0))
        private set
    fun setSiteUpdates(enabled: Boolean) {
        autoSites = enabled
        app.prefs.edit { putBoolean("autoSites", enabled) }
        if (enabled) checkSiteUpdates()
    }

    fun checkSiteUpdates() {
        val now = System.currentTimeMillis()
        if (registry != null && autoSites && (sitesChecked > now || now - sitesChecked >= 86_400_000L)) refresh()
    }
    var registryNotice by mutableStateOf("")
        private set
    var input by mutableStateOf("")
    var format by mutableStateOf(app.prefs.getString("searchFormat", "").orEmpty().takeIf { it in formats }.orEmpty())
        private set
    var language by mutableStateOf(app.prefs.getString("searchLanguage", "").orEmpty().takeIf { it in languages }.orEmpty())
        private set
    var searchList by mutableStateOf(LazyListState())
        private set
    private val remoteScope = app.prefs.getString("remoteScope", null)
    private val sameShelf = remoteScope == null || cloud.saved?.scope() == remoteScope
    private fun savedList(key: String) = LazyListState(
        app.prefs.getInt(key + "Row", 0).coerceIn(0, 1000000),
        app.prefs.getInt(key + "Offset", 0).coerceIn(0, 16384))
    val shelfList = if (sameShelf) savedList("shelf") else LazyListState()
    private var shelfAnchor = if (sameShelf) app.prefs.getString("shelfAnchor", null) else null
    val downloadsList = savedList("downloads")
    internal var downloadFilter by mutableStateOf(DownloadFilter.entries.find {
        it.name == app.prefs.getString("downloadFilter", null)
    } ?: DownloadFilter.ALL)
        private set
    private data class SavedPage(val request: Search, val result: SearchResult, val list: LazyListState,
                                 val time: Long, val restored: Boolean)
    private val previousPages = linkedMapOf<Int, SavedPage>()
    var shelfQuery by mutableStateOf(if (sameShelf) app.prefs.getString("shelfQuery", "").orEmpty() else "")
        private set
    var shelfFilter by mutableStateOf(ShelfFilter(
        app.prefs.getString("shelfFormat", "").orEmpty().takeIf { it in davFormats }.orEmpty(),
        ShelfSource.entries.find { it.name == app.prefs.getString("shelfSource", null) } ?: ShelfSource.ALL,
        app.prefs.getBoolean("shelfRecent", false)))
        private set
    var shelfView by mutableStateOf(ShelfView.restore(app.prefs.getString("shelfView", if (paper) "LIST" else "GRID")))
        private set
    var shelfOrder by mutableStateOf(ShelfOrder(
        ShelfColumn.entries.find { it.name == app.prefs.getString("shelfColumn", null) } ?: ShelfColumn.ADDED,
        app.prefs.getBoolean("shelfDescending", true)))
        private set
    var query by mutableStateOf<Search?>(null)
    var samples by mutableStateOf(false)
    // Main.immediate can restore a cached search inline, before any fields below init exist.
    internal var hiddenSamples by mutableStateOf(app.prefs.getStringSet("hiddenSamples", null).orEmpty().toSet())
        private set
    var deleting by mutableStateOf(false)
        private set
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
    private var firstFrame = false
    private var restoringSearch = true
    private var resultTime = 0L
    var cachedResults by mutableStateOf(false)
        private set

    init {
        cloud.visible = sameShelf && remoteScope != null
        if (app.prefs.getString("shelfView", null) == "TABLE") {
            app.prefs.edit { putString("shelfView", shelfView.name) }
        }
        viewModelScope.launch {
            app.ready.await()
            registry = app.registry.current
            if (!app.prefs.contains("site")) {
                registry?.sites?.keys?.firstOrNull { registry?.check(it) == SiteState.VERIFIED }?.let {
                    site = it
                    app.prefs.edit { putString("site", it) }
                }
            }
            viewModelScope.launch {
                while (isActive) {
                    checkSiteUpdates()
                    delay(86_400_000L)
                }
            }
            val verified = site.takeIf { registry?.check(it) == SiteState.VERIFIED }
            val cached = if (restoringSearch) app.searchCache.read(verified) else null
            if (restoringSearch && cached != null && input.isEmpty() && query == null &&
                cached.request.format == format && cached.request.language == language &&
                (cached.site == SAMPLE_SITE || cached.site == site && registry?.check(site) == SiteState.VERIFIED)) {
                samples = cached.site == SAMPLE_SITE
                if (!samples) input = cached.request.text
                query = cached.request
                result = cached.result.withoutSamples(hiddenSamples)
                resultTime = cached.time
                cachedResults = true
                searchList = LazyListState(cached.index, cached.offset)
                if (samples && result?.books.isNullOrEmpty()) resetSearch()
            }
            restoringSearch = false
            restoreAccount()
        }
    }

    fun afterFirstFrame() {
        firstFrame = true
        restoreAccount()
    }

    fun saveBrowsingState() {
        val key = shelfList.firstKey() ?: shelfAnchor
        app.prefs.edit {
            putString("lastTab", page.name)
            putString("beforeSettings", beforeSettings.name)
            putString("remoteScope", if (cloud.visible) cloud.saved?.scope() else null)
            putString("shelfQuery", shelfQuery.take(200))
            putString("shelfAnchor", key)
            putInt("shelfRow", shelfList.firstVisibleItemIndex)
            putInt("shelfOffset", shelfList.firstVisibleItemScrollOffset)
            putInt("downloadsRow", downloadsList.firstVisibleItemIndex)
            putString("downloadFilter", downloadFilter.name)
            putInt("downloadsOffset", downloadsList.firstVisibleItemScrollOffset)
        }
        if (!restoringSearch) {
            val request = query
            val pageResult = result
            val saved = if (request != null && pageResult != null && pageResult.books.isNotEmpty())
                SavedSearch(if (samples) SAMPLE_SITE else site, request, pageResult, resultTime,
                    searchList.firstVisibleItemIndex, searchList.firstVisibleItemScrollOffset)
                else null
            app.searchCache.replace(saved)
        }
    }

    private fun LazyListState.firstKey() =
        layoutInfo.visibleItemsInfo.firstOrNull { it.index == firstVisibleItemIndex }?.key as? String

    internal fun restoreShelfAnchor(entries: List<Entry>) {
        val key = shelfAnchor ?: return
        shelfAnchor = null
        val index = entries.indexOfFirst { it.book.id == key }
        if (index >= 0) shelfList.requestScrollToItem(index / shelfView.columns, shelfList.firstVisibleItemScrollOffset)
    }

    internal fun resetShelfPosition() {
        shelfAnchor = null
        shelfList.requestScrollToItem(0)
    }

    fun restoreAccount(force: Boolean = false) {
        if (!firstFrame && !force) return
        val target = site
        if (login || checking || account == "正在清除会话…" || registry?.check(target) != SiteState.VERIFIED || session?.isActive == true) return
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
        if (registry?.check(site) != SiteState.VERIFIED) {
            settingsPage = SettingsSection.ACCOUNT
            return message("请先选择已核验的站点")
        }
        session?.cancel()
        if (account == "检查登录中…") account = UNCONFIRMED
        login = true
    }

    internal fun resumeReader(id: String, digest: String, fromShelf: Boolean) {
        resumeJob?.cancel()
        val tab = page
        resumeJob = viewModelScope.launch {
            val row = withContext(Dispatchers.IO) { app.dao.get(id) } ?: return@launch
            if (row.status == Status.SAVED && row.bookDigest == digest && row.uri != null &&
                row.book.format in listOf("EPUB", "TXT") && page == tab && !inDetail &&
                selected == null && readingBook == null) {
                readingBook = ReadingSession(row, fromShelf)
            }
        }
    }

    internal fun filterDownloads(filter: DownloadFilter) {
        downloadFilter = filter
        downloadsList.requestScrollToItem(0)
    }

    internal fun pauseWaiting(ids: List<String>) {
        app.scope.launch {
            try {
                val count = app.pauseQueuedCloud(ids)
                message(if (count > 0) "已暂停 $count 本等待中的网盘下载" else "等待中的任务已变化")
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                message("未能暂停队列，请刷新下载页后重试")
            }
        }
    }

    fun visitDownloads(discard: Boolean = false) {
        if (!discard && settingsSession?.needsConfirmation(SettingsExit.DOWNLOADS) == true) return
        sharing.history = false
        filterDownloads(DownloadFilter.ALL)
        resumeJob?.cancel()
        readingBook = null
        if (settingsPage == SettingsSection.OPDS) opds.stop()
        if (settingsPage == SettingsSection.WEBDAV) cloud.cancelConnection()
        settingsPage = null
        cloud.selection = null
        login = false
        selected = null
        page = Page.TRANSFERS
    }

    fun message(text: String) { notices.trySend(text) }

    fun searchShelf(text: String) {
        if (shelfQuery == text) return
        shelfQuery = text.take(200)
        resetShelfPosition()
    }

    fun filterShelf(filter: ShelfFilter, order: ShelfOrder = shelfOrder) {
        if (filter == shelfFilter && order == shelfOrder) return
        resetShelfPosition()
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
        val firstId = shelfList.firstKey()
        shelfAnchor = null
        shelfList.requestScrollToItem(view.rowFor(entries, firstId))
        shelfView = view
        app.prefs.edit { putString("shelfView", view.name) }
    }

    internal fun changeDisplay(mode: DisplayMode) {
        app.setDisplay(mode)
        if (!app.prefs.contains("shelfView")) {
            shelfView = if (paper) ShelfView.LIST else ShelfView.COVERS
            resetShelfPosition()
        }
    }

    internal fun changeInkControls(options: InkControls) {
        inkControls = options
        app.prefs.edit {
            putBoolean("volumePages", options.volume)
            putBoolean("arrowPages", options.arrows)
            putBoolean("reversePages", options.reverse)
            putInt("clearPages", options.interval)
        }
    }

    fun clearHistory() {
        resetSearch()
        input = ""
        recent = emptyList()
        app.prefs.edit { remove("recent") }
    }

    fun resetSearch() {
        restoringSearch = false
        cachedResults = false
        app.searchCache.replace(null)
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
        resultTime = cached.time
        cachedResults = cached.restored
        searchList = cached.list
    }

    fun search(request: Search = Search(searchTerm(input), format, language), sample: Boolean = false) {
        if (request.text.isBlank() || request.text in listOf(".", "..")) return message("请输入书名、作者或 ISBN")
        if (!sample && registry?.check(site) != SiteState.VERIFIED) {
            settingsPage = SettingsSection.ACCOUNT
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
                    previousPages[current.page] = SavedPage(current, previous, searchList, resultTime, cachedResults)
                    if (previousPages.size > 4) previousPages.remove(previousPages.keys.first())
                }
                result = null
                cachedResults = false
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
                result = found.withoutSamples(hiddenSamples)
                resultTime = System.currentTimeMillis()
                cachedResults = false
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
        if (deleting) return message("正在处理书库，请稍后再试")
        if (book.opds) {
            selected = null
            opds.enqueue(listOf(book), ::message)
            return
        }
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
                val hint = downloadFailure(failure, confirmedRetry)
                if (registered) app.dao.finishUnpublished(book.id, row.added, Status.FAILED, hint, failure.httpStatus)
                if (failure.hold) app.hold("队列已暂停，请检查账号和网络后手动重试")
                failure.account?.let { session?.cancel(); account = it }
                message(hint)
            } finally {
                preparing = null
            }
        }
    }

    fun stopPreparing() { preparation?.cancel() }

    fun import(uri: Uri, replace: String? = null) {
        if (importing || deleting) return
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
        checking = true
        viewModelScope.launch {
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
                if (registry?.version != previousVersion) siteResults.clear()
                sitesChecked = if (local == null) System.currentTimeMillis() else 0L
                app.prefs.edit { putLong("sitesChecked", sitesChecked) }
                if (registry?.check(site) != SiteState.VERIFIED) {
                    check?.cancel()
                    network = "未检测"
                    resetSearch()
                    login = false
                    session?.cancel()
                    preparation?.cancel()
                    if (app.progress.value?.id?.usesSiteAccount() == true) {
                        app.activeTransfer?.cancel()
                        app.activeCall?.cancel()
                    }
                    app.hold("站点已失效，请重新核验地址")
                    account = "请重新核验站点"
                }
                registryNotice = when {
                    local != null -> "已核验本地签名文件 · 名单更新于 ${registry?.updatedAt}"
                    previousVersion == registry?.version -> "已在线核验 · 已是最新名单（${registry?.updatedAt}）"
                    else -> "已在线更新名单（${registry?.updatedAt}）"
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                registryNotice = (e as? Problem)?.hint ?: "名单更新失败，已保留本机名单"
            } finally {
                checking = false
                if (isActive) restoreAccount()
            }
        }
    }

    private val probeClient by lazy {
        app.client.newBuilder().cookieJar(okhttp3.CookieJar.NO_COOKIES)
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .callTimeout(8, java.util.concurrent.TimeUnit.SECONDS).build()
    }

    private suspend fun probeSite(target: String) = withContext(Dispatchers.IO) {
        if (app.registry.current.check(target) != SiteState.VERIFIED) return@withContext "不可检测"
        try {
            val manager = app.getSystemService(android.net.ConnectivityManager::class.java)
            if (manager?.activeNetwork == null) return@withContext "当前设备未连接网络"
            probeClient.newCall(Request.Builder().url(target).head().build()).execute().use {
                when (it.code) {
                    in 200..299 -> "连接正常"
                    401 -> "网站要求登录"
                    403, 517 -> "请在登录页检查网页验证"
                    429 -> "请求受限，请稍后再试"
                    503 -> "连接检测返回 503，网页仍可能打开，请在登录页确认"
                    in 300..399 -> "站点有跳转，请在登录页确认"
                    else -> "站点响应异常（HTTP ${it.code}）"
                }
            }
        } catch (e: java.io.InterruptedIOException) { "连接超时" }
        catch (e: Exception) { networkFailure(e) }
    }

    fun testNetwork() {
        val target = site
        if (!app.permitted(target)) return
        check?.cancel()
        network = "检测中…"
        check = viewModelScope.launch { network = probeSite(target) }
    }

    val siteResults = mutableStateMapOf<String, String>()
    var testingSites by mutableStateOf(false)
        private set

    fun testSites() {
        val list = registry ?: return
        if (testingSites) return
        testingSites = true
        siteResults.clear()
        viewModelScope.launch {
            try {
                val choices = list.sites.keys.filter { list.check(it) == SiteState.VERIFIED }
                for (group in choices.chunked(3)) {
                    if (registry?.signature != list.signature) break
                    coroutineScope {
                        for (target in group) launch {
                            val result = probeSite(target)
                            if (registry?.signature == list.signature && list.check(target) == SiteState.VERIFIED) {
                                siteResults[target] = result
                            }
                        }
                    }
                }
            } finally { testingSites = false }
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

    internal val canManageBooks get() = !deleting && !importing && !cloud.busy && !sharing.sending

    private fun saveHiddenSamples(ids: Set<String>) {
        hiddenSamples = ids
        app.prefs.edit { putStringSet("hiddenSamples", ids) }
        if (samples) resetSearch()
    }

    internal fun restoreSamples() {
        if (deleting) return
        saveHiddenSamples(emptySet())
        message("已恢复搜索页的离线样书，可重新下载")
    }

    internal fun manageBooks(request: BookRemoval, documents: Set<String>) {
        if (!canManageBooks || !request.canProceed) return
        deleting = true
        viewModelScope.launch {
            try {
                if (!request.deleteFiles) {
                    val count = app.removeFromShelf(request.targets)
                    val skipped = request.targets.size - count
                    message("已移出 $count 本，保留原文件" + if (skipped == 0) "" else "，另有 $skipped 本记录已变化，已跳过")
                } else {
                    val result = withContext(Dispatchers.IO) {
                        request.deleteSelected(documents) { app.deleteBookFile(it, documents) }
                    }
                    val hidden = request.removedSamples(result.success)
                    if (hidden.isNotEmpty()) saveHiddenSamples(hiddenSamples + hidden)
                    message(result.summary(request, hidden.size))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                message("未能完成书库操作，请检查文件和权限")
            } finally { deleting = false }
        }
    }

    fun removeTask(row: Entry) {
        viewModelScope.launch {
            try {
                val count = app.dao.removeTask(row.book.id, row.added, row.status)
                message(if (count == 1) "已移除下载记录" else "任务已变化，未移除")
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                message("移除下载记录失败，请重试")
            }
        }
    }
}
