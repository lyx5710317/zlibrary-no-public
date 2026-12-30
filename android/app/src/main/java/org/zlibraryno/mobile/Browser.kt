package org.zlibraryno.mobile

import android.annotation.SuppressLint
import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import kotlinx.coroutines.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import java.io.ByteArrayInputStream
import kotlinx.coroutines.selects.select

open class Problem(val hint: String, val hold: Boolean = false, val account: String? = null,
                   val httpStatus: Int? = null) : Exception(hint)

internal const val WEB_UNAVAILABLE = "系统网页组件不可用，请启用或更新 Android System WebView 后重试。本地书库仍可使用。"
internal const val WEB_INTERRUPTED = "网页进程已退出，请重新打开页面或手动重试。"
internal class WebProblem(hint: String) : Problem(hint, hold = true)

// Both WebView construction and CookieManager can initialize a missing or updating provider.
internal inline fun <T> webComponent(block: () -> T): T = try {
    block()
} catch (e: CancellationException) {
    throw e
} catch (_: RuntimeException) {
    throw WebProblem(WEB_UNAVAILABLE)
} catch (_: LinkageError) {
    throw WebProblem(WEB_UNAVAILABLE)
}

internal fun networkFailure(t: Throwable) = when (t) {
    is java.net.UnknownHostException -> "无法解析站点地址，请检查 DNS"
    is java.io.InterruptedIOException -> "连接超时，请稍后重试"
    is javax.net.ssl.SSLException -> "安全连接异常，请勿登录"
    is java.net.ConnectException -> "站点连接失败，请检查网络"
    else -> "无法连接站点，请检查网络后重试"
}

private fun denied() = WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(byteArrayOf()))

open class SiteClient(private val app: LibraryApp, val site: String, private val error: (Problem) -> Unit) : WebViewClient() {
    private var released = false
    private val accessScript by lazy { app.assets.open("site-access.js").bufferedReader().use { it.readText() } }
    internal var mainStatus = 0
        private set
    protected open val inspectForbidden = true
    internal fun accessCheck() = """
        $accessScript
        const screen = accessScreen(document.title, document.body ? document.body.innerText : '', $mainStatus);
    """
    internal val rendererExit = CompletableDeferred<Unit>()

    // A client belongs to a single WebView. Android may report the same renderer to several clients.
    internal fun release(view: WebView) {
        if (released) return
        released = true
        (view.parent as? ViewGroup)?.removeView(view)
        if (!rendererExit.isCompleted) view.stopLoading()
        view.destroy()
    }

