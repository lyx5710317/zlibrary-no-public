# Run from the repository root. This writes a local manifest only.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^v\d+\.\d+\.\d+$')][string]$Tag,
  [Parameter(Mandatory)][string]$Directory,
  [string]$DesktopNotes,
  [string]$AndroidNotes,
  [string]$Mirror,
  [string]$Key = 'D:\ZlibraryNo-Signing\update.pk8.dpapi',
  [string]$BuildTools = "$env:ANDROID_HOME\build-tools\35.0.0"
)
$ErrorActionPreference = 'Stop'
if (!$DesktopNotes -and !$AndroidNotes) { throw 'Provide release notes for each updated platform.' }
$packageDir = (Resolve-Path -LiteralPath $Directory).Path
$arguments = @('scripts/prepare-update.mjs', '--tag', $Tag, '--directory', $packageDir)
if ($Mirror) { $arguments += @('--mirror', $Mirror) }
if ($DesktopNotes) { $arguments += @('--desktop', $DesktopNotes) }
if ($AndroidNotes) {
  $apks = @(Get-ChildItem -LiteralPath $packageDir -File -Filter 'ZlibraryNo-*-android-validation.apk')
  if ($apks.Count -ne 1) { throw 'Expected one Android package.' }
  $apk = $apks[0].FullName
  $result = & "$BuildTools\apksigner.bat" verify --print-certs $apk
  if ($LASTEXITCODE -ne 0 -or ($result -join "\n") -notmatch 'Signer #1 certificate SHA-256 digest: 1fb41ce50f0080671f6cc2ed2a729f9c3cf5bfc3edc0ecb709e5c6d20c1d4ada\b') {
    throw 'Unexpected Android signing certificate.'
  }
  $details = & "$BuildTools\aapt.exe" dump badging $apk
  if ($LASTEXITCODE -ne 0 -or $details[0] -notmatch "^package: name='org\.zlibraryno\.mobile' versionCode='(\d+)' versionName='(\d+\.\d+\.\d+)'") {
    throw 'Wrong Android application ID or version.'
  }
  $arguments += @('--android', $AndroidNotes, '--code', $Matches[1], '--version', $Matches[2])
}
Add-Type -AssemblyName System.Security
$bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Key), $null, 'CurrentUser')
try {
  [Convert]::ToBase64String($bytes) | node @arguments
  if ($LASTEXITCODE -ne 0) { throw 'Update manifest not prepared.' }
} finally { [Array]::Clear($bytes, 0, $bytes.Length) }
