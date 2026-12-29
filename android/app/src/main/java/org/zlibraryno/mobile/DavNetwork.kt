package org.zlibraryno.mobile

import android.Manifest
import android.app.NotificationManager
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.io.IOException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

internal enum class DavRoute { LOCAL, LAN, REMOTE }

internal val DavConfig.route: DavRoute get() {
    val host = server.toHttpUrlOrNull()?.host ?: return DavRoute.REMOTE
    return when {
        host == "localhost" || host == "::1" || host.startsWith("127.") && DavConfig.isLan(host) -> DavRoute.LOCAL
        DavConfig.isLan(host) || host.endsWith(".local") -> DavRoute.LAN
        else -> DavRoute.REMOTE
    }
}

internal data class DavLink(val handle: Long?, val cellularOnly: Boolean = false) {
    fun blocked(route: DavRoute): String? = when {
        route == DavRoute.LOCAL -> null
        handle == null -> "网络已断开，请重新连接"
        route == DavRoute.LAN && cellularOnly -> "请连接网盘所在的 Wi-Fi 或 VPN"
        else -> null
    }
}

// A sleeping e-reader can show the dialog before Wi-Fi has returned. Wait only
// before the first request, never replay an interrupted upload or progress update.
internal suspend fun StateFlow<DavLink>.awaitLocalNetwork(timeoutMillis: Long = 12_000): Boolean =
    withTimeoutOrNull(timeoutMillis) { first { it.blocked(DavRoute.LAN) == null } } != null

internal class DavLinkLost(val route: DavRoute, val previous: DavLink) : CancellationException("WebDAV network changed")

// A socket can fail just before Android sends onLost, or after Wi-Fi has already
// been replaced. A timeout on the same network alone is not a reconnection.
internal fun Flow<DavLink>.recovery(loss: DavLinkLost): Flow<Boolean> = flow {
    var disconnected = loss.previous.blocked(loss.route) != null
    collect { now ->
        val blocked = now.blocked(loss.route) != null
        if (blocked || now.handle != loss.previous.handle) disconnected = true
        emit(disconnected && !blocked)
    }
}.distinctUntilChanged()

// Only watch the socket read. Losing Wi-Fi during local verification or publication
// must not discard a complete file or undo a successful MediaStore write.
internal suspend fun <T> StateFlow<DavLink>.readBook(route: DavRoute, read: suspend () -> T): T {
    if (route == DavRoute.LOCAL) return read()
    val start = value
    if (start.blocked(route) != null) throw DavLinkLost(route, start)
    return coroutineScope {
        val watch = launch(start = CoroutineStart.UNDISPATCHED) {
            first { it.handle != start.handle || it.blocked(route) != null }
            this@coroutineScope.cancel(DavLinkLost(route, start))
        }
        try {
            ensureActive()
            read()
        } catch (e: IOException) {
            ensureActive()
            if (e.isDavDisconnect()) throw DavLinkLost(route, start)
            throw e
        } finally {
            watch.cancel()
        }
    }
}

// Translate transport errors here, before file validation, so that a corrupt
// archive, local I/O, account problem or HTTP error stays a single-book failure.
internal fun IOException.isDavDisconnect(): Boolean {
    if (this is SSLException) return false
    return this is UnknownHostException || this is SocketTimeoutException || this is SocketException
}

internal class DavNetwork(private val app: LibraryApp) {
    private val manager = app.getSystemService(ConnectivityManager::class.java)
    private val notifications = app.getSystemService(NotificationManager::class.java)
    private val reminderId = 22
    private var reminder: Job? = null
    private var retryReminder: Job? = null
    val restored = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    // One passive callback for the process. A LAN without Internet validation
    // can still reach a NAS. Never ping a server or download on a callback.
    private fun link(network: Network?, caps: NetworkCapabilities?) = DavLink(
        network?.networkHandle,
        caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
    )

    private val current = MutableStateFlow(manager.activeNetwork.let { link(it, manager.getNetworkCapabilities(it)) })
    val state = current.asStateFlow()

    init {
        manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                current.value = link(network, caps)
            }

            override fun onLost(network: Network) {
                if (current.value.handle == network.networkHandle) current.value = DavLink(null)
            }
        })
    }

    fun clearReminder() {
        reminder?.cancel()
        notifications.cancel(reminderId)
    }

    // A link change can interrupt a quota-limited download. Never issue another request here.
    fun remindFailedDownload(previous: DavLink, row: Entry) {
        retryReminder?.cancel()
        retryReminder = app.scope.launch {
            try {
                val loss = DavLinkLost(DavRoute.REMOTE, previous)
                withTimeoutOrNull(30 * 60_000L) { state.recovery(loss).first { it } } ?: return@launch
                val current = app.dao.get(row.book.id) ?: return@launch
                if (current.added == row.added && current.status == Status.FAILED && !current.needsRetryConfirmation())
                    app.retryAvailable.tryEmit(Unit)
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { /* Optional reminder. The entry is still visible in Downloads. */ }
        }
    }

    fun remindWhenConnected(loss: DavLinkLost, ids: Set<String>) {
        clearReminder()
        reminder = app.scope.launch {
            var shown = false
            combine(state.recovery(loss), app.dao.networkPausedIds().distinctUntilChanged()) { ready, paused ->
                ready to paused.count { it in ids }
            }.takeWhile { (_, count) -> count > 0 }.collect { (ready, _) ->
                if (!ready) {
                    notifications.cancel(reminderId)
                } else if (!shown) {
                    shown = true
                    restored.tryEmit(Unit)
                    if (Build.VERSION.SDK_INT < 33 ||
                        app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
                        notifications.notify(reminderId, NotificationCompat.Builder(app, CHANNEL)
                            .setSmallIcon(R.drawable.ic_transfer).setContentTitle("网络已连接")
                            .setContentText("网盘下载已暂停，点此查看并继续")
                            .setAutoCancel(true).setContentIntent(app.openDownloads()).build())
                    }
                }
            }
            notifications.cancel(reminderId)
        }
    }
}
