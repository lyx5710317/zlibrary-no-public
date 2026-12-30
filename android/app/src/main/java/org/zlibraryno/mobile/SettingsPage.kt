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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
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
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import androidx.core.content.edit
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
    val choices = registry?.choices().orEmpty()
    val focus = remember { androidx.compose.ui.focus.FocusRequester() }
    val success = siteColor(model, SiteState.VERIFIED)
    Box {
        OutlinedTextField(value, { setValue(it.take(512)) }, maxLines = 3,
            textStyle = MaterialTheme.typography.bodyMedium.copy(fontSize = 14.sp),
            modifier = Modifier.fillMaxWidth().focusRequester(focus),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done), shape = panelShape,
            trailingIcon = {
                if (choices.isNotEmpty()) IconButton({ expanded = true }) {
                    Icon(Icons.Default.ArrowDropDown, "选择站点")
                }
            })
        DropdownMenu(expanded, { expanded = false }, modifier = Modifier.heightIn(max = 400.dp)) {
            DropdownMenuItem(text = { Text(if (model.testingSites) "检测中…" else "检测全部站点") },
                enabled = !model.testingSites, onClick = model::testSites)
            choices.forEachIndexed { i, url ->
                val type = registry?.typeLabel(url)
                if (i == 0 || type != registry?.typeLabel(choices[i - 1])) {
                    HorizontalDivider()
                    Text(type.orEmpty(), Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                        color = palette.primary, fontWeight = FontWeight.Bold, style = MaterialTheme.typography.labelLarge)
                }
                DropdownMenuItem(text = {
                    Column {
                        Text(url, fontWeight = if (url == model.site) FontWeight.Bold else FontWeight.Normal)
                        val info = listOfNotNull(if (url == model.site) "✓ 当前" else null,
                            when (registry?.priorities?.get(url)) {
                                "preferred" -> "推荐"
                                "backup" -> "备用"
                                else -> null
                            }).joinToString(" · ")
                        if (info.isNotEmpty()) Text(info, color = palette.primary, style = MaterialTheme.typography.bodySmall)
                        model.siteResults[url]?.let { result ->
                            Text(result.labelFor(registry), style = MaterialTheme.typography.bodySmall,
                                color = if (result.status == "连接正常" && result.target == null) success else palette.onSurface)
                        }
                    }
                }, onClick = { expanded = false; setValue(url) })
            }
            HorizontalDivider()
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
    Muted("申请将在 GitHub 公开，请勿填写账号、密码或私人链接。审核约需 3 天，通过并发布后可更新名单选择。")
    val link = "$SITE_DIRECTORY/issues/new".toUri().buildUpon()
        .appendQueryParameter("template", "site-review.md")
        .appendQueryParameter("title", "申请核验站点 $origin")
        .appendQueryParameter("body", "站点首页 $origin\n\n公开公告链接（选填）。申请将公开，请勿填写个人信息。")
        .build()
    FlowRow {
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
    Notice("外部浏览器", "仅用于排查问题。外部登录不会同步，请在应用内登录。") {
        Box {
            TextButton({ expanded = true }) { Text((handlers[selected] ?: "系统默认") + " ▾") }
            DropdownMenu(expanded, { expanded = false }) {
                (mapOf("" to "系统默认") + handlers).forEach { (pkg, label) ->
                    DropdownMenuItem(text = { Text(label) }, onClick = {
                        expanded = false
                        selected = pkg
                        prefs.edit { putString("siteBrowser", pkg) }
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
internal fun MirrorActions(model: LibraryModel, result: SiteProbe) {
    val list = model.registry ?: return
    val current = model.site
    val offer = result.mirror?.takeIf { it.from == current && it.valid(list) }
    val alternatives = list.alternatives(current, result.target)
    val enabled = !model.checking && !model.switching
    if (offer != null) {
        TextButton({ model.suggestMirror(offer) }, enabled = enabled) { Text("切换站点") }
    }
    if (alternatives.isNotEmpty()) {
        var expanded by remember(current, list.version, result) { mutableStateOf(false) }
        Box {
            TextButton({ expanded = true }, enabled = enabled) { Text("改选已核验站点") }
            DropdownMenu(expanded, { expanded = false }, modifier = Modifier.heightIn(max = 400.dp)) {
                alternatives.forEach { alternative ->
                    DropdownMenuItem(text = { Text(alternative.target + " · " + list.typeLabel(alternative.target)) }, enabled = enabled, onClick = {
                        expanded = false
                        model.suggestMirror(alternative)
                    })
                }
            }
        }
    }
}

@Composable
internal fun NetworkSettings(model: LibraryModel) {
    val active = model.registry?.check(model.site) == SiteState.VERIFIED
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Notice("网络连接", if (active) model.networkProbe?.labelFor(model.registry) ?: model.network else "请先保存已核验的站点") {
            OutlinedButton(onClick = model::testNetwork, enabled = active && model.network != "检测中…") {
                Text("检查连接")
            }
            if (active) model.networkProbe?.takeIf { it.target != null }?.let { MirrorActions(model, it) }
        }
        BrowserOptions(model, active)
    }
}

@Composable
private fun StatusLabel(text: String, color: Color, emphasis: Boolean = false) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Spacer(Modifier.size(7.dp).background(color, androidx.compose.foundation.shape.CircleShape))
        Text(text, fontWeight = if (emphasis) FontWeight.SemiBold else FontWeight.Normal, color = color)
    }
}

@Composable
internal fun AccountSettings(model: LibraryModel, onDraft: (Boolean) -> Unit) {
    LaunchedEffect(Unit) { model.checkSiteUpdates() }
    var draft by rememberSaveable(model.site) { mutableStateOf(model.site) }
    var switchTo by remember(model.site) { mutableStateOf<MirrorSwitch?>(null) }
    var askLogout by remember { mutableStateOf(false) }
    val registry = model.registry
    val state = registry?.check(draft)
    val changed = siteAddress(draft) != model.site
    val active = !changed && state == SiteState.VERIFIED
    val busy = model.account == "正在清除会话…"
    val canClearSession = model.account !in listOf(SIGN_IN, "本机会话已清除", UNCONFIRMED, "检查登录中…")
    val signedIn = model.account == SIGNED_IN
    val canLogout = !busy && model.preparing == null && model.app.activeTransfer == null
    SideEffect { onDraft(changed) }
    switchTo?.let { offer ->
        AlertDialog(onDismissRequest = { switchTo = null }, title = { Text("切换站点？") },
            text = { Text("切换到 ${offer.target} 会清除应用内的网页登录状态，已下载的书籍会保留。") },
            confirmButton = { TextButton({ switchTo = null; model.confirmSelection(offer) },
                enabled = !busy && !model.checking && !model.switching) { Text("清除会话并切换") } },
            dismissButton = { TextButton({ switchTo = null }) { Text("取消") } })
    }
    if (askLogout) AlertDialog(onDismissRequest = { askLogout = false }, title = { Text(if (signedIn) "退出登录？" else "清除会话？") },
        text = { Text("清除本机登录会话，已下载的书籍会保留。") },
        confirmButton = { TextButton({ askLogout = false; model.logout() }, enabled = canLogout) { Text(if (signedIn) "退出登录" else "清除会话") } },
        dismissButton = { TextButton({ askLogout = false }) { Text("取消") } })
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val label = when {
                changed -> "地址尚未保存"
                !active -> "请先选择已核验的站点"
                model.account == SIGN_IN || model.account == "本机会话已清除" -> "未登录"
                else -> model.account
            }
            StatusLabel(label, if (active && signedIn) siteColor(model, state) else palette.onSurface, emphasis = true)
            if (active && !signedIn) {
                Button(onClick = model::openLogin, modifier = Modifier.fillMaxWidth(), enabled = !busy) {
                    Text(if (model.account == VERIFY) "完成网页验证" else "登录账号")
                }
            }
            if (active || canClearSession) FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                if (active) TextButton({ model.restoreAccount(true) }, enabled = !busy && model.account != "检查登录中…") {
                    Text("检查登录状态")
                }
                if (canClearSession) {
                    TextButton({ askLogout = true }, enabled = canLogout) { Text(if (signedIn) "退出登录" else "清除会话") }
                }
            }
        }
        Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("当前站点", fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                SiteLink(model, "已核验站点", "$SITE_DIRECTORY#已核验站点")
            }
            AddressPicker(draft, model) { draft = it }
            val origin = siteAddress(draft)
            val type = if (origin != null && state == SiteState.VERIFIED) registry?.typeLabel(origin) else null
            StatusLabel(listOfNotNull(type, state?.label ?: "正在核验…").joinToString(" · "), siteColor(model, state))
            if (state == SiteState.UNKNOWN) siteAddress(draft)?.let { RequestReview(model, it) }
            if (changed) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (state == SiteState.VERIFIED && origin != null) FilledTonalButton({
                        switchTo = MirrorSwitch(model.site, origin, registry.version)
                    }, enabled = !busy && !model.checking && !model.switching) { Text("保存地址") }
                    TextButton({ draft = model.site }) { Text("取消修改") }
                }
            } else if (active) {
                val result = model.accountRedirect ?: model.networkProbe ?: model.siteResults[model.site]
                if (result?.target != null) {
                    Muted(result.labelFor(registry))
                    FlowRow { MirrorActions(model, result) }
                } else if (result != null) Muted(result.status)
                TextButton(model::testNetwork, enabled = model.network != "检测中…") {
                    Text(if (model.network == "检测中…") model.network else "检测当前网络")
                }
            }
        }
        SiteManagement(model)
    }
}

