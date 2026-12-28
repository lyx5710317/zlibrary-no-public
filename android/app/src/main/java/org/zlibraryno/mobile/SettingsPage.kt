package org.zlibraryno.mobile

import android.content.Intent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import android.webkit.CookieManager
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import kotlinx.coroutines.launch
import org.json.JSONObject

private const val SITE_DIRECTORY = "https://github.com/lyx5710317/zlibraryno-sites"

@Composable
private fun SiteLink(model: LibraryModel, label: String, url: String) {
    val context = LocalContext.current
    TextButton({
        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri())) }
            .onFailure { model.message("未能打开 GitHub，请检查系统浏览器") }
    }) { Text("$label ↗") }
}

@Composable
private fun siteColor(model: LibraryModel, state: SiteState?): Color {
    if (model.paper) return palette.onSurface
    val light = palette.surface.luminance() > 0.5f
    return when (state) {
        SiteState.VERIFIED -> if (light) Color(0xFF12683B) else Color(0xFF80DBA5)
        SiteState.UNKNOWN, SiteState.EXPIRED -> if (light) Color(0xFF905000) else Color(0xFFFFC176)
        null -> palette.onSurface
        else -> palette.error
    }
}

@Composable
private fun AddressPicker(value: String, model: LibraryModel, setValue: (String) -> Unit) {
    val registry = model.registry
    var expanded by remember(registry?.signature) { mutableStateOf(false) }
    val choices = registry?.sites?.keys.orEmpty().filter { registry?.check(it) == SiteState.VERIFIED }
    val focus = remember { androidx.compose.ui.focus.FocusRequester() }
    val success = siteColor(model, SiteState.VERIFIED)
    Box {
        OutlinedTextField(value, { setValue(it.take(512)) }, singleLine = true,
            modifier = Modifier.fillMaxWidth().focusRequester(focus),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), shape = panelShape,
            trailingIcon = { if (choices.isNotEmpty()) TextButton({ expanded = true }) { Text("选择 ▾") } })
        DropdownMenu(expanded, { expanded = false }, modifier = Modifier.heightIn(max = 400.dp)) {
            choices.forEachIndexed { i, url ->
                DropdownMenuItem(text = {
                    Column {
                        Text(url, fontWeight = if (url == model.site) FontWeight.Bold else FontWeight.Normal)
                        val info = listOfNotNull(if (url == model.site) "✓ 当前" else null,
                            if (i == 0) "推荐" else null).joinToString(" · ")
                        if (info.isNotEmpty()) Text(info, color = palette.primary, style = MaterialTheme.typography.bodySmall)
                        model.siteResults[url]?.let { result ->
                            Text(result, style = MaterialTheme.typography.bodySmall,
                                color = if (result == "连接正常") success else palette.onSurface)
                        }
                    }
                }, onClick = { expanded = false; setValue(url) })
            }
            HorizontalDivider()
            DropdownMenuItem(text = { Text(if (model.testingSites) "检测中…" else "检测全部站点") },
                enabled = !model.testingSites, onClick = model::testSites)
            DropdownMenuItem(text = { Text("输入其他站点地址") }, onClick = {
                expanded = false
                setValue("")
                focus.requestFocus()
            })
        }
    }
}

@Composable
private fun RequestReview(model: LibraryModel, origin: String) {
    Muted("请在 GitHub 提交公开首页，公告链接选填。申请内容公开，请勿填写账号、密码或私人链接。审核通常需要约 3 天，核验通过并发布后，下次更新名单即可选择。")
    val link = "$SITE_DIRECTORY/issues/new".toUri().buildUpon()
        .appendQueryParameter("template", "site-review.md")
        .appendQueryParameter("title", "申请核验站点 $origin")
        .appendQueryParameter("body", "站点首页 $origin\n\n公开公告链接（选填）。申请将公开，请勿填写个人信息。")
        .build()
    Row {
        SiteLink(model, "申请核验", link.toString())
        SiteLink(model, "查看申请进度", "$SITE_DIRECTORY/issues")
    }
}

