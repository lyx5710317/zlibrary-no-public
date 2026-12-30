package org.zlibraryno.mobile

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import androidx.activity.viewModels
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.edit
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val model by viewModels<LibraryModel>()
    internal var turnPage: ((Boolean) -> Unit)? = null
    internal var turnList: ((Boolean) -> Unit)? = null

    internal var paperReader = false

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean =
        handleReaderKey(event) || super.onKeyDown(keyCode, event)

    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean =
        handleReaderKey(event) || super.onKeyUp(keyCode, event)

    internal fun handleReaderKey(event: KeyEvent): Boolean {
        val reader = model.readingBook != null
        val turn = (if (reader) turnPage else turnList) ?: return false
        if (event.action != KeyEvent.ACTION_DOWN && event.action != KeyEvent.ACTION_UP ||
            !event.hasNoModifiers()) return false
        val forward = model.inkControls.direction(event.keyCode, if (reader) paperReader else model.paper) ?: return false
        // Intercept before a focused toolbar button can consume a hardware key.
        // Leaf can omit the first DOWN after a touch. Only turn on a non-cancelled release.
        if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) turn(forward)
        return true
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == ACTION_TRANSFERS) model.visitDownloads()
    }

    override fun onResume() {
        super.onResume()
        model.checkSiteUpdates()
        model.restoreAccount()
    }

    override fun onStop() {
        if (!isChangingConfigurations) model.saveBrowsingState()
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        model.readingBook?.let {
            outState.putString("readerId", it.entry.book.id)
            outState.putString("readerDigest", it.entry.bookDigest)
            outState.putBoolean("fromShelf", it.fromShelf)
        }
        super.onSaveInstanceState(outState)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null && intent.action == ACTION_TRANSFERS) model.visitDownloads()
        else if (savedInstanceState != null && model.readingBook == null) {
            val id = savedInstanceState.getString("readerId")
            val digest = savedInstanceState.getString("readerDigest")
            if (id != null && digest != null) model.resumeReader(id, digest, savedInstanceState.getBoolean("fromShelf"))
        }
        enableEdgeToEdge()
        setContent {
            val colors = if (model.paper) paperColors() else if (isSystemInDarkTheme()) darkColorScheme(
                primary = Color(0xFF92C6E1), onPrimary = Color(0xFF003549),
                background = Color(0xFF111B24), surface = Color(0xFF1B2834),
                surfaceContainer = Color(0xFF233441), secondaryContainer = Color(0xFF254659),
                onSecondaryContainer = Color(0xFFCAEAFF), onSurfaceVariant = Color(0xFFB3C6D2)
            ) else lightColorScheme(
                primary = Color(0xFF346B89), onPrimary = Color.White,
                onBackground = Color(0xFF152D3B), onSurface = Color(0xFF152D3B),
                onSurfaceVariant = Color(0xFF506A78), background = Color(0xFFF5F8FA),
                surface = Color.White, surfaceContainer = Color(0xFFF2F4F5),
                surfaceContainerLow = Color.White, secondaryContainer = Color(0xFFEAF4F9),
                onSecondaryContainer = Color(0xFF244E65), outlineVariant = Color(0xFFE2E1DE)
            )
            CompositionLocalProvider(LocalPaper provides model.paper, LocalStrongCovers provides model.inkControls.strongCovers) {
                MaterialTheme(colorScheme = colors) { LibraryScreen(model) }
            }
        }
    }
}

val panelShape = RoundedCornerShape(12.dp)

@Composable
internal fun BrowseKeys(model: LibraryModel, list: LazyListState, enabled: Boolean) {
    val activity = LocalActivity.current as? MainActivity ?: return
    val scope = rememberCoroutineScope()
    val active = model.paper && model.inkControls.browse && enabled && !model.multiSelect &&
        model.selected == null && model.sharing.row == null
    DisposableEffect(active, activity, list) {
        if (active) activity.turnList = { forward ->
            scope.launch {
                val distance = list.layoutInfo.viewportSize.height * .9f
                list.scrollBy(if (forward) distance else -distance)
            }
        }
        onDispose { activity.turnList = null }
    }
}
val palette @Composable get() = MaterialTheme.colorScheme

// Some reader firmware omits DocumentsUI, and a managed profile can block it.
internal fun <T> ActivityResultLauncher<T>.openDocuments(input: T, model: LibraryModel,
    report: (String) -> Unit = model::message): Boolean {
    try {
        launch(input)
        return true
    } catch (_: ActivityNotFoundException) {
        report("系统文件选择器不可用，请启用后重试")
    } catch (_: SecurityException) {
        report("系统限制了文件选择，请检查设备设置")
    }
    return false
}

