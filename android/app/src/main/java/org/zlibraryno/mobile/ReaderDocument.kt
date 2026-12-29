package org.zlibraryno.mobile

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.w3c.dom.Element
import java.io.File
import java.net.URI
import java.util.zip.ZipFile

internal data class Chapter(val title: String, val block: Int, val offset: Int = 0)
internal data class NavigationTarget(val title: String, val characters: Int)
internal data class ReaderHit(val point: ReadingPoint, val length: Int)

private val chapterTitle = Regex(
    """^(?:第[零〇一二三四五六七八九十百千万两兩壹贰叁肆伍陆柒捌玖拾0-9０-９ ]{1,16}[章回节節部卷篇集]|(?:chapter|part|book)\s+(?:\d+|[ivxlcdm]+)\b|(?:序言|前言|引言|楔子|尾声|后记|後記|附录|附錄|序章|终章|結語|结语)(?:$|[\s：:]))""",
    RegexOption.IGNORE_CASE
)

internal class ReaderDocument(val blocks: List<String>, val joins: List<String>, val chapters: List<Chapter>) {
    // Keep the historical 160-character block numbers for saved positions. A block
    // boundary inside a paragraph is neither a line break nor a search boundary.
    private val starts = IntArray(blocks.size)
    // The blocks already own the text. Keep only offsets and materialize bounded windows on demand.
    private val length = run {
        var size = 0
        for (i in blocks.indices) {
            size += joins[i].length
            starts[i] = size
            size += blocks[i].length
        }
        size
    }

    private fun blockAt(at: Int) = starts.binarySearch(at).let { if (it < 0) -it - 2 else it }

    private fun slice(from: Int, until: Int) = buildString(until - from) {
        var i = blockAt(from)
        fun part(value: String, base: Int) {
            val start = maxOf(from - base, 0)
            val end = minOf(until - base, value.length)
            if (end > start) append(value, start, end)
        }
        while (i in blocks.indices && starts[i] - joins[i].length < until) {
            part(joins[i], starts[i] - joins[i].length)
            part(blocks[i], starts[i])
            i++
        }
    }
    val paragraphs = buildList<Int> {
        for (i in blocks.indices) if (i == 0 || joins[i] == "\n" || i - last() == 8) add(i)
    }
    fun paragraph(block: Int): Int = paragraphs.binarySearch(block).let { if (it < 0) -it - 2 else it }

    // Open chapter headings at the top of a page. Bound layout work even for
    // chapterless books and preserve the same boundaries when turning backwards.
    val sections = buildList<Int> {
        val headings = chapters.filter { it.offset == 0 }.mapTo(hashSetOf()) { it.block }
        for (i in blocks.indices) if (i == 0 || i in headings || i - last() == sectionSize) add(i)
    }

    fun section(block: Int): Int = sections.binarySearch(block).let { if (it < 0) -it - 2 else it }
    fun sectionAt(i: Int) = PaperSection(blocks, sections[i], joins, sections.getOrNull(i + 1) ?: blocks.size)

    fun point(block: Int, offset: Int = 0): ReadingPoint {
        val value = blocks[block]
        var local = offset.coerceIn(0, value.lastIndex)
        if (local > 0 && value[local].isLowSurrogate()) local--
        return paperPoint(block, blocks.size).copy(offset = local)
    }

    fun locate(point: ReadingPoint?): ReadingPoint {
        val block = point.index(blocks.size)
        val offset = if (point?.percent == 100 && point.block == null) blocks[block].lastIndex else point?.offset ?: 0
        return point(block, offset)
    }

    fun absolute(point: ReadingPoint): Int {
        val block = point.index(blocks.size)
        return starts[block] + minOf(point.offset, blocks[block].lastIndex)
    }
    fun chapter(point: ReadingPoint?): Int {
        val at = absolute(locate(point))
        val index = chapters.binarySearch { (starts[it.block] + it.offset).compareTo(at) }
        return if (index >= 0) index else -index - 2
    }

    fun excerpt(point: ReadingPoint, length: Int = 55): String {
        val at = absolute(point)
        val text = slice(at, at + length.coerceIn(0, this.length - at))
        return (if (text.lastOrNull()?.isHighSurrogate() == true) text.dropLast(1) else text).replace('\n', ' ')
    }

