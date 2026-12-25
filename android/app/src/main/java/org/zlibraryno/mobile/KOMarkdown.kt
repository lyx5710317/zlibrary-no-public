package org.zlibraryno.mobile

// Treat text from books and remote annotations as plain text, even in Markdown readers supporting HTML.
private val marker = Regex("""(?m)^( {0,3})([-+=])""")
private val listMarker = Regex("""(?m)^( {0,3}\d{1,9})([.)])(?= )""")
private fun markdownText(raw: String) = buildString {
    for (c in raw.replace("\r\n", "\n").replace('\r', '\n')) when {
        c == '\n' -> append(c)
        c.isISOControl() -> append(' ')
        c in "\\\u0060*_{}[]<>#|~&" -> append('\\').append(c)
        else -> append(c)
    }
}.replace(marker) { it.groupValues[1] + "\\" + it.groupValues[2] }
    .replace(listMarker) { it.groupValues[1] + "\\" + it.groupValues[2] }

internal fun KORecords.markdown(title: String, author: String): String = buildString {
    fun line(value: String) = markdownText(value).replace('\n', ' ')
    appendLine("# " + line(title))
    if (author.isNotBlank()) appendLine("\n作者 · " + line(author))
    if (progress.isNotEmpty()) appendLine("\n阅读进度 · " + progress.joinToString(" / ") { "$it%" })
    for (item in notes) {
        appendLine("\n## " + line(item.label))
        if (item.text.isNotEmpty()) appendLine("\n> " + markdownText(item.text).replace("\n", "\n> "))
        if (item.note.isNotEmpty()) appendLine("\n笔记 · " + markdownText(item.note))
    }
}
