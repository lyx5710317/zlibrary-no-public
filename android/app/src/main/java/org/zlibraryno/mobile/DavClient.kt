package org.zlibraryno.mobile

import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.w3c.dom.Element
import org.xml.sax.InputSource
import java.io.File
import java.io.StringReader
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import javax.xml.parsers.DocumentBuilderFactory

internal val davFormats = formats + listOf("FB2", "MOBI", "AZW3", "DJVU")
internal val davHash = Regex("[a-f0-9]{64}")
internal val strongTag = Regex("\"[\\x21\\x23-\\x7e]{1,256}\"")
internal const val maxDavBytes = 2L * 1024 * 1024 * 1024
internal fun ByteArray.hex() = buildString(size * 2) {
    val digits = "0123456789abcdef"
    for (byte in this@hex) {
        append(digits[(byte.toInt() and 255) ushr 4])
        append(digits[byte.toInt() and 15])
    }
}
internal fun ByteArray.sha() = MessageDigest.getInstance("SHA-256").digest(this).hex()
internal fun localDigest(hex: String): String {
    require(davHash.matches(hex))
    return Base64.getUrlEncoder().encodeToString(ByteArray(32) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() })
}

private val invalidSegment = Regex("""[\\/\p{Cc}\p{Cf}]|%(?:25|2e|2f|5c|00)""", RegexOption.IGNORE_CASE)
internal fun safeSegment(name: String) = name.isNotEmpty() && name !in listOf(".", "..") &&
    !invalidSegment.containsMatchIn(name) && name.toByteArray().size <= 255

internal data class DavConfig(val server: String = "", val folder: String = "/", val user: String = "",
    val pin: String = "", val managed: Boolean = true, val covers: Boolean = true) {
    fun root(): HttpUrl {
        val url = server.toHttpUrlOrNull()
        if (url == null || !url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty() ||
            url.query != null || url.fragment != null || server.length > 2048 ||
            Regex("""[\\\p{Cc}]|/(?:\.|%2e){1,2}(?:/|$)""", RegexOption.IGNORE_CASE).containsMatchIn(server) ||
            url.pathSegments.any { it.isNotEmpty() && !safeSegment(it) }) throw Problem("请填写完整的 WebDAV HTTPS 地址，不含账号和查询参数")
        if (user.isBlank() || user.length > 256 || user.any { it == ':' || it.isISOControl() }) throw Problem("请填写有效的用户名")
        if (pin.isNotEmpty() && (!davHash.matches(pin) || !isLan(url.host))) throw Problem("请核对局域网 IPv4 地址和 SHA-256 证书指纹")
        val path = folder.trim('/')
        val parts = if (path.isEmpty()) emptyList() else path.split('/')
        if (folder.isBlank() || folder.length > 2048 || parts.any { !safeSegment(it) }) throw Problem("请填写有效目录，根目录填 /")
        return url.newBuilder().apply {
            parts.forEach { addPathSegment(it) }
            addPathSegment("")
        }.build()
    }

    private val scopeId by lazy { listOf(server, folder, user, pin, managed).joinToString("\u0000").toByteArray().sha() }
    fun scope() = scopeId
    val books get() = if (managed) "Books" else ""
    val assets get() = if (managed) "" else ".zlibraryno/"

    companion object {
        fun isLan(host: String): Boolean {
            val ip = host.split('.')
            if (ip.size != 4 || ip.any { it.toIntOrNull()?.let { n -> n in 0..255 && n.toString() == it } != true }) return false
            return ip[0] == "10" || ip[0] == "127" || ip[0] == "192" && ip[1] == "168" ||
                ip[0] == "172" && ip[1].toInt() in 16..31
        }
    }
}

internal data class DavFile(val name: String, val folder: Boolean, val size: Long, val etag: String)

internal fun DavConfig.sameConnection(other: DavConfig) =
    copy(managed = other.managed, covers = other.covers) == other

internal fun DavFile.isBook() = !folder && name.substringAfterLast('.', "").uppercase() in davFormats

