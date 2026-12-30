package org.zlibraryno.mobile

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal data class MirrorSwitch(val from: String, val target: String, val version: Long) {
    // A manual choice can leave a revoked address. A redirect must also have a verified source.
    fun validSelection(list: SiteList) = list.version == version && from != target &&
        siteAddress(target) == target && list.check(target) == SiteState.VERIFIED

    fun valid(list: SiteList) = validSelection(list) && siteAddress(from) == from &&
        list.check(from) == SiteState.VERIFIED
}

// Never keep the original path, form data, query or fragment in a suggestion.
internal fun redirectOrigin(from: String, location: String?): String? {
    if (location == null || location.any { it == '\\' || it.isISOControl() }) return null
    val raw = location.trim()
    if (raw.isEmpty() || raw.startsWith("///")) return null
    if (Regex("""^[a-zA-Z][\w+.-]*:""").containsMatchIn(raw) &&
        !Regex("""^https://[^/]""", RegexOption.IGNORE_CASE).containsMatchIn(raw)) return null
    if (Regex("""^(?:https:)?//[^/?#]*[@%]""", RegexOption.IGNORE_CASE).containsMatchIn(raw)) return null
    val url = from.toHttpUrlOrNull()?.resolve(raw) ?: return null
    return originOf(url.toString())
}

internal fun SiteList.mirror(from: String, location: String?): MirrorSwitch? {
    val target = redirectOrigin(from, location) ?: return null
    return MirrorSwitch(from, target, version).takeIf { it.valid(this) }
}

internal data class SiteProbe(val status: String, val target: String? = null, val mirror: MirrorSwitch? = null,
                              val checkedVersion: Long? = mirror?.version) {
    val label get() = if (target == null) status else "跳转目标 $target\n$status"

    fun labelFor(list: SiteList?) = when {
        checkedVersion == null -> label
        list == null || checkedVersion != list.version || mirror?.valid(list) == false ->
            "站点或名单已变更，请重新检测"
        else -> label
    }
}

// Only the in-memory UI receives a hostname. Generic failure text can end up in download history.
internal class MirrorProblem(val redirect: SiteProbe) : Problem(redirect.status, hold = true)
internal class BlockedNavigation : Problem("无法核验这次跳转，已停止加载。请在账号与站点中检查地址。", true)

private fun SiteList.blockedRedirect(target: String?) = SiteProbe(
    when (target?.let { check(it) }) {
        SiteState.UNKNOWN -> "跳转目标未收录，已停止访问。可改选已核验站点。"
        SiteState.PAUSED -> "跳转目标已暂停，已停止访问。"
        SiteState.REVOKED -> "跳转目标已撤销，已停止访问。"
        else -> "跳转目标未通过核验，已阻止"
    }, target, checkedVersion = version
)

internal fun SiteList.navigationProblem(from: String, location: String, method: String): Problem {
    val target = redirectOrigin(from, location)
    if (method != "GET" || check(from) != SiteState.VERIFIED || siteAddress(from) != from ||
        target == null || target == from) return BlockedNavigation()
    val offer = mirror(from, target)
    return MirrorProblem(if (offer == null) blockedRedirect(target)
        else SiteProbe("目标已核验。确认切换后可在新站点登录。", target, offer))
}

// Manual alternatives are independent of the redirect. Never include a failed probe target.
internal fun SiteList.alternatives(from: String, target: String?): List<MirrorSwitch> =
    sites.keys.filter { it != target }.mapNotNull { mirror(from, it) }

internal data class SiteHead(val code: Int, val location: String? = null)

// The second call is a fresh anonymous HEAD of a verified root, never a replay of Location.
internal fun probeRoots(from: String, current: () -> SiteList, head: (String) -> SiteHead): SiteProbe {
    val list = current()
    val stale = SiteProbe("站点或名单已变更，请重新检测")
    if (list.check(from) != SiteState.VERIFIED || siteAddress(from) != from) return stale
    var offer: MirrorSwitch? = null
    fun result(status: String) = SiteProbe(status, offer?.target, offer)
    repeat(2) {
        val origin = offer?.target ?: from
        val response = try { head(origin) }
        catch (e: java.util.concurrent.CancellationException) { throw e }
        catch (e: Exception) { return SiteProbe(networkFailure(e), offer?.target) }
        val latest = current()
        if (list.version != latest.version || latest.check(from) != SiteState.VERIFIED ||
            offer?.valid(latest) == false) return stale
        when (val code = response.code) {
            in 200..299 -> return result("连接正常")
            401 -> return result("网站要求登录")
            403, 517 -> return result("请在登录页检查网页验证")
            429 -> return result("请求受限，请稍后再试")
            503 -> return result("连接检测返回 503，网页仍可能打开，请在登录页确认")
            301, 302, 303, 307, 308 -> {
                val target = redirectOrigin(origin, response.location)
                if (target == origin) return result("连接正常 · 站内跳转")
                if (offer != null) return SiteProbe("目标再次跳转，已停止检测", origin)
                offer = target?.let { MirrorSwitch(from, it, list.version) }?.takeIf { it.valid(latest) }
                    ?: return latest.blockedRedirect(target)
            }
            in 300..399 -> return SiteProbe("跳转响应异常，已停止检测", offer?.target)
            else -> return result("站点响应异常（HTTP $code）")
        }
    }
    return stale
}
