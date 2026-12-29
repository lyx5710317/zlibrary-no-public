# Run only on a disposable offline QA emulator. Seeds an empty shelf with a bundled sample.
# -CheckMissingPicker temporarily disables the AOSP document picker on this emulator only.
param(
    [Parameter(Mandatory)][ValidatePattern('^emulator-[0-9]+$')][string]$Serial,
    [string]$Adb = 'adb',
    [switch]$CheckMissingPicker,
    [ValidateRange(0, 50)][int]$CachedSearchStarts = 0
)
$ErrorActionPreference = 'Stop'
$package = 'org.zlibraryno.mobile'
function Invoke-TestShell([string]$Command) {
    $lines = & $Adb -s $Serial shell $Command
    if ($LASTEXITCODE -ne 0) { throw "adb shell failed on $Serial ($Command)" }
    return ($lines -join "`n").Trim()
}
function Get-TestLabels([int]$ExpectedRotation = -1) {
    # A rotating WebView can temporarily have no accessibility root.
    for ($attemptDump = 0; $attemptDump -lt 3; $attemptDump++) {
        $raw = (& $Adb -s $Serial exec-out uiautomator dump /dev/tty) -join ''
        if ($raw -match '<hierarchy') { break }
        Start-Sleep -Milliseconds 450
    }
    if ($raw -notmatch '<hierarchy') { throw 'Unable to inspect activity' }
    if ($ExpectedRotation -ge 0 -and $raw -notmatch "hierarchy rotation=`"$ExpectedRotation`"") {
        throw "Display did not rotate to $ExpectedRotation"
    }
    foreach ($m in [regex]::Matches($raw,'<node [^>]+>')) {
        $tag = $m.Value
        if ($tag -notmatch 'package="org\.zlibraryno\.mobile"' -or $tag -match 'password="true"') { continue }
        $label = [regex]::Match($tag, ' text="([^"]+)"').Groups[1].Value
        if (!$label) { $label = [regex]::Match($tag,'content-desc="([^"]+)"').Groups[1].Value }
        $bounds = [regex]::Match($tag, 'bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"')
        if (!$label -or !$bounds.Success) { continue }
        [pscustomobject]@{Label=$label
            X=[int](([int]$bounds.Groups[1].Value+[int]$bounds.Groups[3].Value)/2)
            Y=[int](([int]$bounds.Groups[2].Value+[int]$bounds.Groups[4].Value)/2)}
    }
}
function Assert-TestView([string]$Text) {
    $nodes = @(Get-TestLabels)
    if ($Text -notin $nodes.Label) { throw "Missing control $Text" }
    return $nodes
}
function Invoke-TestTap([string]$Text) {
    $node = Assert-TestView $Text | Where-Object Label -eq $Text | Select-Object -First 1
    if ((Invoke-TestShell 'dumpsys window | grep mCurrentFocus') -notmatch 'org\.zlibraryno\.mobile/') {
        throw 'Test app is no longer in foreground'
    }
    [void](Invoke-TestShell "input tap $($node.X) $($node.Y)")
    Start-Sleep -Milliseconds 480
}
function Start-TestActivity {
    $result = Invoke-TestShell "am start -W -n $package/.MainActivity"
    if ($result -notmatch 'Status: ok') { throw 'App did not start' }
}
function Get-TestProcess {
    return Invoke-TestShell "pidof $package || true"
}
function Assert-SameProcess([string]$Original) {
    if (!$Original -or (Get-TestProcess) -ne $Original) { throw 'Unexpected app process change' }
}
function Test-SettingsDraft {
    Invoke-TestTap '设置'
    Invoke-TestTap 'OPDS'
    try {
        Invoke-TestTap '书库名称'
        [void](Invoke-TestShell 'input text Proof046; settings put system accelerometer_rotation 0;settings put system user_rotation 1')
        Start-Sleep -Milliseconds 1650
        if ('Proof046' -notin @(Get-TestLabels 1).Label) { throw 'Draft lost on landscape rotation' }
    } finally {
        [void](Invoke-TestShell 'settings put system user_rotation 0')
    }
    Start-Sleep -Milliseconds 1650
    if ('Proof046' -notin @(Get-TestLabels 0).Label) { throw 'Draft lost on portrait rotation' }
    'Passed OPDS draft rotation'
    [void](Invoke-TestShell "am start -W -a org.zlibraryno.mobile.SHOW_DOWNLOADS -n $package/.MainActivity")
    Start-Sleep -Milliseconds 450
    Invoke-TestTap '继续编辑'
    [void](Assert-TestView 'Proof046')
    [void](Invoke-TestShell "am start -W -a org.zlibraryno.mobile.SHOW_DOWNLOADS -n $package/.MainActivity")
    Start-Sleep -Milliseconds 450
    Invoke-TestTap '放弃并查看下载'
    [void](Assert-TestView '下载任务')
    Invoke-TestTap '设置'
    Invoke-TestTap 'OPDS'
    if ('Proof046' -in @(Get-TestLabels).Label) { throw 'Abandoned draft still present' }
    Invoke-TestTap '返回'
    [void](Invoke-TestShell 'input keyevent BACK')
    Start-Sleep -Milliseconds 500
    [void](Assert-TestView '下载任务')
    Invoke-TestTap '书库'
    'Passed notification draft protection, explicit discard, and tab return'
}
function Test-MissingPicker([string]$Original) {
    $state = Invoke-TestShell 'dumpsys package com.android.documentsui | grep "User 0:"'
    if ($state -notmatch '\benabled=([01])\b') { throw 'Expected an enabled AOSP DocumentsUI for user 0' }
    $restore = if ($Matches[1] -eq '0') { 'default-state' } else { 'enable' }
    try {
        [void](Invoke-TestShell 'pm disable-user --user 0 com.android.documentsui')
        $options = if ([version]$version -ge [version]'0.4.6') {
            '本地文件','KOReader 目录'
        } elseif ([version]$version -ge [version]'0.4.2') {
            '选择本地文件…','从 KOReader 导入书籍和记录…'
        } else { '' }
        foreach ($option in $options) {
            Invoke-TestTap '导入文件'
            if ($option) { Invoke-TestTap $option }
            [void](Assert-TestView '系统文件选择器不可用，请启用后重试')
            Assert-SameProcess $Original
        }
    } finally {
        [void](Invoke-TestShell "pm $restore --user 0 com.android.documentsui")
    }
    'Passed missing document picker and kept the same PID'
}
$name = (& $Adb -s $Serial emu avd name | Select-Object -First 1).Trim()
if ($name -notmatch '^(zlib(29|32|35|36)|compat023api(30|31|33|34))$' -or
    (Invoke-TestShell 'getprop ro.kernel.qemu') -ne '1') { throw 'Dedicated emulator required' }
if ((Invoke-TestShell 'settings get global wifi_on') -eq '1' -or
    (Invoke-TestShell 'settings get global mobile_data') -eq '1') { throw 'Use an offline emulator' }
$api = Invoke-TestShell 'getprop ro.build.version.sdk'
$version = [regex]::Match((Invoke-TestShell "dumpsys package $package"), 'versionName=(\S+)').Groups[1].Value
if (!$version) { throw 'No test APK' }
$auto = Invoke-TestShell 'settings get system accelerometer_rotation'
$rotation = Invoke-TestShell 'settings get system user_rotation'
$scale = Invoke-TestShell 'settings get system font_scale'
$start = [long](Invoke-TestShell 'date +%s')
function Restore-TestSetting([string]$Key,[string]$Value) {
    if ($Value -eq 'null') { [void](Invoke-TestShell "settings delete system $Key") }
    elseif ($Value -match '^\d+(\.\d+)?$') { [void](Invoke-TestShell "settings put system $Key $Value") }
}
try {
    [void](Invoke-TestShell "am force-stop $package; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; settings put system accelerometer_rotation 0; settings put system user_rotation 0; settings put system font_scale 1")
    Start-TestActivity
    $original = Get-TestProcess
    "API $api version $version PID $original"
    Invoke-TestTap '书库'
    # The last active shelf can be WebDAV. Import belongs to the local shelf.
    $local = (Get-TestLabels).Label | Where-Object { $_ -match '^本机( \d+)?$' } | Select-Object -First 1
    if ($local) { Invoke-TestTap $local }
    $emptyLabel = if ([version]$version -ge [version]'0.4.6') { '暂无书籍' } else { '书库里还没有书' }
    if ($emptyLabel -in @(Get-TestLabels).Label) {
        Invoke-TestTap '搜索'
        Invoke-TestTap '桃花源记'
        Invoke-TestTap '下载此版本'
        Invoke-TestTap '书库'
        for ($attempt = 0; $attempt -lt 5; $attempt++) {
            if ('筛选与排序' -in @(Get-TestLabels).Label) { break }
            Start-Sleep -Milliseconds 500
        }
    }
    if ([version]$version -ge [version]'0.4.6') {
        Test-SettingsDraft
        Assert-SameProcess $original
    }
    if ($CheckMissingPicker) { Test-MissingPicker $original }
    if ([version]$version -ge [version]'0.3.7') {
        Invoke-TestTap '多选'
        Invoke-TestTap '全选'
        [void](Assert-TestView '取消全选')
        Invoke-TestTap '移出书库'
        [void](Assert-TestView '确认移出')
        Invoke-TestTap '取消'
        [void](Assert-TestView '取消全选')
        if ([version]$version -ge [version]'0.4.0') {
            Invoke-TestTap '删除文件'
            $dialog = @(Get-TestLabels).Label
            if ('无法删除原文件' -in $dialog) { Invoke-TestTap '关闭' }
            else {
                if ('确认删除' -notin $dialog -and '选择原文件' -notin $dialog) { throw 'Missing file deletion prompt' }
                Invoke-TestTap '取消'
            }
            [void](Assert-TestView '取消全选')
            'Passed file deletion prompt cancellation'
        }
        Invoke-TestTap '取消'
        [void](Assert-TestView '多选')
        Assert-SameProcess $original
        'Passed local selection and cancellation without removing books'
    }
    foreach ($label in '封面','网格','列表','封面','筛选与排序') { Invoke-TestTap $label }
    [void](Assert-TestView '应用')
    [void](Invoke-TestShell 'input keyevent BACK')
    Start-Sleep -Milliseconds 650
    Invoke-TestTap '设置'
    if ([version]$version -ge [version]'0.4.3') { Invoke-TestTap '账号与站点' }
    if ([version]$version -ge [version]'0.4.4') { Invoke-TestTap '登录账号' } else { Invoke-TestTap '打开登录页' }
    [void](Assert-TestView '显示登录框')
    foreach ($r in 1,0,1,0) {
        [void](Invoke-TestShell "settings put system user_rotation $r")
        Start-Sleep -Milliseconds 950
        if ('显示登录框' -notin @(Get-TestLabels $r).Label) { throw 'Missing login after rotation' }
    }
    Assert-SameProcess $original
    'Passed shelf, settings, WebView and four rotations'
    Invoke-TestTap '返回应用'
    if ([version]$version -ge [version]'0.4.6') {
        [void](Assert-TestView '阅读与显示')
        [void](Invoke-TestShell 'input keyevent BACK')
        Start-Sleep -Milliseconds 550
        [void](Assert-TestView '筛选与排序')
        'Passed returning from the settings tab to the previous shelf'
    }
    foreach ($font in '1.3','2.0','1.0') {
        $checkBooks = $font -eq '2.0' -and [version]$version -ge [version]'0.4.6'
        if ($checkBooks) { Invoke-TestTap '列表' }
        [void](Invoke-TestShell "settings put system font_scale $font")
        Start-Sleep -Milliseconds 950
        [void](Assert-TestView '网格')
        if ($checkBooks) {
            # A visible switcher alone can hide a zero-height book list on short screens.
            $portrait = @(Assert-TestView '打开')
            [void](Invoke-TestShell 'settings put system user_rotation 1')
            Start-Sleep -Milliseconds 1100
            $landscape = @(Get-TestLabels 1)
            if ('打开' -notin $landscape.Label -or
                ('桃花源记' -in $portrait.Label -and '桃花源记' -notin $landscape.Label)) {
                throw 'Shelf entries disappeared in landscape with font scale 2.0'
            }
            [void](Invoke-TestShell 'settings put system user_rotation 0')
            Start-Sleep -Milliseconds 1100
            Invoke-TestTap '封面'
            'Passed shelf content check in large-type landscape'
        }
    }
    [void](Invoke-TestShell "am send-trim-memory $package RUNNING_CRITICAL")
    foreach ($n in 1..5) {
        [void](Invoke-TestShell 'input keyevent HOME')
        Start-Sleep -Milliseconds 550
        Start-TestActivity
        Start-Sleep -Milliseconds 420
        Assert-SameProcess $original
    }
    [void](Assert-TestView '筛选与排序')
    if ([version]$version -ge [version]'0.3.6') {
        $history = Invoke-TestShell 'dumpsys activity activities'
        $instances = [regex]::Matches($history, '(?m)Hist [^\n]*org\.zlibraryno\.mobile/\.MainActivity').Count
        if ($instances -ne 1) { throw "Expected one MainActivity after resumes, found $instances" }
        'Passed single activity check after repeated launches'
    }
    'Passed font scaling, memory callback and five foreground resumes'
    [void](Invoke-TestShell 'input keyevent HOME')
    Start-Sleep -Milliseconds 1500
    [void](Invoke-TestShell "am kill --user 0 $package")
    Start-Sleep -Milliseconds 950
    $gone = !(Get-TestProcess)
    Start-TestActivity
    $restarted = Get-TestProcess
    $restored = @(Get-TestLabels).Label
    if ('书库' -notin $restored) { throw 'Missing library tab after resume' }
    if ([version]$version -ge [version]'0.3.6') {
        if ('网格' -notin $restored -or '筛选与排序' -notin $restored) { throw 'Did not return directly to the shelf' }
        'Passed last tab restoration without tapping the shelf'
    } else {
        Invoke-TestTap '书库'
    }
    [void](Assert-TestView '封面')
    "Background process reclaimed=$gone, new PID=$restarted"
    if ($CachedSearchStarts -gt 0) {
        Invoke-TestTap '搜索'
        if ('查看全部' -in @(Get-TestLabels).Label) { Invoke-TestTap '查看全部' }
        [void](Assert-TestView '离线样书 · 古文节选')
        for ($attempt = 0; $attempt -lt 6; $attempt++) {
            $results = @(Get-TestLabels).Label
            if ('清除筛选并重试' -in $results) { Invoke-TestTap '清除筛选并重试' }
            if ('桃花源记' -in $results) { break }
            Start-Sleep -Milliseconds 500
        }
        [void](Assert-TestView '桃花源记')
        [void](Invoke-TestShell 'input keyevent HOME')
        Start-Sleep -Seconds 2
        # Keep the same cached page on disk across cold process starts.
        $prior = $restarted
        for ($attempt = 1; $attempt -le $CachedSearchStarts; $attempt++) {
            [void](Invoke-TestShell "am force-stop $package")
            Start-TestActivity
            Start-Sleep -Milliseconds 650
            $current = Get-TestProcess
            $restored = @(Get-TestLabels).Label
            if (!$current -or $current -eq $prior -or '离线样书 · 古文节选' -notin $restored -or
                '桃花源记' -notin $restored) { throw "Cached search failed on cold start $attempt" }
            $prior = $current
        }
        Invoke-TestTap '收起'
        Invoke-TestTap '书库'
        "Passed $CachedSearchStarts cold starts with a cached search"
    }
    $events = Invoke-TestShell 'logcat -b events -v epoch -d -s am_crash am_anr'
    foreach ($line in $events.Split("`n")) {
        if ($line -match '^\s*(\d+)\.\d+.*am_(crash|anr)\s*:.*[, ]org\.zlibraryno\.mobile[,:]' -and [long]$Matches[1] -ge $start) {
            throw "Detected $($Matches[2])"
        }
    }
    if (!$gone -or $restarted -eq $original) { throw 'Process reclamation was not exercised' }
    'PASS'
} finally {
    Restore-TestSetting 'user_rotation' $rotation
    Restore-TestSetting 'accelerometer_rotation' $auto
    Restore-TestSetting 'font_scale' $scale
}