    suspend fun find(query: String, from: Int = 0, limit: Int = 100): List<ReaderHit> {
        val needle = query.trim()
        if (needle.isEmpty() || needle.length > length) return emptyList()
        var start = maxOf(0, from)
        val matches = mutableListOf<ReaderHit>()
        while (matches.size < limit && start <= length - needle.length) {
            currentCoroutineContext().ensureActive()
            val end = minOf(length, start + 32768)
            // Look ahead far enough to match a word straddling the next window.
            val text = slice(start, minOf(length, end + needle.length - 1))
            var cursor = 0
            while (matches.size < limit) {
                val found = text.indexOf(needle, cursor, ignoreCase = true)
                if (found < 0) break
                val at = start + found
                val block = blockAt(at)
                matches += ReaderHit(point(block, at - starts[block]), needle.length)
                cursor = found + needle.length
            }
            start = maxOf(end, start + cursor)
        }
        return matches
    }
}

internal class ReaderBuilder {
    val blocks = mutableListOf<String>()
    private val joins = mutableListOf<String>()
    private val chapters = mutableListOf<Chapter>()
    fun append(text: String, epub: Boolean = false, links: List<NavigationTarget> = emptyList()) {
        val first = blocks.size
        splitText(text, blocks, joins)
        if (first == blocks.size) return
        // Navigation targets are expressed in non-space characters within this spine item.
        if (links.isNotEmpty()) {
            var block = first
            var offset = 0
            var seen = 0
            for (ref in links.sortedBy { it.characters }) {
                while (block < blocks.size && (seen < ref.characters || blocks[block][offset].isWhitespace())) {
                    if (!blocks[block][offset].isWhitespace()) seen++
                    if (++offset == blocks[block].length) { block++; offset = 0 }
                }
                if (block < blocks.size) chapters.add(Chapter(ref.title, block, offset))
            }
        }
        if (links.isEmpty() || links.size == 1) {
            val heads = (first until blocks.size).filter {
                (it == first || joins[it] == "\n") && blocks[it].length <= 80 && chapterTitle.containsMatchIn(blocks[it])
            }
            if (epub && heads.isEmpty() && links.isEmpty())
                chapters.add(Chapter(blocks[first].take(50), first))
            for (i in heads) chapters.add(Chapter(blocks[i], i))
        }
    }

    fun build(): ReaderDocument = ReaderDocument(blocks, joins,
        chapters.distinctBy { it.block to it.offset }.sortedWith(compareBy({ it.block }, { it.offset })))
}

private data class NavLink(val title: String, val path: String, val anchor: String)

private fun resolveBookPath(base: String, href: String): URI {
    val target = URI(href.replace(" ", "%20"))
    require(!target.isAbsolute && target.authority == null && target.rawQuery == null)
    val path = URI(null, null, "/$base", null).resolve(target).normalize()
    require(".." !in path.path.split('/') && '\\' !in path.path)
    return path
}

private fun Element.children(tag: String): Sequence<Element> = sequence {
    val nodes = getElementsByTagNameNS("*", tag)
    for (i in 0 until nodes.length) yield(nodes.item(i) as Element)
}

