package org.zlibraryno.mobile

import java.text.Normalizer
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.roundToInt

// A literal reader, not a Lua runtime. Reject calls, expressions and excessive nesting.
private class KOTable(private val input: String) {
    private var i = 0
    private var count = 0
    private fun peek(): Char = input.getOrNull(i) ?: '\u0000'
    private fun next(): String {
        while (true) {
            while (peek().isWhitespace()) i++
            if (!input.startsWith("--", i)) break
            while (i < input.length && peek() != '\n') i++
        }
        require(++count <= 500000 && i < input.length)
        val start = i
        val c = input[i++]
        if (c == '"') {
            val s = StringBuilder("\"")
            while (peek() != '"') {
                val char = input[i++]
                if (char != '\\') { s.append(char); continue }
                val escaped = input[i++]
                if (escaped in '0'..'9') {
                    val begin = i - 1
                    while (i - begin < 3 && peek() in '0'..'9') i++
                    s.append(input.substring(begin, i).toInt().toChar())
                } else s.append(when (escaped) { 'n' -> '\n'; 'r' -> '\r'; 't' -> '\t'; else -> escaped })
            }
            i++
            return s.toString()
        }
        if (c.isLetter() || c == '_') while (peek().isLetterOrDigit() || peek() == '_') i++
        else if (c.isDigit() || c == '-') while (peek() in "0123456789.eE+-") i++
        return input.substring(start, i)
    }
    private fun value(t: String, depth: Int): Any {
        require(depth <= 40)
        if (t.startsWith('"')) return t.drop(1)
        if (t == "true" || t == "false") return t.toBoolean()
        if (t == "nil") return JSONObject.NULL
        if (t != "{") return t.toLongOrNull() ?: t.toDouble().also { require(it.isFinite()) }
        val obj = JSONObject()
        var index = 0
        var key = next()
        while (key != "}") {
            if (key == "[") {
                val name = value(next(), depth + 1)
                require((name is String || name is Number) && next() == "]" && next() == "=")
                obj.put(name.toString(), value(next(), depth + 1))
            } else if ((key.first().isLetter() || key.first() == '_') && key !in listOf("true", "false", "nil")) {
                require(next() == "=")
                obj.put(key, value(next(), depth + 1))
            } else obj.put((++index).toString(), value(key, depth + 1))
            key = next()
            if (key == "}") break
            require(key == "," || key == ";")
            key = next()
        }
        return obj
    }
    fun read(): JSONObject {
        require(next() == "return")
        val root = value(next(), 0) as JSONObject
        require(input.substring(i).isBlank())
        return root
    }
}

internal data class KONote(val kind: String, val page: String, val chapter: String,
                           val text: String, val note: String, val time: String) {
    val location get() = listOf(chapter, page.takeIf { it.isNotBlank() }?.let { "页 $it" }.orEmpty(), time)
        .filter(String::isNotBlank).joinToString(" · ")
    val label get() = listOf(kind, location).filter(String::isNotBlank).joinToString(" · ")
}

internal data class KORecords(val progress: List<Int> = emptyList(), val notes: List<KONote> = emptyList()) {
    fun merge(other: KORecords) = KORecords((progress + other.progress).distinct(),
        (notes + other.notes).distinct().also { require(it.size <= 10000) })
}

private fun JSONObject.field(vararg keys: String): String {
    for (key in keys) when (val item = opt(key)) {
        is String, is Number -> return item.toString().trim()
    }
    return ""
}

private fun JSONObject.objects(key: String): List<JSONObject> = when (val value = opt(key)) {
    is JSONArray -> (0 until value.length()).mapNotNull { value.optJSONObject(it) }
    is JSONObject -> value.keys().asSequence().mapNotNull { value.optJSONObject(it) }.toList()
    else -> emptyList()
}

internal fun parseKORecords(raw: String, filename: String): KORecords {
    require(raw.length <= 4194304)
    val text = raw.trim().removePrefix("\uFEFF").trimStart()
    val json = text.startsWith('{')
    var root = if (json) {
        var level = 0
        var quoted = false
        var escaped = false
        for (c in text) when {
            escaped -> escaped = false
            quoted && c == '\\' -> escaped = true
            c == '"' -> quoted = !quoted
            !quoted && (c == '{' || c == '[') -> require(++level <= 40)
            !quoted && (c == '}' || c == ']') -> require(--level >= 0)
        }
        require(level == 0 && !quoted)
        JSONObject(text)
    } else KOTable(text).read()
    if (root.has("documents")) {
        val target = Normalizer.normalize(filename, Normalizer.Form.NFC)
        root = root.objects("documents").singleOrNull {
            val name = it.field("file").replace('\\', '/').substringAfterLast('/')
            Normalizer.normalize(name, Normalizer.Form.NFC) == target
        } ?: throw Problem("无法唯一匹配原文件名，请导出单本记录")
    }
    val progress = (root.opt("percent_finished") as? Number)?.toDouble()?.takeIf { it in 0.0..1.0 }
        ?.let { (it * 100).roundToInt() }
    val key = listOf("annotations", "entries", "bookmarks").firstOrNull { root.has(it) }
    val notes = key?.let { root.objects(it) }.orEmpty().mapNotNull {
        val quote = it.field("text")
        val page = it.field("pageref", "pageno", "page")
        val chapter = it.field("chapter")
        val note = it.field("note", "notes")
        if (page.isEmpty() && chapter.isEmpty() && quote.isEmpty() && note.isEmpty()) null
        else KONote(if (it.field("drawer").isNotEmpty() || json && quote.isNotEmpty()) "划线" else "书签",
            page, chapter, quote, note, it.field("datetime", "time"))
    }
    require((progress != null || notes.isNotEmpty()) && notes.size <= 10000)
    return KORecords(listOfNotNull(progress), notes)
}