@Composable
@Suppress("DEPRECATION")
private fun BrowserOptions(model: LibraryModel, active: Boolean) {
    val context = LocalContext.current
    val prefs = model.app.prefs
    val pm = context.packageManager
    val handlers = remember {
        val probe = Intent(Intent.ACTION_VIEW, "https://example.org/".toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
        pm.queryIntentActivities(probe, android.content.pm.PackageManager.MATCH_DEFAULT_ONLY)
            .associate { it.activityInfo.packageName to it.loadLabel(pm).toString() }
    }
    var selected by remember { mutableStateOf(prefs.getString("siteBrowser", "").orEmpty()) }
    var expanded by remember { mutableStateOf(false) }
    val engine = remember { runCatching { WebView.getCurrentWebViewPackage()?.versionName }.getOrNull() }
    Notice("应用内登录", engine?.let { "Android WebView · $it" } ?: WEB_UNAVAILABLE) {
        OutlinedButton({
            runCatching {
                val view = WebView(context)
                try { view.clearCache(true) } finally { view.destroy() }
            }.onSuccess { model.message("已清除应用内网页缓存，保留登录会话") }
                .onFailure { model.message(WEB_UNAVAILABLE) }
        }, enabled = engine != null && model.app.activeTransfer == null) { Text("清除网页缓存") }
    }
    Notice("外部浏览器", "仅用于排查网页加载问题，登录不会同步到应用。请在「账号与站点」登录。") {
        Box {
            TextButton({ expanded = true }) { Text((handlers[selected] ?: "系统默认") + " ▾") }
            DropdownMenu(expanded, { expanded = false }) {
                (mapOf("" to "系统默认") + handlers).forEach { (pkg, label) ->
                    DropdownMenuItem(text = { Text(label) }, onClick = {
                        expanded = false
                        selected = pkg
                        prefs.edit().putString("siteBrowser", pkg).apply()
                    })
                }
            }
        }
        OutlinedButton(enabled = active, onClick = {
            if (model.app.permitted(model.site)) runCatching {
                val intent = Intent(Intent.ACTION_VIEW, model.site.toUri()).addCategory(Intent.CATEGORY_BROWSABLE)
                if (selected in handlers) intent.setPackage(selected)
                context.startActivity(intent)
            }.onFailure { model.message("浏览器不可用，请重新选择") }
        }) { Text("外部打开 ↗") }
    }
    val clipboard = androidx.compose.ui.platform.LocalClipboardManager.current
    TextButton({
        val info = listOf("ZlibraryNo Android " + BuildConfig.VERSION_NAME,
            "Android API " + android.os.Build.VERSION.SDK_INT, "WebView " + (engine ?: "不可用"),
            "名单更新于 " + model.registry?.updatedAt, model.registry?.check(model.site)?.label.orEmpty(),
            "网络 " + model.network, if (model.account == SIGNED_IN) "已登录" else "登录未确认")
        clipboard.setText(androidx.compose.ui.text.AnnotatedString(info.joinToString("\n")))
        model.message("已复制诊断，不含站点、账号或会话")
    }) { Text("复制脱敏诊断") }
}

@Composable
fun SettingsPage(model: LibraryModel) {
    when (model.settingsPage) {
        "" -> return SettingsHome(model)
        "版本更新" -> return UpdatePage(model)
        "OPDS" -> return OpdsSettings(model)
        "KOReader" -> return Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) { KODirectory(model, transfer = false) }
        "阅读与显示" -> return Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp)) { DisplaySettings(model) }
    }
    val registryPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) model.refresh(uri)
    }
    var draft by rememberSaveable(model.site) { mutableStateOf(model.site) }
    val registry = model.registry
    val state = registry?.check(draft)
    val active = state == SiteState.VERIFIED && siteAddress(draft) == model.site
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)) {
        if (model.settingsPage == "账号与站点") {
        LaunchedEffect(Unit) { model.checkSiteUpdates() }
        var switchTo by remember { mutableStateOf<String?>(null) }
        switchTo?.let { target ->
            AlertDialog(onDismissRequest = { switchTo = null }, title = { Text("切换站点？") },
                text = { Text("切换到 $target 后可能需要重新登录。") },
                confirmButton = { TextButton({ switchTo = null; model.saveSite(target) }) { Text("切换") } },
                dismissButton = { TextButton({ switchTo = null }) { Text("取消") } })
        }
        Notice("站点账号", if (active) model.account else if (state == SiteState.VERIFIED) "请先保存新地址" else "请检查站点地址") {
            Button(onClick = model::openLogin, enabled = active) { Text("登录账号") }
            TextButton(onClick = { model.restoreAccount(true) }, enabled = active && model.account != "检查登录中…") {
                Text("检查")
            }
            TextButton(onClick = model::logout, enabled = model.preparing == null && model.app.activeTransfer == null) {
                Text("清除会话")
            }
        }
        Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("站点地址", fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                SiteLink(model, "已核验站点", "$SITE_DIRECTORY#已核验站点")
            }
            AddressPicker(draft, model) { draft = it }
            if (state != SiteState.UNKNOWN) Muted("可选择已核验站点，或输入 HTTPS 首页申请核验。")
            Text("● " + (state?.label ?: "正在核验…"), color = siteColor(model, state))
            if (state == SiteState.UNKNOWN) siteAddress(draft)?.let { RequestReview(model, it) }
            if (active) TextButton(onClick = model::testNetwork, enabled = model.network != "检测中…") { Text("检查连接 · " + model.network) }
            if (registry != null && registry.expires <= java.time.LocalDate.now(java.time.ZoneOffset.UTC).plusDays(14)) {
                Text(if (state == SiteState.EXPIRED) "名单已过期，本地书库仍可使用" else "名单即将到期，请更新",
                    color = palette.error)
            }
            if (registry != null) {
                val last = if (model.sitesChecked > 0) " · 上次核对 " +
                    java.text.DateFormat.getDateTimeInstance(3, 3).format(java.util.Date(model.sitesChecked)) else ""
                Muted("名单更新于 " + registry.updatedAt + last)
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("自动更新名单", Modifier.weight(1f))
                Switch(model.autoSites, model::setSiteUpdates)
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                FilledTonalButton(onClick = {
                    if (model.account == SIGNED_IN) switchTo = siteAddress(draft) else model.saveSite(draft)
                },
                    enabled = !active && state == SiteState.VERIFIED) { Text("保存地址") }
                TextButton(onClick = { model.refresh() }, enabled = !model.checking) {
                    Text(if (model.checking) "更新中…" else "更新名单")
                }
            }
            if (model.registryNotice.isNotEmpty()) {
                Text(model.registryNotice, color = if (model.registryNotice.startsWith("已")) palette.primary else palette.error)
            }
            var advanced by remember { mutableStateOf(false) }
            TextButton({ advanced = !advanced }) { Text(if (advanced) "收起高级设置" else "高级设置 ▾") }
            if (advanced) OutlinedButton(onClick = {
                registryPicker.openDocuments(arrayOf("application/json", "text/plain", "application/octet-stream"), model)
            }, enabled = !model.checking) { Text("从文件导入签名名单") }
        }
        } else {
        if (model.hiddenSamples.isNotEmpty()) {
            Notice("离线样书", "在搜索页重新显示样书。") {
                OutlinedButton(model::restoreSamples, enabled = !model.deleting) { Text("恢复离线样书") }
            }
        }
        Notice("网络连接", if (active) model.network else "请先保存已核验的站点") {
            OutlinedButton(onClick = model::testNetwork, enabled = active) { Text("检查连接") }
        }
        BrowserOptions(model, active)
        Muted("下载位置　Download / ZlibraryNo")
        TextButton({ model.settingsPage = "版本更新" }) { Text("当前版本 " + BuildConfig.VERSION_NAME + "　检查更新") }
        }
    }
}

