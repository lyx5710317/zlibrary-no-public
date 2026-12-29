package org.zlibraryno.mobile

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.runtime.*
import androidx.core.content.edit
import androidx.core.net.toUri
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

internal enum class Destination(val title: String, val appId: String? = null) {
    WEREAD("微信读书", "com.tencent.weread"), KINDLE("Kindle", "com.amazon.kindle"),
    BOOX("BOOX"), OTHER("其他分享"), KOREADER("KOReader")
}

internal enum class Delivery(val label: String) {
    FORWARDED("已转交，待确认"), CHOOSER("已打开分享，待确认"), IMPORTED("已手动确认导入"),
    SKIPPED("未导入"), SENDING("正在发送"), RECEIVED("设备已接收"),
    UNKNOWN("未收到回执，请先检查设备"), FAILED("设备拒收，请检查同名文件或剩余空间"),
    CANCELLED("已取消"), OFFLINE("连接失败，未发送"),
    COPIED("已发送"), EXISTS("已存在"), COPY_FAILED("发送失败"), INTERRUPTED("已中断，可重新发送")
}

internal const val SHARE_HISTORY_LIMIT = 50

internal fun Receipt.delivery() = when (this) {
    Receipt.ACCEPTED -> Delivery.RECEIVED
    Receipt.REJECTED -> Delivery.FAILED
    Receipt.UNKNOWN -> Delivery.UNKNOWN
}

internal data class BooxBatchResult(val received: Int, val skipped: Int, val problem: String? = null) {
    val summary get() = "设备已接收 $received 本" +
        (if (skipped > 0) "，跳过同名文件 $skipped 本" else "") +
        (if (problem != null) "，已停止 · $problem" else "")
}

internal suspend fun <T> deliverBooxBatch(
    entries: List<Entry>, inspect: suspend (Entry) -> T, filename: (T) -> String,
    send: suspend (Entry, T) -> Delivery
): BooxBatchResult {
    val names = mutableSetOf<String>()
    var received = 0
    var skipped = 0
    for (item in entries) {
        currentCoroutineContext().ensureActive()
        val outcome = try {
            val file = inspect(item)
            if (!names.add(filename(file).lowercase())) {
                skipped++
                continue
            }
            currentCoroutineContext().ensureActive()
            send(item, file)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return BooxBatchResult(received, skipped, (e as? Problem)?.hint ?: "文件核对或传输失败，请检查接收设备")
        }
        if (outcome != Delivery.RECEIVED) {
            return BooxBatchResult(received, skipped, item.book.title.take(24) + " · " + outcome.label)
        }
        received++
    }
    return BooxBatchResult(received, skipped)
}

internal fun Book.shareKey(): String =
    encodeHash(MessageDigest.getInstance("SHA-256").apply { update(id.toByteArray()) })

internal data class ShareRecord(val key: String, val title: String, val target: Destination, val result: Delivery,
                                val time: Long = System.currentTimeMillis(), val id: String = UUID.randomUUID().toString()) {
    fun json(): JSONObject = JSONObject().put("key", key).put("title", title.take(240)).put("target", target.name)
        .put("result", result.name).put("time", time).put("id", id)

    companion object {
        fun load(raw: String): List<ShareRecord> = runCatching {
            val data = JSONArray(raw)
            (0 until minOf(SHARE_HISTORY_LIMIT, data.length())).map { index ->
                val item = data.getJSONObject(index)
                val status = Delivery.valueOf(item.getString("result"))
                val target = Destination.valueOf(item.getString("target"))
                val recovered = when {
                    status != Delivery.SENDING -> status
                    target == Destination.KOREADER -> Delivery.INTERRUPTED
                    else -> Delivery.UNKNOWN
                }
                ShareRecord(item.getString("key"), item.getString("title"), target, recovered,
                    item.getLong("time"), item.getString("id"))
            }
        }.getOrDefault(emptyList())
    }
}

