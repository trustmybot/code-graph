<#
.SYNOPSIS
Installs the code-graph command on Windows from a GitHub release of trustmybot/code-graph.

.DESCRIPTION
The Windows twin of install/install.sh, with no npm or Node (docs/RELEASE.md, "The release assets"):
  irm https://github.com/trustmybot/code-graph/releases/latest/download/install.ps1 | iex
  & ([scriptblock]::Create((irm .../install.ps1))) -Dev
  & ([scriptblock]::Create((irm .../install.ps1))) -Version 0.1.0-dev.18.gh52
It downloads code-graph-win32-x64-msvc.zip and SHA256SUMS from the release, checks the zip against
its line, unpacks it into <InstallDir>\<version>\, points the junction <InstallDir>\current at that
folder and writes <InstallDir>\bin\code-graph.cmd, which runs current\code-graph.exe. It adds
<InstallDir>\bin to the user's PATH when it is not there, unless -NoModifyPath.
Runs in Windows PowerShell 5.1 and PowerShell 7.

.PARAMETER Version
Install the release tagged vX, such as 0.1.0-dev.18.gh52.

.PARAMETER Dev
Install the newest dev prerelease. With neither -Version nor -Dev, the latest stable release.

.PARAMETER InstallDir
Install into this folder (default: $env:LOCALAPPDATA\code-graph).

.PARAMETER BaseUrl
Download the release assets from <BaseUrl>/<tag>/ instead of
https://github.com/trustmybot/code-graph/releases/download.

.PARAMETER ApiUrl
Look up the latest or newest dev release at this URL instead of
https://api.github.com/repos/trustmybot/code-graph.

.PARAMETER NoModifyPath
Leave the user's PATH as it is; print the folder to add instead.

.PARAMETER Help
Print this help.
#>
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '', Justification = 'An installer run with irm | iex talks to the person at the console; its output is not data.')]
param(
  [string]$Version = '',
  [switch]$Dev,
  [string]$InstallDir = '',
  [string]$BaseUrl = 'https://github.com/trustmybot/code-graph/releases/download',
  [string]$ApiUrl = 'https://api.github.com/repos/trustmybot/code-graph',
  [switch]$NoModifyPath,
  [switch]$Help
)

$CodeGraphRepo = 'trustmybot/code-graph'
$CodeGraphTarget = 'win32-x64-msvc'

