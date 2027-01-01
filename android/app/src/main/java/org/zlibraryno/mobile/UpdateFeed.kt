package org.zlibraryno.mobile

import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.json.JSONObject
import java.util.Base64

internal const val updateRepository = "lyx5710317/zlibrary-no-public"
internal const val releasePage = "https://github.com/$updateRepository/releases"
internal const val updateFeedUrl = "https://raw.githubusercontent.com/$updateRepository/main/updates.json"
internal const val maxUpdateFeed = 65536

internal data class AndroidUpdate(val sequence: Long, val version: String, val code: Int, val tag: String,
    val date: String, val notes: String, val size: Long, val hash: String, val mirror: String) {
    val url get() = "$releasePage/download/$tag/ZlibraryNo-$version-android-validation.apk"
}

private val appVersion = Regex("""(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}""")
private val domesticMirror = Regex("""https://pan\.baidu\.com/s/[\w-]+(?:\?pwd=[\w-]+)?""")

internal fun verifyUpdateFeed(text: String, publicKey: String): AndroidUpdate {
    require(text.toByteArray().size <= maxUpdateFeed)
    val signed = JSONObject(text)
    val payload = signed.getString("payload")
    val bytes = payload.toByteArray()
    val decoder = Base64.getDecoder()
    val key = decoder.decode(publicKey.trim())
    val verifier = Ed25519Signer()
    verifier.init(false, Ed25519PublicKeyParameters(key, key.size - 32))
    verifier.update(bytes, 0, bytes.size)
    require(verifier.verifySignature(decoder.decode(signed.getString("signature"))))
    val feed = JSONObject(payload)
    require(feed.getInt("format") == 1)
    val item = feed.getJSONObject("targets").getJSONObject("android")
    val target = AndroidUpdate(feed.getLong("sequence"), item.getString("version"), item.getInt("code"),
        item.getString("tag"), item.getString("date"), item.getString("notes"), item.getLong("size"),
        item.getString("sha256"), item.optString("mirror"))
    with(target) {
        require(sequence > 0 && code > 0 && appVersion.matches(version) && tag.startsWith("v") &&
            appVersion.matches(tag.drop(1)) && notes.isNotBlank() && notes.length <= 2000 &&
            date.matches(Regex("""\d{4}-\d\d-\d\d""")) && size in 1..536870912L &&
            hash.matches(Regex("[a-f0-9]{64}")) && (mirror.isEmpty() || domesticMirror.matches(mirror)))
    }
    return target
}

internal fun AndroidUpdate.newerThan(installedCode: Int) = takeIf { code > installedCode }

internal fun AndroidUpdate.samePackage(other: AndroidUpdate?) =
    other != null && code == other.code && version == other.version && hash == other.hash

internal fun cachedUpdateBytes(size: Long, complete: Long, partial: Long): Pair<Boolean, Long> =
    if (complete == size) true to size else false to (partial.takeIf { it in 1..size } ?: 0L)

// Only an invalid range response invalidates a local prefix. Keep it on transient HTTP errors.
internal fun invalidateUpdatePrefix(status: Int, offset: Long) = offset > 0 && (status == 206 || status == 416)

internal fun updateOffset(offset: Long, size: Long, status: Int, range: String?, length: Long): Long {
    val start = when {
        status == 200 -> 0L
        status == 206 && offset in 1 until size && range == "bytes $offset-" + (size - 1) + "/$size" -> offset
        else -> throw IllegalArgumentException("Invalid range")
    }
    require(length == -1L || length == size - start)
    return start
}