    final override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (!released) {
            rendererExit.complete(Unit)
            release(view)
            error(WebProblem(WEB_INTERRUPTED))
        }
        return true
    }

    private fun allowed(address: String) = originOf(address) == site && app.permitted(site)

    private fun blockedNavigation(address: String, method: String) {
        if (released) return
        if (site == SAMPLE_SITE || !app.permitted(site)) {
            error(Problem("站点已变更，请返回核验地址", true))
            return
        }
        error(app.registry.current.navigationProblem(site, address, method))
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        if (!request.isForMainFrame || allowed(request.url.toString())) return false
        blockedNavigation(request.url.toString(), request.method)
        return true
    }

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        if (request.isForMainFrame && !allowed(request.url.toString())) {
            // Some WebViews skip shouldOverrideUrlLoading. This callback is off the UI thread.
            val address = request.url.toString()
            val method = request.method
            android.os.Handler(android.os.Looper.getMainLooper()).post { blockedNavigation(address, method) }
            return denied()
        }
        if (site == SAMPLE_SITE) {
            if (!request.isForMainFrame) return denied()
            val data = sampleHtml(request.url).byteInputStream()
            return WebResourceResponse("text/html", "utf-8", data)
        }
        return super.shouldInterceptRequest(view, request)
    }

    override fun onPageStarted(view: WebView, url: String, icon: android.graphics.Bitmap?) {
        mainStatus = 0
        if (!allowed(url)) {
            view.stopLoading()
            // No request method here. Do not treat a possible form submission as a GET.
            error(BlockedNavigation())
        }
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, e: WebResourceError) {
        if (request.isForMainFrame) error(Problem(when (e.errorCode) {
            ERROR_HOST_LOOKUP -> "无法解析站点地址，请检查网络和 DNS"
            ERROR_TIMEOUT -> "连接超时，请刷新重试"
            ERROR_FAILED_SSL_HANDSHAKE -> "安全连接异常，请勿登录"
            else -> "无法连接站点，请检查网络后重试"
        }))
    }

    override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
        if (!request.isForMainFrame) return
        mainStatus = response.statusCode
        // A 403 may show an interactive challenge. Read the document before classifying it.
        if (inspectForbidden && mainStatus == 403) return
        when (response.statusCode) {
            429 -> error(Problem("站点限制请求，请稍后手动重试", true))
            401 -> error(Problem("登录已失效，请重新登录", true, SIGN_IN))
            403, 517 -> error(Problem("请打开登录页完成网站验证", true, VERIFY))
            513 -> error(quotaFileProblem())
            in 500..599 -> error(Problem("站点暂时不可用，请稍后重试"))
            else -> error(Problem("网页访问失败（HTTP ${response.statusCode}）"))
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
fun browser(context: Context, client: SiteClient): WebView = webComponent { WebView(context) }.apply {
    settings.javaScriptEnabled = true
    settings.domStorageEnabled = true
    settings.allowFileAccess = false
    settings.allowContentAccess = false
    settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    settings.setSupportMultipleWindows(false)
    webComponent { CookieManager.getInstance().setAcceptThirdPartyCookies(this, false) }
    webViewClient = client
    setDownloadListener { _, _, _, _, _ -> stopLoading() }
}

// A slow subresource can postpone onPageFinished even after the login page is usable.
// Return only readiness, never form contents. This does not establish account status.
internal suspend fun WebView.hasLoginContent(site: String): Boolean = withTimeoutOrNull(1500) {
    inspect("""
        (() => {
          const body = document.body;
          const ready = location.origin === ${JSONObject.quote(site)} && !!body &&
            (body.innerText.trim().length > 0 || !!body.querySelector('input, button, iframe'));
          return {ready};
        })()
    """)?.optBoolean("ready") == true
} ?: false

private suspend fun WebView.inspect(script: String): JSONObject? {
    val exit = (webViewClient as SiteClient).rendererExit
    val result = CompletableDeferred<String?>()
    evaluateJavascript(script) { result.complete(it) }
    // A dead renderer may never deliver the JavaScript callback.
    val json = select<String?> {
        exit.onAwait { throw WebProblem(WEB_INTERRUPTED) }
        result.onAwait { it }
    } ?: return null
    return runCatching { JSONObject(json) }.getOrNull()
}

private const val STATUS_SCRIPT = """
    const url = new URL(location.href);
    const shown = node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
    const form = [...document.querySelectorAll('form input[type="password"]')].some(shown);
    const signInEntry = [...document.querySelectorAll('a, button, [role="button"]')].some(node =>
        shown(node) && /^(登录|登陆|log\s*in|sign\s*in)$/i.test(node.textContent.trim()));
    const logout = [...document.querySelectorAll('a[href],form[action]')].some(node => {
        try {
            const target = new URL(node.href || node.action, document.URL);
            return target.origin === location.origin && /\/(logout|signout)(\/|$)/i.test(target.pathname);
        } catch { return false; }
    });
    const challenge = screen === 'verification';
    const login = challenge || form || /\/(login|signin|sign-in|auth)(\/|$)/i.test(url.pathname);
"""

const val SIGN_IN = "需要登录"
const val ACCESS_DENIED = "站点拒绝访问"
const val RATE_LIMITED = "访问频率受限"
internal const val DENIED_HELP = "站点拒绝访问。请用系统浏览器打开同一首页对照，稍后再试。"
const val VERIFY = "需要网页验证"
const val SIGNED_IN = "已登录"
const val UNCONFIRMED = "登录状态待确认"

internal fun sessionLabel(status: JSONObject?, site: String): String = when {
    status == null || status.optString("origin") != site -> UNCONFIRMED
    status.optString("screen") == "denied" -> ACCESS_DENIED
    status.optString("screen") == "rate-limited" -> RATE_LIMITED
    status.optBoolean("challenge") -> VERIFY
    status.optBoolean("login") -> SIGN_IN
    status.optBoolean("logout") -> SIGNED_IN
    status.optBoolean("signInEntry") -> SIGN_IN
    else -> UNCONFIRMED
}

suspend fun accountStatus(view: WebView, site: String): String {
    if (originOf(view.url.orEmpty()) != site) return "登录状态待确认"
    val status = withTimeoutOrNull(3500) {
        val client = view.webViewClient as SiteClient
        view.inspect("(() => { ${client.accessCheck()} $STATUS_SCRIPT return {login,logout,challenge,screen,signInEntry,origin:location.origin} })()")
    } ?: return "登录状态待确认"
    return sessionLabel(status, site)
}

// Keep site navigation in the verified WebView until a file download starts.
// Cross-origin redirects are never rendered. Only the file client can follow the URL, without site cookies.
internal suspend fun webDownload(app: LibraryApp, ticket: Ticket, site: String): Ticket {
    if (!app.permitted(site) || originOf(ticket.link) != site || originOf(ticket.book.url) != site)
        throw Problem("请重新核验站点", true)
    val result = CompletableDeferred<String>()
    fun fail(e: Problem) { result.completeExceptionally(e) }
    val client = object : SiteClient(app, site, ::fail) {
        override val inspectForbidden = false
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.isForMainFrame && request.isRedirect && request.method == "GET" &&
                originOf(request.url.toString()) != site) {
                if (originOf(request.url.toString()) == null || !app.permitted(site)) fail(Problem("文件跳转无效"))
                else result.complete(request.url.toString())
                return true
            }
            return super.shouldOverrideUrlLoading(view, request)
        }
        override fun onPageFinished(view: WebView, url: String) {
            if (url != "about:blank" && !result.isCompleted) {
                view.postDelayed({
                    if (!result.isCompleted) fail(Problem("网站返回了网页，请先在账号页检查登录和验证", true))
                }, 900)
            }
        }
    }
    val view = browser(app, client)
    try {
        view.layout(0, 0, 1080, 1920)
        view.setDownloadListener { url, _, _, _, _ ->
            if (originOf(url) == null || !app.permitted(site)) fail(Problem("下载地址无效"))
            else result.complete(url)
        }
        view.loadUrl(ticket.link, mapOf("Referer" to ticket.book.url))
        val link = withTimeoutOrNull(35_000) { result.await() } ?: throw Problem("网页下载超时，请检查网络")
        return ticket.copy(link = link, viaPage = false)
    } finally {
        result.cancel()
        client.release(view)
    }
}

