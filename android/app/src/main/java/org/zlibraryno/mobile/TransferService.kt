package org.zlibraryno.mobile

import android.app.*
import android.content.Intent
import android.os.IBinder
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import androidx.room.withTransaction
import kotlinx.coroutines.*
import okhttp3.Request
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.io.File
import java.io.IOException

data class Ticket(val book: Book, val link: String, val userAgent: String, val viaPage: Boolean = false,
                  val cloud: CloudItem? = null, val davScope: String = "", val confirmedRetry: Boolean = false)
data class Progress(val id: String, val bytes: Long = 0, val total: Long = -1,
                    val sampledAt: Long = 0, val speed: Long = 0) {
    val secondsLeft get() = if (speed > 0 && total > bytes) (total - bytes - 1) / speed + 1 else null
}

internal fun transferSample(previous: Progress?, id: String, bytes: Long, total: Long, now: Long): Progress {
    // Start a fresh sample after resuming so bytes already on disk don't inflate the rate.
    val speed = if (previous != null && id == previous.id && previous.sampledAt > 0 &&
        now > previous.sampledAt && bytes > previous.bytes)
        ((bytes - previous.bytes) * 1000.0 / (now - previous.sampledAt)).toLong() else 0L
    return Progress(id, bytes, total, now, speed)
}

const val ACTION_TRANSFERS = "org.zlibraryno.mobile.SHOW_DOWNLOADS"
internal const val CHANNEL = "downloads"
private const val NOTICE = 21

internal fun LibraryApp.openDownloads(): PendingIntent = PendingIntent.getActivity(
    this, 0, Intent(this, MainActivity::class.java).setAction(ACTION_TRANSFERS)
        .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP), PendingIntent.FLAG_IMMUTABLE)

suspend fun LibraryApp.enqueue(ticket: Ticket, row: Entry): Boolean {
    val key = ticket.book.id
    val waiting = dao.get(key) ?: return false
    if (waiting.status != Status.WAITING || waiting.added != row.added) return false
    pending[key] = ticket
    try {
        startForegroundService(Intent(this, TransferService::class.java))
        return true
    } catch (e: Exception) {
        pending.remove(key)
        dao.finishUnpublished(key, row.added, Status.FAILED, "请在应用前台重试下载")
        return false
    }
}

fun LibraryApp.cancel(id: String) {
    pending.remove(id)
    if (progress.value?.id == id) {
        activeTransfer?.cancel()
        activeCall?.cancel()
    }
    scope.launch { dao.cancelWaiting(id) }
}

internal fun String.usesSiteAccount() =
    !startsWith("dav-") && !startsWith("opds-") && !startsWith("$SAMPLE_SITE/")

// The transaction that registered the rows has already checked for duplicates.
// Start the foreground service once, even when hundreds of books were selected.
internal suspend fun LibraryApp.enqueueBatch(tickets: List<Ticket>, rows: List<Entry>): Boolean {
    if (tickets.isEmpty()) return false
    tickets.forEach { pending[it.book.id] = it }
    try {
        startForegroundService(Intent(this, TransferService::class.java))
        return true
    } catch (_: Exception) {
        tickets.forEach { if (pending[it.book.id] === it) pending.remove(it.book.id) }
        db.withTransaction {
            for (row in rows) dao.finishUnpublished(row.book.id, row.added, Status.PAUSED, "请在应用前台继续下载")
        }
        return false
    }
}

suspend fun LibraryApp.hold(reason: String, includeCloud: Boolean = false) {
    // Independent library sources and offline samples do not use the site's login.
    pending.entries.removeAll { includeCloud || it.key.usesSiteAccount() }
    dao.pause(reason, includeCloud)
}

internal fun MutableMap<String, Ticket>.takeCloudBatch(active: Ticket): Set<String> {
    require(active.cloud != null && active.davScope.isNotBlank())
    val ids = linkedSetOf(active.book.id)
    entries.removeAll { (id, ticket) ->
        if (ticket.cloud == null || ticket.davScope != active.davScope) false
        else { ids.add(id); true }
    }
    return ids
}

