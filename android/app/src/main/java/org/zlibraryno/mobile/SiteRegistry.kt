package org.zlibraryno.mobile

import android.content.Context
import android.util.AtomicFile
import com.google.gson.JsonParser
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import okio.buffer
import okio.source
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.Base64
import java.util.concurrent.TimeUnit

const val DEFAULT_SITE = "https://zh.z-library.sk"
const val SAMPLE_SITE = "https://demo.example"
private const val REGISTRY_REPO = "lyx5710317/zlibraryno-sites"
private const val REGISTRY_PATH = "sites.json"
private const val REGISTRY_URL = "https://raw.githubusercontent.com/$REGISTRY_REPO/main/$REGISTRY_PATH"
private const val REGISTRY_API = "https://api.github.com/repos/$REGISTRY_REPO/contents/$REGISTRY_PATH?ref=main"
private const val PUBLIC_KEY = "MCowBQYDK2VwAyEAKOr9cIQoTlUtndthcHrRGRckcIUHWh5SYqGdnyl4ecI="
private const val MAX_SIZE = 65536

fun originOf(value: String): String? {
    val url = value.toHttpUrlOrNull() ?: return null
    if (!url.isHttps || url.port != 443 || url.username.isNotEmpty() || url.password.isNotEmpty()) return null
    if (!value.startsWith("https://", ignoreCase = true) || '\\' in value ||
        '@' in value.substring(8).substringBefore('/').substringBefore('?').substringBefore('#')) return null
    if (url.host.endsWith('.') || '.' !in url.host || url.host.all { it.isDigit() || it == '.' } ||
        url.host.substringAfterLast('.') in setOf("local", "localhost", "internal")) return null
    return "https://" + url.host
}

fun siteAddress(value: String): String? {
    val raw = value.trim()
    if (!Regex("""https://[a-z0-9.-]+(?::443)?/?""", RegexOption.IGNORE_CASE).matches(raw)) return null
    return originOf(raw)
}

enum class SiteState(val label: String) {
    VERIFIED("地址已核验"), PAUSED("站点已暂停"), SUSPICIOUS("疑似仿冒地址，已阻止使用"), INVALID("请输入 HTTPS 首页地址"), UNKNOWN("未收录此站点"),
    REVOKED("站点已撤销"), EXPIRED("名单已过期，请更新")
}

// Use the same integer range as the desktop registry, without JSONObject.getLong coercion.
internal fun registryVersion(value: Any): Long {
    require(value is Int || value is Long)
    return (value as Number).toLong().also { require(it in 1L..9_007_199_254_740_991L) }
}

data class SiteList(val version: Long, val expires: LocalDate, val sites: Map<String, String>, val signature: String, val updatedAt: String = "日期未知",
    val kinds: Map<String, String> = emptyMap(), val priorities: Map<String, String> = emptyMap()) {
    fun typeLabel(origin: String) = when (kinds[origin]) {
        "mirror" -> "镜像站"
        "redirect" -> "跳转入口"
        "primary" -> "主站"
        else -> "待分类"
    }

    fun choices() = sites.keys.filter { check(it) == SiteState.VERIFIED }
        .sortedWith(compareBy({ when (kinds[it]) { "mirror" -> 0; "redirect" -> 1; else -> 2 } },
            { when (priorities[it]) { "preferred" -> 0; "backup" -> 2; else -> 1 } }))

    fun check(input: String, today: LocalDate = LocalDate.now(ZoneOffset.UTC)): SiteState {
        val site = siteAddress(input) ?: return SiteState.INVALID
        if (sites[site] == "revoked") return SiteState.REVOKED
        if (sites[site] == "paused") return SiteState.PAUSED
        if (today >= expires) return SiteState.EXPIRED
        if (sites[site] == "verified") return SiteState.VERIFIED
        val host = site.removePrefix("https://")
        if (host.split('.').any { it.startsWith("xn--") } ||
            sites.keys.any { host.contains(it.removePrefix("https://") + ".") }) return SiteState.SUSPICIOUS
        return SiteState.UNKNOWN
    }

    fun accepts(next: SiteList, today: LocalDate = LocalDate.now(ZoneOffset.UTC)) =
        next.expires > today && (next.version > version || next.version == version && next.signature == signature)
}

