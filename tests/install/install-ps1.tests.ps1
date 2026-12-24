# install/install.ps1 run against fixture releases on disk, on Windows (release.yml's install-windows
# job runs it in PowerShell 7 and in Windows PowerShell 5.1). A plain script, no test module: each
# case runs install.ps1 in a child process of the PowerShell running this file, with -BaseUrl a
# file:/// folder holding <tag>/code-graph-win32-x64-msvc.zip and <tag>/SHA256SUMS, and -ApiUrl a
# file:/// folder standing in for the GitHub API. The fixture's code-graph.exe is a copy of cmd.exe,
# so `code-graph.cmd /c echo X` printing X shows the shim runs the installed binary with its
# arguments. Exits 1 when any case fails.
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '', Justification = 'A test script reporting to the CI log.')]
param()

$ErrorActionPreference = 'Continue'
$Script = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\install\install.ps1')).ProviderPath
$Shell = (Get-Process -Id $PID).Path
$Target = 'win32-x64-msvc'
$Archive = "code-graph-$Target.zip"
$Root = Join-Path ([System.IO.Path]::GetTempPath()) ("install-ps1-tests." + [System.Guid]::NewGuid().ToString('N'))
$Failures = New-Object System.Collections.Generic.List[string]
$Cases = 0

Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-FileUrl([string]$Path) { ([System.Uri](Resolve-Path -LiteralPath $Path).ProviderPath).AbsoluteUri }

# A zip like the release's: one top folder code-graph-<target>\ holding code-graph.exe.
function New-FixtureZip([string]$Path) {
  $stage = Join-Path $Root ("stage." + [System.Guid]::NewGuid().ToString('N'))
  $top = Join-Path $stage "code-graph-$Target"
  New-Item -ItemType Directory -Path $top -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32\cmd.exe') -Destination (Join-Path $top 'code-graph.exe')
  [System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $Path, [System.IO.Compression.CompressionLevel]::Optimal, $false)
  Remove-Item -LiteralPath $stage -Recurse -Force
}