private suspend fun LibraryApp.pauseCloudBatch(active: Ticket, loss: DavLinkLost) {
    val ids = pending.takeCloudBatch(active)
    val reason = davNetwork.state.value.blocked(loss.route) ?: "网盘连接中断，请检查连接后继续"
    db.withTransaction {
        ids.chunked(500).forEach { dao.pauseNetwork(it, reason) }
    }
    davNetwork.remindWhenConnected(loss, ids)
}

// Only pause the waiting tickets the user saw. The active file may already be
// publishing to MediaStore and must be allowed to finish.
internal suspend fun LibraryApp.pauseQueuedCloud(ids: List<String>): Int {
    val tickets = ids.mapNotNull { id -> pending[id]?.takeIf { it.cloud != null }?.let { id to it } }.toMap()
    if (tickets.isEmpty()) return 0
    val count = db.withTransaction {
        tickets.keys.chunked(500).sumOf { dao.pauseCloudWaiting(it) }
    }
    tickets.forEach { (id, ticket) -> if (pending[id] === ticket) pending.remove(id) }
    return count
}

internal fun canReconnectFile(error: IOException, sent: Boolean): Boolean {
    if (sent || error is javax.net.ssl.SSLPeerUnverifiedException) return false
    val chain = generateSequence<Throwable>(error) { it.cause }.take(6).toList()
    if (chain.any { it is java.security.cert.CertificateException || it is java.security.cert.CertPathValidatorException }) return false
    return chain.any { it is java.io.EOFException || it is java.net.SocketException || it is java.net.SocketTimeoutException }
}

internal fun quotaFileProblem() = Problem("站点未返回文件（HTTP 513）。请先检查额度，再选择网页重试。", true, httpStatus = 513)

internal fun Entry.needsRetryConfirmation() = status == Status.FAILED && httpStatus == 513 &&
    !book.sample && book.id.usesSiteAccount()

internal fun Entry.canClearFailure() = status == Status.FAILED && !needsRetryConfirmation()

internal fun downloadFailure(e: Exception, webRetry: Boolean): String {
    val reason = e.message.orEmpty()
    return when {
        e is Problem && e.httpStatus == 513 && webRetry ->
            "网页重试仍未取得文件，请先检查账号和额度，稍后再试"
        e is Problem -> e.hint
        e is IOException && "ENOSPC" in reason -> "存储空间不足，请清理后重试"
        e is java.net.SocketTimeoutException -> "网络超时，请检查连接后重试"
        e is java.net.UnknownHostException || e is java.net.ConnectException ->
            "无法连接下载站点，请检查网络后重试"
        e is java.net.SocketException || e is java.io.EOFException || e is java.net.ProtocolException ->
            "连接中断，文件未保存。请在网络稳定后重新下载"
        e is javax.net.ssl.SSLPeerUnverifiedException -> "下载服务器身份验证失败，请检查网络和站点"
        e is javax.net.ssl.SSLException -> "下载服务器安全连接失败，请检查网络和设备时间"
        e is SecurityException -> "无法保存文件，请检查下载目录和系统权限"
        e is IOException -> "文件传输未完成，请检查网络连接和剩余存储空间"
        else -> "保存失败，请检查存储空间和权限"
    }
}

