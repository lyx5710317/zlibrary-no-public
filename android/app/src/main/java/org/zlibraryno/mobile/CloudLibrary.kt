package org.zlibraryno.mobile

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.compose.runtime.*
import androidx.core.content.edit
import androidx.room.withTransaction
import kotlinx.coroutines.*
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.SSLException

private const val keyName = "webdav-v1"

@Synchronized private fun vaultKey(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(keyName, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(KeyGenParameterSpec.Builder(keyName, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
    return generator.generateKey()
}

private fun DavConfig.seal(password: String) = sealSecret(scope(), password)
private fun DavConfig.unlock(value: String) = openSecret(scope(), value)

internal fun sealSecret(binding: String, password: String): String {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, vaultKey())
    cipher.updateAAD(binding.toByteArray())
    return Base64.getEncoder().encodeToString(cipher.iv + cipher.doFinal(password.toByteArray()))
}

internal fun openSecret(binding: String, value: String): String = try {
    val bytes = Base64.getDecoder().decode(value)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, vaultKey(), GCMParameterSpec(128, bytes, 0, 12))
    cipher.updateAAD(binding.toByteArray())
    cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
} catch (_: Exception) { throw Problem("无法读取应用密码，请重新填写") }

internal class CloudLibrary(private val app: LibraryApp, private val scope: CoroutineScope) {
    var visible by mutableStateOf(false)
    var saved by mutableStateOf<DavConfig?>(null)
        private set
    var items by mutableStateOf(emptyList<CloudItem>())
        private set
    var busy by mutableStateOf(false)
        private set
    var note by mutableStateOf("")
        private set
    var issue by mutableStateOf(false)
        private set
    var selection by mutableStateOf<CloudItem?>(null)
    var uploadTarget by mutableStateOf<Entry?>(null)
    var uploadDone by mutableStateOf(false)
        private set
    var fraction by mutableFloatStateOf(-1f)
        private set
    var updated by mutableLongStateOf(0L)
        private set
    var syncStats by mutableStateOf("")
        private set
    private var action: Job? = null
    private val starting = mutableSetOf<String>()
    private val prefs = app.getSharedPreferences("webdav", 0)
    var pushProgress by mutableStateOf(prefs.getBoolean("pushProgress", false))
        private set
    fun enableProgress(enabled: Boolean) {
        if (saved == null || busy) return
        prefs.edit { putBoolean("pushProgress", enabled) }
        pushProgress = enabled
    }

    fun syncExtra(key: String, local: JSONArray, apply: (JSONArray) -> Unit) =
        work("正在合并阅读记录…") {
            val target = saved?.scope() ?: throw Problem("请先连接 WebDAV")
            val result = withContext(Dispatchers.IO) {
                val client = app.cloudClient(target)
                client.mergeExtras(key, local, when (key) {
                    "later" -> ::mergeLater
                    "history" -> ::mergeHistory
                    else -> ::mergeReaderExtras
                })
            }
            if (saved?.scope() != target) throw Problem("同步目录已变化，请重新核对")
            apply(result)
            "已合并，其他设备可手动获取"
        }
    private val root = File(app.filesDir, "cloud")
    val hasPassword: Boolean get() = !prefs.getString("secret", null).isNullOrBlank()

    init {
        work("正在读取目录…") {
            val json = prefs.getString("config", null)?.let(::JSONObject) ?: return@work ""
            val config = DavConfig(json.getString("server"), json.getString("folder"), json.getString("user"),
                json.getString("pin"), json.getBoolean("managed"), json.getBoolean("covers"))
            config.root()
            saved = config
            updated = prefs.getLong("updated", 0L)
            items = withContext(Dispatchers.IO) { CloudCatalog(config, root).read() }
            ""
        }
    }

    private var connecting = false

    private fun work(message: String, connection: Boolean = false, operation: suspend () -> String) {
        if (busy) return
        busy = true
        connecting = connection
        issue = false
        note = message
        action = scope.launch {
            try {
                note = operation()
            } catch (e: CancellationException) {
                note = if (uploadTarget == null) "已停止刷新" else "已停止。已提交的书籍会保留，请刷新核对。"
                throw e
            } catch (e: Exception) {
                issue = true
                note = when (e) {
                    is Problem -> e.hint
                    is SSLException -> "证书验证失败，请检查地址和 NAS 证书指纹"
                    is java.io.IOException -> "传输未完成，请检查原文件、网络和可用空间"
                    else -> "书库信息无效或无法保存，请检查目录后重试"
                }
            } finally { connecting = false; busy = false }
        }
    }

    fun cancel() { action?.cancel() }
    fun cancelConnection() { if (connecting) cancel() }

    fun requestUpload(entry: Entry) {
        if (busy || saved == null) return
        issue = false
        note = ""
        fraction = -1f
        uploadDone = false
        uploadTarget = entry
    }

    fun upload() {
        val entry = uploadTarget ?: return
        val config = saved ?: return
        if (uploadDone) return
        fraction = -1f
        work("正在核对本机文件…") {
            val result = withContext(Dispatchers.IO) {
                val file = app.inspect(entry, maxDavBytes)
                val data = DavPayload(file.bytes, file.digest) {
                    app.contentResolver.openInputStream(file.uri) ?: throw java.io.IOException()
                }
                val cover = app.coverFile(entry.book).takeIf { config.covers && it.isFile && it.length() in 1..4194304L }
                    ?.readBytes()
                val client = DavClient(config, password(config))
                val id = prefs.getString("device", null) ?: java.util.UUID.randomUUID().toString().also {
                    prefs.edit { putString("device", it) }
                }
                var last = 0L
                client.upload(config, (id + config.scope()).toByteArray().sha(), file.name, entry.book, data, cover,
                    items.firstOrNull { it.digest == file.digest }) { stage, bytes, size ->
                    val now = android.os.SystemClock.elapsedRealtime()
                    if (now - last >= app.progressInterval(250) || bytes == size) {
                        last = now
                        fraction = if (size > 0) bytes.toFloat() / size else -1f
                        note = if (size > 0) "$stage · " + (bytes * 100 / size) + "%" else stage
                    }
                }
            }
            uploadDone = true
            fraction = -1f
            val message = (if (result.reused) "网盘已有相同文件 · " else "上传完成 · ") + result.name
            try {
                refreshCatalog(config, full = true)
                message
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                "$message。书目刷新失败，请稍后手动刷新。"
            }
        }
    }

    private fun checkTransfers() {
        if (starting.isNotEmpty() || app.progress.value?.id?.startsWith("dav-") == true || app.pending.keys.any { it.startsWith("dav-") })
            throw Problem("请先完成或取消网盘下载")
    }

    private fun password(config: DavConfig, input: String = ""): String {
        if (input.isNotEmpty()) return input
        val original = saved?.takeIf { it.sameConnection(config) } ?: throw Problem("请填写 WebDAV 应用密码")
        if (!hasPassword) throw Problem("请填写 WebDAV 应用密码")
        return original.unlock(prefs.getString("secret", null).orEmpty())
    }

    private fun checkConnection(config: DavConfig) {
        val link = app.davNetwork.state.value
        link.blocked(config.route)?.let { reason ->
            throw Problem(if (app.paper && link.handle == null) "网络未连接，唤醒后请等待 Wi-Fi 恢复再重试" else reason)
        }
    }

    fun connect(config: DavConfig, input: String, save: Boolean, done: () -> Unit) = work("正在测试连接…", connection = true) {
        checkConnection(config)
        val (secret, count) = withContext(Dispatchers.IO) {
            config.root()
            val value = password(config, input)
            val client = DavClient(config, value)
            val books = client.bookListing(config)
            (if (save) config.seal(value) else "") to books.size
        }
        if (!save) return@work "连接成功 · " + (if (config.managed) "Books 子目录" else "当前目录") + " · $count 本"
        checkTransfers()
        connecting = false
        val old = saved
        val reset = old?.scope() != config.scope()
        val json = JSONObject().put("server", config.server).put("user", config.user).put("folder", config.folder)
            .put("managed", config.managed).put("covers", config.covers).put("pin", config.pin)
        // Keep preferences and the active account together even if refresh is cancelled.
        withContext(NonCancellable) {
            withContext(Dispatchers.IO) {
                check(prefs.edit().putString("config", json.toString()).putString("secret", secret)
                    .putBoolean("pushProgress", !reset && pushProgress)
                    .putLong("updated", if (reset) 0 else updated).commit())
                if (reset && old != null) CloudCatalog(old, root).clear()
            }
            saved = config
            if (reset) {
                pushProgress = false
                if (old != null) app.davNetwork.clearReminder()
                items = emptyList(); updated = 0; selection = null; syncStats = ""
            }
            else if (!config.covers) {
                items = items.map { it.copy(coverHash = "", book = it.book.copy(cover = "")) }
                selection = null
            }
        }
        done()
        refreshCatalog(config, full = true)
    }

    fun disconnect() = work("正在断开…") {
        checkTransfers()
        val old = saved ?: return@work ""
        withContext(NonCancellable) {
            withContext(Dispatchers.IO) {
                check(prefs.edit().clear().commit())
                CloudCatalog(old, root).clear()
            }
            saved = null
            pushProgress = false
            app.davNetwork.clearReminder()
            selection = null
            items = emptyList()
            updated = 0
            syncStats = ""
            visible = false
        }
        "已断开连接，本地书籍已保留"
    }

    fun refresh(full: Boolean = false) {
        val config = saved ?: return
        work("正在读取书目…") { refreshCatalog(config, full) }
    }

    private suspend fun refreshCatalog(config: DavConfig, full: Boolean): String {
        checkConnection(config)
        note = if (full) "正在完整核对书目…" else "正在读取书目…"
        val previous = items
        val (next, summary, stats) = withContext(Dispatchers.IO) {
            val start = android.os.SystemClock.elapsedRealtime()
            val client = MeasuredCatalog(DavClient(config, password(config)))
            var last = 0L
            val result = CloudCatalog(config, root).refresh(client, full) { i, total ->
                val now = android.os.SystemClock.elapsedRealtime()
                if (now - last >= app.progressInterval(250)) {
                    note = "同步书目与封面  $i / $total"
                    last = now
                }
            }
            Triple(result, catalogChanges(previous, result).summary(),
                client.summary(android.os.SystemClock.elapsedRealtime() - start, full))
        }
        items = next
        syncStats = stats
        updated = System.currentTimeMillis()
        prefs.edit { putLong("updated", updated) }
        return summary
    }

    fun enqueueSelected(selected: List<CloudItem>, message: (String) -> Unit) =
        queueDownloads(selected.map { it.book.id }, message, selected)

    fun enqueue(book: Book, message: (String) -> Unit) = queueDownloads(listOf(book.id), message)

    fun retryDownloads(rows: List<Entry>, message: (String) -> Unit) =
        queueDownloads(rows.filter(Entry::canRetryCloud).map { it.book.id }, message)

    private fun queueDownloads(ids: List<String>, message: (String) -> Unit, selected: List<CloudItem>? = null) {
        if (ids.isEmpty()) return
        val config = saved ?: return message("请先连接 WebDAV")
        if (busy || ids.any { it in starting }) return message("请等待当前操作完成")
        starting.addAll(ids)
        scope.launch {
            try {
                app.ready.await()
                val live = items.associateBy { it.book.id }
                if (saved != config || busy || selected?.any { live[it.book.id] != it } == true)
                    return@launch message("书目已变化，请重新选择")
                val requested = selected ?: ids.mapNotNull { id -> live[id] ?: app.dao.get(id)?.restoreCloudRequest(config, root) }
                val unresolved = ids.size - requested.size
                val invalidSize = requested.count { !it.downloadableSize() }
                withContext(NonCancellable) {
                    val (batch, rows) = app.db.withTransaction {
                        val eligible = availableBooks(requested, app.dao.reserved())
                        val records = eligible.map { Entry(it.book, cloudRequest = it.json().toString()) }
                        if (records.isNotEmpty()) app.dao.putAll(records)
                        eligible to records
                    }
                    if (batch.isEmpty()) {
                        message(when {
                            unresolved > 0 -> "请连接原 WebDAV 目录并刷新书目后重试"
                            invalidSize > 0 -> "网盘文件为空或超过 2 GiB，请检查原文件"
                            else -> "所选书籍已下载或已在队列中"
                        })
                        return@withContext
                    }
                    val scopeKey = config.scope()
                    val tickets = batch.map { Ticket(it.book, "", "", cloud = it, davScope = scopeKey) }
                    if (!app.enqueueBatch(tickets, rows)) {
                        message("请在应用前台继续下载")
                        return@withContext
                    }
                    message("已加入网盘下载 ${batch.size} 本" +
                        (if (unresolved > 0) "，另有 $unresolved 本需刷新书目" else "") +
                        (if (invalidSize > 0) "，已跳过 $invalidSize 本空文件或超大文件" else ""))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                message("无法加入网盘下载，请检查本机存储空间")
            } finally { starting.removeAll(ids.toSet()) }
        }
    }
}

internal fun Entry.canRetryCloud() = book.cloud &&
    (status == Status.PAUSED || status == Status.NETWORK_PAUSED || status == Status.FAILED)

// A length of -1 means the server did not supply it. Enforce the limit while streaming.
internal fun CloudItem.downloadableSize() = bytes == -1L || bytes in 1..maxDavBytes

internal fun Entry.reservedHash(): String? {
    fingerprint?.let { return it }
    if (book.id.startsWith("local-")) return book.id.removePrefix("local-")
    if (!book.cloud || status !in listOf(Status.WAITING, Status.RUNNING)) return null
    val request = cloudRequest ?: return null
    // The other file with this digest may be outside the current filter or selection.
    // Do not put an unverified remote digest in the saved-file fingerprint column.
    val digest = runCatching { JSONObject(request).optString("digest") }.getOrNull() ?: return null
    return digest.takeIf(davHash::matches)?.let(::localDigest)
}

internal fun availableBooks(items: List<CloudItem>, rows: List<Entry>): List<CloudItem> {
    val blocked = rows.filter { it.status in listOf(Status.SAVED, Status.WAITING, Status.RUNNING) }
    val ids = blocked.mapTo(hashSetOf()) { it.book.id }
    val hashes = blocked.mapNotNullTo(hashSetOf(), Entry::reservedHash)
    items.filter { it.book.id in ids }.mapNotNullTo(hashes) { it.localHash }
    return items.filter { it.downloadableSize() && ids.add(it.book.id) && (it.localHash == null || hashes.add(it.localHash)) }
}

internal fun LibraryApp.cloudClient(expectedScope: String): DavClient {
    val prefs = getSharedPreferences("webdav", 0)
    val json = JSONObject(prefs.getString("config", null) ?: throw Problem("请重新连接网盘"))
    val config = DavConfig(json.getString("server"), json.getString("folder"), json.getString("user"),
        json.getString("pin"), json.getBoolean("managed"), json.getBoolean("covers"))
    if (config.scope() != expectedScope) throw Problem("同步目录已变更，请刷新后重试")
    return DavClient(config, config.unlock(prefs.getString("secret", null).orEmpty()))
}