@Composable
private fun SiteManagement(model: LibraryModel) {
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) model.refresh(uri)
    }
    val registry = model.registry
    val expiring = registry != null && registry.expires <= java.time.LocalDate.now(java.time.ZoneOffset.UTC).plusDays(14)
    var expanded by rememberSaveable { mutableStateOf(expiring) }
    Column(Modifier.fillMaxWidth().background(palette.surface, panelShape)) {
        Row(Modifier.fillMaxWidth().clickable { expanded = !expanded }.heightIn(min = 54.dp).padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text("站点管理", Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
            Icon(if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
                if (expanded) "收起" else "展开")
        }
        if (expiring) {
            Text(if (registry?.check(model.site) == SiteState.EXPIRED) "名单已过期，本机书库仍可使用" else "名单即将到期，请更新",
                Modifier.padding(start = 16.dp, end = 16.dp, bottom = 12.dp), color = palette.error)
        }
        if (expanded) Column(Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (registry != null) {
                val last = if (model.sitesChecked > 0) " · 上次核对 " +
                    java.text.DateFormat.getDateTimeInstance(3, 3).format(java.util.Date(model.sitesChecked)) else ""
                Muted("名单 v${registry.version} · ${registry.updatedAt}" + last)
            }
            SettingSwitch("自动更新名单", model.autoSites, model::setSiteUpdates)
            if (model.registryNotice.isNotEmpty()) {
                Text(model.registryNotice, color = if (model.registryNotice.startsWith("已")) palette.onSurfaceVariant else palette.error)
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton({ model.refresh() }, enabled = !model.checking) {
                    Text(if (model.checking) "更新中…" else "更新名单")
                }
                TextButton({ picker.openDocuments(arrayOf("application/json", "text/plain", "application/octet-stream"), model) },
                    enabled = !model.checking) { Text("导入签名名单") }
            }
        }
    }
}