data class SearchResult(val books: List<Book>, val next: String?, val previous: String?, val incomplete: Boolean)

// A challenge may clear in place or replace the document. Observe only the
// current page; no retries or background form submissions.
internal class SessionProbe {
    var generation = 0
        private set
    var loaded = false
        private set
    private var temporaryStatus = 0
    private var samples = 0
    private var previous = ""
    private var consecutive = 0

    fun started() {
        generation++
        loaded = false
        temporaryStatus = 0
        samples = 0
        previous = ""
        consecutive = 0
    }

    fun finished() { loaded = true }
    fun temporaryFailure(status: Int = 503) { temporaryStatus = status }

    fun observe(document: Int, label: String): String? {
        if (document != generation || !loaded) return null
        if (label == ACCESS_DENIED || label == RATE_LIMITED) return label
        if (label == SIGNED_IN && temporaryStatus == 0) return SIGNED_IN
        val observed = if (temporaryStatus == 517) VERIFY else label
        consecutive = if (previous == observed) consecutive + 1 else 1
        previous = observed
        samples++
        // Seven consecutive checks allow roughly 3.5–4.2 seconds for an
        // automatic transition. Never authenticate from a 503/517 document.
        return when {
            observed == VERIFY && consecutive >= 7 -> VERIFY
            observed == SIGN_IN && consecutive >= 3 && (temporaryStatus == 0 || samples >= 7) -> SIGN_IN
            temporaryStatus == 503 && samples >= 7 && observed != VERIFY && observed != SIGN_IN ->
                "站点暂时不可用，请稍后重试"
            observed == UNCONFIRMED && consecutive >= 10 -> UNCONFIRMED
            else -> null
        }
    }
}

class SiteReader(private val app: LibraryApp) {
    private fun source(file: String) = app.assets.open(file).bufferedReader().use { it.readText() }
    private val adapter by lazy { source("adapter.js") }