internal data class ShareFile(val uri: Uri, val name: String, val format: String, val bytes: Long, val digest: String) {
    fun intent(target: Destination): Intent = Intent(Intent.ACTION_SEND).apply {
        require(target != Destination.BOOX && target != Destination.KOREADER)
        type = mime(format)
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newRawUri(name, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        target.appId?.let { setPackage(it) }
    }
}

internal fun ByteArray.matchesBookHeader(format: String, length: Long): Boolean {
    val start by lazy { decodeToString() }
    return when (format) {
        "TXT" -> validTextHeader(length)
        "PDF" -> start.startsWith("%PDF-")
        "EPUB" -> start.startsWith("PK\u0003\u0004")
        "FB2" -> Regex("""<(?:\w+:)?FictionBook(?:\s|>)""").containsMatchIn(start)
        "MOBI", "AZW3" -> size >= 68 && decodeToString(60, 68) == "BOOKMOBI"
        "DJVU" -> start.startsWith("AT&TFORM")
        else -> false
    }
}

internal suspend fun LibraryApp.inspect(row: Entry, maxSize: Long = Long.MAX_VALUE): ShareFile = withContext(Dispatchers.IO) {
    val uri = requireNotNull(row.uri).toUri()
    require(row.status == Status.SAVED && uri.scheme == "content" && row.book.format in davFormats)
    val name = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0) else null
    } ?: error("No name")
    if (name.substringAfterLast('.', "").uppercase() != row.book.format ||
        Regex("""[\\/"\p{Cc}]""").containsMatchIn(name)) throw Problem("文件名或扩展名有误，请重新关联原文件")
    val digest = MessageDigest.getInstance("SHA-256")
    var bytes = 0L
    val header = ByteArray(8192)
    requireNotNull(contentResolver.openInputStream(uri)).buffered().use { input ->
        val buffer = ByteArray(65536)
        while (true) {
            ensureActive()
            val n = input.read(buffer)
            if (n == -1) break
            // A document provider may return a first chunk shorter than the format signature.
            if (bytes < header.size) {
                val offset = bytes.toInt()
                buffer.copyInto(header, offset, 0, minOf(n, header.size - offset))
            }
            digest.update(buffer, 0, n)
            bytes += n
            if (bytes > maxSize) throw Problem("单本书籍上限为 2 GiB")
        }
    }
    val sha = digest.digest().hex()
    if (bytes == 0L || row.fingerprint?.let { it != localDigest(sha) } == true)
        throw Problem("文件为空或内容已变化，请重新关联原文件")
    val probe = if (bytes < header.size) header.copyOf(bytes.toInt()) else header
    if (!probe.matchesBookHeader(row.book.format, bytes)) throw Problem("内容与原格式不符，请重新关联原文件")
    ShareFile(uri, name, row.book.format, bytes, sha)
}

internal class BookSharing(private val app: LibraryApp, private val scope: CoroutineScope) {
    var row by mutableStateOf<Entry?>(null)
        private set
    var batch by mutableStateOf<List<Entry>>(emptyList())
        private set
    var directoryResult by mutableStateOf("")
        private set
    var history by mutableStateOf(false)
    var records by mutableStateOf(ShareRecord.load(app.prefs.getString("shares", "[]").orEmpty()))
        private set
    var file by mutableStateOf<ShareFile?>(null)
        private set
    var error by mutableStateOf("")
        private set
    var note by mutableStateOf("")
    var batchResult by mutableStateOf<BooxBatchResult?>(null)
        private set
    var address by mutableStateOf("")
        private set
    var rememberedAddress by mutableStateOf(app.prefs.getString("lastBoox", "").orEmpty())
        private set
    fun forgetAddress() {
        rememberedAddress = ""
        app.prefs.edit { remove("lastBoox") }
        editAddress("")
    }
    var device by mutableStateOf("")
        private set
    var busy by mutableStateOf(false)
        private set
    var sent by mutableLongStateOf(0L)
        private set
    var sending by mutableStateOf(false)
        private set
    private var peer: BooxDrop? = null
    private var lastLaunch = -2000L
    private var work: Job? = null