function Get-Sha256([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }

# A release folder <base>\<tag>\ with the zip and SHA256SUMS, as `sha256sum` writes it: by default
# the zip's true line; -Tamper changes the zip after its sum is written; -NoLine leaves its line out.
function New-Release([string]$Tag, [switch]$Tamper, [switch]$NoLine) {
  $folder = Join-Path $Base $Tag
  New-Item -ItemType Directory -Path $folder -Force | Out-Null
  $zip = Join-Path $folder $Archive
  New-FixtureZip $zip
  $lines = @(('0' * 64) + '  install.sh')
  if (-not $NoLine) { $lines += "$(Get-Sha256 $zip)  $Archive" }
  [System.IO.File]::WriteAllText((Join-Path $folder 'SHA256SUMS'), (($lines -join "`n") + "`n"))
  if ($Tamper) { [System.IO.File]::AppendAllText($zip, 'tampered') }
}

# A stand-in for the GitHub API at <root>\api-<name>\: each key of Files is a path under it.
function New-Api([string]$Name, [hashtable]$Files) {
  $folder = Join-Path $Root "api-$Name"
  New-Item -ItemType Directory -Path $folder -Force | Out-Null
  foreach ($key in $Files.Keys) {
    $file = Join-Path $folder $key
    New-Item -ItemType Directory -Path (Split-Path $file) -Force | Out-Null
    [System.IO.File]::WriteAllText($file, $Files[$key])
  }
  return Get-FileUrl $folder
}

# The process environment as a case-insensitive table, like Windows' own variable names.
function Get-ProcessEnvironment {
  $table = @{}
  foreach ($entry in [Environment]::GetEnvironmentVariables('Process').GetEnumerator()) { $table[[string]$entry.Key] = [string]$entry.Value }
  return $table
}

# Makes the process environment exactly Table: a variable not in it, or null in it, is removed. PowerShell
# passes $null to a .NET string parameter as "", and from .NET 9 (PowerShell 7.5) on, an empty value sets
# a variable to "" instead of removing it, so a removal passes [NullString]::Value, a real null.
function Set-ProcessEnvironment([hashtable]$Table) {
  foreach ($name in @((Get-ProcessEnvironment).Keys)) {
    if ($null -eq $Table[$name]) { [Environment]::SetEnvironmentVariable($name, [NullString]::Value, 'Process') }
  }
  foreach ($name in $Table.Keys) {
    if ($null -ne $Table[$name] -and [Environment]::GetEnvironmentVariable($name, 'Process') -cne $Table[$name]) {
      [Environment]::SetEnvironmentVariable($name, $Table[$name], 'Process')
    }
  }
}

# Runs install.ps1 with Arguments in a child PowerShell; returns its exit code and its output, both
# streams. The child gets this script's starting environment with Environment's changes (a null value
# unsets the variable), never an earlier case's leftovers; afterwards the process environment is put back
# exactly as it was.
function Invoke-Installer([string[]]$Arguments, [hashtable]$Environment = @{}) {
  $before = Get-ProcessEnvironment
  $child = $StartEnvironment.Clone()
  foreach ($key in $Environment.Keys) { $child[$key] = $Environment[$key] }
  try {
    Set-ProcessEnvironment $child
    $output = & $Shell -NoProfile -ExecutionPolicy Bypass -File $Script @Arguments 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
  } finally {
    Set-ProcessEnvironment $before
  }
  return [pscustomobject]@{ Code = $code; Output = ($output -join "`n") }
}

function New-InstallDir { Join-Path $Root ("home." + [System.Guid]::NewGuid().ToString('N')) }

function Test-Case([string]$Name, [scriptblock]$Body) {
  $script:Cases++
  try {
    & $Body
    Write-Host "ok   $Name"
  } catch {
    $Failures.Add("$Name`n       $($_.Exception.Message)")
    Write-Host "FAIL $Name`n       $($_.Exception.Message)"
  }
}

function Assert([bool]$Condition, [string]$Message) { if (-not $Condition) { throw $Message } }

# The installed exe runs through current\.
function Assert-CurrentRuns([string]$Dir) {
  $ran = (& (Join-Path $Dir 'current\code-graph.exe') /c echo fixture-ran-ok) -join "`n"
  Assert ($ran.Trim() -eq 'fixture-ran-ok') "current\code-graph.exe printed '$ran'"
}

# The names of the staging and moved-aside folders in Dir.
function Get-Leftover([string]$Dir) {
  return (@(Get-ChildItem -LiteralPath $Dir -Force | Where-Object { $_.Name -like '.*' } | ForEach-Object { $_.Name }) -join ', ')
}

# The user PATH as the registry holds it: its unexpanded text and its kind; both null when there is none.
function Get-RawUserPath {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  try {
    if ($key.GetValueNames() -notcontains 'Path') { return [pscustomobject]@{ Value = $null; Kind = $null } }
    return [pscustomobject]@{
      Value = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      Kind = $key.GetValueKind('Path')
    }
  } finally {
    $key.Dispose()
  }
}

# Makes the user PATH exactly Path, an object as Get-RawUserPath returns.
function Set-RawUserPath($Path) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  try {
    if ($null -eq $Path.Kind) { $key.DeleteValue('Path', $false) } else { $key.SetValue('Path', $Path.Value, $Path.Kind) }
  } finally {
    $key.Dispose()
  }
}

# Nothing installed: no version folder, no current, no shim.
function Assert-NothingInstalled([string]$Dir, [string]$Version) {
  Assert (-not (Test-Path -LiteralPath (Join-Path $Dir $Version))) "a version folder $Version was left in $Dir"
  Assert (-not (Test-Path -LiteralPath (Join-Path $Dir 'current'))) "a current link was left in $Dir"
  Assert (-not (Test-Path -LiteralPath (Join-Path $Dir 'bin\code-graph.cmd'))) "a shim was left in $Dir"
}

New-Item -ItemType Directory -Path $Root -Force | Out-Null
$Base = Join-Path $Root 'releases'
New-Release 'v1.2.3'
New-Release 'v2.0.0-dev.2'
New-Release 'v6.6.6' -Tamper
New-Release 'v7.7.7' -NoLine
$BaseUrl = Get-FileUrl $Base
$NoApi = Get-FileUrl (New-Item -ItemType Directory -Path (Join-Path $Root 'api-none') -Force).FullName
$UserPath = Get-RawUserPath
$StartEnvironment = Get-ProcessEnvironment

