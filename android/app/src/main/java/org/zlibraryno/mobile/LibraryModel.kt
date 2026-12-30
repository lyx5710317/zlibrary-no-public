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
import androidx.room.withTransaction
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
    internal val later = ReadingList(app, viewModelScope)
    internal val maintenance = ShelfMaintenance(app, viewModelScope)
    internal val readerPreferences = ReaderPreferences(app)
    internal var readingBook by mutableStateOf<ReadingSession?>(null)
    private var resumeJob: Job? = null
    internal val paper get() = app.paper
    internal var inkControls by mutableStateOf(InkControls(
        volume = app.prefs.getBoolean("volumePages", false),
        arrows = app.prefs.getBoolean("arrowPages", false),
        reverse = app.prefs.getBoolean("reversePages", false),
        interval = app.prefs.getInt("clearPages", 0).takeIf { it in clearIntervals } ?: 0,
        strongCovers = app.prefs.getBoolean("strongCovers", false),
        adaptive = app.prefs.getBoolean("adaptiveShelf", false),
        browse = app.prefs.getBoolean("browseKeys", false)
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
    internal var networkProbe by mutableStateOf<SiteProbe?>(null)
        private set
    internal var mirror by mutableStateOf<MirrorSwitch?>(null)
        private set
    internal var accountRedirect by mutableStateOf<SiteProbe?>(null)
        private set
    internal var switching by mutableStateOf(false)
        private set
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
        if (registry != null && autoSites && (sitesChecked > now || now - sitesChecked >= 86_400_000L)) refresh(automatic = true)
    }
    var registryNotice by mutableStateOf("")
        private set
    var input by mutableStateOf("")
        private set
    internal var filters by mutableStateOf(SearchFilters())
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
    internal var archiveBefore by mutableLongStateOf(app.prefs.getLong("archiveBefore", 0L))
        private set

    internal fun archiveFinished(before: Long) {
        archiveBefore = before
        app.prefs.edit { putLong("archiveBefore", before) }
        if (before > 0) message("已隐藏完成记录，书库和文件均保留")
    }

    internal fun clearFailed(snapshot: List<Entry>) {
        viewModelScope.launch {
            try {
                val removed = app.db.withTransaction {
                    snapshot.filter(Entry::canClearFailure).sumOf {
                        if (app.dao.get(it.book.id) != it) 0 else app.dao.removeTask(it.book.id, it.added, Status.FAILED)
                    }
                }
                message("已移除 " + removed + " 条失败记录")
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { message("未能移除失败记录，请稍后重试") }
        }
    }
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
        app.prefs.getBoolean("shelfRecent", false),
        ReadingState.entries.find { it.name == app.prefs.getString("shelfReading", null) } ?: ReadingState.ALL))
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
    internal val cachedAt get() = resultTime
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
                registry?.let { list -> list.sites.keys.filter { list.check(it) == SiteState.VERIFIED }
                    .minByOrNull { when (list.priorities[it]) { "preferred" -> 0; "backup" -> 2; else -> 1 } } }?.let {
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
            if (restoringSearch && cached != null && input.isEmpty() && query == null && !filters.active &&
                (cached.site == SAMPLE_SITE || cached.site == site && registry?.check(site) == SiteState.VERIFIED)) {
                samples = cached.site == SAMPLE_SITE
                if (!samples) input = cached.request.text
                query = cached.request
                filters = cached.request.filters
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

    internal fun restoreShelfAnchor(entries: List<Entry>, columns: Int = shelfView.columns) {
        val key = shelfAnchor ?: return
        shelfAnchor = null
        val index = entries.indexOfFirst { it.book.id == key }
        if (index >= 0) shelfList.requestScrollToItem(index / columns, shelfList.firstVisibleItemScrollOffset)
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
            accountRedirect = null
            account = "检查登录中…"
            val state = try {
                reader.restore(target)
            } catch (e: CancellationException) { throw e }
            catch (e: MirrorProblem) {
                if (isActive && !login && site == target) {
                    accountRedirect = e.redirect
                    if (force) e.redirect.mirror?.let(::suggestMirror)
                }
                e.hint
            }
            catch (e: WebProblem) { e.hint }
            catch (_: Exception) { UNCONFIRMED }
            if (isActive && !login && site == target && app.permitted(target)) {
                account = state
                if (state == UNCONFIRMED) checkedAt = 0
            }
        }
    }

    private fun discardAccountRedirect() {
        val previous = accountRedirect ?: return
        accountRedirect = null
        if (account == previous.status) {
            account = UNCONFIRMED
            checkedAt = 0
        }
    }

    fun openLogin() {
        if (switching) return
        if (registry?.check(site) != SiteState.VERIFIED) {
            settingsPage = SettingsSection.ACCOUNT
            return message("请先选择已核验的站点")
        }
        session?.cancel()
        discardAccountRedirect()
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
            putString("shelfReading", filter.reading.name)
        }
    }

    internal fun editSearch(value: String) {
        val previous = query?.takeIf { samples || it.text == searchTerm(input) }
        input = value.take(200)
        filters = filters.editing(previous, input)
    }

    internal fun filterSearch(next: SearchFilters) {
        filters = next
        val current = query ?: return
        if (samples) search(next.request(current.text), true)
        else if (searchTerm(input) == current.text) search(next.request(input))
    }

    internal fun forgetTerm(term: String) {
        recent = recent - term
        app.prefs.edit { putString("recent", recent.joinToString("\n")) }
    }

    internal fun syncFavorites() {
        if (!later.ready) return message("正在读取收藏，请稍候")
        val snapshot = later.books
        val local = org.json.JSONArray()
        snapshot.values.forEach { local.put(it.laterJson(0)) }
        cloud.syncExtra("later", local) { data ->
            if (later.books != snapshot) return@syncExtra message("本机收藏已变更，请再合并一次")
            // Only restore books from a currently permitted origin. Never navigate on merge.
            val incoming = List(data.length()) { requireNotNull(laterBook(data.getJSONObject(it))) }
            val allowed = incoming.filter { originOf(it.url) == site && app.permitted(site) }
            later.addMissing(allowed)
            message("已合并收藏，跳过其他来源 " + (incoming.size - allowed.size) + " 本")
        }
    }

    internal fun syncRecent() {
        val original = recent
        cloud.syncExtra("history", org.json.JSONArray(original)) { data ->
            if (recent != original) return@syncExtra message("本机记录已变更，请再合并一次")
            recent = List(data.length()) { data.getString(it) }
            app.prefs.edit { putString("recent", recent.joinToString("\n")) }
            message("已合并最近搜索")
        }
    }

    internal fun syncMarks(digest: String) {
        fun snapshot() = ReaderExtras(readerPreferences.bookmarks(digest), reading.override(digest))
        val original = snapshot()
        cloud.syncExtra(digest, original.array()) { data ->
            if (snapshot() != original) return@syncExtra message("本机阅读记录已变更，请再合并一次")
            val merged = ReaderExtras.parse(data)
            readerPreferences.save(digest, merged.marks)
            reading.mark(digest, merged.state)
            message("已合并 " + merged.marks.size + " 个书签和阅读状态")
        }
    }

    internal fun pushOnClose(digest: String, previous: ReadingPoint?) {
        if (!cloud.pushProgress) return
        val target = cloud.saved?.scope() ?: return
        val point = reading.load(digest) ?: return
        if (point == previous) return
        viewModelScope.launch {
            try {
                val done = withContext(Dispatchers.IO) {
                    val client = app.cloudClient(target)
                    val current = client.readPoint(digest)
                    if (current.point == point) return@withContext true
                    if (!cloud.pushProgress || cloud.saved?.scope() != target || reading.load(digest) != point ||
                        !canPublishProgress(previous, point, current.point)) return@withContext false
                    client.publishPoint(digest, current, point)
                    true
                }
                if (!done) message("进度存在差异，请在书籍详情中比较后再同步")
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { message("进度已保存在本机，网盘未更新") }
        }
    }

    internal fun findAgain(book: Book) {
        selected = null
        input = book.title.take(200)
        filters = SearchFilters()
        switchTab(Page.SEARCH)
        search()
    }

    fun showShelf(view: ShelfView, entries: List<Entry>, columns: Int = view.columns) {
        if (shelfView == view) return
        val firstId = shelfList.firstKey()
        shelfAnchor = null
        shelfList.requestScrollToItem(entries.indexOfFirst { it.book.id == firstId }.coerceAtLeast(0) / columns)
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
            putBoolean("strongCovers", options.strongCovers)
            putBoolean("adaptiveShelf", options.adaptive)
            putBoolean("browseKeys", options.browse)
        }
    }

    fun clearHistory() {
        resetSearch()
        input = ""
        recent = emptyList()
        app.prefs.edit { remove("recent") }
    }

    fun resetSearch() {
        filters = SearchFilters()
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

    fun search(request: Search = filters.request(input), sample: Boolean = false) {
        if (switching) return
        if (request.text.isBlank() || request.text in listOf(".", "..")) return message("请输入书名、作者或 ISBN")
        if (!sample && registry?.check(site) != SiteState.VERIFIED) {
            settingsPage = SettingsSection.ACCOUNT
            return message("请核验站点")
        }
        val current = query
        val previous = result
        val sameSearch = current != null && sample == samples &&
            current.copy(page = request.page, pageLink = request.pageLink) == request
        if (!sameSearch) {
            resetSearch()
            filters = request.filters
        } else {
            // Paging and retry use the submitted request, leaving any new keyword draft untouched.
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
                if (!sample) {
                    network = "连接正常"
                    networkProbe = null
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                problem = e as? Problem ?: Problem("读取结果失败，请重试")
                if (!sample && e is MirrorProblem && isActive) e.redirect.mirror?.let(::suggestMirror)
                if (!sample) problem?.account?.let { session?.cancel(); account = it }
            } finally {
                if (isActive) searching = false
            }
        }
    }

    fun retrySearch() { query?.let { search(it, samples) } }

    fun download(book: Book, confirmedRetry: Boolean = false) {
        if (switching) return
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
                book.siteDownloadProblem(site, app.registry.current)?.let { return@launch message(it) }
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
                if (failure is MirrorProblem && isActive) failure.redirect.mirror?.let(::suggestMirror)
                message(hint)
            } finally {
                preparing = null
            }
        }
    }

    fun stopPreparing() { preparation?.cancel() }

    fun import(uri: Uri, replace: String? = null) {
        if (importing || deleting || maintenance.busy || pendingRemoval != null) return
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

    internal fun suggestMirror(offer: MirrorSwitch) {
        if (switching || mirror != null) return
        if (!offer.valid(app.registry.current) || offer.from != site) return message("站点或名单已变更，请重新检测")
        mirror = offer
    }

    internal fun dismissMirror() { if (!switching) mirror = null }

    private fun transferBusy() = preparing != null || app.activeTransfer != null || app.pending.isNotEmpty()

    internal fun confirmMirror(offer: MirrorSwitch) {
        if (mirror == offer) switchSite(offer, manual = false)
    }

    internal fun confirmSelection(offer: MirrorSwitch) {
        if (mirror == null) switchSite(offer, manual = true)
    }

    private fun switchSite(offer: MirrorSwitch, manual: Boolean) {
        if (switching || checking || account == "正在清除会话…") return
        fun valid() = site == offer.from && app.registry.current.let {
            if (manual) offer.validSelection(it) else offer.valid(it)
        }
        if (!valid()) {
            mirror = null
            return message("站点或名单已变更，请重新检测")
        }
        if (transferBusy()) {
            mirror = null
            return message("请在当前下载结束后更改站点")
        }
        // WebView shares a cookie jar, including parent-domain cookies. Clear it
        // before changing the allowed origin. Never replay the blocked request.
        val resumeLogin = login
        switching = true
        login = false
        clearSession { cleared ->
            switching = false
            mirror = null
            when {
                !cleared -> message("未能清除网页登录状态，已取消切换")
                !valid() -> message("站点或名单已变更，请重新检测")
                else -> {
                    saveSite(offer.target)
                    if (resumeLogin && site == offer.target) openLogin()
                }
            }
        }
    }

    private fun saveSite(address: String) {
        if (transferBusy()) {
            message("请在当前下载结束后更改站点")
            return
        }
        resetSearch()
        check?.cancel()
        session?.cancel()
        checkedAt = 0
        network = "未检测"
        networkProbe = null
        mirror = null
        accountRedirect = null
        account = SIGN_IN
        site = address
        app.prefs.edit { putString("site", address) }
        message("已保存站点")
        restoreAccount()
    }

    fun refresh(local: Uri? = null, automatic: Boolean = false) {
        if (checking || switching) return
        checking = true
        viewModelScope.launch {
            registryNotice = ""
            val previousVersion = registry?.version
            try {
                withContext(Dispatchers.IO) {
                    app.ready.await()
                    if (local == null) app.registry.refresh(app.client, automatic)
                    else {
                        val file = app.contentResolver.openInputStream(local) ?: throw Problem("无法打开名单文件")
                        app.registry.install(registryBytes(file))
                    }
                }
                registry = app.registry.current
                if (registry?.version != previousVersion) {
                    batch?.cancel()
                    siteResults.clear()
                    check?.cancel()
                    network = "未检测"
                    networkProbe = null
                    if (mirror != null) message("名单已更新，请重新检测")
                    mirror = null
                    discardAccountRedirect()
                }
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
                    previousVersion == registry?.version -> "已在线核验 · 返回的名单与本机一致（v${registry?.version}）"
                    else -> "已在线更新至名单 v${registry?.version}"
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
        try {
            val manager = app.getSystemService(android.net.ConnectivityManager::class.java)
            if (manager?.activeNetwork == null) return@withContext SiteProbe("当前设备未连接网络")
        } catch (_: SecurityException) {
            // If network state is unavailable, rely on the actual HEAD response.
        }
        probeRoots(target, { app.registry.current }) { origin ->
            ensureActive()
            probeClient.newCall(Request.Builder().url(origin).head().build()).execute().use {
                SiteHead(it.code, it.header("Location"))
            }
        }
    }

    private var batch: Job? = null
    init {
        viewModelScope.launch {
            var previous = app.davNetwork.state.value
            app.davNetwork.state.collect { link ->
                if (previous != link) {
                    previous = link
                    check?.cancel()
                    batch?.cancel()
                    siteResults.clear()
                    discardAccountRedirect()
                    networkProbe = null
                    network = "网络已变化，请重新检测"
                    if (!switching) mirror = null
                }
            }
        }
    }

    fun testNetwork() {
        val target = site
        if (!app.permitted(target)) return
        check?.cancel()
        discardAccountRedirect()
        network = "检测中…"
        networkProbe = null
        check = viewModelScope.launch {
            val result = probeSite(target)
            if (site == target) {
                networkProbe = result
                // The diagnostic export intentionally contains no domain names.
                network = if (result.target == null) result.status else "跳转目标 · " + result.status
            }
        }
    }

    internal val siteResults = mutableStateMapOf<String, SiteProbe>()
    var testingSites by mutableStateOf(false)
        private set

    fun testSites() {
        val list = registry ?: return
        if (testingSites) return
        testingSites = true
        siteResults.clear()
        discardAccountRedirect()
        networkProbe = null
        network = "未检测"
        check?.cancel()
        batch = viewModelScope.launch {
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

    fun logout() { if (!switching) clearSession {} }

    private fun clearSession(done: (Boolean) -> Unit) {
        resetSearch()
        retryBook = null
        accountRedirect = null
        session?.cancel()
        checkedAt = 0
        account = "正在清除会话…"
        try {
            webComponent {
                val cookies = CookieManager.getInstance()
                cookies.removeAllCookies {
                    val cleared = try {
                        webComponent {
                            cookies.flush()
                            WebStorage.getInstance().deleteAllData()
                            if (switching && cookies.hasCookies()) throw WebProblem("未能清除网页登录状态")
                        }
                        account = "本机会话已清除"
                        true
                    } catch (e: WebProblem) {
                        account = e.hint
                        false
                    }
                    done(cleared)
                }
            }
        } catch (e: WebProblem) {
            account = e.hint
            done(false)
        }
    }

    fun opened(row: Entry, builtIn: Boolean) {
        row.bookDigest?.let { reading.rememberReader(it, builtIn) }
        app.scope.launch { app.dao.markOpened(row.book.id, System.currentTimeMillis()) }
    }

    internal var pendingRemoval by mutableStateOf<BookRemoval?>(null)
        private set
    internal var committingRemoval by mutableStateOf<BookRemoval?>(null)
        private set
    internal fun undoRemoval(request: BookRemoval) {
        if (pendingRemoval === request) pendingRemoval = null
    }
    internal fun removalObserved(request: BookRemoval) {
        if (committingRemoval === request) committingRemoval = null
    }
    internal val canManageBooks get() = pendingRemoval == null && committingRemoval == null && !deleting && !importing &&
        !maintenance.busy && !cloud.busy && !sharing.sending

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
        viewModelScope.launch {
            // Defer releasing file grants and covers until the undo window closes.
            if (!request.deleteFiles) {
                pendingRemoval = request
                delay(6500)
                if (pendingRemoval !== request) return@launch
                pendingRemoval = null
                if (!canManageBooks) return@launch message("书库正在使用，已取消移出")
                // The undo action expires before Room emits the committed list.
                committingRemoval = request
            }
            deleting = true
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
                removalObserved(request)
                throw e
            } catch (_: Exception) {
                removalObserved(request)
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
