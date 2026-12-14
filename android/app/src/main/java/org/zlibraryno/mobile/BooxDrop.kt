package org.zlibraryno.mobile

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import kotlinx.coroutines.*
import okio.*
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.util.UUID
import java.util.concurrent.TimeUnit

internal class BooxAddress private constructor(val host: String, val ip: InetAddress, val port: Int) {
    val authority get() = "$host:$port"

    companion object {
        private val pattern = Regex("""(?:http://)?([0-9]{1,3}(?:\.[0-9]{1,3}){3}|\[f[cd][0-9a-f:]{2,37}])(?::([0-9]{1,5}))?/?""", RegexOption.IGNORE_CASE)

        fun parse(text: String): BooxAddress? {
            val match = pattern.matchEntire(text.trim()) ?: return null
            val host = match.groupValues[1]
            val port = match.groupValues[2].ifEmpty { "80" }.toInt()
            if (port !in 1..65535) return null
            val ip = if (host.startsWith('[')) {
                // Only numeric IPv6 literals can reach getByName. Never resolve a hostname.
                if (':' !in host) return null
                val ipv6 = runCatching { InetAddress.getByName(host.drop(1).dropLast(1)) }.getOrNull() ?: return null
                if (ipv6.address.size != 16 || ipv6.address[0].toInt() and 254 != 252) return null
                ipv6
            } else {
                val parts = host.split('.').map {
                    val n = it.toInt()
                    if (it != n.toString() || n > 255) return null
                    n
                }
                val (a, b) = parts
                if (!(a == 10 || a == 172 && b in 16..31 || a == 192 && b == 168)) return null
                InetAddress.getByAddress(ByteArray(4) { parts[it].toByte() })
            }
            return BooxAddress(host, ip, port)
        }
    }
}

internal fun LibraryApp.localBoox(address: BooxAddress): BooxDrop {
    val manager = getSystemService(ConnectivityManager::class.java)
    val network = manager.activeNetwork ?: throw Problem("请先连接阅读器所在的 Wi-Fi")
    val caps = manager.getNetworkCapabilities(network)
    if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) ||
        !(caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) {
        throw Problem("请使用与 BOOX 相同的 Wi-Fi 或有线网络，并检查 VPN 设置")
    }
    return BooxDrop(address) {
        if (manager.activeNetwork != network) throw Problem("网络已切换，请重新识别设备")
        network.socketFactory.createSocket()
    }
}

internal enum class Receipt { ACCEPTED, REJECTED, UNKNOWN }

private const val REPLY_LIMIT = 32768L

// BOOXDrop speaks HTTP on a user-entered LAN address. This transport has no redirects,
// proxy, cookie jar, retries or arbitrary request paths. Other app traffic stays HTTPS-only.
internal class BooxDrop(private val address: BooxAddress, private val socket: () -> Socket) {
    private data class Reply(val code: Int, val body: JSONObject?)

    private suspend fun request(upload: (suspend (BufferedSink) -> Unit)? = null): Reply =
        withContext(Dispatchers.IO) {
            socket().use { connection ->
                val closer = launch(start = CoroutineStart.UNDISPATCHED) {
                    try { awaitCancellation() } finally { runCatching { connection.close() } }
                }
                try {
                    ensureActive()
                    connection.connect(InetSocketAddress(address.ip, address.port), 5000)
                    val timeout = if (upload == null) 5L else 30L
                    val out = connection.sink().buffer()
                    out.timeout().timeout(timeout, TimeUnit.SECONDS)
                    val method = if (upload == null) "GET /api/device" else "POST /api/storage/upload"
                    out.writeUtf8("$method HTTP/1.1\r\nHost: ${address.authority}\r\nConnection: close\r\n")
                    if (upload != null) upload(out) else out.writeUtf8("\r\n")
                    out.flush()
                    val input = connection.source().buffer()
                    input.timeout().timeout(timeout, TimeUnit.SECONDS)
                    readReply(input)
                } catch (e: IOException) {
                    ensureActive()
                    throw e
                } finally {
                    closer.cancel()
                }
            }
        }

