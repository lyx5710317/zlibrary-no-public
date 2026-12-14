package org.zlibraryno.mobile

import android.net.Uri
import java.io.ByteArrayOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

private val samples = listOf(
    Triple("1", "岳阳楼记", "范仲淹"),
    Triple("2", "陋室铭", "刘禹锡"),
    Triple("3", "桃花源记", "陶渊明")
)
internal val sampleBooks = samples.map { (id, title, author) ->
    val url = "$SAMPLE_SITE/book/$id"
    Book(url, title, author, if (id == "2") "TXT" else "EPUB", url, language = "中文")
}

private val passages = listOf(
    "予观夫巴陵胜状，在洞庭一湖。衔远山，吞长江，浩浩汤汤，横无际涯，朝晖夕阴，气象万千。此则岳阳楼之大观也。",
    "山不在高，有仙则名。水不在深，有龙则灵。斯是陋室，惟吾德馨。苔痕上阶绿，草色入帘青。",
    "晋太元中，武陵人捕鱼为业。缘溪行，忘路之远近。忽逢桃花林，夹岸数百步，中无杂树，芳草鲜美，落英缤纷。"
)

// The reserved example origin is served entirely inside the app.
fun sampleHtml(uri: Uri): String {
    val html = if (uri.path?.startsWith("/book/") == true) {
        """<a href="/dl/${uri.lastPathSegment}">下载</a>"""
    } else {
        val language = uri.getQueryParameter("languages[]")
        val extension = uri.getQueryParameter("extensions[]")
        val cards = sampleBooks.mapNotNull { book ->
            val id = book.url.substringAfterLast('/')
            val format = book.format
            if (language != null && language != "chinese") return@mapNotNull null
            if (extension != null && !extension.equals(format, true)) return@mapNotNull null
            """<z-bookcard style="display:block" href="/book/$id" title="${book.title}" author="${book.author}"
                extension="$format" language="中文"><b>${book.title}</b></z-bookcard>"""
        }
        val content = if (cards.isEmpty()) """<div class="notFound">暂无搜索结果</div>""" else cards.joinToString("")
        """<div id="searchResultBox">$content</div>"""
    }
    return "<html><head><meta charset=\"utf-8\"></head><body>$html</body></html>"
}

fun sampleFile(book: Book): ByteArray {
    val index = samples.indexOfFirst { it.first == book.id.substringAfterLast('/') }
    val text = passages[index]
    if (book.format == "TXT") return "${book.title}（节选）\n${book.author}\n\n$text\n".toByteArray()
    val data = ByteArrayOutputStream()
    ZipOutputStream(data).use { zip ->
        fun item(path: String, value: String) {
            val bytes = value.toByteArray()
            val entry = ZipEntry(path)
            if (path == "mimetype") {
                entry.method = ZipEntry.STORED
                entry.size = bytes.size.toLong()
                entry.crc = java.util.zip.CRC32().apply { update(bytes) }.value
            }
            zip.putNextEntry(entry)
            zip.write(bytes)
            zip.closeEntry()
        }
        item("mimetype", "application/epub+zip")
        item("META-INF/container.xml", """<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>""")
        item("book.opf", """<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
            <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">sample-$index</dc:identifier>
            <dc:title>${book.title}（节选）</dc:title><dc:creator>${book.author}</dc:creator>
            <dc:language>zh</dc:language><meta property="dcterms:modified">2026-12-13T00:00:00Z</meta></metadata>
            <manifest>
                <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
                <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
                <item id="page" href="page.xhtml" media-type="application/xhtml+xml"/>
            </manifest>
            <spine toc="ncx"><itemref idref="page"/></spine></package>""")
        // Some Android readers skip navigation documents when building the chapter list.
        item("nav.xhtml", """<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh">
            <head><title>目录</title></head><body><nav epub:type="toc">
            <ol><li><a href="page.xhtml">${book.title}</a></li></ol></nav></body></html>""")
        item("toc.ncx", """<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
            <head><meta name="dtb:uid" content="sample-$index"/><meta name="dtb:depth" content="1"/>
            <meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>
            <docTitle><text>${book.title}</text></docTitle>
            <navMap><navPoint id="chapter1" playOrder="1"><navLabel><text>${book.title}</text></navLabel>
            <content src="page.xhtml"/></navPoint></navMap></ncx>""")
        item("page.xhtml", """<html xmlns="http://www.w3.org/1999/xhtml" lang="zh">
            <head><title>${book.title}</title></head><body>
            <h1>${book.title}（节选）</h1><p>${book.author}</p><p>$text</p></body></html>""")
    }
    return data.toByteArray()
}