fun parseRegistry(bytes: ByteArray): SiteList {
    require(bytes.size in 1..MAX_SIZE)
    val envelope = JsonParser.parseString(bytes.decodeToString(throwOnInvalidSequence = true)).asJsonObject
    val signature = envelope.get("signature").asString
    // Preserve field order and unescaped slashes as signed by JSON.stringify on desktop.
    val canonical = envelope.getAsJsonObject("manifest").toString().toByteArray()
    val verifier = Ed25519Signer()
    val key = Base64.getDecoder().decode(PUBLIC_KEY)
    verifier.init(false, Ed25519PublicKeyParameters(key, key.size - 32))
    verifier.update(canonical, 0, canonical.size)
    require(verifier.verifySignature(Base64.getDecoder().decode(signature)))
    val manifest = JSONObject(canonical.decodeToString())
    val version = registryVersion(manifest.get("version"))
    val expires = LocalDate.parse(manifest.getString("expiresAt"))
    val entries = manifest.getJSONArray("sites")
    require(entries.length() in 1..256)
    val sites = linkedMapOf<String, String>()
    val kinds = mutableMapOf<String, String>()
    val priorities = mutableMapOf<String, String>()
    for (i in 0 until entries.length()) {
        val entry = entries.getJSONObject(i)
        val origin = entry.getString("origin")
        val status = entry.getString("status")
        require(siteAddress(origin) == origin && origin !in sites)
        require(status in setOf("verified", "revoked", "paused"))
        require(LocalDate.parse(entry.getString("reviewedAt")) < expires)
        require(originOf(entry.getString("source")) != null)
        sites[origin] = status
        if (entry.has("kind")) kinds[origin] = entry.getString("kind").also {
            require(it in setOf("unknown", "mirror", "redirect", "primary"))
        }
        if (entry.has("priority")) priorities[origin] = entry.getString("priority").also {
            require(it in setOf("preferred", "normal", "backup"))
        }
    }
    val updatedAt = when {
        manifest.has("updatedAt") -> LocalDate.parse(manifest.getString("updatedAt")).toString()
        version == 2L || version == 3L -> "2026-12-27"
        else -> "日期未知"
    }
    return SiteList(version, expires, sites, signature, updatedAt, kinds, priorities)
}

internal fun registryBytes(input: InputStream): ByteArray = input.source().buffer().use { source ->
    if (source.request(MAX_SIZE + 1L)) throw Problem("名单文件超过 64 KB，已保留本机名单")
    source.readByteArray()
}

// Use two transports for the same file on main. A stale CDN 404 or outage may
// fall back once. Never follow a redirect or retry rejected/invalid content.
internal fun fetchRegistry(manualMinute: Long? = null, execute: (Request) -> Response): ByteArray {
    // A manual check can otherwise keep hitting an older signed CDN response after publication.
    val url = if (manualMinute == null) REGISTRY_URL else "$REGISTRY_URL?check=$manualMinute"
    val raw = Request.Builder().url(url).header("Cache-Control", "no-cache").build()
    val api = Request.Builder().url(REGISTRY_API).header("Accept", "application/vnd.github.raw+json")
        .header("Cache-Control", "no-cache").build()
    for (request in listOf(raw, api)) {
        val response = try {
            execute(request)
        } catch (e: IOException) {
            if (request === raw && e !is javax.net.ssl.SSLException) continue
            throw Problem("无法连接名单更新服务，请检查网络。已保留本机名单")
        }
        response.use {
            if (it.isSuccessful) return registryBytes(requireNotNull(it.body).byteStream())
            if (request === raw && (it.code == 404 || it.code in 500..599)) return@use
            if (it.code == 404) throw Problem("远端尚未提供名单（404），已保留本机名单，可导入签名文件")
            throw Problem("更新失败（HTTP ${it.code}），已保留本机名单")
        }
    }
    throw Problem("名单更新失败，已保留本机名单")
}

class SiteRegistry(context: Context) {
    private val cache = AtomicFile(File(context.filesDir, "sites.json"))
    private val bundled = context.assets.open("sites.json").use { parseRegistry(it.readBytes()) }
    @Volatile var current = runCatching { parseRegistry(cache.readFully()) }
        .getOrNull()?.takeIf { it.version > bundled.version } ?: bundled
        private set

    fun refresh(client: OkHttpClient, automatic: Boolean = false) {
        val minute = if (automatic) null else System.currentTimeMillis() / 60_000L
        val bytes = fetchRegistry(minute) { request ->
            val call = client.newCall(request)
            call.timeout().timeout(10, TimeUnit.SECONDS)
            call.execute()
        }
        install(bytes)
    }

    @Synchronized fun install(bytes: ByteArray) {
        val next = runCatching { parseRegistry(bytes) }.getOrNull()
            ?: throw Problem("名单签名或格式无效，已保留本机名单")
        if (!current.accepts(next)) throw Problem("名单已过期或版本异常，已保留本机名单")
        if (current.version == next.version) return
        val file = cache.startWrite()
        try {
            file.write(bytes)
            cache.finishWrite(file)
            current = next
        } catch (e: Exception) {
            cache.failWrite(file)
            throw e
        }
    }
}
