# Run only on a disposable ZlibraryNo QA emulator. Does not install, uninstall, or clear app data.
param(
    [Parameter(Mandatory)][ValidatePattern('^emulator-[0-9]+$')][string]$Serial,
    [string]$Adb = 'adb'
)
$ErrorActionPreference = 'Stop'
$package = 'org.zlibraryno.mobile'
function Invoke-TestShell([string]$Command) {
    $lines = & $Adb -s $Serial shell $Command
    if ($LASTEXITCODE -ne 0) { throw "adb shell failed on $Serial ($Command)" }
    return ($lines -join "`n").Trim()
}
function Get-TestLabels([int]$ExpectedRotation = -1) {
    $raw = (& $Adb -s $Serial exec-out uiautomator dump /dev/tty) -join ''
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
$name = (& $Adb -s $Serial emu avd name | Select-Object -First 1).Trim()
if ($name -notmatch '^(zlib(29|35)|compat023api(30|31|33|34))$' -or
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
    foreach ($label in '封面','网格','列表','封面','筛选与排序') { Invoke-TestTap $label }
    [void](Assert-TestView '应用')
    [void](Invoke-TestShell 'input keyevent BACK')
    Start-Sleep -Milliseconds 650
    Invoke-TestTap '账号与站点'
    Invoke-TestTap '打开登录页'
    [void](Assert-TestView '显示登录框')
    foreach ($r in 1,0,1,0) {
        [void](Invoke-TestShell "settings put system user_rotation $r")
        Start-Sleep -Milliseconds 950
        if ('显示登录框' -notin @(Get-TestLabels $r).Label) { throw 'Missing login after rotation' }
    }
    Assert-SameProcess $original
    'Passed shelf, settings, WebView and four rotations'
    Invoke-TestTap '返回应用'
    foreach ($font in '1.3','2.0','1.0') {
        [void](Invoke-TestShell "settings put system font_scale $font")
        Start-Sleep -Milliseconds 950
        [void](Assert-TestView '网格')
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
    'Passed font scaling, memory callback and five foreground resumes'
    [void](Invoke-TestShell 'input keyevent HOME')
    Start-Sleep -Milliseconds 1500
    [void](Invoke-TestShell "am kill --user 0 $package")
    Start-Sleep -Milliseconds 950
    $gone = !(Get-TestProcess)
    Start-TestActivity
    $restarted = Get-TestProcess
    if ('书库' -notin @(Get-TestLabels).Label) { throw 'Missing library tab after resume' }
    Invoke-TestTap '书库'
    [void](Assert-TestView '封面')
    "Background process reclaimed=$gone, new PID=$restarted"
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