@Composable
fun LoginPage(model: LibraryModel) {
    val scope = rememberCoroutineScope()
    var web by remember { mutableStateOf<WebView?>(null) }
    var message by remember { mutableStateOf("") }
    var failure by remember { mutableStateOf<String?>(null) }
    var navigation by remember { mutableIntStateOf(0) }
    val site = model.site
    var loading by remember { mutableStateOf(true) }
    val layoutScript = remember { model.app.assets.open("login-layout.js").bufferedReader().use { it.readText() } }
    fun arrange(view: WebView, open: Boolean) {
        if (web !== view || originOf(view.url.orEmpty()) != site || !model.app.permitted(site)) return
        val client = view.webViewClient as SiteClient
        val document = navigation
        val script = """(() => {
            ${client.accessCheck()}
            return screen || ($layoutScript)(${JSONObject.quote(site)}, $open);
        })()"""
        view.evaluateJavascript(script) { result ->
            if (web === view && document == navigation && model.app.permitted(site) && originOf(view.url.orEmpty()) == site) {
                message = when (result) {
                    "\"denied\"" -> DENIED_HELP
                    "\"verification\"" -> "请在当前页面完成网站验证"
                    "\"rate-limited\"" -> "访问频率受限，请稍后再试"
                    "\"missing\"" -> "未找到登录入口，请先完成网页验证或刷新"
                    "\"blocked\"" -> "请先核验站点地址"
                    else -> if (open) "" else message
                }
            }
        }
    }
    LaunchedEffect(web, navigation, loading) {
        val current = web ?: return@LaunchedEffect
        if (!loading) return@LaunchedEffect
        val document = navigation
        kotlinx.coroutines.delay(30_000)
        if (web === current && loading) {
            val status = (current.webViewClient as? SiteClient)?.mainStatus ?: 0
            val rendered = try {
                model.app.permitted(site) && originOf(current.url.orEmpty()) == site && current.hasLoginContent(site)
            } catch (_: WebProblem) { false }
            if (web !== current || navigation != document || !loading) return@LaunchedEffect
            if (rendered && model.app.permitted(site) && originOf(current.url.orEmpty()) == site) {
                loading = false
                arrange(current, false)
                return@LaunchedEffect
            }
            current.stopLoading()
            failure = if (status >= 400) "登录页返回 HTTP $status，等待 30 秒仍未加载完成，请稍后重试"
                else "页面加载超过 30 秒，请检查网络后重新打开"
        }
    }
    if (failure != null) {
        Notice("网页暂时不可用", failure.orEmpty()) {
            Button(onClick = { message = ""; loading = true; failure = null }) { Text("重新打开") }
            TextButton(onClick = { model.login = false }) { Text("返回设置") }
        }
        return
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween) {
            TextButton(onClick = { web?.let { arrange(it, true) } }) { Text("显示登录框") }
            TextButton(onClick = {
                message = ""
                if (model.app.permitted(site)) web?.loadUrl(site)
            }) { Text("刷新") }
            TextButton(onClick = {
                val view = web ?: return@TextButton
                val document = navigation
                scope.launch {
                    if (web !== view) return@launch
                    val state = try {
                        webComponent { CookieManager.getInstance().flush() }
                        accountStatus(view, site)
                    } catch (e: WebProblem) {
                        if (web === view) failure = e.hint
                        return@launch
                    }
                    if (web !== view || document != navigation || !model.app.permitted(site)) return@launch
                    model.account = state
                    message = model.account
                    if (model.account == SIGNED_IN && model.app.permitted(site)) {
                        model.login = false
                        model.settingsPage = ""
                        model.settings = false
                        if (model.problem != null) model.retrySearch()
                    }
                }
            }) { Text("检查登录") }
        }
        if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (message.isNotBlank()) Muted(message, Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        AndroidView(factory = { context ->
            // Keep the Compose host intact when Android invalidates just its WebView child.
            val host = FrameLayout(context)
            val client = object : SiteClient(model.app, site, {
                if (it is WebProblem) {
                    web = null
                    failure = it.hint
                } else message = it.hint
            }) {
                override fun onReceivedHttpError(view: WebView, request: android.webkit.WebResourceRequest, response: android.webkit.WebResourceResponse) {
                    super.onReceivedHttpError(view, request, response)
                    if (web === view && request.isForMainFrame && response.statusCode == 513) {
                        message = "登录页返回 HTTP 513，请稍后重试或用系统浏览器对照"
                    }
                }
                override fun onPageStarted(view: WebView, url: String, icon: android.graphics.Bitmap?) {
                    if (web === view) {
                        navigation++
                        loading = true
                        message = ""
                    }
                    super.onPageStarted(view, url, icon)
                }
                override fun onPageFinished(view: WebView, url: String) {
                    if (web !== view || url != view.url || originOf(url) != site) return
                    loading = false
                    arrange(view, false)
                    val document = navigation
                    scope.launch {
                        for (pause in listOf(600L, 1800L, 4000L)) {
                            kotlinx.coroutines.delay(pause)
                            if (web !== view || document != navigation || !model.login || !model.app.permitted(site)) break
                            val status = try { accountStatus(view, site) } catch (_: WebProblem) { break }
                            if (status == SIGNED_IN && web === view && document == navigation &&
                                model.login && model.app.permitted(site)) {
                                model.account = SIGNED_IN
                                model.login = false
                                model.settingsPage = ""
                                model.settings = false
                                if (model.problem != null) model.retrySearch()
                                break
                            }
                        }
                    }
                }
            }
            try {
                val child = browser(context, client)
                web = child
                host.addView(child)
                child.settings.useWideViewPort = true
                child.settings.builtInZoomControls = true
                child.settings.displayZoomControls = false
                child.isFocusableInTouchMode = true
                if (model.app.permitted(site)) child.loadUrl(site)
            } catch (e: WebProblem) {
                failure = e.hint
            }
            host
        }, onRelease = { host ->
            val child = host.getChildAt(0) as? WebView ?: return@AndroidView
            if (web === child) web = null
            (child.webViewClient as SiteClient).release(child)
            try { webComponent { CookieManager.getInstance().flush() } }
            catch (_: WebProblem) { model.account = WEB_UNAVAILABLE }
        }, modifier = Modifier.weight(1f).fillMaxWidth().clipToBounds())
        TextButton(onClick = {
            model.login = false
            model.settingsPage = ""
            model.settings = false
        }, modifier = Modifier.align(Alignment.CenterHorizontally)) { Text("返回应用") }
    }
}

