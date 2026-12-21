package org.zlibraryno.mobile

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class TextEncodingTest {
    @get:Rule val temp = TemporaryFolder()
    private val encodings = listOf(Charsets.UTF_16LE, Charsets.UTF_16BE, Charsets.UTF_8)

    @Test fun acceptsMarkedChineseTextEvenAcrossProbeBoundary() {
        val file = temp.newFile()
        val text = "第一节 " + "章".repeat(4090) + "😀\r\n第二节"
        for (encoding in encodings) {
            file.writeBytes(("\uFEFF" + text).toByteArray(encoding))
            validateFile(file, "TXT")
            assertEquals(text, file.readBytes().decodeBookText(plainText = true))
        }
    }

    @Test fun preservesLegacyTxtFallbackAndStrictMarkupDecoding() {
        val text = "第一章 江南"
        val bytes = text.toByteArray(charset("GB18030"))
        assertEquals(text, bytes.decodeBookText(plainText = true))
        assertThrows(java.nio.charset.CharacterCodingException::class.java) { bytes.decodeBookText() }
        val truncated = "\uFEFF正文".toByteArray(Charsets.UTF_16BE).copyOf(5)
        assertThrows(java.nio.charset.CharacterCodingException::class.java) { truncated.decodeBookText(plainText = true) }
    }

    @Test fun rejectsDisguisedOrTruncatedFilesWithBom() {
        val file = temp.newFile()
        for (encoding in encodings) {
            for (bad in listOf("", "a\u0000b", "<html>登录</html>", "%PDF-1.6", "PK\u0003\u0004")) {
                file.writeBytes(("\uFEFF" + bad).toByteArray(encoding))
                assertThrows(Problem::class.java) { validateFile(file, "TXT") }
            }
        }
        file.writeBytes("\uFEFF第一章".toByteArray(Charsets.UTF_16LE).dropLast(1).toByteArray())
        assertThrows(Problem::class.java) { validateFile(file, "TXT") }
    }

    @Test fun readsUnicodePackageAndChapterInDifferentByteOrders() = runBlocking {
        val file = temp.newFile()
        ZipOutputStream(file.outputStream()).use { zip ->
            fun part(name: String, text: String, encoding: java.nio.charset.Charset) {
                zip.putNextEntry(ZipEntry(name))
                zip.write(("\uFEFF" + text).toByteArray(encoding))
                zip.closeEntry()
            }
            part("META-INF/container.xml", """<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>""", Charsets.UTF_16LE)
            part("book.opf", """<package><manifest><item id="c" media-type="application/xhtml+xml" href="c.xhtml"/></manifest>
                <spine><itemref idref="c"/></spine></package>""", Charsets.UTF_16BE)
            part("c.xhtml", "<html><body>第一章😀</body></html>", Charsets.UTF_16LE)
        }
        validateFile(file, "EPUB")
        assertEquals(listOf("第一章😀"), epubText(file) { it.replace(Regex("<[^>]+>"), "") })
    }
}
