package org.zlibraryno.mobile

import com.google.gson.Strictness
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import org.json.JSONArray
import org.json.JSONObject

internal const val koRecordLimit = 8 * 1024 * 1024
private val revisionName = Regex("""[0-9]{12}\.json""")

internal fun KORecords.asDocument(): JSONObject {
    val rows = JSONArray()
    for (n in notes) rows.put(JSONArray(listOf(n.kind, n.page, n.chapter, n.text, n.note, n.time)))
    return JSONObject().put("progress", JSONArray(progress)).put("notes", rows)
}

// Read a fixed schema. Never use a path, URI or device ID supplied in a remote record.
internal fun decodeKORevision(bytes: ByteArray, digest: String, revision: Long): KORecords {
    require(bytes.size <= koRecordLimit && revision > 0)
    val points = mutableListOf<Int>()
    val notes = mutableListOf<KONote>()
    val fields = mutableSetOf<String>()
    JsonReader(bytes.decodeToString(throwOnInvalidSequence = true).reader()).use { reader ->
        reader.strictness = Strictness.STRICT
        fun number(): Long {
            require(reader.peek() == JsonToken.NUMBER)
            return reader.nextLong()
        }
        fun field(): String {
            require(reader.peek() == JsonToken.STRING)
            return reader.nextString()
        }
        reader.beginObject()
        while (reader.hasNext()) {
            val name = reader.nextName()
            require(fields.add(name))
            when (name) {
                "version" -> require(number() == 1L)
                "revision" -> require(number() == revision)
                "sha256" -> require(field() == digest)
                "progress" -> {
                    reader.beginArray()
                    while (reader.hasNext()) {
                        val p = number()
                        require(p in 0..100 && points.size < 101)
                        points.add(p.toInt())
                    }
                    reader.endArray()
                }
                "notes" -> {
                    reader.beginArray()
                    while (reader.hasNext()) {
                        reader.beginArray()
                        val kind = field()
                        require((kind == "书签" || kind == "划线") && notes.size < 10000)
                        notes.add(KONote(kind, field(), field(), field(), field(), field()))
                        reader.endArray()
                    }
                    reader.endArray()
                }
                else -> throw Problem("网盘记录版本不兼容，未覆盖数据")
            }
        }
        reader.endObject()
        require(fields.size == 5 && reader.peek() == JsonToken.END_DOCUMENT)
    }
    return KORecords(points.distinct(), notes.distinct())
}

internal data class KOExchange(val data: KORecords, val sent: Boolean, val position: RemotePoint)

internal suspend fun DavStore.exchangeKO(
    digest: String, upload: Boolean, mergeLocal: suspend (KORecords) -> KORecords
): KOExchange {
    require(davHash.matches(digest))
    val path = ".zlibraryno/koreader/$digest"
    val position = readPoint(digest)
    repeat(3) {
        val files = try { list(path) } catch (_: DavMissing) { emptyList() }
        val file = files.filter { !it.folder && revisionName.matches(it.name) }.maxByOrNull { it.name }
        val revision = file?.name?.substringBefore('.')?.toLong() ?: 0L
        val remote = if (file == null) KORecords()
            else decodeKORevision(getKORecords("$path/" + file.name), digest, revision)
        val data = mergeLocal(remote)
        if (!upload) return KOExchange(data, false, position)
        val merged = remote.merge(data)
        if (merged == remote) return KOExchange(data, false, position)
        val next = revision + 1
        require(next in 1..999999999999L)
        val bytes = merged.asDocument().put("version", 1).put("sha256", digest)
            .put("revision", next).toString().toByteArray()
        if (bytes.size > koRecordLimit) throw Problem("本书记录超过 8 MiB，未上传")
        ensureFolder(path)
        val target = "$path/" + next.toString().padStart(12, '0') + ".json"
        if (create(target, DavPayload(bytes)) { _, _, _ -> }) return KOExchange(data, true, position)
        // Another device claimed the revision. Re-read and merge both writers' additions.
    }
    throw Problem("其他设备正在更新记录，请稍后重新合并")
}
