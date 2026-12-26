package org.zlibraryno.mobile

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.w3c.dom.Element
import java.security.MessageDigest
import java.net.URLEncoder

internal val Book.opds get() = id.startsWith("opds-")
internal data class Catalog(val name: String, val url: HttpUrl, val user: String) {
    val scope get() = "opds|" + url.toString() + "|" + user
    val key get() = opdsKey(scope)
    val lan get() = if (url.isHttps) null else BooxAddress.parse(url.host + ":" + url.port)

    fun owns(book: Book) = book.opds && book.id == "opds-" + opdsKey(key + "|" + book.url)

    fun resolve(base: HttpUrl, href: String): HttpUrl? = base.resolve(href)?.takeIf {
        href.isNotBlank() && href.length <= 4096 && it.scheme == url.scheme &&
            it.host == url.host && it.port == url.port && it.username.isEmpty() &&
            it.password.isEmpty() && it.fragment == null
    }

    companion object {
        fun from(name: String, address: String, user: String): Catalog {
            val url = address.trim().toHttpUrlOrNull() ?: throw Problem("请输入完整的 HTTP 或 HTTPS 地址")
            val catalog = Catalog(name.trim().ifEmpty { url.host }, url, user.trim())
            if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.fragment != null ||
                url.query != null || address.length > 2048 || ':' in user || user.any { it.isISOControl() })
                throw Problem("请填写书目根地址，账号和密码单独填写")
            if (!url.isHttps && catalog.lan == null) throw Problem("HTTP 仅支持局域网 IP 地址")
            return catalog
        }
    }
}

// OpenSearch templates in an external description are relative to that document.
internal fun Catalog.searchTarget(base: HttpUrl, template: String, query: String): HttpUrl? {
    if ("{searchTerms}" !in template) return null
    val encoded = URLEncoder.encode(query, "UTF-8").replace("+", "%20")
    return resolve(base, template.replace("{searchTerms}", encoded))
}

internal fun opdsKey(value: String): String =
    encodeHash(MessageDigest.getInstance("SHA-256").apply { update(value.toByteArray()) })

internal data class OpdsItem(val title: String, val href: HttpUrl, val book: Book? = null, val image: HttpUrl? = null)
internal data class OpdsPage(val title: String, val url: HttpUrl, val items: List<OpdsItem>,
                             val next: HttpUrl?, val search: String?)

private fun Element.elements(tag: String) = sequence {
    var node = firstChild
    while (node != null) {
        if (node is Element && node.localName == tag) yield(node)
        node = node.nextSibling
    }
}
private fun Element.label(tag: String) = elements(tag).firstOrNull()?.textContent.orEmpty().trim().take(400)

internal fun Catalog.parseFeed(base: HttpUrl, text: String): OpdsPage {
    val feed = parseBookXml(text).documentElement
    if (feed.localName != "feed" || feed.namespaceURI != "http://www.w3.org/2005/Atom")
        throw Problem("未找到 OPDS 1.x 书目，请检查地址")
    fun Element.href() = resolve(base, getAttribute("href"))
    val items = mutableListOf<OpdsItem>()
    for (entry in feed.elements("entry").take(500)) {
        val title = entry.label("title").ifBlank { "未命名" }
        val links = entry.elements("link").take(64).toList()
        val author = entry.elements("author").firstOrNull()?.label("name").orEmpty()
        val cover = links.firstOrNull { it.getAttribute("rel").endsWith("/thumbnail") ||
            it.getAttribute("rel").endsWith("/image") }?.href()
        for (link in links) {
            val target = link.href() ?: continue
            val rel = link.getAttribute("rel")
            val type = link.getAttribute("type").substringBefore(';').trim().lowercase()
            if (rel == "subsection" || (type == "application/atom+xml" && rel in listOf("", "alternate"))) {
                items.add(OpdsItem(title, target))
            } else if (rel == "http://opds-spec.org/acquisition" || rel == "http://opds-spec.org/acquisition/open-access") {
                val format = davFormats.firstOrNull { mime(it) == type }
                    ?: target.pathSegments.last().substringAfterLast('.').uppercase().takeIf { it in davFormats } ?: continue
                val id = "opds-" + opdsKey(key + "|" + target)
                val book = Book(id, title.removeSuffix(" · " + format), author, format, target.toString())
                items.add(OpdsItem(book.title, target, book, cover))
            }
        }
    }
    val next = feed.elements("link").firstOrNull { it.getAttribute("rel") == "next" }?.href()
    val search = feed.elements("link").firstOrNull { it.getAttribute("rel") == "search" }?.getAttribute("href")?.takeIf { it.isNotBlank() }
    return OpdsPage(feed.label("title"), base, items.distinctBy { it.href }, next, search)
}