@Composable
fun LoginPage(model: LibraryModel) {
    val scope = rememberCoroutineScope()
    var web by remember { mutableStateOf<WebView?>(null) }
    var message by remember { mutableStateOf("") }
    var failure by remember { mutableStateOf<String?>(null) }
    var redirect by remember { mutableStateOf<SiteProbe?>(null) }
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
    redirect?.let { result ->
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
            Notice("登录页请求跳转", result.labelFor(model.registry))
            FlowRow {
                if (result.target != null) MirrorActions(model, result)
                TextButton({
                    message = ""
                    failure = null
                    loading = true
                    redirect = null
                }) { Text("重试原站") }
                TextButton({ model.login = false; model.settingsPage = SettingsSection.ACCOUNT }) {
                    Text("账号与站点")
                }
            }
        }
        return
    }
    if (failure != null) {
        Notice("网页暂时不可用", failure.orEmpty()) {
            Button(onClick = { message = ""; loading = true; failure = null }) { Text("重新打开") }
            TextButton(onClick = { model.login = false }) { Text(if (model.settingsPage != null) "返回设置" else "返回应用") }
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
                        model.settingsPage = null
                        if (model.problem != null) model.retrySearch()
                    }
                }
            }) { Text("检查登录") }
        }
        if (loading) LoadingLine("正在加载登录页…")
        if (message.isNotBlank()) Muted(message, Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        AndroidView(factory = { context ->
            // Keep the Compose host intact when Android invalidates just its WebView child.
            val host = FrameLayout(context)
            val client = object : SiteClient(model.app, site, {
                if (it is MirrorProblem && model.login && model.site == site) {
                    if (redirect == null) {
                        loading = false
                        redirect = it.redirect
                        it.redirect.mirror?.let(model::suggestMirror)
                    }
                } else if (it is BlockedNavigation && redirect == null) {
                    loading = false
                    redirect = SiteProbe(it.hint)
                } else if (it is WebProblem) {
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
                                model.settingsPage = null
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
            model.settingsPage = null
        }, modifier = Modifier.align(Alignment.CenterHorizontally)) { Text("返回应用") }
    }
}
