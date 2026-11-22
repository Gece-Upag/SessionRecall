#Requires -Version 5.1
<#
.SYNOPSIS
  Toggle SessionRecall on or off inside one DSH profile.

.DESCRIPTION
  Only edits that profile's own cordis.patch.yml: a marked patch block is
  appended (Off) or removed (On). It never touches node_modules, package.json,
  or any other profile, so the Desktop profile keeps working unchanged.
  The plugin stays installed as a link: dependency; this is a loader-level switch.

.EXAMPLE
  .\sessionrecall-toggle.ps1 -Action Off
  .\sessionrecall-toggle.ps1 -Action On
  .\sessionrecall-toggle.ps1 -Action Status
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('On', 'Off', 'Status')][string]$Action,
  [string]$Profile = 'dsh-tui',
  [string]$DshHome = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { throw 'DSH_HOME is not set; pass -DshHome explicitly.' })
)

$ErrorActionPreference = 'Stop'

$profileDir = Join-Path $DshHome "profiles\$Profile"
$patchFile = Join-Path $profileDir 'cordis.patch.yml'
$beginMarker = '# >>> sessionrecall-toggle (managed)'
$endMarker = '# <<< sessionrecall-toggle'

if (-not (Test-Path $patchFile)) {
  throw "profile patch file not found: $patchFile"
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
$text = [System.IO.File]::ReadAllText($patchFile)
$hasBlock = $text.Contains($beginMarker)

function Write-Result([string]$state, [string]$detail) {
  [pscustomobject]@{
    Profile = $Profile
    File = $patchFile
    State = $state
    Detail = $detail
  } | Format-List
}

switch ($Action) {
  'Status' {
    if ($hasBlock) {
      Write-Result 'Off' 'SessionRecall is disabled in this profile (managed block present).'
    }
    else {
      Write-Result 'On' 'SessionRecall is enabled in this profile (no managed block).'
    }
  }

  'Off' {
    if ($hasBlock) {
      Write-Result 'Off' 'Already disabled; nothing changed.'
      break
    }
    $block = "$beginMarker`n- id: session-recall`n  disabled: true`n$endMarker`n"
    if (-not $text.EndsWith("`n")) { $text += "`n" }
    [System.IO.File]::WriteAllText($patchFile, $text + $block, $utf8)
    Write-Result 'Off' 'Appended the disable patch. Takes effect on the next session start (or hot reload if supported).'
  }

  'On' {
    if (-not $hasBlock) {
      Write-Result 'On' 'Already enabled; nothing changed.'
      break
    }
    $pattern = '(?ms)\r?\n?' + [regex]::Escape($beginMarker) + '.*?' + [regex]::Escape($endMarker) + '\r?\n?'
    $updated = [regex]::Replace($text, $pattern, "`n")
    [System.IO.File]::WriteAllText($patchFile, $updated, $utf8)
    Write-Result 'On' 'Removed the disable patch. Takes effect on the next session start (or hot reload if supported).'
  }
}