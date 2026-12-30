package org.zlibraryno.mobile

import android.app.Application
import android.net.Uri
import android.provider.MediaStore
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import androidx.room.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import okhttp3.OkHttpClient
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.concurrent.TimeUnit

enum class Status { WAITING, RUNNING, SAVED, FAILED, CANCELLED, PAUSED, NETWORK_PAUSED }

data class Book(
    val id: String,
    val title: String,
    val author: String,
    val format: String,
    val url: String,
    val language: String = "",
    val year: String = "",
    val size: String = "",
    val cover: String = ""
) {
    val sample get() = url.startsWith("$SAMPLE_SITE/")
}

@Entity(tableName = "books", primaryKeys = ["id"])
data class Entry(
    @Embedded val book: Book,
    val status: Status = Status.WAITING,
    val added: Long = System.currentTimeMillis(),
    val downloaded: Long? = null,
    val uri: String? = null,
    val error: String = "",
    val fingerprint: String? = null,
    val opened: Long? = null,
    val cloudRequest: String? = null,
    val httpStatus: Int? = null
)

@Dao
interface LibraryDao {
    @Query("SELECT * FROM books ORDER BY added DESC")
    fun all(): Flow<List<Entry>>

    @Query("SELECT * FROM books WHERE status IN ('SAVED','WAITING','RUNNING')")
    suspend fun reserved(): List<Entry>

    @Query("SELECT id FROM books WHERE id IN (:ids) AND status IN ('SAVED','WAITING','RUNNING')")
    suspend fun reservedIds(ids: List<String>): List<String>

    @Query("SELECT * FROM books WHERE id=:id")
    suspend fun get(id: String): Entry?

    @Upsert suspend fun put(entry: Entry)
    @Upsert suspend fun putAll(entries: List<Entry>)

    @Query("SELECT * FROM books WHERE status='SAVED' AND (:exclude IS NULL OR id!=:exclude) " +
        "AND (fingerprint=:hash OR id=:legacy OR uri=:uri) LIMIT 1")
    suspend fun match(hash: String, legacy: String, uri: String, exclude: String? = null): Entry?

    @Query("UPDATE books SET opened=:time WHERE id=:id AND status='SAVED'")
    suspend fun markOpened(id: String, time: Long)

    @Query("SELECT * FROM books WHERE status='SAVED' AND fingerprint IS NULL")
    suspend fun unindexed(): List<Entry>

    @Query("UPDATE books SET fingerprint=:hash, title=:title, author=:author, cover=:cover " +
        "WHERE id=:id AND uri=:uri AND status='SAVED' AND fingerprint IS NULL")
    suspend fun index(id: String, uri: String, hash: String, title: String, author: String, cover: String)

    @Query("DELETE FROM books WHERE id=:id AND added=:added AND status=:status AND status NOT IN ('RUNNING','WAITING','SAVED')")
    suspend fun removeTask(id: String, added: Long, status: Status): Int

    @Query("SELECT COUNT(*) FROM books WHERE uri=:uri")
    suspend fun uriReferences(uri: String): Int

    @Query("SELECT * FROM books WHERE status='SAVED' AND id IN (:ids)")
    suspend fun savedById(ids: List<String>): List<Entry>

    @Query("DELETE FROM books WHERE status='SAVED' AND id IN (:ids)")
    suspend fun removeSaved(ids: List<String>): Int

    @Query("SELECT DISTINCT uri FROM books WHERE uri IS NOT NULL AND uri IN (:uris)")
    suspend fun retainedUris(uris: List<String>): List<String>

    @Query("SELECT * FROM books WHERE status IN ('WAITING','RUNNING')")
    suspend fun unfinished(): List<Entry>

    @Query("UPDATE books SET status='PAUSED', error=:reason WHERE status='WAITING' AND " +
        "(:includeCloud OR (id NOT LIKE 'dav-%' AND id NOT LIKE 'opds-%' AND id NOT LIKE '$SAMPLE_SITE/%'))")
    suspend fun pause(reason: String, includeCloud: Boolean)

    @Query("UPDATE books SET status='NETWORK_PAUSED', error=:reason WHERE id IN (:ids) " +
        "AND id LIKE 'dav-%' AND status IN ('WAITING','RUNNING')")
    suspend fun pauseNetwork(ids: List<String>, reason: String)

    @Query("UPDATE books SET status='PAUSED', error='' WHERE id IN (:ids) " +
        "AND id LIKE 'dav-%' AND status='WAITING'")
    suspend fun pauseCloudWaiting(ids: List<String>): Int

    @Query("SELECT id FROM books WHERE status='NETWORK_PAUSED'")
    fun networkPausedIds(): Flow<List<String>>

    @Query("UPDATE books SET status='RUNNING' WHERE id=:id AND status='WAITING'")
    suspend fun startWaiting(id: String): Int

