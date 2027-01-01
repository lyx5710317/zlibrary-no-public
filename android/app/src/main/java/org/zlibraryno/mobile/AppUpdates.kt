package org.zlibraryno.mobile

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.provider.Settings
import androidx.compose.runtime.*
import androidx.core.content.FileProvider
import androidx.core.content.edit
import androidx.core.net.toUri
import kotlinx.coroutines.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.util.concurrent.TimeUnit

private const val dayMillis = 86_400_000L
private val updateNetwork by lazy {
    OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .connectTimeout(8, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(10, TimeUnit.MINUTES).build()
}
private val downloadHosts = setOf("github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com")

private suspend fun <T> requestUpdate(address: String, offset: Long, read: suspend (Response) -> T): T = coroutineScope {
    var url = address.toHttpUrl()
    val feed = address == updateFeedUrl
    repeat(5) {
        require(url.isHttps && url.port == 443 && url.username.isEmpty() && url.password.isEmpty() &&
            (if (feed) url.toString() == updateFeedUrl else url.host in downloadHosts))
        val call = updateNetwork.newCall(Request.Builder().url(url).header("Accept-Encoding", "identity").apply {
            if (offset > 0) header("Range", "bytes=$offset-")
        }.build())
        if (feed) call.timeout().timeout(12, TimeUnit.SECONDS)
        val closer = launch(start = CoroutineStart.UNDISPATCHED) {
            try { awaitCancellation() } finally { call.cancel() }
        }
        try {
            call.execute().use { response ->
                if (!feed && response.isRedirect) url = requireNotNull(url.resolve(requireNotNull(response.header("Location"))))
                else return@coroutineScope read(response)
            }
        } finally { closer.cancel() }
    }
    throw Problem("下载跳转次数过多")
}

internal class AppUpdates(private val app: LibraryApp) {
    private val prefs = app.getSharedPreferences("app-updates", 0)
    private val directory = File(app.cacheDir, "updates")
    private val key by lazy { app.assets.open("update-key.txt").bufferedReader().use { it.readText() } }
    private var latest: AndroidUpdate? = null
    private var checkedHere: Long? = null
    var item by mutableStateOf<AndroidUpdate?>(null)
        private set
    var automatic by mutableStateOf(prefs.getBoolean("automatic", true))
        private set
    var last by mutableLongStateOf(prefs.getLong("checked", 0))
        private set
    private var ignored by mutableIntStateOf(prefs.getInt("ignored", 0))
    val dot get() = item?.let { it.code != ignored } == true
    var task by mutableStateOf("load")
        private set
    var message by mutableStateOf("")
        private set
    var ready by mutableStateOf(false)
        private set
    var bytes by mutableLongStateOf(0L)
        private set
    private var job: Job? = null
    private fun apk(update: AndroidUpdate) = File(directory, update.hash + ".apk")
    private fun part(update: AndroidUpdate) = File(directory, update.hash + ".part")

    init {
        app.scope.launch {
            try {
                val stored = prefs.getString("manifest", null)
                val previous = withContext(Dispatchers.IO) { stored?.let { verifyUpdateFeed(it, key) } }
                restore(previous)
            } catch (_: Exception) { last = 0 }
            finally { task = "" }
            delay(15000)
            while (isActive) {
                val elapsed = System.currentTimeMillis() - prefs.getLong("attempt", 0L)
                if (automatic && elapsed !in 0 until dayMillis && task.isEmpty()) check(true)
                delay(3600000)
            }
        }
    }

    private suspend fun restore(update: AndroidUpdate?) {
        latest = update
        val fresh = update?.newerThan(BuildConfig.VERSION_CODE)
        val (complete, count) = withContext(Dispatchers.IO) {
            directory.listFiles()?.filter { it.name != fresh?.hash + ".apk" && it.name != fresh?.hash + ".part" }
                ?.forEach { it.delete() }
            fresh?.let { cachedUpdateBytes(it.size, apk(it).length(), part(it).length()) } ?: (false to 0L)
        }
        item = fresh
        ready = complete
        bytes = count
    }

    fun setAuto(value: Boolean) {
        automatic = value
        prefs.edit { putBoolean("automatic", value) }
    }

    fun ignore() {
        ignored = item?.code ?: return
        prefs.edit { putInt("ignored", ignored) }
        message = "已关闭本版本提醒"
    }

    private fun start(name: String, failure: String, block: suspend () -> Unit) {
        if (task.isNotEmpty()) return
        task = name
        if (failure.isNotEmpty()) message = ""
        job = app.scope.launch {
            try { block() }
            catch (e: Exception) {
                // Cancellation can arrive after the final rename but before the UI resumes.
                if (name == "download") item?.let { update ->
                    val cache = withContext(NonCancellable + Dispatchers.IO) {
                        cachedUpdateBytes(update.size, apk(update).length(), part(update).length())
                    }
                    ready = cache.first
                    bytes = cache.second
                }
                if (failure.isNotEmpty()) message = when {
                    name == "download" && ready -> "已下载，可安装更新"
                    !isActive -> "已暂停，可继续下载"
                    else -> (e as? Problem)?.hint ?: failure
                }
            } finally { task = "" }
        }
    }

    fun check(silent: Boolean = false) = start("check", if (silent) "" else "未能获取或验证更新，请重试或查看发布页") {
        refreshOffer(silent)
    }

    private suspend fun refreshOffer(silent: Boolean) {
        checkedHere = null
        prefs.edit { putLong("attempt", System.currentTimeMillis()) }
        val (text, update) = withContext(Dispatchers.IO) {
            val data = requestUpdate(updateFeedUrl, 0) {
                require(it.code == 200)
                val source = requireNotNull(it.body).source()
                require(!source.request(maxUpdateFeed + 1L))
                source.readUtf8()
            }
            data to verifyUpdateFeed(data, key)
        }
        val previous = latest
        require(previous == null || update.sequence > previous.sequence || previous == update)
        restore(update)
        checkedHere = android.os.SystemClock.elapsedRealtime()
        last = System.currentTimeMillis()
        if (!silent) ignored = 0
        message = if (item == null) "已是最新版本" else ""
        prefs.edit {
            putString("manifest", text)
            putLong("checked", last)
            putInt("ignored", ignored)
        }
    }

    private suspend fun currentOffer(installing: Boolean): AndroidUpdate? {
        val previous = item ?: return null
        checkedHere?.let { if (android.os.SystemClock.elapsedRealtime() - it < 900_000L) return previous }
        try {
            refreshOffer(true)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // A downloaded APK is still checked against the signed digest and installed certificate.
            if (installing && e is java.io.IOException) return previous
            throw Problem("未能获取或验证更新，请重试或查看发布页")
        }
        if (!previous.samePackage(item)) {
            if (item != null) message = "发现更新版本，请确认后下载"
            return null
        }
        return item
    }

    fun pause() { if (task == "download") job?.cancel() }
    fun metered() = app.getSystemService(ConnectivityManager::class.java).isActiveNetworkMetered

    fun download() = start("download", "下载中断，请重试或使用备用入口") {
        val update = currentOffer(installing = false) ?: return@start
        if (ready) return@start
        withContext(Dispatchers.IO) {
            directory.mkdirs()
            val part = part(update)
            if (part.length() > update.size) part.delete()
            val offset = part.length()
            require(offset <= update.size)
            if (directory.usableSpace < update.size - offset + 16L * 1024 * 1024) throw Problem("可用空间不足")
            if (offset < update.size) requestUpdate(update.url, offset) { response ->
                val body = requireNotNull(response.body)
                var written = try {
                    updateOffset(offset, update.size, response.code, response.header("Content-Range"), body.contentLength())
                } catch (failure: IllegalArgumentException) {
                    if (invalidateUpdatePrefix(response.code, offset)) {
                        part.delete()
                        withContext(Dispatchers.Main) { bytes = 0 }
                        throw Problem("服务器未能续传，请重新下载")
                    }
                    throw failure
                }
                val buffer = ByteArray(65536)
                val input = body.byteStream()
                var tick = 0L
                java.io.FileOutputStream(part, written > 0).use { out ->
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val n = input.read(buffer)
                        if (n < 0) break
                        written += n
                        require(written <= update.size)
                        out.write(buffer, 0, n)
                        val now = android.os.SystemClock.elapsedRealtime()
                        if (now - tick > 300 || written == update.size) {
                            tick = now
                            withContext(Dispatchers.Main) { bytes = written }
                        }
                    }
                }
                require(written == update.size)
            }
            if (fingerprint(part) != localDigest(update.hash)) {
                part.delete()
                withContext(Dispatchers.Main) { bytes = 0 }
                throw Problem("安装包校验失败，请重新下载")
            }
            kotlin.check(part.renameTo(apk(update)))
        }
        bytes = update.size
        ready = true
    }

    @Suppress("DEPRECATION")
    private suspend fun verifyApk(update: AndroidUpdate, file: File) {
        require(file.length() == update.size && fingerprint(file) == localDigest(update.hash))
        val pm = app.packageManager
        val incoming = requireNotNull(pm.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNING_CERTIFICATES))
        val installed = pm.getPackageInfo(app.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        require(incoming.packageName == installed.packageName && incoming.longVersionCode == update.code.toLong() &&
            incoming.longVersionCode > installed.longVersionCode && incoming.versionName == update.version)
        val original = requireNotNull(installed.signingInfo).apkContentsSigners
        val replacement = requireNotNull(incoming.signingInfo).apkContentsSigners
        require(original.size == 1 && original.contentEquals(replacement))
    }

    fun install(context: Context, busy: () -> Boolean) = start("install", "无法启动系统安装，请查看发布页") {
        val update = currentOffer(installing = true) ?: return@start
        if (!ready) throw Problem("请重新下载安装包")
        if (busy()) throw Problem("请等待当前任务结束，再安装更新")
        val file = apk(update)
        try { withContext(Dispatchers.IO) { verifyApk(update, file) } }
        catch (_: Exception) {
            ready = false
            bytes = 0
            withContext(Dispatchers.IO) { file.delete() }
            throw Problem("安装包、版本或签名不匹配，请保留原应用")
        }
        if (busy()) throw Problem("请等待当前任务结束，再安装更新")
        if (!app.packageManager.canRequestPackageInstalls()) {
            message = "请允许安装此来源的应用，返回后再点安装更新"
            context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, "package:${app.packageName}".toUri()))
        } else {
            val uri = FileProvider.getUriForFile(app, app.packageName + ".updates", file)
            context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        }
    }
}
