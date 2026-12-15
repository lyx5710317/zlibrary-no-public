package org.zlibraryno.mobile

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.compose.runtime.*
import androidx.room.withTransaction
import kotlinx.coroutines.*
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.SSLException

private const val keyName = "webdav-v1"

private fun vaultKey(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(keyName, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(KeyGenParameterSpec.Builder(keyName, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
    return generator.generateKey()
}

private fun DavConfig.seal(password: String): String {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, vaultKey())
    cipher.updateAAD(scope().toByteArray())
    return Base64.getEncoder().encodeToString(cipher.iv + cipher.doFinal(password.toByteArray()))
}

private fun DavConfig.unlock(value: String): String = try {
    val bytes = Base64.getDecoder().decode(value)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, vaultKey(), GCMParameterSpec(128, bytes, 0, 12))
    cipher.updateAAD(scope().toByteArray())
    cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString()
} catch (_: Exception) { throw Problem("无法读取应用密码，请重新填写") }

internal class CloudLibrary(private val app: LibraryApp, private val scope: CoroutineScope) {
    var settings by mutableStateOf(false)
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
    private var action: Job? = null
    private val starting = mutableSetOf<String>()
    private val prefs = app.getSharedPreferences("webdav", 0)
    private val root = File(app.filesDir, "cloud")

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

    private fun work(message: String, operation: suspend () -> String) {
        if (busy) return
        busy = true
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
            } finally { busy = false }
        }
    }

    fun cancel() { action?.cancel() }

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
                    prefs.edit().putString("device", it).apply()
                }
                var last = 0L
                client.upload(config, (id + config.scope()).toByteArray().sha(), file.name, entry.book, data, cover,
                    items.firstOrNull { it.digest == file.digest }) { stage, bytes, size ->
                    val now = android.os.SystemClock.elapsedRealtime()
                    if (now - last >= 250 || bytes == size) {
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
                refreshCatalog(config)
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
        return original.unlock(prefs.getString("secret", null).orEmpty())
    }

    fun connect(config: DavConfig, input: String, save: Boolean, done: () -> Unit) = work("正在测试连接…") {
        val (secret, count) = withContext(Dispatchers.IO) {
            config.root()
            val value = password(config, input)
            val client = DavClient(config, value)
            val books = client.bookListing(config)
            (if (save) config.seal(value) else "") to books.size
        }
        if (!save) return@work "连接成功 · " + (if (config.managed) "Books 子目录" else "当前目录") + " · $count 本"
        checkTransfers()
        val old = saved
        val reset = old?.scope() != config.scope()
        val json = JSONObject().put("server", config.server).put("user", config.user).put("folder", config.folder)
            .put("managed", config.managed).put("covers", config.covers).put("pin", config.pin)
        // Keep preferences and the active account together even if refresh is cancelled.
        withContext(NonCancellable) {
            withContext(Dispatchers.IO) {
                check(prefs.edit().putString("config", json.toString()).putString("secret", secret)
                    .putLong("updated", if (reset) 0 else updated).commit())
                if (reset && old != null) CloudCatalog(old, root).clear()
            }
            saved = config
            if (reset) { items = emptyList(); updated = 0; selection = null }
            else if (!config.covers) {
                items = items.map { it.copy(coverHash = "", book = it.book.copy(cover = "")) }
                selection = null
            }
        }
        done()
        refreshCatalog(config)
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
            selection = null
            items = emptyList()
            updated = 0
            visible = false
        }
        "已断开连接，本地书籍已保留"
    }

    fun refresh() {
        val config = saved ?: return
        work("正在读取书目…") { refreshCatalog(config) }
    }

    private suspend fun refreshCatalog(config: DavConfig): String {
        note = "正在读取书目…"
        val next = withContext(Dispatchers.IO) {
            val client = DavClient(config, password(config))
            CloudCatalog(config, root).refresh(client) { i, total ->
                if (i % 5 == 0) note = "同步书目与封面  $i / $total"
            }
        }
        items = next
        updated = System.currentTimeMillis()
        prefs.edit().putLong("updated", updated).apply()
        val covered = items.count { it.book.cover.isNotBlank() }
        return when {
            !config.covers || items.isEmpty() -> "已更新 " + items.size + " 本 · 原书按需下载"
            covered == 0 -> "已更新 " + items.size + " 本 · 未发现封面，请在电脑端开启封面同步并重新同步书籍"
            else -> "已更新 " + items.size + " 本 · " + covered + " 本有封面"
        }
    }

    fun enqueueSelected(selected: List<CloudItem>, message: (String) -> Unit) {
        val config = saved ?: return message("请先连接 WebDAV")
        if (busy || starting.isNotEmpty()) return message("请等待当前操作完成")
        val ids = selected.map { it.book.id }
        starting.addAll(ids)
        scope.launch {
            try {
                app.ready.await()
                val live = items.associateBy { it.book.id }
                if (saved != config || busy || selected.any { live[it.book.id] != it })
                    return@launch message("书目已变化，请重新选择")
                val scopeKey = config.scope()
                val batch = app.db.withTransaction {
                    val eligible = availableBooks(selected, app.dao.reserved())
                    app.dao.putAll(eligible.map { Entry(it.book) })
                    eligible
                }
                if (batch.isEmpty()) return@launch message("所选书籍已下载或已在队列中")
                for (item in batch) {
                    app.pending[item.book.id] = Ticket(item.book, "", "", cloud = item, davScope = scopeKey)
                }
                try {
                    app.startForegroundService(android.content.Intent(app, TransferService::class.java))
                } catch (_: Exception) {
                    batch.forEach { app.pending.remove(it.book.id) }
                    app.dao.putAll(batch.map { Entry(it.book, Status.FAILED, error = "请在应用前台重试下载") })
                    return@launch message("请在应用前台重试下载")
                }
                message("已加入网盘下载 " + batch.size + " 本")
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { message("无法加入网盘下载，请检查本机存储空间") }
            finally { starting.removeAll(ids.toSet()) }
        }
    }

    fun enqueue(book: Book, message: (String) -> Unit) {
        val current = items.find { it.book.id == book.id }
        val config = saved
        if (current == null || config == null) return message("请刷新云端书库后再下载")
        if (busy) return message("请等刷新完成后再下载")
        if (!starting.add(book.id)) return
        scope.launch {
            try {
                app.ready.await()
                val existing = app.dao.get(book.id)
                if (existing?.status in listOf(Status.RUNNING, Status.WAITING, Status.SAVED)) return@launch
                val other = current.localHash?.let { app.dao.match(it, "local-$it", "") }
                if (other != null) return@launch message("本机已有相同内容，请在书库中打开")
                if (saved != config || busy || current !in items || app.pending.containsKey(book.id) ||
                    app.progress.value?.id == book.id) return@launch
                val row = Entry(current.book)
                withContext(NonCancellable) {
                    app.dao.put(row)
                    if (app.enqueue(Ticket(current.book, "", "", cloud = current, davScope = config.scope()), row))
                        message("已加入网盘下载") else message("请到下载页重试")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                message("无法加入网盘下载，请检查本机存储空间后重试")
            } finally { starting.remove(book.id) }
        }
    }
}

internal fun availableBooks(items: List<CloudItem>, rows: List<Entry>): List<CloudItem> {
    val blocked = rows.filter { it.status in listOf(Status.SAVED, Status.WAITING, Status.RUNNING) }
    val ids = blocked.mapTo(hashSetOf()) { it.book.id }
    val hashes = blocked.mapNotNullTo(hashSetOf()) { it.fingerprint ?: it.book.id.takeIf { id -> id.startsWith("local-") }?.removePrefix("local-") }
    items.filter { it.book.id in ids }.mapNotNullTo(hashes) { it.localHash }
    return items.filter { ids.add(it.book.id) && (it.localHash == null || hashes.add(it.localHash)) }
}

internal fun LibraryApp.cloudClient(expectedScope: String): DavClient {
    val prefs = getSharedPreferences("webdav", 0)
    val json = JSONObject(prefs.getString("config", null) ?: throw Problem("请重新连接网盘"))
    val config = DavConfig(json.getString("server"), json.getString("folder"), json.getString("user"),
        json.getString("pin"), json.getBoolean("managed"), json.getBoolean("covers"))
    if (config.scope() != expectedScope) throw Problem("同步目录已变更，请刷新后重试")
    return DavClient(config, config.unlock(prefs.getString("secret", null).orEmpty()))
}