try {
  Test-Case 'installs -Version into <dir>\<version>, links current to it, and code-graph.cmd runs the binary with its arguments' {
    $dir = New-InstallDir
    $run = Invoke-Installer @('-Version', '1.2.3', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
    Assert ($run.Code -eq 0) "exit code $($run.Code): $($run.Output)"
    Assert (Test-Path -LiteralPath (Join-Path $dir '1.2.3\code-graph.exe') -PathType Leaf) 'no 1.2.3\code-graph.exe'
    $current = Get-Item -LiteralPath (Join-Path $dir 'current') -Force
    Assert ([bool]($current.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) 'current is not a junction'
    Assert (Test-Path -LiteralPath (Join-Path $dir 'current\code-graph.exe') -PathType Leaf) 'current\code-graph.exe does not resolve'
    $ran = (& (Join-Path $dir 'bin\code-graph.cmd') /c echo fixture-ran-ok) -join "`n"
    Assert ($LASTEXITCODE -eq 0) "code-graph.cmd exited $LASTEXITCODE"
    Assert ($ran.Trim() -eq 'fixture-ran-ok') "code-graph.cmd printed '$ran'"
    Assert ($run.Output -match 'Installed code-graph 1\.2\.3 \(win32-x64-msvc\)') "no install message: $($run.Output)"
    Assert ($run.Output -match 'is not on your user PATH') "no PATH hint under -NoModifyPath: $($run.Output)"
  }

  Test-Case 'installing a version again replaces its folder whole' {
    $dir = New-InstallDir
    $arguments = @('-Version', '1.2.3', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
    Assert ((Invoke-Installer $arguments).Code -eq 0) 'the first install failed'
    Set-Content -LiteralPath (Join-Path $dir '1.2.3\stray.txt') -Value 'stray'
    $run = Invoke-Installer $arguments
    Assert ($run.Code -eq 0) "exit code $($run.Code): $($run.Output)"
    Assert (-not (Test-Path -LiteralPath (Join-Path $dir '1.2.3\stray.txt'))) 'a file of the old folder stayed'
    Assert (Test-Path -LiteralPath (Join-Path $dir 'current\code-graph.exe') -PathType Leaf) 'current\code-graph.exe does not resolve'
  }

  # Windows may allow or refuse the rename of a folder whose exe runs, so either outcome passes when it is whole.
  Test-Case 'installing a version again while its exe runs succeeds whole or changes nothing' {
    $dir = New-InstallDir
    $arguments = @('-Version', '1.2.3', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
    Assert ((Invoke-Installer $arguments).Code -eq 0) 'the first install failed'
    $stray = Join-Path $dir '1.2.3\stray.txt'
    Set-Content -LiteralPath $stray -Value 'stray'
    # The fixture is cmd.exe: /k keeps it running until it is stopped.
    $running = Start-Process -FilePath (Join-Path $dir 'current\code-graph.exe') -ArgumentList '/k' -WindowStyle Hidden -PassThru
    try {
      Start-Sleep -Seconds 1
      Assert (-not $running.HasExited) 'the fixture exe did not stay running'
      $run = Invoke-Installer $arguments
      Assert (-not $running.HasExited) 'the fixture exe stopped during the install'
      if ($run.Code -eq 0) {
        Assert (-not (Test-Path -LiteralPath $stray)) 'exit code 0, but a file of the old folder stayed'
      } else {
        Assert ($run.Output -match '1\.2\.3 is in use; close what runs code-graph') "no in-use message: $($run.Output)"
        Assert (Test-Path -LiteralPath $stray) 'the refused install deleted a file of the old folder'
        Assert ((Get-Leftover $dir) -eq '') "the refused install left $(Get-Leftover $dir)"
      }
      Assert-CurrentRuns $dir
    } finally {
      if (-not $running.HasExited) { $running.Kill() }
      $running.WaitForExit()
    }
    $run = Invoke-Installer $arguments
    Assert ($run.Code -eq 0) "exit code $($run.Code) once the exe stopped: $($run.Output)"
    Assert ((Get-Leftover $dir) -eq '') "left once the exe stopped: $(Get-Leftover $dir)"
    Assert-CurrentRuns $dir
  }

  Test-Case 'installing a version again while a file of it is held open changes nothing; the next install removes leftovers' {
    $dir = New-InstallDir
    $arguments = @('-Version', '1.2.3', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
    Assert ((Invoke-Installer $arguments).Code -eq 0) 'the first install failed'
    $held = Join-Path $dir '1.2.3\held.node'
    Set-Content -LiteralPath $held -Value 'held'
    $handle = [System.IO.File]::Open($held, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
    try { $run = Invoke-Installer $arguments } finally { $handle.Dispose() }
    Assert ($run.Code -ne 0) "exit code 0: $($run.Output)"
    Assert ($run.Output -match '1\.2\.3 is in use; close what runs code-graph') "no in-use message: $($run.Output)"
    Assert (Test-Path -LiteralPath $held) 'the held file is gone'
    Assert ((Get-Leftover $dir) -eq '') "the refused install left $(Get-Leftover $dir)"
    Assert-CurrentRuns $dir

    New-Item -ItemType Directory -Path (Join-Path $dir '.old.earlier') | Out-Null
    Set-Content -LiteralPath (Join-Path $dir '.old.earlier\code-graph.exe') -Value 'old'
    $run = Invoke-Installer $arguments
    Assert ($run.Code -eq 0) "exit code $($run.Code): $($run.Output)"
    Assert (-not (Test-Path -LiteralPath $held)) 'a file of the old folder stayed'
    Assert ((Get-Leftover $dir) -eq '') "the install left $(Get-Leftover $dir)"
    Assert-CurrentRuns $dir
  }

  Test-Case 'a zip that does not match SHA256SUMS exits non-zero and installs nothing' {
    $dir = New-InstallDir
    $run = Invoke-Installer @('-Version', '6.6.6', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
    Assert ($run.Code -ne 0) "exit code 0: $($run.Output)"
    Assert ($run.Output -match 'does not match its SHA-256') "no mismatch message: $($run.Output)"
    Assert-NothingInstalled $dir '6.6.6'
  }

  Test-Case 'a SHA256SUMS without the zip''s line exits non-zero and installs nothing' {
    $dir = New-InstallDir
    $run = Invoke-Installer @('-Version', '7.7.7', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
    Assert ($run.Code -ne 0) "exit code 0: $($run.Output)"
    Assert ($run.Output -match "has no line for $([regex]::Escape($Archive))") "no missing-line message: $($run.Output)"
    Assert-NothingInstalled $dir '7.7.7'
  }

  Test-Case '-Dev installs the newest prerelease the API lists' {
    $api = New-Api 'dev' @{ 'releases' = '[{"tag_name":"v2.0.0-dev.2","prerelease":true},{"tag_name":"v1.2.3","prerelease":false},{"tag_name":"v2.0.0-dev.1","prerelease":true}]' }
    $dir = New-InstallDir
    $run = Invoke-Installer @('-Dev', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $api, '-NoModifyPath')
    Assert ($run.Code -eq 0) "exit code $($run.Code): $($run.Output)"
    Assert (Test-Path -LiteralPath (Join-Path $dir '2.0.0-dev.2\code-graph.exe') -PathType Leaf) 'no 2.0.0-dev.2\code-graph.exe'
  }

  Test-Case '-Dev with no prerelease exits non-zero naming -Version' {
    $api = New-Api 'stable-only' @{ 'releases' = '[{"tag_name":"v1.2.3","prerelease":false}]' }
    $run = Invoke-Installer @('-Dev', '-InstallDir', (New-InstallDir), '-BaseUrl', $BaseUrl, '-ApiUrl', $api, '-NoModifyPath')
    Assert ($run.Code -ne 0) "exit code 0: $($run.Output)"
    Assert ($run.Output -match 'no dev prerelease yet; give a version with -Version X') "no message naming -Version: $($run.Output)"
  }

  Test-Case 'with neither -Version nor -Dev, installs the API''s latest release' {
    $api = New-Api 'latest' @{ 'releases\latest' = '{"tag_name":"v1.2.3","prerelease":false}' }
    $dir = New-InstallDir
    $run = Invoke-Installer @('-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $api, '-NoModifyPath')
    Assert ($run.Code -eq 0) "exit code $($run.Code): $($run.Output)"
    Assert (Test-Path -LiteralPath (Join-Path $dir '1.2.3\code-graph.exe') -PathType Leaf) 'no 1.2.3\code-graph.exe'
  }

  Test-Case 'with no stable release, the default exits non-zero naming -Dev and installs nothing' {
    $dir = New-InstallDir
    $run = Invoke-Installer @('-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
    Assert ($run.Code -ne 0) "exit code 0: $($run.Output)"
    Assert ($run.Output -match 'found no stable release of code-graph') "no message: $($run.Output)"
    Assert ($run.Output -match 'install the newest dev build with -Dev') "the message names no -Dev: $($run.Output)"
    Assert (-not (Test-Path -LiteralPath $dir)) 'the install folder was made'
  }

  Test-Case '-Version and -Dev together exit non-zero' {
    $run = Invoke-Installer @('-Version', '1.2.3', '-Dev', '-InstallDir', (New-InstallDir), '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
    Assert ($run.Code -ne 0) "exit code 0: $($run.Output)"
    Assert ($run.Output -match '-Version and -Dev pick the release two ways') "no message: $($run.Output)"
  }

  Test-Case 'a version that is not a plain version name exits non-zero' {
    foreach ($bad in @('..\x', 'x1.0', '1..0', '1.0/x')) {
      $run = Invoke-Installer @('-Version', $bad, '-InstallDir', (New-InstallDir), '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath')
      Assert ($run.Code -ne 0) "exit code 0 for $bad"
      Assert ($run.Output -match 'is not v<version>') "no message for ${bad}: $($run.Output)"
    }
  }

  Test-Case 'a machine that is not x64 is refused, naming win32-x64-msvc' {
    $before = Get-ProcessEnvironment
    $run = Invoke-Installer @('-Version', '1.2.3', '-InstallDir', (New-InstallDir), '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi, '-NoModifyPath') @{ PROCESSOR_ARCHITECTURE = 'ARM64'; PROCESSOR_ARCHITEW6432 = $null }
    Assert ($run.Code -ne 0) "exit code 0: $($run.Output)"
    Assert ($run.Output -match 'no code-graph build for Win32NT ARM64;') "the child did not see ARM64: $($run.Output)"
    Assert ($run.Output -match 'the supported target is win32-x64-msvc') "no message naming the target: $($run.Output)"
    $after = Get-ProcessEnvironment
    $changed = @(@($before.Keys) + @($after.Keys) | Sort-Object -Unique | Where-Object { $before[$_] -cne $after[$_] })
    Assert ($changed.Count -eq 0) "the case left the process environment changed: $($changed -join ', ')"
  }

  Test-Case 'without -NoModifyPath, adds <dir>\bin to the user PATH once' {
    $dir = New-InstallDir
    $arguments = @('-Version', '1.2.3', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi)
    $first = Invoke-Installer $arguments
    Assert ($first.Code -eq 0) "exit code $($first.Code): $($first.Output)"
    Assert ($first.Output -match 'Added .* to your user PATH') "no message: $($first.Output)"
    $second = Invoke-Installer $arguments
    Assert ($second.Code -eq 0) "exit code $($second.Code): $($second.Output)"
    Assert ($second.Output -match 'is already on your user PATH') "no message: $($second.Output)"
    $bin = Join-Path $dir 'bin'
    $entries = @(([Environment]::GetEnvironmentVariable('Path', 'User') -split ';') | Where-Object { $_ -ieq $bin })
    Assert ($entries.Count -eq 1) "the user PATH holds $bin $($entries.Count) times"
  }

  Test-Case 'adding to the user PATH keeps its %VAR% entries unexpanded and its registry kind' {
    $entries = '%USERPROFILE%\code-graph-test;C:\code-graph-test'
    $expandString = [Microsoft.Win32.RegistryValueKind]::ExpandString
    $string = [Microsoft.Win32.RegistryValueKind]::String
    foreach ($case in @(
        @{ Name = 'a REG_EXPAND_SZ PATH'; Value = $entries; Kind = $expandString; Want = "$entries;"; WantKind = $expandString },
        @{ Name = 'a REG_SZ PATH'; Value = $entries; Kind = $string; Want = "$entries;"; WantKind = $string },
        @{ Name = 'no PATH'; Value = $null; Kind = $null; Want = ''; WantKind = $expandString })) {
      Set-RawUserPath $case
      $dir = New-InstallDir
      $run = Invoke-Installer @('-Version', '1.2.3', '-InstallDir', $dir, '-BaseUrl', $BaseUrl, '-ApiUrl', $NoApi)
      Assert ($run.Code -eq 0) "$($case.Name): exit code $($run.Code): $($run.Output)"
      $want = $case.Want + (Join-Path $dir 'bin')
      $after = Get-RawUserPath
      Assert ($after.Value -ceq $want) "$($case.Name): the user PATH became '$($after.Value)', not '$want'"
      Assert ($after.Kind -eq $case.WantKind) "$($case.Name): the kind became $($after.Kind), not $($case.WantKind)"
    }
  }

  Test-Case '-Help prints the usage and exits zero' {
    $run = Invoke-Installer @('-Help')
    Assert ($run.Code -eq 0) "exit code $($run.Code)"
    Assert ($run.Output -match 'usage: install.ps1') "no usage: $($run.Output)"
  }
} finally {
  Set-RawUserPath $UserPath
  Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "$($Cases - $Failures.Count) of $Cases cases passed in $($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)"
if ($Failures.Count -gt 0) { exit 1 }
exit 0
