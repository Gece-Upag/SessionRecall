param(
  [string]$DesktopExe = $(if ($env:DSH_DESKTOP_EXE) { $env:DSH_DESKTOP_EXE } else { '' })
)

$ErrorActionPreference = 'Stop'

if (-not $DesktopExe) {
  throw 'Pass -DesktopExe <absolute path to DeepSeek Harness.exe> or set DSH_DESKTOP_EXE.'
}
$repo = Split-Path -Parent $PSScriptRoot
$exe = (Resolve-Path -LiteralPath $DesktopExe).Path
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('sessionrecall-desktop-' + [guid]::NewGuid().ToString('N'))
$homePath = Join-Path $scratch 'dsh'
$userData = Join-Path $scratch 'electron'
$result = Join-Path $scratch 'result.json'
$diagnostic = Join-Path $scratch 'desktop-error.txt'
$project = Join-Path $scratch 'project'
New-Item -ItemType Directory -Path $homePath, $userData, $project | Out-Null
$entry = (Resolve-Path -LiteralPath (Join-Path $repo 'dist/dsh-adapter/index.js')).Path.Replace('\', '/').Replace("'", "''")
$probe = (Join-Path $repo 'scripts/fixtures/desktop.mjs').Replace('\', '/').Replace("'", "''")
$fixture = (Join-Path $repo 'scripts/fixtures/host.mjs').Replace('\', '/').Replace("'", "''")
@"
- id: session-log-deepseek
  config:
    enabled: false
- insert:
    - id: session-recall
      name: '$entry'
    - id: sessionrecall-model-fixture
      name: '$fixture'
    - id: sessionrecall-desktop-fixture
      name: '$probe'
"@ | Set-Content -LiteralPath (Join-Path $homePath 'cordis.patch.yml') -Encoding utf8

$settings = @{
    DSH_HOME = $homePath
    DSH_DESKTOP_DIAGNOSTIC_FILE = $diagnostic
    SESSIONRECALL_DATA_DIR = (Join-Path $scratch 'memory')
    SESSIONRECALL_DESKTOP_WORKSPACE = $project
    SESSIONRECALL_DESKTOP_RESULT = $result
    SESSIONRECALL_FIXTURE_SPILL = '0'
    DEEPSEEK_API_KEY = $null
}
$original = @{}
$desktop = $null
try {
    foreach ($name in $settings.Keys) {
        $original[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $settings[$name], 'Process')
    }
    node (Join-Path $repo 'dist/admin.js') project-add fixture $project | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Desktop fixture project registration failed' }
    node (Join-Path $repo 'dist/admin.js') task-add fixture fixture | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Desktop fixture task registration failed' }
    $desktop = Start-Process -FilePath $exe -ArgumentList ('--user-data-dir="' + $userData + '"') -WindowStyle Hidden -PassThru
    for ($i = 0; $i -lt 80 -and -not (Test-Path -LiteralPath $result); $i++) {
        if ($desktop.HasExited) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not (Test-Path -LiteralPath $result)) {
        if (Test-Path -LiteralPath $diagnostic) { Get-Content -LiteralPath $diagnostic }
        throw "No isolated Desktop result. Diagnostics are in $scratch"
    }
    $loaded = Get-Content -LiteralPath $result -Raw -Encoding utf8 | ConvertFrom-Json
    if ($loaded.error) { throw "$($loaded.error)`nResult is in $result" }
    if ($loaded.tools.Count -ne 13 -or -not $loaded.sqlite -or -not $loaded.observeSession -or
        $loaded.continuity.done -ne 'Computed 314160' -or $loaded.continuity.source -eq $loaded.continuity.recipient) {
        throw "Desktop integration assertions failed. Result is in $result"
    }
    $loaded | ConvertTo-Json -Depth 5
} finally {
    if ($desktop -and -not $desktop.HasExited) {
        if (-not $desktop.CloseMainWindow() -or -not $desktop.WaitForExit(2500)) {
            Stop-Process -InputObject $desktop -ErrorAction SilentlyContinue
        }
    }
    foreach ($name in $original.Keys) { [Environment]::SetEnvironmentVariable($name, $original[$name], 'Process') }
}