/** Inspect the configured level only, probing the alternate level when it could explain an empty shelf. */
internal suspend fun DavCatalogSource.bookListing(config: DavConfig): List<DavFile> {
    val selected = try { list(config.books) } catch (e: DavMissing) {
        if (!config.managed) throw e
        emptyList()
    }
    val books = selected.filter { it.isBook() }
    if (books.isNotEmpty()) return books
    val alternate = when {
        config.managed -> list("")
        selected.any { it.folder && it.name == "Books" } ->
            try { list("Books") } catch (_: DavMissing) { emptyList() }
        else -> emptyList()
    }
    val count = alternate.count { it.isBook() }
    if (count > 0) throw Problem(if (config.managed)
        "Books 中没有书，当前目录有 $count 本。请关闭「使用托管目录」后保存并同步。"
        else "当前目录没有书，Books 中有 $count 本。请开启「使用托管目录」后保存并同步。")
    return books
}

private fun Element.elements(name: String): List<Element> = buildList {
    var node = firstChild
    while (node != null) {
        if (node is Element && node.namespaceURI == "DAV:" && node.localName == name) add(node)
        node = node.nextSibling
    }
}

private val unsafeHref = Regex("""[\\?#]|(?:^|/)(?:\.|%2e){1,2}(?:/|$)""", RegexOption.IGNORE_CASE)
private val successfulProperty = Regex("""HTTP/\S+\s+2\d\d\b.*""")

internal fun davListing(xml: String, base: HttpUrl): List<DavFile> {
    if (xml.contains("<!DOCTYPE", true) || xml.contains("<!ENTITY", true) || xml.count { it == '<' } > 100000)
        throw Problem("无效或过大的 WebDAV 目录")
    val root = DocumentBuilderFactory.newInstance().apply {
        isNamespaceAware = true
        isExpandEntityReferences = false
    }.newDocumentBuilder().parse(InputSource(StringReader(xml))).documentElement
    if (root.localName != "multistatus" || root.namespaceURI != "DAV:") throw Problem("请检查 WebDAV 服务地址")
    val prefix = base.pathSegments.dropLastWhile { it.isEmpty() }
    val entries = linkedMapOf<String, DavFile>()
    var found = false
    for (response in root.elements("response")) {
        val href = response.elements("href").firstOrNull()?.textContent?.trim() ?: continue
        if (unsafeHref.containsMatchIn(href)) continue
        val target = base.resolve(href) ?: continue
        if (target.scheme != base.scheme || target.host != base.host || target.port != base.port ||
            target.username.isNotBlank() || target.password.isNotBlank()) continue
        val path = target.pathSegments.dropLastWhile { it.isEmpty() }
        if (path.take(prefix.size) != prefix || path.size !in prefix.size..prefix.size + 1) continue
        val props = response.elements("propstat").filter {
            it.elements("status").firstOrNull()?.textContent?.trim()?.matches(successfulProperty) == true
        }.flatMap { it.elements("prop") }
        fun property(key: String) = props.firstNotNullOfOrNull { it.elements(key).firstOrNull() }
        val type = property("resourcetype") ?: continue
        val directory = type.elements("collection").isNotEmpty()
        if (path == prefix) { found = directory; continue }
        val name = path.last()
        if (!safeSegment(name)) continue
        val size = property("getcontentlength")?.textContent?.trim()?.toLongOrNull() ?: -1L
        val etag = property("getetag")?.textContent?.trim()?.takeIf { it.matches(strongTag) }.orEmpty()
        entries[name] = DavFile(name, directory, size, etag)
    }
    if (!found) throw Problem("未找到可读的书籍目录，请检查地址和托管模式")
    return entries.values.toList()
}

private class LeafTrust(private val pin: String) : X509TrustManager {
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException()
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        val leaf = chain.firstOrNull() ?: throw CertificateException()
        leaf.checkValidity()
        if (leaf.encoded.sha() != pin) throw CertificateException("NAS certificate mismatch")
    }
}

internal class DavMissing : Problem("目录或文件不存在，请检查目录或刷新云端书库")

// A refresh gets a read-only catalogue capability. Original book downloads are separate.
internal interface DavCatalogSource {
    suspend fun list(relative: String, children: Boolean = true): List<DavFile>
    suspend fun asset(relative: String, hash: String, limit: Int): ByteArray
}