@Composable
fun LibraryScreen(model: LibraryModel) {
    val loaded by model.rows.collectAsState(initial = null)
    val removal = model.pendingRemoval
    val committing = model.committingRemoval
    val hidden = removal ?: committing
    val rows = remember(loaded, hidden) {
        hidden?.visibleRows(loaded.orEmpty()) ?: loaded.orEmpty()
    }
    if (committing != null && removal == null && loaded?.size == rows.size) {
        LaunchedEffect(committing) { model.removalObserved(committing) }
    }
    LaunchedEffect(model) {
        withFrameNanos { }
        model.afterFirstFrame()
    }
    val progress by model.app.progress.collectAsState()
    val snack = remember { SnackbarHostState() }
    LaunchedEffect(removal) {
        if (removal != null) {
            snack.currentSnackbarData?.dismiss()
            if (snack.showSnackbar("已移出 " + removal.targets.size + " 本，原文件保留", "撤销",
                    duration = SnackbarDuration.Indefinite) == SnackbarResult.ActionPerformed) model.undoRemoval(removal)
        }
    }
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    var relink by rememberSaveable { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) model.import(uri, relink)
        relink = null
    }
    fun chooseFile(original: Book? = null) {
        val types = original?.let { arrayOf(mime(it.format)) } ?: davFormats.map(::mime).toTypedArray()
        relink = original?.id
        if (!picker.openDocuments(types, model)) relink = null
    }
    val requestNotifications: () -> Unit = {
        if (Build.VERSION.SDK_INT >= 33 &&
            !model.app.prefs.getBoolean("askedNotifications", false)) {
            model.app.prefs.edit { putBoolean("askedNotifications", true) }
            permission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
    val download: (Book) -> Unit = { book ->
        if (!book.sample) requestNotifications()
        model.download(book)
    }
    LaunchedEffect(model) {
        model.messages.collect { text ->
            if (model.pendingRemoval == null) snack.currentSnackbarData?.dismiss()
            launch { snack.showSnackbar(text, duration = SnackbarDuration.Short) }
        }
    }
    val cloud = model.cloud
    LaunchedEffect(model.app) {
        model.app.retryAvailable.collect {
            if (model.pendingRemoval == null && model.page != Page.TRANSFERS) {
                val result = snack.showSnackbar("网络已恢复，可检查中断的下载", "查看", duration = SnackbarDuration.Short)
                if (result == SnackbarResult.ActionPerformed) model.visitDownloads()
            }
        }
    }
    if (rows.any { it.status == Status.NETWORK_PAUSED }) {
        LaunchedEffect(model) {
            model.app.davNetwork.restored.collect {
                if (model.pendingRemoval == null && (model.page != Page.TRANSFERS || model.inDetail)) {
                    snack.currentSnackbarData?.dismiss()
                    val result = snack.showSnackbar("网络已连接，网盘下载待继续", "查看", duration = SnackbarDuration.Short)
                    if (result == SnackbarResult.ActionPerformed) model.visitDownloads()
                }
            }
        }
    }
    model.readingBook?.let {
        val activity = LocalActivity.current as? MainActivity
        Box(Modifier.fillMaxSize().onPreviewKeyEvent { activity?.handleReaderKey(it.nativeKeyEvent) == true }) {
            TextReader(model, it)
            SnackbarHost(snack, Modifier.align(Alignment.BottomCenter).navigationBarsPadding())
        }
        return
    }
    model.mirror?.let { offer ->
        AlertDialog(onDismissRequest = model::dismissMirror, title = { Text("切换到已核验站点？") },
            text = { Text(offer.from + "\n→ " + offer.target +
                "\n\n切换会清除应用内的网页登录状态。请在新站点重新登录。原请求不会重发。") },
            confirmButton = { TextButton({ model.confirmMirror(offer) }, enabled = !model.checking && !model.switching) {
                Text(if (model.switching) "正在切换…" else if (model.login) "清除会话并打开登录页" else "清除会话并切换")
            } },
            dismissButton = { TextButton(model::dismissMirror, enabled = !model.switching) { Text("取消") } })
    }
    model.retryBook?.let { book ->
        AlertDialog(onDismissRequest = { model.retryBook = null }, title = { Text("通过网页重试？") },
            text = { Text("《${book.title.take(80)}》上次未取得文件。再次请求可能占用下载额度，请确认后继续。") },
            confirmButton = { TextButton({ model.retryBook = null; model.download(book, confirmedRetry = true) }) { Text("网页重试") } },
            dismissButton = { TextButton({ model.retryBook = null }) { Text("取消") } })
    }
    val session = model.settingsSession
    val section = session?.section
    val viewingSearch = model.page == Page.SEARCH && model.query != null
    val back: () -> Unit = {
        when {
            model.inDetail || model.page == Page.SETTINGS -> model.leaveSettings()
            viewingSearch && (model.query?.page ?: 1) > 1 -> model.previousPage()
            viewingSearch -> model.resetSearch()
            else -> model.page = model.homePage
        }
    }
    session?.pendingExit?.let { target ->
        AlertDialog(onDismissRequest = { session.pendingExit = null },
            title = { Text("放弃未保存的更改？") },
            confirmButton = { TextButton({
                when (target) {
                    SettingsExit.BACK -> model.leaveSettings(discard = true)
                    SettingsExit.DOWNLOADS -> model.visitDownloads(discard = true)
                }
            }) { Text(if (target == SettingsExit.DOWNLOADS) "放弃并查看下载" else "放弃更改") } },
            dismissButton = { TextButton({ session.pendingExit = null }) { Text("继续编辑") } })
    }
    BackHandler(model.inDetail || model.page != model.homePage || viewingSearch, back)
    val settingsScroll = rememberScrollState()
    Scaffold(
        containerColor = if (model.inDetail || model.page == Page.SETTINGS) palette.background else palette.surface,
        snackbarHost = { SnackbarHost(snack) },
        bottomBar = {
            if (!model.inDetail && !model.multiSelect) {
                LibraryTabs(model, rows.count { it.status == Status.RUNNING || it.status == Status.WAITING })
            }
        }
    ) { insets ->
        Column(Modifier.padding(insets).fillMaxSize().wrapContentWidth(Alignment.CenterHorizontally)
            .widthIn(max = if (model.page == Page.SHELF && !model.inDetail) 880.dp else 760.dp)
            .fillMaxWidth().imePadding()) {
            if (model.inDetail) {
                Row(Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
                    Text(if (model.login) model.site.removePrefix("https://") else section?.title.orEmpty(),
                        fontWeight = FontWeight.Bold, fontSize = 19.sp, modifier = Modifier.weight(1f))
                }
            } else if (model.page != Page.SHELF && (model.page != Page.TRANSFERS || loaded == null)) {
                MainBar(model)
            }
            when {
                model.login -> key(model.site) { LoginPage(model) }
                session != null -> SettingsPage(model, session)
                model.page == Page.SETTINGS -> SettingsHome(model, settingsScroll)
                model.page == Page.SEARCH -> SearchPage(model, rows, download)
                loaded == null -> LoadingLine("正在读取本机记录…")
                model.page == Page.TRANSFERS -> TransferPage(model, rows, progress, download, requestNotifications)
                else -> ShelfPage(model, rows, { chooseFile() }, requestNotifications)
            }
        }
    }
    val sharing = model.sharing
    cloud.uploadTarget?.let { UploadDialog(cloud, it) }
    cloud.selection?.let { CloudDetail(model, it, rows, progress, download) }
    sharing.row?.let { entry ->
        ShareSheet(model, entry) {
            sharing.dismiss()
            chooseFile(entry.book)
        }
    }
    model.selected?.let { book ->
        BookSheet(model, book, rows, download) {
            model.selected = null
            chooseFile(book)
        }
    }
}

internal fun accountLabel(state: SiteState?, account: String) = when {
    state == null -> "核验中"
    state != SiteState.VERIFIED -> "核验"
    account == SIGNED_IN -> SIGNED_IN
    account == SIGN_IN || account == "本机会话已清除" -> "登录"
    account == VERIFY -> "去验证"
    account == ACCESS_DENIED -> "访问被拒"
    account == RATE_LIMITED -> "请求受限"
    account == WEB_UNAVAILABLE -> "待修复"
    account == "检查登录中…" -> "检查中"
    account == "正在清除会话…" -> "清除中"
    else -> "待确认"
}

@Composable
private fun LibraryTabs(model: LibraryModel, active: Int) {
    val focus = LocalFocusManager.current
    Column(Modifier.fillMaxWidth().background(palette.surface).windowInsetsPadding(NavigationBarDefaults.windowInsets),
        horizontalAlignment = Alignment.CenterHorizontally) {
        HorizontalDivider(thickness = .5.dp, color = palette.outlineVariant)
        Row(Modifier.widthIn(max = 840.dp).fillMaxWidth().selectableGroup()) {
            for (tab in Page.entries) {
                val selected = model.page == tab
                val icon = when (tab) {
                    Page.SEARCH -> R.drawable.ic_search
                    Page.TRANSFERS -> R.drawable.ic_transfer
                    Page.SHELF -> R.drawable.ic_shelf
                    Page.SETTINGS -> R.drawable.ic_settings
                }
                val tint = if (selected) palette.primary else palette.onSurfaceVariant
                Column(Modifier.weight(1f).heightIn(min = 64.dp).selectable(selected, role = Role.Tab) {
                    focus.clearFocus()
                    model.switchTab(tab)
                }.padding(vertical = 6.dp), horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically)) {
                    Box(Modifier.size(54.dp, 30.dp).background(
                        if (selected) palette.secondaryContainer else Color.Transparent, RoundedCornerShape(16.dp)),
                        contentAlignment = Alignment.Center) {
                        BadgedBox(badge = {
                            if (tab == Page.TRANSFERS && active > 0)
                                Badge { Text(if (active > 99) "99+" else active.toString()) }
                            if (tab == Page.SETTINGS && model.updates.dot)
                                Badge(Modifier.semantics { contentDescription = "有新版本" })
                        }) {
                            Icon(painterResource(icon), null, Modifier.size(22.dp),
                                tint = if (selected && model.paper) palette.onSecondaryContainer else tint)
                        }
                    }
                    Text(tab.title, color = tint, fontSize = 12.sp, lineHeight = 17.sp,
                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal)
                }
            }
        }
    }
}