    @Query("UPDATE books SET status='CANCELLED', error='' WHERE id=:id AND status='WAITING'")
    suspend fun cancelWaiting(id: String)

    // A delayed failure must never recreate a removed row or overwrite a retry.
    @Query("UPDATE books SET status=:next, error=:message, httpStatus=:code, uri=NULL, fingerprint=NULL " +
        "WHERE id=:id AND added=:added AND status IN ('WAITING','RUNNING')")
    suspend fun finishUnpublished(id: String, added: Long, next: Status, message: String, code: Int? = null): Int
}

@Database(entities = [Entry::class], version = 4, exportSchema = false)
abstract class LibraryDb : RoomDatabase() {
    abstract fun books(): LibraryDao
}

class LibraryApp : Application() {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val prefs by lazy { getSharedPreferences("settings", MODE_PRIVATE) }
    internal val inkDevice by lazy {
        paperDevice(android.os.Build.BRAND, android.os.Build.MANUFACTURER, android.os.Build.MODEL)
    }
    internal var displayMode by mutableStateOf(DisplayMode.AUTO)
        private set
    internal val paper get() = displayMode.paper(inkDevice)
    internal fun setDisplay(mode: DisplayMode) {
        displayMode = mode
        prefs.edit { putString("displayMode", mode.name) }
    }
    internal fun progressInterval(normal: Long) = if (paper) 1500L else normal
    val client by lazy {
        OkHttpClient.Builder()
            .followRedirects(false).followSslRedirects(false)
            .connectTimeout(15, TimeUnit.SECONDS).readTimeout(45, TimeUnit.SECONDS).build()
    }
    internal val searchCache by lazy { SearchCache(this) }
    // A dropped connection must not spend another download request automatically.
    val fileClient by lazy { client.newBuilder().retryOnConnectionFailure(false).build() }
    val registry by lazy { SiteRegistry(this) }
    val db by lazy {
        Room.databaseBuilder(this, LibraryDb::class.java, "library.db")
            .addMigrations(object : androidx.room.migration.Migration(1, 2) {
                override fun migrate(db: androidx.sqlite.db.SupportSQLiteDatabase) {
                    db.execSQL("ALTER TABLE books ADD COLUMN fingerprint TEXT")
                    db.execSQL("ALTER TABLE books ADD COLUMN opened INTEGER")
                }
            }, object : androidx.room.migration.Migration(2, 3) {
                override fun migrate(db: androidx.sqlite.db.SupportSQLiteDatabase) {
                    db.execSQL("ALTER TABLE books ADD COLUMN cloudRequest TEXT")
                }
            }, object : androidx.room.migration.Migration(3, 4) {
                override fun migrate(db: androidx.sqlite.db.SupportSQLiteDatabase) {
                    db.execSQL("ALTER TABLE books ADD COLUMN httpStatus INTEGER")
                    // Normalize legacy 513 hints once. New retries use the status field only.
                    db.execSQL("""UPDATE books SET httpStatus=513 WHERE status='FAILED' AND
                        (error LIKE '%HTTP 513%' OR error LIKE '网站未提供文件（513）%'
                        OR error LIKE '网页重试仍未取得文件%')""")
                }
            }).build()
    }
    val dao by lazy { db.books() }
    internal val updates by lazy { AppUpdates(this) }
    internal val davNetwork by lazy { DavNetwork(this) }
    internal val retryAvailable = kotlinx.coroutines.flow.MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    val progress = MutableStateFlow<Progress?>(null)
    val pending = linkedMapOf<String, Ticket>()
    var activeTransfer: Job? = null
    internal var activeOpdsBook: Book? = null
    @Volatile var activeCall: okhttp3.Call? = null
    val site: String get() = prefs.getString("site", DEFAULT_SITE) ?: DEFAULT_SITE

    fun permitted(origin: String) = origin == SAMPLE_SITE ||
        (origin == site && registry.current.check(origin) == SiteState.VERIFIED)

    // A process restart loses temporary links. Reconcile a completed publish before offering a retry.
    val ready by lazy {
        scope.async(Dispatchers.IO) {
            registry.current
            for (row in dao.unfinished()) {
                val uri = row.uri?.let(Uri::parse)
                val published = uri != null && runCatching {
                    contentResolver.query(uri, arrayOf(MediaStore.MediaColumns.IS_PENDING), null, null, null)
                        ?.use { it.moveToFirst() && it.getInt(0) == 0 } == true
                }.getOrDefault(false)
                if (published) {
                    dao.put(row.copy(status = Status.SAVED, downloaded = row.added, cloudRequest = null))
                } else {
                    if (uri != null) runCatching { deletePending(uri) }
                    dao.put(row.interruptedDownload())
                }
            }
            cacheDir.listFiles()?.filter { it.name.endsWith(".part") }?.forEach { it.delete() }
        }
    }

