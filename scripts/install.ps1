# loadout installer for Windows (PowerShell 5.1 compatible).
#   powershell -ExecutionPolicy Bypass -File install.ps1 [-NoModifyPath] [-NoSetup]
# Environment: LOADOUT_VERSION (default: latest), LOADOUT_INSTALL_DIR (default: %LOCALAPPDATA%\loadout\bin),
#              LOADOUT_BASE_URL (default: the GitHub release downloads), HTTPS_PROXY.
param([switch]$NoModifyPath, [switch]$NoSetup)
$ErrorActionPreference = 'Stop'

$base = if ($env:LOADOUT_BASE_URL) { $env:LOADOUT_BASE_URL } else { 'https://github.com/AdithyaK3106/loadout/releases' }
$version = if ($env:LOADOUT_VERSION) { $env:LOADOUT_VERSION } else { 'latest' }
$dir = if ($env:LOADOUT_INSTALL_DIR) { $env:LOADOUT_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'loadout\bin' }

function Fail($msg) { [Console]::Error.WriteLine("loadout install: $msg"); exit 1 }

$arch = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
switch ($arch) {
  'AMD64' { $target = 'windows-x64' }
  'ARM64' { $target = 'windows-arm64' }
  default { Fail "unsupported CPU $arch" }
}
# Old CPUs without AVX2 need the baseline build (PF_AVX2_INSTRUCTIONS_AVAILABLE = 40); any trouble asking keeps the normal build.
if ($target -eq 'windows-x64') {
  try {
    Add-Type -Namespace Loadout -Name Cpu -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(uint f);'
    if (-not [Loadout.Cpu]::IsProcessorFeaturePresent(40)) { $target = 'windows-x64-baseline' }
  } catch { }
}
$name = "loadout-$target.exe"
$url = if ($version -eq 'latest') { "$base/latest/download" } else { "$base/download/$version" }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("loadout-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $ProgressPreference = 'SilentlyContinue' # Windows PowerShell 5.1 downloads crawl while it draws the progress bar
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  Write-Host "downloading $name ($version)"
  $binFile = Join-Path $tmp $name
  $sumsFile = Join-Path $tmp 'SHA256SUMS'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$url/$name" -OutFile $binFile
    Invoke-WebRequest -UseBasicParsing -Uri "$url/SHA256SUMS" -OutFile $sumsFile
  } catch { Fail "download failed: $($_.Exception.Message)" }

  $want = $null
  foreach ($line in Get-Content $sumsFile) {
    $parts = $line -split '\s+', 2
    if ($parts.Count -eq 2 -and ($parts[1].TrimStart('*') -eq $name)) { $want = $parts[0].ToLower(); break }
  }
  if (-not $want) { Fail "SHA256SUMS has no entry for $name" }
  # .NET directly: the Get-FileHash module is not always loadable (restricted environments, minimal PSModulePath).
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $got = ([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($binFile))) -replace '-', '').ToLower() } finally { $sha.Dispose() }
  if ($got -ne $want) { Fail "checksum mismatch for $name (expected $want, got $got); nothing was installed" }
  Write-Host 'checksum ok'

  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $dest = Join-Path $dir 'loadout.exe'
  # A running loadout.exe cannot be overwritten but can be renamed.
  if (Test-Path $dest) { Move-Item -Force $dest "$dest.old" }
  Move-Item -Force $binFile $dest
  Remove-Item -Force -ErrorAction SilentlyContinue "$dest.old"
  Write-Host "installed $dest"

  # Read and write the registry value itself: GetEnvironmentVariable expands %VARS% and SetEnvironmentVariable then stores the expanded text as plain REG_SZ.
  $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  try {
    $userPath = [string]$envKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if (($userPath -split ';') -notcontains $dir) {
      if (-not $NoModifyPath) {
        $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        try { $kind = $envKey.GetValueKind('Path') } catch { }
        $envKey.SetValue('Path', ($userPath.TrimEnd(';') + ';' + $dir).TrimStart(';'), $kind)
        # Tells running programs (Explorer) that the environment changed.
        [Environment]::SetEnvironmentVariable('LOADOUT_PATH_NOTIFY', $null, 'User')
        Write-Host "added $dir to your user PATH; open a new terminal"
      } else { Write-Host "add $dir to your PATH to run 'loadout'" }
    }
  } finally { $envKey.Close() }

  if (-not $NoSetup) {
    & $dest install
    if ($LASTEXITCODE -ne 0) { Fail "the binary is installed but 'loadout install' failed; run it again to see why" }
    Write-Host 'next: loadout library sync; loadout registry build; then restart Claude Code'
  }
} finally {
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmp
}