@Composable
private fun SettingsHome(model: LibraryModel) {
    @Composable fun option(label: String, value: String, go: () -> Unit = { model.settingsPage = label }) {
        Row(Modifier.fillMaxWidth().background(palette.surface, panelShape).clickable(onClick = go)
            .heightIn(min = 60.dp).padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(label, Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
            Muted(value)
            Text("›", color = palette.onSurfaceVariant)
        }
    }
    @Composable fun heading(text: String) {
        Text(text, Modifier.padding(top = 12.dp, bottom = 3.dp), color = palette.primary, fontWeight = FontWeight.SemiBold)
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        heading("账号")
        option("账号与站点", accountLabel(model.registry?.check(model.site), model.account))
        heading("同步与书库")
        option("WebDAV", if (model.cloud.saved != null) "已配置" else "未配置") { model.cloud.settings = true }
        option("OPDS", if (model.opds.saved.isEmpty()) "未添加" else "已保存 " + model.opds.saved.size + " 个")
        option("KOReader", if (model.app.prefs.contains("ko.folder")) "更换传书目录" else "选择传书目录")
        heading("偏好")
        option("阅读与显示", model.app.displayMode.label)
        heading("其他")
        option("诊断与网络", "检查连接")
        option("版本更新", if (model.updates.dot) "●  有新版本" else BuildConfig.VERSION_NAME)
        Spacer(Modifier.height(16.dp))
        Muted("ZlibraryNo　" + BuildConfig.VERSION_NAME)
    }
}
