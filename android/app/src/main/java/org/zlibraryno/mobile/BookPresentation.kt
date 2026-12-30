package org.zlibraryno.mobile

import android.provider.MediaStore
import android.provider.OpenableColumns
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

internal val listCover = Modifier.width(48.dp).aspectRatio(5f / 7f)
internal val bookTextGap = 12.dp

@Composable
internal fun BookListTitle(title: String) {
    Text(title, fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold,
        maxLines = 2, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun BookListMeta(text: String, modifier: Modifier = Modifier, lines: Int = 1) {
    if (text.isNotBlank()) Text(text, modifier, fontSize = 13.sp, lineHeight = 18.sp,
        color = palette.onSurfaceVariant, maxLines = lines, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun BookHeading(book: Book, size: String = book.size) {
    var expanded by remember(book.id, book.title) { mutableStateOf(false) }
    var truncated by remember(book.id, book.title) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Cover(book, Modifier.size(102.dp, 144.dp))
        Text(book.title, Modifier.padding(top = 7.dp), fontSize = 19.sp, lineHeight = 26.sp,
            fontWeight = FontWeight.Bold, textAlign = TextAlign.Center,
            maxLines = if (expanded) Int.MAX_VALUE else 4, overflow = TextOverflow.Ellipsis,
            onTextLayout = { if (!expanded) truncated = it.hasVisualOverflow })
        if (expanded || truncated) TextButton({ expanded = !expanded }) {
            Text(if (expanded) "收起书名" else "完整书名")
        }
        val metadata = listOf(book.format, book.language, book.year, size).filter(String::isNotBlank).joinToString(" · ")
        for (line in listOf(book.author, metadata)) if (line.isNotBlank()) {
            Text(line, textAlign = TextAlign.Center, color = palette.onSurfaceVariant, fontSize = 14.sp, lineHeight = 21.sp)
        }
    }
}

internal fun localCopyLabel(readable: Boolean?) = when (readable) {
    true -> "已在本机"
    false -> "待关联"
    null -> "本机记录"
}

private val fileChecks = Semaphore(4)

// A saved record can outlive its file. Check visible items again after returning
// from another app. Never stream file contents from a document provider here.
@Composable
internal fun localCopyReadable(entry: Entry): Boolean? {
    val raw = entry.uri?.takeIf { it.isNotBlank() } ?: return false
    val resolver = LocalContext.current.contentResolver
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var readable by remember(raw) { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(raw, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            readable = null
            val uri = raw.toUri()
            readable = fileChecks.withPermit {
                withContext(Dispatchers.IO) {
                    try {
                        if (uri.authority == MediaStore.AUTHORITY) {
                            resolver.openFileDescriptor(uri, "r")?.use { true } == true
                        } else {
                            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                                ?.use { it.moveToFirst() }
                        }
                    } catch (_: java.io.IOException) { false }
                    catch (_: SecurityException) { false }
                    catch (_: RuntimeException) { null }
                }
            }
        }
    }
    return readable
}