    // Use the existing WebView cookie store. Never persist a guessed signed-in flag.
    suspend fun restore(site: String): String {
        if (!app.permitted(site) || site == SAMPLE_SITE) return UNCONFIRMED
        val probe = SessionProbe()
        var failure: Problem? = null
        val client = object : SiteClient(app, site, { if (failure !is MirrorProblem) failure = it }) {
            override fun onPageStarted(view: WebView, url: String, icon: android.graphics.Bitmap?) {
                probe.started()
                super.onPageStarted(view, url, icon)
            }
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (!request.isForMainFrame || originOf(request.url.toString()) != site) return
                when (response.statusCode) {
                    503, 517 -> probe.temporaryFailure(response.statusCode)
                    429 -> failure = Problem("站点限制请求，请稍后手动重试", true, RATE_LIMITED)
                    else -> super.onReceivedHttpError(view, request, response)
                }
            }
            override fun onPageFinished(view: WebView, url: String) {
                if (url == view.url && originOf(url) == site) probe.finished()
            }
        }
        val view = browser(app, client)
        try {
            view.measure(View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(1920, View.MeasureSpec.EXACTLY))
            view.layout(0, 0, 1080, 1920)
            return withTimeoutOrNull(15_000) {
                view.settings.blockNetworkImage = true
                view.loadUrl(site)
                repeat(22) {
                    delay(if (it < 3) 350 else 700)
                    if (!app.permitted(site)) return@withTimeoutOrNull UNCONFIRMED
                    failure?.let { if (it is MirrorProblem) throw it else return@withTimeoutOrNull it.account ?: it.hint }
                    if (!probe.loaded) return@repeat
                    val document = probe.generation
                    val label = accountStatus(view, site)
                    failure?.let { if (it is MirrorProblem) throw it else return@withTimeoutOrNull it.account ?: it.hint }
                    probe.observe(document, label)?.let { return@withTimeoutOrNull it }
                }
                "登录检查超时，请检查网络或打开登录页"
            } ?: "登录检查超时，请检查网络或打开登录页"
        } finally {
            client.release(view)
        }
    }

    private suspend fun read(site: String, address: String, detail: Boolean, pageNumber: Int = 1): JSONObject {
        if (!app.permitted(site) || originOf(address) != site) throw Problem("请先核验站点地址", true)
        val loaded = CompletableDeferred<Unit>()
        var failure: Problem? = null
        val client = object : SiteClient(app, site, {
            if (failure !is MirrorProblem) failure = it
            loaded.complete(Unit)
        }) {
            override fun onPageFinished(view: WebView, url: String) { loaded.complete(Unit) }
        }
        val view = browser(app, client)
        // Compose loads visible covers itself. A slow image must not block pagination.
        view.settings.blockNetworkImage = true
        view.measure(View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(1920, View.MeasureSpec.EXACTLY))
        view.layout(0, 0, 1080, 1920)
        try {
            return withTimeoutOrNull(35_000) {
                view.loadUrl(address)
                if (!detail) {
                    // Search can be rendered before the window load event (analytics / frames).
                    while (!loaded.isCompleted) {
                        if (withTimeoutOrNull(650) { loaded.await() } != null) break
                        failure?.let { throw it }
                        if (originOf(view.url.orEmpty()) != site) continue
                        val ready = view.inspect("""(() => ({
                            ready: document.readyState !== 'loading' &&
                                !!document.querySelector('#searchResultBox z-bookcard, #searchResultBox .book-item, #searchResultBox .resItemBox')
                        }))()""")
                        if (ready?.optBoolean("ready") == true) break
                    }
                }
                failure?.let { throw it }
                val script = if (detail) """
                    if (downloadLimitFromText(extractDownloadLimitNotice())) return {quota:true};
                    const links = [...document.querySelectorAll('a[href]')].filter(a => a.getClientRects().length)
                        .map(a => ({href:a.href, className:a.className, label:a.innerText,
                            disabled:a.matches('.disabled,[aria-disabled=true]')}));
                    const target = downloadCandidates(links,location.href)[0];
                    return {href:target && target.href, agent:navigator.userAgent, page:location.href};
                """ else """
                    const result = extractBooksDom();
                    const pages = adjacentSearchPages(result.pageLinks, url, new URL(${JSONObject.quote(address)}), $pageNumber);
                    return {...result, ...pages, page:location.href};
                """
                val js = """(() => {
                    if (location.href === 'about:blank' || !document.body) return {pending:true};
                    if (location.origin !== ${JSONObject.quote(site)}) return {blocked:true};
                    ${client.accessCheck()}
                    if (screen === 'denied' || screen === 'rate-limited') return {screen};
                    $STATUS_SCRIPT
                    if (login) return {login:true,challenge};
                    $adapter
                    $script
                })()"""
                var best: JSONObject? = null
                var previous = ""
                var stable = 0
                repeat(if (detail) 78 else 15) {
                    delay(if (it == 0) 150L else 450L)
                    failure?.let { throw it }
                    if (detail && originOf(view.url.orEmpty()) != site) return@repeat
                    val snapshot = view.inspect(js) ?: return@repeat
                    when {
                        snapshot.optBoolean("pending") -> return@repeat
                        snapshot.optBoolean("blocked") -> throw Problem("页面跳转异常，请检查站点", true)
                        snapshot.optString("screen") == "denied" -> throw Problem(DENIED_HELP, true, ACCESS_DENIED)
                        snapshot.optString("screen") == "rate-limited" -> throw Problem("访问频率受限，请稍后手动重试", true)
                        snapshot.optBoolean("challenge") -> throw Problem("请打开登录页完成网站验证", true, VERIFY)
                        snapshot.optBoolean("login") -> throw Problem("请先登录站点", true, SIGN_IN)
                        snapshot.optBoolean("quota") -> throw Problem("今日下载额度已用完，恢复后请手动重试", true)
                    }
                    val page = snapshot.optString("page")
                    if (originOf(page) != site || !app.permitted(site)) throw Problem("站点未通过核验", true)
                    if (detail) {
                        if (validBookId(site, page) != validBookId(site, address)) throw Problem("页面与所选版本不一致")
                        if (snapshot.optString("href").isNotBlank()) return@withTimeoutOrNull snapshot
                        if (loaded.isCompleted && ++stable >= 15)
                            throw Problem("未找到可下载的文件，请检查账号或更换版本")
                    } else {
                        if (page.toHttpUrl().pathSegments.take(2) != address.toHttpUrl().pathSegments.take(2))
                            throw Problem("搜索页面已变化，请检查登录或验证状态", true)
                        val returnedPage = page.toHttpUrl().queryParameter("page")?.toIntOrNull()
                        if (returnedPage != null && returnedPage != pageNumber)
                            throw Problem("站点返回了第 ${returnedPage} 页，请返回上一页或重新加载")
                        val count = snapshot.optJSONArray("books")?.length() ?: 0
                        if (count > 0 || snapshot.optBoolean("noResults")) {
                            best = snapshot
                            val fingerprint = snapshot.toString()
                            val ready = !snapshot.optBoolean("busy") && snapshot.optInt("missing") == 0
                            stable = if (ready && previous == fingerprint) stable + 1 else 0
                            previous = if (ready) fingerprint else ""
                            if (stable >= (if (count > 0) 2 else 4)) return@withTimeoutOrNull snapshot
                        } else {
                            previous = ""
                            stable = 0
                        }
                    }
                }
                best?.put("busy", true) ?: throw Problem(if (detail) "未找到可下载的文件，请检查账号或更换版本"
                    else "未能识别搜索结果，请检查登录状态后重试")
            } ?: throw Problem(if (detail) "获取下载地址超时，请检查网络或更换版本" else "网页加载超时，请检查连接后重试")
        } finally {
            client.release(view)
        }
    }

    suspend fun search(site: String, query: Search): SearchResult {
        val result = read(site, query.url(site), false, query.page)
        val items = result.getJSONArray("books")
        val books = buildList {
            for (i in 0 until items.length()) {
                val item = items.getJSONObject(i)
                val url = item.optString("url")
                val id = validBookId(site, url) ?: continue
                val cover = item.optString("cover").takeIf { originOf(it) != null }.orEmpty()
                add(Book(id, item.getString("title").take(400), item.optString("author").take(240),
                    item.optString("format"), url, item.optString("language"), item.optString("year"),
                    item.optString("size"), cover))
            }
        }
        val next = result.optString("nextPageUrl").takeIf { originOf(it) == site }
        val previous = result.optString("previousPageUrl").takeIf { originOf(it) == site }
        return SearchResult(books.distinctBy { it.id }, next?.takeIf { books.isNotEmpty() }, previous,
            result.optBoolean("busy") || result.optInt("missing") > 0 || items.length() != books.size)
    }

    suspend fun prepare(book: Book): Ticket {
        val site = originOf(book.url) ?: throw Problem("书籍地址无效")
        if (validBookId(site, book.url) != book.id) throw Problem("书籍版本无效")
        val result = read(site, book.url, true)
        val link = result.getString("href")
        if (originOf(link) != site || !Regex("""^/(dl|download)/[^/]+""", RegexOption.IGNORE_CASE)
                .containsMatchIn(link.toHttpUrl().encodedPath)) throw Problem("下载地址无效")
        return Ticket(book, link, result.getString("agent"))
    }
}