internal fun inspectDownload(response: okhttp3.Response): okhttp3.HttpUrl? {
    when (response.code) {
        301, 302, 303, 307, 308 -> {
            val next = response.header("Location")?.let { response.request.url.resolve(it) }
                ?: throw Problem("文件地址已失效")
            if (originOf(next.toString()) == null) throw Problem("下载链接不安全")
            return next
        }
        401 -> throw Problem("登录已失效，请重新登录后重试", true, SIGN_IN, response.code)
        403, 517 -> throw Problem("请在登录页完成网站验证后重试", true, VERIFY, response.code)
        429 -> throw Problem("站点限制请求，请稍后手动重试", true, httpStatus = response.code)
        513 -> throw quotaFileProblem()
        200 -> Unit
        else -> throw Problem("下载失败（HTTP ${response.code}）")
    }
    val body = response.body ?: throw Problem("未收到书籍文件")
    if (body.contentType()?.subtype?.lowercase() in setOf("html", "json", "xhtml+xml")) {
        val text = response.peekBody(65536).string()
        if (Regex("今日.{0,12}下载.{0,10}(上限|用完)|daily download limit (has been )?reached",
                RegexOption.IGNORE_CASE).containsMatchIn(text))
            throw Problem("今日下载额度已用完，恢复后请手动重试", true)
        throw Problem("站点返回了网页，请检查账号与下载额度", true)
    }
    return null
}

