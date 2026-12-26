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
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
fun SettingsPage(model: LibraryModel) {
    when (model.settingsPage) {
        "" -> return SettingsHome(model)
        "版本更新" -> return UpdatePage(model)
        "OPDS" -> return OpdsSettings(model)
        "阅读与显示" -> return Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp)) { DisplaySettings(model) }
    }
    val context = LocalContext.current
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
        Notice("站点账号", if (active) model.account else "请检查站点地址") {
            Button(onClick = model::openLogin, enabled = active) { Text("打开登录页") }
            TextButton(onClick = { model.restoreAccount(true) }, enabled = active && model.account != "检查登录中…") {
                Text("检查")
            }
            TextButton(onClick = model::logout, enabled = model.preparing == null && model.app.activeTransfer == null) {
                Text("清除会话")
            }
        }
        Column(Modifier.fillMaxWidth().background(palette.surface, panelShape).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("站点地址", fontWeight = FontWeight.Bold)
            OutlinedTextField(draft, { draft = it.take(512) }, singleLine = true, modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), shape = panelShape)
            Text(state?.label ?: "正在核验…", color = if (state == SiteState.VERIFIED) palette.primary else palette.error)
            if (registry != null && registry.expires <= java.time.LocalDate.now(java.time.ZoneOffset.UTC).plusDays(14)) {
                Text(if (state == SiteState.EXPIRED) "名单已过期，本地书库仍可使用" else "名单即将到期，请更新",
                    color = palette.error)
            }
            if (registry != null) Muted("本机名单 v${registry.version} · 有效期至 ${registry.expires} UTC")
            Row(verticalAlignment = Alignment.CenterVertically) {
                FilledTonalButton(onClick = { model.saveSite(draft) },
                    enabled = !active && state == SiteState.VERIFIED) { Text("保存地址") }
                TextButton(onClick = { model.refresh() }, enabled = !model.checking) {
                    Text(if (model.checking) "更新中…" else "更新名单")
                }
            }
            if (model.registryNotice.isNotEmpty()) {
                Text(model.registryNotice, color = if (model.registryNotice.startsWith("已")) palette.primary else palette.error)
            }
            TextButton(onClick = { registryPicker.openDocuments(arrayOf("application/json", "text/plain", "application/octet-stream"), model) },
                enabled = !model.checking) { Text("从文件导入签名名单") }
            Muted("在线更新不可用时可导入发布方的 JSON 文件。签名、版本或有效期校验失败会保留本机名单。")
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
        Notice("使用系统浏览器", "网页验证遇到问题时，可在浏览器中登录并保存文件，再从书库导入。") {
            OutlinedButton(enabled = active, onClick = {
                if (model.app.permitted(model.site)) {
                    runCatching {
                        context.startActivity(Intent(Intent.ACTION_VIEW, model.site.toUri())
                            .addCategory(Intent.CATEGORY_BROWSABLE))
                    }.onFailure { model.message("没有可用的浏览器") }
                }
            }) { Text("在浏览器中打开") }
        }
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
    if (failure != null) {
        Notice("网页暂时不可用", failure.orEmpty()) {
            Button(onClick = { message = ""; failure = null }) { Text("重新打开") }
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
                override fun onPageStarted(view: WebView, url: String, icon: android.graphics.Bitmap?) {
                    if (web === view) {
                        navigation++
                        message = ""
                    }
                    super.onPageStarted(view, url, icon)
                }
                override fun onPageFinished(view: WebView, url: String) {
                    if (url == view.url && originOf(url) == site) arrange(view, false)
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
        heading("偏好")
        option("阅读与显示", model.app.displayMode.label)
        heading("其他")
        option("诊断与网络", "检查连接")
        option("版本更新", if (model.updates.dot) "●  有新版本" else BuildConfig.VERSION_NAME)
        Spacer(Modifier.height(16.dp))
        Muted("ZlibraryNo　" + BuildConfig.VERSION_NAME)
    }
}