    fun deletePending(uri: Uri) {
        contentResolver.delete(uri, "is_pending=1", null)
    }

    override fun onCreate() {
        super.onCreate()
        displayMode = DisplayMode.restore(prefs.getString("displayMode", null))
        ready.start()
        scope.launch(Dispatchers.IO) {
            ready.await()
            indexExistingBooks()
        }
    }
}

internal fun Entry.interruptedDownload(): Entry = copy(uri = null, fingerprint = null,
    status = if (book.cloud || book.opds) Status.PAUSED else Status.FAILED,
    error = when {
        book.cloud -> "网盘下载已中断，可在下载页继续"
        book.opds -> "OPDS 下载已中断，请连接原书库后继续"
        else -> "上次下载中断，请重新下载"
    })

fun validBookId(site: String, link: String): String? {
    if (originOf(link) != site) return null
    val path = link.toHttpUrlOrNull()?.encodedPath ?: return null
    val id = Regex("""^/book/([\w-]+)(?:/|$)""").find(path)?.groupValues?.get(1) ?: return null
    return "$site/book/$id"
}

// Validate before overwriting a failed row. Old-site retries must keep their status
// and any download-quota confirmation until the correct site is selected again.
internal fun Book.siteDownloadProblem(active: String, list: SiteList): String? {
    val origin = originOf(url) ?: return "书籍地址无效"
    return when {
        validBookId(origin, url) != id -> "书籍版本无效"
        sample -> null
        origin != active -> "此书来自其他站点，请切回原站点或重新搜索"
        list.check(origin) != SiteState.VERIFIED -> "请先选择已核验的站点"
        else -> null
    }
}

val formats = listOf("EPUB", "PDF", "TXT")
val languages = linkedMapOf("" to "全部语言", "chinese" to "中文", "english" to "英语", "japanese" to "日语",
    "french" to "法语", "german" to "德语", "spanish" to "西班牙语")

internal fun searchTerm(raw: String): String {
    val text = raw.trim().replace(Regex("""[\s\p{Z}]+"""), " ")
    val isbn = text.replace(Regex("""(?i)^ISBN(?:-1[03])?\s*[:：]?\s*"""), "")
        .replace(Regex("""[ \-‐‑–]"""), "").uppercase()
    return if (isbn.matches(Regex("""(?:97[89]\d{10}|\d{9}[\dX])"""))) isbn else text
}

// Filters belong to the current search, never to the account or the next keyword.
internal data class SearchFilters(val format: String = "", val language: String = "", val year: String = "") {
    val count = listOf(format, language, year).count { it.isNotEmpty() }
    val active get() = count != 0
    val label get() = if (active) "筛选 · $count" else "筛选"
    fun canClearAndRetry(request: Search, input: String, sample: Boolean) =
        active && this == request.filters && (sample || searchTerm(input) == request.text)
    fun request(input: String) = Search(searchTerm(input), format, language, year = year)
    fun editing(previous: Search?, input: String): SearchFilters =
        if (previous != null && searchTerm(input) != previous.text) SearchFilters() else this
}

data class Search(val text: String, val format: String, val language: String, val page: Int = 1,
                  val pageLink: String? = null, val year: String = "") {
    internal val filters get() = SearchFilters(format, language, year)

    fun url(site: String): String {
        require(page > 0 && text.isNotBlank() && text.trim() !in listOf(".", ".."))
        val builder = requireNotNull(site.toHttpUrlOrNull()).newBuilder().addPathSegment("s").addPathSegment(text.trim())
        if (format.isNotEmpty()) builder.addQueryParameter("extensions[]", format.lowercase())
        if (language.isNotEmpty()) builder.addQueryParameter("languages[]", language)
        if (year.isNotEmpty()) {
            require(year.matches(Regex("[12][0-9]{3}")))
            builder.addQueryParameter("yearFrom", year).addQueryParameter("yearTo", year)
        }
        val expected = builder.addQueryParameter("page", page.toString()).build()
        if (pageLink == null) return expected.toString()
        val link = requireNotNull(pageLink.toHttpUrlOrNull())
        require(originOf(pageLink) == site && link.encodedPath.trimEnd('/') == expected.encodedPath)
        val pages = link.queryParameterValues("page")
        require(pages.isEmpty() || pages.singleOrNull()?.toIntOrNull() == page)
        for (key in listOf("yearFrom", "yearTo"))
            require(link.queryParameterValues(key) == expected.queryParameterValues(key))
        for (name in listOf("extensions", "languages")) {
            // Match the website's indexed spelling without adding a second copy.
            val keys = link.queryParameterNames.filter { it == name || it.startsWith("$name[") }
            require(keys.all { it == "$name[]" || it == "$name[0]" })
            require(keys.flatMap(link::queryParameterValues) == expected.queryParameterValues("$name[]"))
        }
        return link.toString()
    }
}