@Composable
internal fun Brand(modifier: Modifier = Modifier) {
    val accent = if (LocalPaper.current) Color.Black else Color(0xFF02A0E4)
    val brand = androidx.compose.ui.text.buildAnnotatedString {
        append("ZlibraryNo")
        val blue = androidx.compose.ui.text.SpanStyle(color = accent)
        addStyle(blue, 0, 1)
        addStyle(blue, length - 1, length)
    }
    Text(brand, modifier, fontSize = 20.sp, color = palette.onSurface,
        fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun MainBar(model: LibraryModel, actions: @Composable RowScope.(compact: Boolean) -> Unit = {}) {
    val focus = LocalFocusManager.current
    BoxWithConstraints(Modifier.fillMaxWidth().background(palette.surface)) {
        val compact = maxWidth < 352.dp || LocalDensity.current.fontScale > 1.15f
        Row(Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(start = 16.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Brand(Modifier.weight(1f))
            if (model.paper && model.app.inkDevice && model.page in listOf(Page.SHELF, Page.SEARCH)) {
                val view = androidx.compose.ui.platform.LocalView.current
                IconButton({ clearPaperScreen(view) }) { Icon(Icons.Default.Refresh, "清屏") }
            }
            actions(compact)
            if (model.page == Page.SEARCH) {
                val label = accountLabel(model.registry?.check(model.site), model.account)
                Row(Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
                    .clickable(role = Role.Button, onClickLabel = "打开账号与站点") {
                        focus.clearFocus()
                        model.settingsPage = SettingsSection.ACCOUNT
                    }.padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                    if (label == SIGNED_IN) {
                        Spacer(Modifier.size(6.dp).background(
                            if (model.paper) Color.Black else if (isSystemInDarkTheme()) Color(0xFF83CEB5) else Color(0xFF248067),
                            androidx.compose.foundation.shape.CircleShape))
                        Spacer(Modifier.width(4.dp))
                    }
                    if (label.endsWith("中") && !model.paper) {
                        CircularProgressIndicator(Modifier.size(16.dp).semantics { contentDescription = label }, strokeWidth = 2.dp)
                    } else {
                        Text(label, fontSize = 13.sp, maxLines = 1, color = if (label == SIGNED_IN)
                            palette.onSurfaceVariant else palette.primary)
                    }
                }
            }
        }
    }
}

@Composable
fun Header(title: String, action: String? = null, onClick: () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, fontSize = 27.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
        if (action != null) TextButton(onClick = onClick) { Text(action) }
    }
}

@Composable
fun Muted(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, color = palette.onSurfaceVariant, fontSize = 14.sp, lineHeight = 21.sp)
}

@Composable
fun Notice(title: String, detail: String? = null, actions: (@Composable RowScope.() -> Unit)? = null) {
    Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, fontWeight = FontWeight.Bold, fontSize = 17.sp)
        if (!detail.isNullOrBlank()) Muted(detail)
        if (actions != null) Row(Modifier.horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically, content = actions)
    }
}
