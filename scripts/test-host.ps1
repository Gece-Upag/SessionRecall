param([switch]$Spill)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $repo
$dshHomeBefore = $env:DSH_HOME
$dataBefore = $env:SESSIONRECALL_DATA_DIR
$phaseBefore = $env:SESSIONRECALL_FIXTURE_PHASE
$modeBefore = $env:SESSIONRECALL_FIXTURE_SPILL
$spillBefore = $env:SESSIONRECALL_SPILL_ROOT
$keyBefore = $env:DEEPSEEK_API_KEY
try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
    $scratch = Join-Path ([IO.Path]::GetTempPath()) ('sessionrecall-host-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $scratch | Out-Null
    $env:DSH_HOME = Join-Path $scratch 'dsh'
    $env:SESSIONRECALL_DATA_DIR = Join-Path $scratch 'memory'
    $env:DEEPSEEK_API_KEY = $null
    $env:SESSIONRECALL_FIXTURE_SPILL = if ($Spill) { '1' } else { '0' }
    $env:SESSIONRECALL_SPILL_ROOT = Join-Path $scratch 'spill'
    $spillRoot = $env:SESSIONRECALL_SPILL_ROOT.Replace('\', '/').Replace("'", "''")
    $project = Join-Path $scratch 'project'
    New-Item -ItemType Directory -Path $project | Out-Null
    node (Join-Path $repo 'dist/admin.js') project-add fixture $project | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Fixture project registration failed' }
    node (Join-Path $repo 'dist/admin.js') task-add fixture fixture | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Fixture task registration failed' }
    $bundle = (Join-Path $repo 'dist/dsh-adapter/index.js').Replace('\', '/').Replace("'", "''")
    $fixture = (Join-Path $repo 'scripts/fixtures/host.mjs').Replace('\', '/').Replace("'", "''")
    $patch = Join-Path $scratch 'cordis-fixture.yml'
    $spillBudget = if ($Spill) { 4500 } else { 12500 }
    @"
- id: session-log-deepseek
  config:
    enabled: false
- id: spill-local
  config:
    root: '$spillRoot'
- id: spill-policy
  config:
    maxInlineTokens: $spillBudget
- insert:
    - id: session-recall
      name: '$bundle'
    - id: sessionrecall-fixture
      name: '$fixture'
"@ | Set-Content -LiteralPath $patch -Encoding utf8
    Push-Location -LiteralPath $project
    try {
        $sessions = @{}
        foreach ($phase in 'A', 'B', 'C') {
            $env:SESSIONRECALL_FIXTURE_PHASE = $phase
            $output = dsh headless --patch $patch --permission-mode read-only --approval-policy never --json 'resume task fixture'
            $output | Set-Content -LiteralPath (Join-Path $scratch "$phase.jsonl") -Encoding utf8
            if ($LASTEXITCODE -ne 0) { throw "DSH fixture $phase failed. Trace is in $scratch" }
            $records = @($output | ForEach-Object { ConvertFrom-Json -InputObject $_ })
            $final = $records[-1]
            if ($final.type -ne 'final' -or $final.reason.kind -ne 'completed') { throw "Unexpected terminal event for $phase" }
            $sessions[$phase] = $final.text | ConvertFrom-Json
            $sessions[$phase] | Add-Member -NotePropertyName invokedSessionId -NotePropertyValue $final.sessionId
        }
        if ($sessions.A.sourceSessionId -eq $sessions.B.sourceSessionId -or
            $sessions.C.invokedSessionId -in $sessions.A.invokedSessionId, $sessions.B.invokedSessionId -or
            $sessions.C.done -ne 'Computed 314160' -or $sessions.C.parentRevisionId -ne $sessions.A.revisionId) {
            throw 'The fresh-session continuity assertions failed'
        }
        [pscustomobject]@{ status = 'passed'; sessions = $sessions; traces = $scratch } | ConvertTo-Json -Depth 8
    } finally {
        Pop-Location
    }
} finally {
    $env:DSH_HOME = $dshHomeBefore
    $env:SESSIONRECALL_DATA_DIR = $dataBefore
    $env:SESSIONRECALL_FIXTURE_PHASE = $phaseBefore
    $env:SESSIONRECALL_FIXTURE_SPILL = $modeBefore
    $env:SESSIONRECALL_SPILL_ROOT = $spillBefore
    $env:DEEPSEEK_API_KEY = $keyBefore
    Pop-Location
}