    fun show(entry: Entry) {
        if (busy || row != null || entry.status != Status.SAVED) return
        directoryResult = ""
        row = entry
        note = ""
        error = ""
        file = null
        editAddress(rememberedAddress)
        busy = true
        work = scope.launch {
            try {
                file = app.inspect(entry)
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { error = (e as? Problem)?.hint ?: "文件已移动或无权读取，请重新关联原文件" }
            finally { busy = false }
        }
    }

    fun showBatch(entries: List<Entry>) {
        if (busy || row != null || entries.size !in 1..50 || entries.any { it.status != Status.SAVED }) return
        batch = entries.toList()
        editAddress(rememberedAddress)
        file = null
        error = ""
        note = ""
        directoryResult = ""
        row = batch.first()
    }

    fun resetDirectoryResult() {
        if (!sending) directoryResult = ""
    }

    fun sendToDirectory(folder: Uri) {
        val entry = row ?: return
        if (busy) return
        val entries = batch.ifEmpty { listOf(entry) }
        busy = true
        sending = true
        directoryResult = ""
        work = scope.launch {
            var sentCount = 0
            var skipped = 0
            var firstFailure = ""
            try {
                val destination = try {
                    withContext(Dispatchers.IO) {
                        val root = treeRoot(folder)
                        root to app.koFiles(root).associateBy { it.name.lowercase() }.toMutableMap()
                    }
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { null }
                for ((index, item) in entries.withIndex()) {
                    ensureActive()
                    directoryResult = "正在发送 · ${index + 1} / ${entries.size}"
                    val record = ShareRecord(item.book.shareKey(), item.book.title, Destination.KOREADER, Delivery.SENDING)
                    save(listOf(record) + records)
                    var outcome = Delivery.INTERRUPTED
                    try {
                        if (destination == null) throw Problem("请重新选择可写的 KOReader 目录")
                        val copied = withContext(Dispatchers.IO) {
                            app.sendKO(item, destination.first, destination.second)
                        }
                        if (copied) { sentCount++; outcome = Delivery.COPIED }
                        else { skipped++; outcome = Delivery.EXISTS }
                    } catch (e: CancellationException) { throw e }
                    catch (e: Exception) {
                        outcome = Delivery.COPY_FAILED
                        if (firstFailure.isEmpty()) firstFailure = " · " + item.book.title.take(24) + " " +
                            ((e as? Problem)?.hint ?: "请检查原文件和目录写入权限")
                    } finally { update(record, outcome) }
                }
                directoryResult = if (batch.isEmpty()) records.first().result.label + firstFailure
                    else "已发送 $sentCount 本 · 已存在 $skipped 本 · 失败 ${entries.size - sentCount - skipped} 本$firstFailure"
            } finally {
                sending = false
                busy = false
            }
        }
    }

    fun dismiss() {
        if (sending) return
        work?.cancel()
        row = null
        batch = emptyList()
        peer = null
        address = ""
    }

    fun editAddress(value: String) {
        if (busy) return
        batchResult = null
        address = value.take(120)
        peer = null
        device = ""
        note = ""
    }

    fun identify() {
        if (busy) return
        batchResult = null
        val target = BooxAddress.parse(address)
        if (target == null) {
            note = "请填阅读器显示的局域网地址，例如 192.168.1.20:8085"
            return
        }
        busy = true
        note = "正在识别设备…"
        work = scope.launch {
            try {
                val client = app.localBoox(target)
                device = client.identify()
                peer = client
                rememberedAddress = target.authority
                app.prefs.edit { putString("lastBoox", rememberedAddress) }
                note = ""
            } catch (e: Exception) {
                note = (e as? Problem)?.hint ?: "连接失败，请检查 Wi-Fi、地址和 BOOXDrop 开关"
            } finally { busy = false }
        }
    }

    fun last(book: Book, target: Destination? = null): ShareRecord? {
        val key = book.shareKey()
        return records.firstOrNull { it.key == key && (target == null || it.target == target) }
    }

    private fun save(items: List<ShareRecord>) {
        records = items.take(SHARE_HISTORY_LIMIT)
        val data = JSONArray()
        records.forEach { data.put(it.json()) }
        app.prefs.edit { putString("shares", data.toString()) }
    }

    fun clear() { if (!sending) save(emptyList()) }

    fun update(record: ShareRecord, result: Delivery) {
        save(records.map { if (it.id == record.id) it.copy(result = result) else it })
    }

    fun send(context: Context, target: Destination) {
        val item = row ?: return
        val original = file ?: return
        if (target == Destination.KOREADER || busy || android.os.SystemClock.elapsedRealtime() - lastLaunch < 800) return
        busy = true
        note = "正在核对原文件…"
        work = scope.launch {
            try {
                val verified = try { app.inspect(item) } catch (e: CancellationException) { throw e }
                    catch (e: Exception) { null }
                if (verified != original) {
                    error = "无法核对原文件，请重新关联"
                    file = null
                    return@launch
                }
                val record = ShareRecord(item.book.shareKey(), item.book.title, target, when (target) {
                    Destination.OTHER -> Delivery.CHOOSER
                    Destination.BOOX -> Delivery.SENDING
                    else -> Delivery.FORWARDED
                })
                if (target == Destination.BOOX) {
                    upload(verified, record)
                } else {
                    val action = verified.intent(target)
                    try {
                        context.startActivity(if (target == Destination.OTHER) Intent.createChooser(action, "分享电子书") else action)
                        lastLaunch = android.os.SystemClock.elapsedRealtime()
                        save(listOf(record) + records)
                        note = ""
                    } catch (_: Exception) {
                        note = "无法打开${target.title}，请检查安装和格式，或使用其他分享"
                    }
                }
            } finally { busy = false }
        }
    }

    fun sendBatchToBoox() {
        if (busy || peer == null || batch.isEmpty()) return
        val entries = batch
        busy = true
        sending = true
        work = scope.launch {
            var index = 0
            try {
                batchResult = deliverBooxBatch(entries, inspect = { item ->
                    note = "正在发送 " + (++index) + " / " + entries.size
                    try {
                        app.inspect(item)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        save(listOf(ShareRecord(item.book.shareKey(), item.book.title, Destination.BOOX, Delivery.COPY_FAILED)) + records)
                        throw e
                    }
                }, filename = { it.name }) { item, verified ->
                    val record = ShareRecord(item.book.shareKey(), item.book.title, Destination.BOOX, Delivery.SENDING)
                    upload(verified, record, batchMode = true)
                }
                note = ""
            } catch (e: CancellationException) {
                note = "已停止，请先在设备上核对已收到的文件"
                throw e
            } finally {
                peer = null
                device = ""
                busy = false
                sending = false
            }
        }
    }

    private suspend fun upload(verified: ShareFile, record: ShareRecord, batchMode: Boolean = false): Delivery {
        val client = peer ?: return Delivery.OFFLINE
        val name = device
        sending = true
        sent = 0L
        if (!batchMode) note = ""
        save(listOf(record) + records)
        val started = AtomicBoolean()
        var outcome = Delivery.UNKNOWN
        try {
            val result = withContext(Dispatchers.IO) {
                requireNotNull(app.contentResolver.openInputStream(verified.uri)).use {
                    var last = 0L
                    client.send(name, verified.name, verified.bytes, it, { started.set(true) }) { n ->
                        val now = android.os.SystemClock.elapsedRealtime()
                        if (now - last >= app.progressInterval(300) || n == verified.bytes) {
                            last = now
                            sent = n
                        }
                    }
                }
            }
            outcome = result.delivery()
        } catch (e: Exception) {
            if (!started.get()) {
                outcome = if (!currentCoroutineContext().isActive) Delivery.CANCELLED else Delivery.OFFLINE
                note = (e as? Problem)?.hint.orEmpty()
            }
        } finally {
            update(record, outcome)
            if (!batchMode) {
                peer = null
                device = ""
                sending = false
            }
        }
        currentCoroutineContext().ensureActive()
        return outcome
    }

    fun cancel() { work?.cancel() }
}
