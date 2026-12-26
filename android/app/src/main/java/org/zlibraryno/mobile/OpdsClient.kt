package org.zlibraryno.mobile

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import kotlinx.coroutines.*
import okhttp3.*
import okio.*
import java.io.File
import java.net.InetSocketAddress
import java.util.concurrent.TimeUnit

private val secureCatalog by lazy {
    OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .connectTimeout(7, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS).build()
}

internal class OpdsClient(private val app: LibraryApp, val catalog: Catalog, password: String) {
    private val auth = if (catalog.user.isEmpty() && password.isEmpty()) null
        else Credentials.basic(catalog.user, password, Charsets.UTF_8)

    private fun checkStatus(status: Int) {
        when (status) {
            200 -> Unit
            401, 403 -> throw Problem("请检查 OPDS 账号和专用密码")
            404 -> throw Problem("书目或文件已移除，请刷新书库")
            else -> throw Problem("书库请求失败（HTTP $status）")
        }
    }

    // Keep WebView and general traffic HTTPS-only. Like BOOXDrop, restrict HTTP
    // to an explicit private IP over a local physical network, without redirects.
    private suspend fun get(target: HttpUrl, limit: Long, sink: BufferedSink,
                            progress: (Long, Long) -> Unit = { _, _ -> }) = withContext(Dispatchers.IO) {
        require(catalog.resolve(catalog.url, target.toString()) == target)
        fun copy(input: BufferedSource, length: Long) {
            if (length > limit) throw Problem("文件过大")
            var bytes = 0L
            val buffer = ByteArray(32768)
            while (bytes != length) {
                ensureActive()
                val count = input.read(buffer, 0, if (length < 0) buffer.size else minOf(length - bytes, buffer.size.toLong()).toInt())
                if (count < 0) break
                bytes += count
                if (bytes > limit) throw Problem("文件过大")
                sink.write(buffer, 0, count)
                progress(bytes, length)
            }
            if (length >= 0 && bytes != length) throw Problem("传输中断，请重试")
            sink.flush()
        }
        if (target.isHttps) {
            val request = Request.Builder().url(target).apply { auth?.let { header("Authorization", it) } }.build()
            val call = secureCatalog.newCall(request)
            val closer = launch(start = CoroutineStart.UNDISPATCHED) {
                try { awaitCancellation() } finally { call.cancel() }
            }
            try {
                call.execute().use {
                    checkStatus(it.code)
                    val body = it.body ?: throw Problem("服务器未返回内容")
                    copy(body.source(), body.contentLength())
                }
            } finally { closer.cancel() }
        } else {
            val address = requireNotNull(catalog.lan)
            val manager = app.getSystemService(ConnectivityManager::class.java)
            val net = manager.activeNetwork ?: throw Problem("请连接电脑所在的 Wi-Fi")
            val caps = manager.getNetworkCapabilities(net)
            if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) ||
                !(caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)))
                throw Problem("请连接电脑所在的局域网并检查 VPN 设置")
            net.socketFactory.createSocket().use { socket ->
                val closer = launch(start = CoroutineStart.UNDISPATCHED) {
                    try { awaitCancellation() } finally { runCatching { socket.close() } }
                }
                try {
                    socket.connect(InetSocketAddress(address.ip, address.port), 6000)
                    socket.soTimeout = 18000
                    val path = target.encodedPath + (target.encodedQuery?.let { "?$it" } ?: "")
                    val out = socket.sink().buffer()
                    out.writeUtf8("GET $path HTTP/1.0\r\nHost: " + address.authority + "\r\nConnection: close\r\n")
                    if (auth != null) out.writeUtf8("Authorization: $auth\r\n")
                    out.writeUtf8("\r\n").flush()
                    val input = socket.source().buffer()
                    val status = input.readUtf8LineStrict(1024).split(' ').getOrNull(1)?.toIntOrNull()
                    checkStatus(status ?: throw Problem("无法识别服务器响应"))
                    var budget = 32768L
                    var length = -1L
                    while (true) {
                        if (budget < 2) throw Problem("服务器响应头过长")
                        val line = input.readUtf8LineStrict(budget)
                        if (line.isEmpty()) break
                        budget -= line.toByteArray().size + 2L
                        when (line.substringBefore(':').lowercase()) {
                            "content-length" -> {
                                require(length < 0)
                                length = line.substringAfter(':').trim().toLong().also { require(it >= 0) }
                            }
                            "transfer-encoding" -> throw Problem("此书库不支持 HTTP/1.0，请使用 HTTPS")
                        }
                    }
                    copy(input, length)
                } finally { closer.cancel() }
            }
        }
    }

    suspend fun bytes(url: HttpUrl, limit: Long = 2_097_152): ByteArray {
        val data = Buffer()
        get(url, limit, data)
        return data.readByteArray()
    }

    suspend fun feed(url: HttpUrl) = withContext(Dispatchers.IO) {
        catalog.parseFeed(url, bytes(url).decodeToString(throwOnInvalidSequence = true))
    }

    suspend fun download(book: Book, tmp: File, progress: (Long, Long) -> Unit) {
        val target = catalog.resolve(catalog.url, book.url) ?: throw Problem("书库地址已改变")
        require(book.id == "opds-" + opdsKey(catalog.key + "|" + target))
        val available = tmp.usableSpace - 32L * 1024 * 1024
        if (available <= 0) throw Problem("可用存储空间不足")
        tmp.sink().buffer().use { get(target, minOf(available / 2, maxDavBytes), it, progress) }
    }
}