class TransferService : Service() {
    private val app get() = application as LibraryApp
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val manager by lazy { getSystemService(NotificationManager::class.java) }
    private var loop: Job? = null
    private var stopped: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "电子书下载", NotificationManager.IMPORTANCE_LOW))
    }

    private fun notification(title: String, percent: Int? = null): Notification {
        return NotificationCompat.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_transfer)
            .setContentTitle(title).setContentIntent(app.openDownloads()).setOnlyAlertOnce(true)
            .setOngoing(true).setProgress(100, percent ?: 0, percent == null).build()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            startForeground(NOTICE, notification("正在准备下载"))
        } catch (failure: RuntimeException) {
            // Android may revoke the foreground start window between enqueue and delivery.
            if (failure !is IllegalStateException && failure !is SecurityException) throw failure
            stopDownloads("系统未允许后台下载，请在应用前台继续")
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (loop?.isActive != true) {
            loop = serviceScope.launch {
                try {
                    while (app.pending.isNotEmpty()) {
                        val (id, ticket) = app.pending.entries.first()
                        app.pending.remove(id)
                        app.activeOpdsBook = ticket.book.takeIf { it.opds }
                        app.progress.value = Progress(id)
                        val transfer = launch(start = CoroutineStart.LAZY) {
                            try {
                                runTicket(ticket)
                            } catch (e: android.database.SQLException) {
                                // Leave the pending publication for startup recovery if Room is unavailable.
                                android.widget.Toast.makeText(app, "无法更新下载记录，请检查存储空间后重启应用",
                                    android.widget.Toast.LENGTH_LONG).show()
                            }
                        }
                        app.activeTransfer = transfer
                        transfer.start()
                        try { transfer.join() }
                        finally {
                            app.activeTransfer = null
                            app.activeOpdsBook = null
                            app.progress.value = null
                        }
                    }
                } finally {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    private suspend fun runTicket(ticket: Ticket) {
        val book = ticket.book
        val queued = app.dao.get(book.id) ?: return
        if (queued.status != Status.WAITING) return
        val row = queued.copy(status = Status.RUNNING)
        val transport = if (book.cloud || book.sample) null else runCatching { app.davNetwork }.getOrNull()
        val startLink = transport?.state?.value
        try {
            if (app.dao.startWaiting(book.id) != 1) return
            if (book.opds) {
                manager.notify(NOTICE, notification(book.title))
                withContext(Dispatchers.IO) {
                    val tmp = File.createTempFile("opds-", ".part", cacheDir)
                    try {
                        var last = 0L
                        app.opdsClientFor(book).download(book, tmp) { bytes, total ->
                            val now = android.os.SystemClock.elapsedRealtime()
                            if (now - last >= app.progressInterval(350) || bytes == total) {
                                last = now
                                app.progress.value = transferSample(app.progress.value, book.id, bytes, total, now)
                            }
                        }
                        validateFile(tmp, book.format)
                        val hash = fingerprint(tmp)
                        if (app.dao.match(hash, "local-$hash", "") != null) throw Problem("本机已有相同内容")
                        ensureActive()
                        app.publish(row, tmp, hash)
                    } finally { tmp.delete() }
                }
                return
            }
            ticket.cloud?.let { item ->
                manager.notify(NOTICE, notification(book.title))
                withContext(Dispatchers.IO) {
                    val tmp = File.createTempFile("dav-", ".part", cacheDir)
                    try {
                        var last = 0L
                        val client = app.cloudClient(ticket.davScope)
                        val hash = app.davNetwork.state.readBook(client.config.route) {
                            client.download(item, tmp) { bytes, total ->
                                val now = android.os.SystemClock.elapsedRealtime()
                                if (now - last >= app.progressInterval(350) || bytes == total) {
                                    last = now
                                    app.progress.value = transferSample(app.progress.value, book.id, bytes, total, now)
                                    manager.notify(NOTICE, notification(book.title, if (total > 0) (bytes * 100 / total).toInt() else null))
                                }
                            }
                        }
                        validateFile(tmp, book.format)
                        if (app.dao.match(hash, "local-$hash", "") != null) throw Problem("本机已有相同内容，不再重复保存")
                        ensureActive()
                        app.publish(row, tmp, hash)
                    } finally { tmp.delete() }
                }
                return
            }
            val origin = originOf(ticket.link) ?: throw Problem("下载地址无效")
            if (!app.permitted(origin) || origin != originOf(book.url)) throw Problem("请重新核验站点", true)
            manager.notify(NOTICE, notification(book.title))
            val transfer = if (ticket.viaPage) webDownload(app, ticket, origin) else ticket
            withContext(Dispatchers.IO) {
                val tmp = File.createTempFile("book-", ".part", cacheDir)
                try {
                    if (book.sample) tmp.writeBytes(sampleFile(book)) else fetch(transfer, origin, tmp)
                    ensureActive()
                    if (!app.permitted(origin)) throw Problem("站点已失效，请重新核验地址", true)
                    validateFile(tmp, book.format)
                    app.publish(row, tmp)
                } finally {
                    tmp.delete()
                }
            }
        } catch (_: PublishedFilePendingIndex) {
            // LibraryApp.ready checks IS_PENDING and finishes indexing on the next launch.
            android.widget.Toast.makeText(app, "文件已保存，书库记录未更新。请检查存储空间后重启应用。", android.widget.Toast.LENGTH_LONG).show()
        } catch (e: Exception) {
            withContext(NonCancellable) {
                val current = app.dao.get(book.id) ?: return@withContext
                if (current.added != row.added || current.status !in listOf(Status.WAITING, Status.RUNNING))
                    return@withContext
                val interrupted = stopped
                val cancelled = e is CancellationException || app.activeTransfer?.isCancelled == true
                if (e is DavLinkLost && interrupted == null && !cancelled) {
                    app.pauseCloudBatch(ticket, e)
                    return@withContext
                }
                val message = when {
                    interrupted != null -> interrupted
                    cancelled -> ""
                    book.cloud && e is javax.net.ssl.SSLException -> "证书验证失败，请检查 NAS 证书指纹"
                    else -> downloadFailure(e, ticket.confirmedRetry)
                }
                val status = when {
                    interrupted != null -> Status.PAUSED
                    cancelled -> Status.CANCELLED
                    else -> Status.FAILED
                }
                val failure = (e as? Problem)?.takeIf { status == Status.FAILED }
                if (failure?.hold == true) app.hold("队列已暂停，请检查账号和网络后手动重试")
                app.dao.finishUnpublished(book.id, row.added, status, message, failure?.httpStatus)
                if (startLink != null && status == Status.FAILED && e is IOException && e.isDavDisconnect())
                    transport.remindFailedDownload(startLink, row)
            }
        } finally {
            app.activeCall = null
        }
    }

    private suspend fun connectFile(request: Request, fileHost: Boolean): okhttp3.Response {
        var sent = false
        val listener = object : okhttp3.EventListener() {
            override fun requestHeadersStart(call: okhttp3.Call) { sent = true }
        }
        val client = app.fileClient.newBuilder().eventListener(listener).build()
        for (attempt in 0..2) {
            currentCoroutineContext().ensureActive()
            val call = client.newCall(request)
            app.activeCall = call
            try {
                return call.execute()
            } catch (e: IOException) {
                if (!fileHost || attempt == 2 || call.isCanceled() || !canReconnectFile(e, sent)) throw e
                delay(750L * (attempt + 1))
            }
        }
        error("unreachable")
    }

    private suspend fun fetch(ticket: Ticket, site: String, temp: File) {
        var url = ticket.link.toHttpUrl()
        repeat(6) {
            currentCoroutineContext().ensureActive()
            val origin = originOf(url.toString()) ?: throw Problem("下载链接不安全")
            if (!app.permitted(site)) throw Problem("当前站点需要重新核验", true)
            val request = Request.Builder().url(url).header("User-Agent", ticket.userAgent)
            // Redirected file hosts never receive the site's session or the detail URL.
            if (origin == site) {
                webComponent { CookieManager.getInstance().getCookie(url.toString()) }?.let { request.header("Cookie", it) }
                request.header("Referer", ticket.book.url)
            }
            val reply = try { connectFile(request.build(), origin != site) } catch (e: javax.net.ssl.SSLException) {
                val causes = generateSequence<Throwable>(e) { it.cause }.take(5).toList()
                val reason = when {
                    causes.any { it is java.security.cert.CertificateException } -> "证书校验失败"
                    e is javax.net.ssl.SSLPeerUnverifiedException -> "证书与域名不符"
                    causes.any { it is java.io.EOFException || it is java.net.SocketException } -> "连接被中断"
                    else -> "安全连接失败"
                }
                throw Problem("下载服务器" + reason + "，请检查网络和设备时间")
            }
            reply.use { response ->
                val next = inspectDownload(response)
                if (next != null) {
                    url = next
                    return@repeat
                }
                val body = response.body ?: throw Problem("未收到书籍文件")
                val total = body.contentLength()
                val limit = temp.stagingLimit()
                if (total > limit) {
                    fun size(n: Long) = android.text.format.Formatter.formatFileSize(this@TransferService, n)
                    throw Problem("文件 " + size(total) + "，可用空间 " + size(android.os.StatFs(cacheDir.absolutePath).availableBytes) +
                        "。临时文件与保存副本预计需要 " + size(total.coerceAtMost(Long.MAX_VALUE / 2) * 2) + "，请清理后重试")
                }
                var lastUpdate = 0L
                val count = temp.outputStream().use { out ->
                    copyStream(body.byteStream(), out, if (total >= 0) total else limit) { bytes ->
                        val now = android.os.SystemClock.elapsedRealtime()
                        if (now - lastUpdate >= app.progressInterval(400) || bytes == total) {
                            lastUpdate = now
                            app.progress.value = transferSample(app.progress.value, ticket.book.id, bytes, total, now)
                            val percent = if (total > 0) (bytes * 100 / total).toInt().coerceAtMost(100) else null
                            manager.notify(NOTICE, notification(ticket.book.title, percent))
                        }
                    }
                }
                if (total >= 0 && count != total) throw Problem("文件传输不完整，请重新下载")
                app.progress.value = Progress(ticket.book.id, count, count)
                return
            }
        }
        throw Problem("文件跳转次数过多，请重新获取")
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        stopDownloads("后台下载超时，请回到应用继续")
        stopSelf()
    }

    override fun onDestroy() {
        if (loop?.isActive == true && stopped == null) stopDownloads("后台下载已中断，可在下载页继续")
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun stopDownloads(reason: String) {
        stopped = reason
        app.activeCall?.cancel()
        serviceScope.cancel()
        app.scope.launch { app.hold(reason, includeCloud = true) }
    }
}