internal class DavClient(val config: DavConfig, secret: String) : DavStore {
    private val root = config.root()
    private val auth = Credentials.basic(config.user, secret, Charsets.UTF_8)
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).readTimeout(45, java.util.concurrent.TimeUnit.SECONDS).apply {
            if (config.pin.isNotEmpty()) {
                val trust = LeafTrust(config.pin)
                val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
                sslSocketFactory(tls.socketFactory, trust)
                hostnameVerifier { host, session ->
                    host == root.host && session.peerCertificates.firstOrNull()?.encoded?.sha() == config.pin
                }
            }
        }.build()

    private fun request(relative: String, directory: Boolean = false): Request.Builder {
        val url = root.newBuilder().apply {
            if (relative.isNotEmpty()) {
                relative.split('/').forEach { require(safeSegment(it)); addPathSegment(it) }
                if (directory) addPathSegment("")
            }
        }.build()
        return Request.Builder().url(url).header("Authorization", auth).header("Accept-Encoding", "identity")
    }

    private suspend fun <T> exchange(request: Request, accepted: Set<Int>, read: suspend (Response) -> T): T = coroutineScope {
        ensureActive()
        val call = client.newCall(request)
        val closer = launch(Dispatchers.IO, start = CoroutineStart.UNDISPATCHED) {
            try { awaitCancellation() } finally { call.cancel() }
        }
        try {
            call.execute().use { response ->
                when (response.code) {
                    in accepted -> Unit
                    401, 403 -> throw Problem("请检查 WebDAV 账号、应用密码和目录权限")
                    404 -> throw DavMissing()
                    412 -> throw Problem("网盘文件已变化，请刷新后再下载")
                    429 -> throw Problem("网盘限制访问频率，请稍后刷新")
                    507 -> throw Problem("网盘剩余空间不足")
                    else -> throw Problem("WebDAV 请求未完成（HTTP " + response.code + "）")
                }
                read(response)
            }
        } finally { closer.cancel() }
    }

    private suspend fun <T> execute(request: Request, read: suspend (ResponseBody) -> T): T =
        exchange(request, setOf(if (request.method == "PROPFIND") 207 else 200)) { read(it.originalBody()) }

    private fun Response.originalBody(): ResponseBody {
        if (header("Content-Encoding", "identity") != "identity") throw Problem("网盘未返回原始文件")
        return body ?: throw Problem("网盘未返回文件")
    }

    private val folders = mutableSetOf<String>()

    override suspend fun ensureFolder(relative: String) {
        var parent = ""
        for (part in relative.split('/')) {
            require(safeSegment(part))
            parent = if (parent.isEmpty()) part else "$parent/$part"
            if (parent in folders) continue
            try {
                list(parent, false)
            } catch (_: DavMissing) {
                val req = request(parent, true).method("MKCOL", null).build()
                val status = exchange(req, setOf(201, 405, 409)) { it.code }
                if (status != 201) list(parent, false)
            }
            folders.add(parent)
        }
    }

    override suspend fun getKORecords(relative: String): ByteArray {
        require(Regex("""\.zlibraryno/koreader/[0-9a-f]{64}/[0-9]{12}\.json""").matches(relative))
        return execute(request(relative).build()) { it.bounded(koRecordLimit) }
    }

    override suspend fun getProgress(relative: String): ByteArray {
        require(relative.startsWith(".zlibraryno/progress/"))
        return execute(request(relative).build()) { it.bounded(4096) }
    }

    override suspend fun getReadingExtras(relative: String): ByteArray {
        require(Regex("""\.zlibraryno/reader/(?:later|history|[0-9a-f]{64})/[0-9]{12}\.json""").matches(relative))
        return execute(request(relative).build()) { it.bounded(extrasLimit) }
    }

    private suspend fun verify(relative: String, payload: DavPayload, progress: (Long) -> Unit): DavCheck? =
        exchange(request(relative).build(), setOf(200, 404)) { response ->
            if (response.code == 404) return@exchange null
            val body = response.originalBody()
            val tag = response.header("ETag")?.takeIf { it.matches(strongTag) }
            DavCheck(payload.matches(body, progress), tag)
        }

    override suspend fun matches(relative: String, payload: DavPayload): Boolean? = verify(relative, payload) {}?.same

    override suspend fun create(relative: String, payload: DavPayload, report: DavReport): Boolean {
        val destination = request(relative).build().url
        val temp = ".zlibraryno-" + java.util.UUID.randomUUID() + ".part"
        val put = request(temp).header("If-None-Match", "*").put(payload.body(report)).build()
        var tag: String? = null
        var moved = false
        try {
            exchange(put, setOf(200, 201, 204)) { tag = it.header("ETag")?.takeIf { value -> value.matches(strongTag) } }
            val check = verify(temp, payload) { report("校验", it, payload.size) }
            if (check?.same != true) throw Problem("网盘临时文件校验失败，未提交")
            tag = check.tag ?: tag
            val move = request(temp).method("MOVE", null).header("Destination", destination.toString())
                .header("Overwrite", "F").apply { tag?.let { header("If-Match", it) } }.build()
            val code = exchange(move, setOf(201, 204, 412)) { it.code }
            if (code == 412) return false
            moved = true
            return true
        } finally {
            // Never delete an unverified path or a file that another writer may have replaced.
            val confirmed = tag
            if (!moved && confirmed != null) withContext(NonCancellable) {
                runCatching {
                    val del = request(temp).delete().header("If-Match", confirmed).build()
                    exchange(del, setOf(200, 202, 204, 404, 412)) {}
                }
            }
        }
    }

    private fun ResponseBody.bounded(max: Int): ByteArray {
        if (contentLength() > max || source().request(max + 1L)) throw Problem("目录或附属文件过大，请拆分书库")
        return bytes()
    }

    override suspend fun list(relative: String, children: Boolean): List<DavFile> {
        val xml = """<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getetag/></d:prop></d:propfind>"""
        val req = request(relative, true).header("Depth", if (children) "1" else "0")
            .method("PROPFIND", xml.toRequestBody("application/xml; charset=utf-8".toMediaType())).build()
        return execute(req) { davListing(it.bounded(4 * 1024 * 1024).decodeToString(), req.url) }
    }

    override suspend fun asset(relative: String, hash: String, limit: Int): ByteArray {
        require(relative.startsWith(".zlibraryno/manifests/") ||
            relative == config.assets + "Metadata/$hash.json" || relative == config.assets + "Covers/$hash.jpg")
        val data = execute(request(relative).build()) { it.bounded(limit) }
        if (data.sha() != hash) throw Problem("云端清单或附属文件校验失败")
        return data
    }

    suspend fun download(item: CloudItem, target: File, report: (Long, Long) -> Unit): String {
        require(safeSegment(item.name) && item.book.cloud)
        val path = if (config.managed) "Books/" + item.name else item.name
        val req = request(path).apply { if (item.etag.isNotBlank()) header("If-Match", item.etag) }.build()
        return execute(req) { body -> saveDavBook(body, item, target, report) }
    }
}

internal suspend fun saveDavBook(body: ResponseBody, item: CloudItem, target: File, report: (Long, Long) -> Unit): String {
    val length = body.contentLength()
    val expected = if (item.bytes > 0) item.bytes else length
    if (length >= 0 && length != expected) throw Problem("网盘文件已变化，请刷新")
    val limit = minOf(maxDavBytes, target.stagingLimit())
    if (expected > limit) throw Problem("书籍超过 2 GiB 或本机空间不足")
    val digest = MessageDigest.getInstance("SHA-256")
    val bound = if (expected >= 0) expected else limit
    val count = target.outputStream().use { out ->
        java.security.DigestInputStream(body.byteStream(), digest).use { input ->
            copyStream(input, out, bound) { n -> report(n, expected) }
        }
    }
    val hash = digest.digest().hex()
    if ((expected >= 0 && count != expected) || (item.digest.isNotBlank() && hash != item.digest))
        throw Problem("书籍内容与云端记录不一致，请刷新后再试")
    return localDigest(hash)
}