function Write-Usage {
  Write-Host @"
Install the code-graph command from a GitHub release of $CodeGraphRepo.

usage: install.ps1 [-Version X | -Dev] [-InstallDir DIR] [-BaseUrl URL] [-ApiUrl URL] [-NoModifyPath]

  -Version X       install the release tagged vX, such as 0.1.0-dev.18.gh52
  -Dev             install the newest dev prerelease
                   (with neither, the latest stable release)
  -InstallDir DIR  install into DIR\<version>, DIR\current and DIR\bin\code-graph.cmd
                   (default: `$env:LOCALAPPDATA\code-graph)
  -BaseUrl URL     download the release assets from URL/<tag>/ instead of
                   https://github.com/$CodeGraphRepo/releases/download
  -ApiUrl URL      look up the latest or newest dev release at URL instead of
                   https://api.github.com/repos/$CodeGraphRepo
  -NoModifyPath    leave the user's PATH as it is
  -Help            print this help

Supported target: $CodeGraphTarget.
"@
}

# A failure the person can act on: Install-CodeGraph's caller prints the message, never a stack.
function Exit-Install([string]$Message) {
  throw [System.InvalidOperationException]::new("install.ps1: $Message")
}

# Downloads Url to File: Invoke-WebRequest for http(s), a copy for a file:// URL (a mirror on disk,
# and the tests), which PowerShell 7's Invoke-WebRequest does not read.
function Save-Url([string]$Url, [string]$File) {
  $uri = [System.Uri]$Url
  if ($uri.IsFile) {
    if (-not (Test-Path -LiteralPath $uri.LocalPath -PathType Leaf)) { throw "no file $($uri.LocalPath)" }
    Copy-Item -LiteralPath $uri.LocalPath -Destination $File -Force
  } else {
    Invoke-WebRequest -Uri $Url -OutFile $File -UseBasicParsing
  }
}

# The JSON at Url, as objects; an array stays one array in both PowerShell 5.1 and 7.
function Get-Json([string]$Url, [string]$Scratch) {
  $file = Join-Path $Scratch 'api.json'
  Save-Url $Url $file
  $parsed = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
  return , $parsed
}

# True when the version can name a folder that is replaced whole: SemVer-like and nothing else.
function Test-VersionName([string]$Name) {
  return ($Name -cmatch '^[0-9][0-9A-Za-z.+-]*$') -and -not $Name.Contains('..')
}

# True when Folder is one of the entries of a PATH value, ignoring case and a trailing backslash.
function Test-PathEntry([string]$PathValue, [string]$Folder) {
  $want = $Folder.TrimEnd('\')
  foreach ($entry in ($PathValue -split ';')) {
    if ($entry.Trim().TrimEnd('\') -ieq $want) { return $true }
  }
  return $false
}

# Removes a junction without touching the folder it points at; anything else at Path, whole.
function Clear-CurrentLink([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if ($null -eq $item) { return }
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    [System.IO.Directory]::Delete($Path, $false)
  } else {
    Remove-Item -LiteralPath $Path -Recurse -Force
  }
}

# Appends Folder to the user's PATH in the registry. The value is read raw, so its %VAR% entries stay as
# they are, and written with the kind it had; [Environment]::GetEnvironmentVariable would expand them.
function Add-UserPathEntry([string]$Folder) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  try {
    $raw = ''
    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    if ($key.GetValueNames() -contains 'Path') {
      $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $kind = $key.GetValueKind('Path')
    }
    $value = if ($raw.Trim() -eq '') { $Folder } else { $raw.TrimEnd(';') + ";$Folder" }
    $key.SetValue('Path', $value, $kind)
  } finally {
    $key.Dispose()
  }
  # Removing a user variable that does not exist changes nothing, and tells running programs that the
  # environment changed (WM_SETTINGCHANGE). [NullString]::Value is a real null; $null would arrive as "".
  [Environment]::SetEnvironmentVariable('CODE_GRAPH_INSTALL_' + [System.Guid]::NewGuid().ToString('N'), [NullString]::Value, 'User')
}

# Puts the folder Unpacked at VersionDir, replacing an old one whole or not at all: the old folder is
# renamed to Aside first, and renamed back when the new one cannot take its place. Directory.Move is
# one rename, so a refusal leaves every file where it was.
function Move-IntoPlace([string]$Unpacked, [string]$VersionDir, [string]$Aside) {
  $replaces = Test-Path -LiteralPath $VersionDir
  if ($replaces) {
    try { [System.IO.Directory]::Move($VersionDir, $Aside) } catch {
      Exit-Install "$VersionDir is in use; close what runs code-graph from it, then run install.ps1 again; nothing was changed ($($_.Exception.Message))"
    }
  }
  try { [System.IO.Directory]::Move($Unpacked, $VersionDir) } catch {
    $reason = $_.Exception.Message
    if ($replaces) {
      try { [System.IO.Directory]::Move($Aside, $VersionDir) } catch {
        Exit-Install "could not write $VersionDir ($reason), nor put the old install back; rename $Aside to $VersionDir to restore it"
      }
    }
    Exit-Install "could not write $VersionDir ($reason); nothing was changed"
  }
}

function Install-CodeGraph {
  param(
    [string]$Version,
    [bool]$Dev,
    [string]$InstallDir,
    [string]$BaseUrl,
    [string]$ApiUrl,
    [bool]$NoModifyPath
  )
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell 5.1 draws a progress bar per downloaded chunk, which makes a download crawl.
  $ProgressPreference = 'SilentlyContinue'
  # Windows PowerShell 5.1 may not offer TLS 1.2, which GitHub requires, by default.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  if ($Version -ne '' -and $Dev) { Exit-Install '-Version and -Dev pick the release two ways; give one' }

  $os = [System.Environment]::OSVersion.Platform
  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($os -ne [System.PlatformID]::Win32NT -or $arch -ne 'AMD64') {
    Exit-Install "no code-graph build for $os $arch; the supported target is $CodeGraphTarget (on macOS and Linux, use install.sh)"
  }

  if ($InstallDir -eq '') {
    if (-not $env:LOCALAPPDATA) { Exit-Install 'no install folder: LOCALAPPDATA is not set, so give -InstallDir DIR' }
    $InstallDir = Join-Path $env:LOCALAPPDATA 'code-graph'
  }
  $BaseUrl = $BaseUrl.TrimEnd('/')
  $ApiUrl = $ApiUrl.TrimEnd('/')
  $archive = "code-graph-$CodeGraphTarget.zip"

  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("code-graph-install." + [System.Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  $staging = $null
  try {
    if ($Version -ne '') {
      $tag = "v$Version"
    } elseif ($Dev) {
      try { $releases = Get-Json "$ApiUrl/releases" $tmp } catch { Exit-Install "could not list the releases at $ApiUrl/releases" }
      $tag = ''
      foreach ($release in @($releases)) {
        if ($release.prerelease -eq $true -and $release.tag_name) { $tag = [string]$release.tag_name; break }
      }
      if ($tag -eq '') { Exit-Install "$CodeGraphRepo has no dev prerelease yet; give a version with -Version X" }
    } else {
      try { $latest = Get-Json "$ApiUrl/releases/latest" $tmp } catch {
        Exit-Install "found no stable release of code-graph at $ApiUrl/releases/latest; until the first one, install the newest dev build with -Dev, or a release with -Version X"
      }
      $tag = [string]$latest.tag_name
      if ($tag -eq '') { Exit-Install "the latest release at $ApiUrl/releases/latest names no tag; install with -Dev or -Version X instead" }
    }
    $releaseVersion = if ($tag.StartsWith('v')) { $tag.Substring(1) } else { $tag }
    if (-not (Test-VersionName $releaseVersion)) { Exit-Install "release tag $tag is not v<version>, such as v0.1.0" }

    $zip = Join-Path $tmp $archive
    $sums = Join-Path $tmp 'SHA256SUMS'
    try { Save-Url "$BaseUrl/$tag/$archive" $zip } catch { Exit-Install "could not download $BaseUrl/$tag/${archive}: is $tag a release of ${CodeGraphRepo}?" }
    try { Save-Url "$BaseUrl/$tag/SHA256SUMS" $sums } catch { Exit-Install "could not download $BaseUrl/$tag/SHA256SUMS" }

    # The archive's own line, in either of sha256sum's text and binary forms.
    $expected = $null
    foreach ($line in (Get-Content -LiteralPath $sums)) {
      if ($line -match '^([0-9a-fA-F]{64}) [ *](.+)$' -and $Matches[2].TrimEnd("`r") -ceq $archive) { $expected = $Matches[1]; break }
    }
    if ($null -eq $expected) { Exit-Install "SHA256SUMS of $tag has no line for $archive; nothing was installed" }
    $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
    if ($actual -ine $expected) { Exit-Install "$archive does not match its SHA-256 in SHA256SUMS of $tag; nothing was installed" }

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    $InstallDir = (Resolve-Path -LiteralPath $InstallDir).ProviderPath
    $bin = Join-Path $InstallDir 'bin'
    $staging = Join-Path $InstallDir (".install." + [System.Guid]::NewGuid().ToString('N'))
    try { Expand-Archive -LiteralPath $zip -DestinationPath $staging } catch { Exit-Install "could not unpack $archive; nothing was installed" }
    $unpacked = Join-Path $staging "code-graph-$CodeGraphTarget"
    if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'code-graph.exe') -PathType Leaf)) {
      Exit-Install "$archive holds no code-graph-$CodeGraphTarget\code-graph.exe; nothing was installed"
    }

    $versionDir = Join-Path $InstallDir $releaseVersion
    Move-IntoPlace $unpacked $versionDir (Join-Path $InstallDir (".old." + [System.Guid]::NewGuid().ToString('N')))
    $current = Join-Path $InstallDir 'current'
    Clear-CurrentLink $current
    New-Item -ItemType Junction -Path $current -Target $versionDir | Out-Null
    New-Item -ItemType Directory -Path $bin -Force | Out-Null
    # A cmd shim, not a symbolic link, which would need the right to create one.
    $shim = Join-Path $bin 'code-graph.cmd'
    Set-Content -LiteralPath $shim -Encoding Ascii -Value "@echo off`r`n`"%~dp0..\current\code-graph.exe`" %*`r`nexit /b %ERRORLEVEL%"

    # The folder moved aside, and any an earlier run left. What a running code-graph still holds stays
    # until a later install.
    Get-ChildItem -LiteralPath $InstallDir -Directory -Force -Filter '.old.*' |
      Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

    Write-Host "Installed code-graph $releaseVersion ($CodeGraphTarget) into $versionDir"
    Write-Host "Wrote $shim"
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($null -eq $userPath) { $userPath = '' }
    if (Test-PathEntry $userPath $bin) {
      Write-Host "$bin is already on your user PATH"
    } elseif ($NoModifyPath) {
      Write-Host "$bin is not on your user PATH; add it to use code-graph from any terminal"
    } else {
      Add-UserPathEntry $bin
      if (-not (Test-PathEntry $env:Path $bin)) { $env:Path = "$env:Path;$bin" }
      Write-Host "Added $bin to your user PATH; open a new terminal to use code-graph there"
    }
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    if ($null -ne $staging) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

if ($Help) {
  Write-Usage
  return
}
try {
  Install-CodeGraph -Version $Version -Dev $Dev.IsPresent -InstallDir $InstallDir -BaseUrl $BaseUrl -ApiUrl $ApiUrl -NoModifyPath $NoModifyPath.IsPresent
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  # Run as a file, exit non-zero; run with irm | iex, the person's own PowerShell must stay open.
  if ($PSCommandPath) { exit 1 }
}