    private fun readReply(input: BufferedSource): Reply {
        var budget = REPLY_LIMIT
        fun line(): String {
            if (budget <= 0) throw IOException()
            val value = input.readUtf8LineStrict(budget)
            budget -= value.toByteArray().size + 2
            return value
        }
        val code = Regex("""HTTP/1\.[01] ([0-9]{3})(?: .*)?""").matchEntire(line())
            ?.groupValues?.get(1)?.toInt() ?: throw IOException()
        if (code !in 200..299) return Reply(code, null)
        var length: Long? = null
        var chunked = false
        while (true) {
            val header = line()
            if (header.isEmpty()) break
            val value = header.substringAfter(':').trim()
            when (header.substringBefore(':').lowercase()) {
                "content-length" -> {
                    if (length != null) throw IOException()
                    length = value.toLongOrNull()?.takeIf { it in 0..REPLY_LIMIT } ?: throw IOException()
                }
                "transfer-encoding" -> {
                    if (!value.equals("chunked", true)) throw IOException()
                    chunked = true
                }
            }
        }
        val data = Buffer()
        when {
            chunked -> {
                if (length != null) throw IOException()
                while (true) {
                    val n = line().substringBefore(';').trim().toLongOrNull(16) ?: throw IOException()
                    if (n == 0L) {
                        while (line().isNotBlank()) { /* trailers */ }
                        break
                    }
                    if (n !in 1..(REPLY_LIMIT - data.size)) throw IOException()
                    input.readFully(data, n)
                    if (line().isNotEmpty()) throw IOException()
                }
            }
            length != null -> input.readFully(data, length)
            else -> while (input.read(data, REPLY_LIMIT + 1 - data.size) != -1L) {
                if (data.size > REPLY_LIMIT) throw IOException()
            }
        }
        return Reply(code, runCatching { JSONObject(data.readUtf8()) }.getOrNull())
    }

    suspend fun identify(): String = withTimeout(7000) {
        val info = request().body
        listOf("deviceName", "model").firstNotNullOfOrNull { key ->
            (info?.opt(key) as? String)?.replace(Regex("""[\p{Cc}\p{Cf}]"""), "")?.trim()?.take(100)?.ifEmpty { null }
        } ?: throw Problem("无法识别 BOOXDrop，请核对设备显示的地址")
    }

    suspend fun send(device: String, filename: String, size: Long, input: InputStream,
                     starting: () -> Unit, progress: (Long) -> Unit): Receipt = withTimeout(600_000) {
        require(size > 0 && filename.isNotBlank() && !Regex("""[\\/"\p{Cc}]""").containsMatchIn(filename))
        if (identify() != device) throw Problem("设备已变化，请重新识别")
        val boundary = "BooxDrop-${UUID.randomUUID()}"
        val head = ("--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"$filename\"\r\n" +
            "Content-Type: application/octet-stream\r\n\r\n").toByteArray()
        val end = "\r\n--$boundary--\r\n".toByteArray()
        require(size <= Long.MAX_VALUE - head.size - end.size)
        val reply = request { out ->
            currentCoroutineContext().ensureActive()
            starting()
            out.writeUtf8("Content-Type: multipart/form-data; boundary=$boundary\r\n")
            out.writeUtf8("Content-Length: ${size + head.size + end.size}\r\n\r\n")
            out.write(head)
            val buffer = ByteArray(65536)
            var bytes = 0L
            while (bytes < size) {
                currentCoroutineContext().ensureActive()
                val n = input.read(buffer, 0, minOf(buffer.size.toLong(), size - bytes).toInt())
                if (n <= 0) throw IOException()
                out.write(buffer, 0, n)
                bytes += n
                progress(bytes)
            }
            if (input.read() != -1) throw IOException()
            out.write(end)
        }
        when {
            reply.code in 400..499 || reply.code == 507 -> Receipt.REJECTED
            reply.body?.opt("successful") == true -> Receipt.ACCEPTED
            reply.body?.opt("successful") == false -> Receipt.REJECTED
            else -> Receipt.UNKNOWN
        }
    }
}