// Both EPUB 3 navigation and EPUB 2 NCX are optional. Read only local ZIP members.
private fun ZipFile.navigation(opf: String, items: List<Element>): Map<String, List<NavLink>> {
    for (ncx in listOf(false, true)) {
        val item = items.firstOrNull {
            if (ncx) it.getAttribute("media-type") == "application/x-dtbncx+xml"
            else "nav" in it.getAttribute("properties").split(' ')
        } ?: continue
        try {
            val path = resolveBookPath(opf, item.getAttribute("href")).path.removePrefix("/")
            val xml = part(path, 512 * 1024)?.decodeBookText() ?: continue
            val doc = parseBookXml(xml.replaceFirst(Regex("""<!DOCTYPE\s+(?:html|ncx)(?:\s+[^<>\[]*)?>""", RegexOption.IGNORE_CASE), ""))
            val nodes = if (ncx) doc.tags("navPoint") else {
                val nav = doc.tags("nav").toList()
                val toc = nav.firstOrNull { node ->
                    "toc" in node.getAttributeNS("http://www.idpf.org/2007/ops", "type").split(' ') ||
                        node.getAttribute("role") == "doc-toc"
                } ?: nav.firstOrNull() ?: continue
                toc.children("a")
            }
            val links = nodes.take(5000).mapNotNull { node ->
                val label = if (ncx) node.children("text").firstOrNull()?.textContent else node.textContent
                val href = if (ncx) node.children("content").firstOrNull()?.getAttribute("src") else node.getAttribute("href")
                if (label.isNullOrBlank() || href.isNullOrBlank()) return@mapNotNull null
                val uri = runCatching { resolveBookPath(path, href) }.getOrNull() ?: return@mapNotNull null
                NavLink(label.trim().take(120), uri.path.removePrefix("/"), uri.fragment.orEmpty())
            }.groupBy { it.path }
            if (links.isNotEmpty()) return links
        } catch (_: Exception) { /* Fall back to NCX, then spine/heading detection. */ }
    }
    return emptyMap()
}

private val taggedAnchor = Regex("""<[^<>]{0,1024}?\s(?:id|name)\s*=\s*["']([^"']{1,256})["'][^<>]{0,1024}>""", RegexOption.IGNORE_CASE)
private val marker = Regex("\uE000([0-9]+)\uE001")

private fun navChapters(html: String, links: List<NavLink>, decode: (String) -> String): List<NavigationTarget> {
    if (links.isEmpty()) return emptyList()
    val ids = links.map { it.anchor }.toSet() - ""
    val offsets = mutableMapOf("" to 0)
    if (ids.isNotEmpty()) {
        // Mark a separate copy solely to locate anchors. Never change the decoded book or its old block numbering.
        val tags = mutableListOf<String>()
        val marked = taggedAnchor.replace(html) { match ->
            val id = match.groupValues[1]
            if (id !in ids) match.value else {
                tags.add(id)
                match.value + "\uE000" + tags.lastIndex + "\uE001"
            }
        }
        if (tags.isNotEmpty()) {
            val decoded = decode(marked)
            var seen = 0
            var start = 0
            for (m in marker.findAll(decoded)) {
                for (i in start until m.range.first) if (!decoded[i].isWhitespace()) seen++
                start = m.range.last + 1
                val index = m.groupValues[1].toIntOrNull() ?: continue
                tags.getOrNull(index)?.let { offsets.putIfAbsent(it, seen) }
            }
        }
    }
    return links.mapNotNull { link ->
        val position = offsets[link.anchor] ?: if (links.size == 1) 0 else return@mapNotNull null
        NavigationTarget(link.title, position)
    }
}

internal suspend fun epubDocument(file: File, decode: (String) -> String): ReaderDocument = ZipFile(file).use { zip ->
    val opf = zip.xml("META-INF/container.xml").tags("rootfile").first().getAttribute("full-path")
    val doc = zip.xml(opf)
    val manifest = doc.tags("item").toList()
    val nav = zip.navigation(opf, manifest)
    val items = manifest.filter {
        it.getAttribute("media-type") in listOf("application/xhtml+xml", "text/html")
    }.associate { it.getAttribute("id") to it.getAttribute("href") }
    val reader = ReaderBuilder()
    var remaining = maxText
    for (node in doc.tags("itemref")) {
        currentCoroutineContext().ensureActive()
        if (node.getAttribute("linear") == "no") continue
        val href = items[node.getAttribute("idref")] ?: continue
        val path = resolveBookPath(opf, href).path.removePrefix("/")
        val bytes = zip.part(path, minOf(remaining, 768 * 1024)) ?: throw Problem("章节过大或缺失，请用外部阅读器打开")
        remaining -= bytes.size
        val html = bytes.decodeBookText()
        val body = html.indexOf("<body", ignoreCase = true)
        val source = if (body < 0) html else html.substring(body)
        reader.append(decode(source), true, navChapters(source, nav[path].orEmpty(), decode))
    }
    reader.build()
}
